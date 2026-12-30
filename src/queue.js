import { randomUUID } from 'node:crypto';
import { lstat, mkdir, realpath, rename, stat } from 'node:fs/promises';
import path from 'node:path';
import { atomicJson, downloadConcurrency, safeFilename } from './utils.js';
import { summarizeJobs, summarizeBatches } from './booklist.js';
import { findExistingDownload } from './existing-download.js';
import { booklistFolder } from './download-name.js';
import { userFacingError, downloadFailureStage, downloadHttpStatus, isRetryableDownloadHttpError } from './download-errors.js';
import { isDownloadLimit, downloadLimitError } from './download-limit.js';
import { loadQueueFile, loadQueueState, recoverySummary } from './queue-storage.js';

function folderForSource(source) {
  return source ? booklistFolder(source.title) : '';
}

function normalizedSource(source) {
  return { ...source, state: ['active', 'paused', 'cancelled'].includes(source?.state) ? source.state : 'active' };
}

function activeSource(job) {
  return !job.sources?.length || job.sources.some(source => (source.state || 'active') === 'active');
}

function runnable(job) {
  return !job.paused && activeSource(job);
}

function hasRemainingBatch(job) {
  return job.sources?.some(source => (source.state || 'active') !== 'cancelled');
}

function nativeDownloadRoot(value) {
  return typeof value === 'string' && !value.includes('\0') && path.isAbsolute(value);
}

function validFilename(value) {
  return typeof value === 'string' && !!value && !value.includes('\0')
    && value !== '.' && value !== '..' && path.basename(value) === value;
}

export function isRetryableDownloadError(error) {
  return isRetryableDownloadHttpError(error) || ['DOWNLOAD_START_TIMEOUT', 'DOWNLOAD_HTTP_TIMEOUT', 'DOWNLOAD_INTERRUPTED'].includes(error?.code) || /Chrome (?:网络请求|文件传输|下载页面连接)超时|文件传输连续 \d+ 秒没有收到新数据|Chrome 文件传输中断|Chrome 网络请求失败（[^）]*(?:TIMED_OUT|CONNECTION_RESET|CONNECTION_CLOSED|HTTP_RESPONSE_CODE_FAILURE|ConnectionReset|ConnectionClosed|TimedOut)[^）]*）/i.test(error?.message || '');
}

async function waitForRetry(delayMs, signal) {
  if (signal.aborted || delayMs <= 0) return;
  await new Promise(resolve => {
    let timer;
    const done = () => { clearTimeout(timer); signal.removeEventListener('abort', done); resolve(); };
    timer = setTimeout(done, delayMs);
    timer.unref?.();
    signal.addEventListener('abort', done, { once: true });
  });
}

export class DownloadQueue {
  constructor({ file, provider, directory, concurrency = 1, delayMs = 2500, retryDelays = [5000, 15000, 30000], originRetryDelays = [30000, 60000, 120000], onChange = () => {}, onPersist = () => {}, moveLegacyFiles = true }) {
    Object.assign(this, { file, provider, delayMs, retryDelays, originRetryDelays, onChange, onPersist, moveLegacyFiles });
    this.setDirectory(directory);
    this.setConcurrency(concurrency);
    this.jobs = []; this.paused = true; this.busy = false; this.controllers = new Map(); this.tasks = new Map(); this.pumpTask = null; this.saves = Promise.resolve(); this.lastError = ''; this.autoPause = null;
    this.controlVersion = 0;
    this.manualPause = false;
    this.recovery = null;
    this.shutdownSignal = new AbortController();
    this.removingJobs = new Map();
  }
  async init() {
    const loaded = await loadQueueFile(this.file);
    const metadata = await loadQueueState(this.file + '.state.json');
    this.jobs = loaded.value;
    this.paused = true;
    this.manualPause = metadata.value.manualPause === true;
    this.recovery = loaded.recovery || metadata.recovery || metadata.value.recovery || null;
    if (loaded.recovery && metadata.recovery) {
      this.recovery = { ...loaded.recovery, archives: [...loaded.recovery.archives, ...metadata.recovery.archives], message: loaded.recovery.message + '队列状态文件也已恢复。' };
    }
    for (const job of this.jobs) if (job.status === 'running') { job.status = 'queued'; job.message = '上次运行中断，等待继续'; }
    this.autoPause = this.jobs.find(job => job.status === 'queued' && job.autoPause)?.autoPause || null;
    if (['quota', 'request-limit'].includes(metadata.value.autoPause?.kind)) this.autoPause = metadata.value.autoPause;
    if (this.autoPause) this.lastError = this.autoPause.message;
    if (this.recovery) {
      if (this.autoPause) this.autoPause = { ...this.autoPause, manual: true };
      this.lastError = this.recovery.message;
      // Commit the hold first: a crash during repair must not enable quota auto-resume.
      await atomicJson(this.file + '.state.json', { version: 1, manualPause: this.manualPause, autoPause: this.autoPause, recovery: this.recovery }, { backup: !metadata.recovery });
      // Exact corrupt originals have already been archived; don't overwrite good .bak files.
      await atomicJson(this.file, this.jobs, { backup: !loaded.recovery });
      // Establish a usable backup immediately if no intact previous generation exists.
      if (loaded.recovery && loaded.recovery.source !== 'backup') await atomicJson(this.file + '.bak', this.jobs);
      if (metadata.recovery && metadata.recovery.source !== 'backup') {
        await atomicJson(this.file + '.state.json.bak', { version: 1, manualPause: this.manualPause, autoPause: this.autoPause, recovery: this.recovery });
      }
    }
    await this.migrateLegacyBooklistFiles();
    // The last saved queue snapshot can predate writes to disk or contain
    // stale throughput. Only the provider can confirm an actual checkpoint.
    const pending = this.jobs.filter(job => ['queued', 'failed'].includes(job.status) && (job.attempts || job.progress));
    for (let offset = 0; offset < pending.length; offset += 16) {
      await Promise.all(pending.slice(offset, offset + 16).map(job => this.refreshPartial(job)));
    }
  }
  setDirectory(directory) {
    if (!path.isAbsolute(directory)) throw new Error('下载目录必须是绝对路径');
    this.directory = path.resolve(directory);
  }
  setConcurrency(value) { this.concurrency = downloadConcurrency(value, 1); }
  rootFor(job) {
    if (job?.foreignDownloadRoot) throw new Error('历史文件位于另一系统的下载目录，请在原系统查看');
    const root = job?.downloadRoot || this.directory;
    if (!nativeDownloadRoot(root)) throw new Error('任务下载目录无效');
    return path.resolve(root);
  }
  directoryFor(job) {
    const root = this.rootFor(job);
    if (!job?.folder) return root;
    if (!validFilename(job.folder) || safeFilename(job.folder) !== job.folder) throw new Error('书单文件夹名称无效');
    return path.join(root, job.folder);
  }
  async transferDirectory(job) {
    const directory = this.directoryFor(job);
    if (job.folder) {
      // A replaced booklist folder must not redirect checkpoint deletion.
      const folder = await lstat(directory).catch(error => { if (error.code !== 'ENOENT') throw error; });
      if (folder && !folder.isDirectory()) throw Error('书单文件夹名称无效');
    }
    return directory;
  }
  async refreshPartial(job) {
    let partial;
    try {
      if (this.provider.readPartial) partial = await this.provider.readPartial(await this.transferDirectory(job), job.id);
    } catch { /* A disconnected drive must not block queue recovery. */ }
    if (job.status === 'cancelled') return;
    const interrupted = job.progress?.receivedBytes > 0 || job.progress?.transferStarted;
    job.progress = partial ? { receivedBytes: partial.receivedBytes, totalBytes: partial.totalBytes,
      percent: partial.percent, transfer: 'internal', resumable: true, saved: true } : null;
    if (interrupted && !partial && job.status === 'queued' && !job.autoPause) {
      job.message = this.closing ? '上次传输不支持续传，继续时将重新下载' : '已暂停，继续时将重新下载';
    }
  }
  async discardPartial(job) {
    if (!this.provider.discardPartial || job.linkedFile) return;
    try { await this.provider.discardPartial(await this.transferDirectory(job), job.id); }
    catch { /* Do not make an inaccessible drive prevent cancellation. */ }
  }
  filePath(job) {
    if (!validFilename(job?.filename)) return null;
    return path.join(this.directoryFor(job), job.filename);
  }
  async migrateLegacyBooklistFiles() {
    let changed = false;
    for (const job of this.jobs) {
      if (!Array.isArray(job.sources)) { job.sources = []; changed = true; }
      for (let index = 0; index < job.sources.length; index++) {
        const normalized = normalizedSource(job.sources[index]);
        if (normalized.state !== job.sources[index].state) changed = true;
        job.sources[index] = normalized;
      }
      if (!job.downloadRoot) { job.downloadRoot = this.directory; changed = true; }
      if (job.folder || !job.sources?.length) continue;
      const folder = folderForSource(job.sources[0]);
      if (job.status !== 'completed' || !validFilename(job.filename)) {
        job.folder = folder; changed = true; continue;
      }
      if (!this.moveLegacyFiles || job.foreignDownloadRoot || job.linkedFile) continue;
      if (!nativeDownloadRoot(job.downloadRoot)) continue;
      try {
        const root = this.rootFor(job);
        const targetDirectory = path.join(root, folder);
        await mkdir(targetDirectory, { recursive: true });
        const source = path.join(root, job.filename);
        const destination = path.join(targetDirectory, job.filename);
        try {
          const info = await stat(source);
          try {
            await stat(destination);
            const exact = await findExistingDownload(targetDirectory, job.book);
            if (exact?.filename === job.filename) { Object.assign(job, exact, { folder }); changed = true; }
            continue;
          } catch (error) { if (error.code !== 'ENOENT') throw error; }
          await rename(source, destination);
          Object.assign(job, { folder, bytes: info.size }); changed = true;
        } catch (error) {
          if (error.code !== 'ENOENT') throw error;
          const existing = await findExistingDownload(targetDirectory, job.book);
          if (existing) { Object.assign(job, existing, { folder }); changed = true; }
        }
      } catch (error) {
        // A moved or disconnected download directory must not block startup.
        // Keep its original history so a later launch can retry the migration.
        if (!error.code) throw error;
      }
    }
    if (changed) await atomicJson(this.file, this.jobs, { backup: true });
  }
  save() {
    this.onChange();
    const snapshot = structuredClone(this.jobs);
    const metadata = { version: 1, manualPause: this.manualPause, autoPause: structuredClone(this.autoPause), recovery: structuredClone(this.recovery) };
    const promise = this.saves.then(async () => {
      await atomicJson(this.file, snapshot, { backup: true });
      await atomicJson(this.file + '.state.json', metadata, { backup: true });
      await this.onPersist(snapshot);
    });
    this.saves = promise.catch(error => { this.lastError = `任务记录保存失败：${error.message}`; this.paused = true; });
    return promise;
  }
  async knownCompletedJobs(existingFiles) {
    const matches = new Set();
    if (!existingFiles?.size) return matches;
    const candidates = this.jobs.filter(job => job.status === 'completed' && !job.foreignDownloadRoot && existingFiles.has(job.book.url));
    for (let offset = 0; offset < candidates.length; offset += 32) {
      await Promise.all(candidates.slice(offset, offset + 32).map(async job => {
        try {
          const file = this.filePath(job);
          const expected = existingFiles.get(job.book.url).file;
          if (file && (path.relative(file, expected) === '' || path.relative(await realpath(file), expected) === '')) matches.add(job.id);
        } catch { /* An invalid or missing history file does not match the available file. */ }
      }));
    }
    return matches;
  }
  async add(books, { source, existingFiles, includeJobs = false, includeFailures = false, preservePause = false } = {}) {
    if (this.closing) throw new Error('下载队列正在退出');
    const controlVersion = this.controlVersion;
    const preserveExistingPause = this.paused && (this.manualPause || this.lastError ||
      (preservePause && this.jobs.some(job => job.status === 'queued')));
    const jobIds = includeJobs ? [] : null;
    const failedUrls = [];
    const cleanup = [];
    const folder = folderForSource(source);
    const batchSource = source ? normalizedSource({ ...source, createdAt: source.createdAt || new Date().toISOString(), state: 'active' }) : null;
    const jobsByUrl = new Map(books.map(book => [book.url, []]));
    let completedMatches;
    for (;;) {
      completedMatches = await this.knownCompletedJobs(existingFiles);
      if (this.closing) throw new Error('下载队列正在退出');
      const removals = new Set([...this.removingJobs.values()].filter(item => jobsByUrl.has(item.url)).map(item => item.done));
      if (!removals.size) break;
      // Keep a new add separate from the record and any partial file being removed.
      await Promise.all(removals);
    }
    for (const job of this.jobs) jobsByUrl.get(job.book.url)?.push(job);
    let added = 0, reused = 0;
    for (const book of books) {
      const candidates = jobsByUrl.get(book.url);
      const local = existingFiles?.get(book.url);
      const validJobRoot = job => !job.foreignDownloadRoot && nativeDownloadRoot(job.downloadRoot || this.directory);
      const sameDestination = job => validJobRoot(job) && path.relative(this.rootFor(job), this.directory) === '' && (job.folder || '') === folder;
      // A simultaneous add may already have linked the same canonical path while the checks ran.
      const sameFile = job => {
        if (!local || job.status !== 'completed') return false;
        if (completedMatches.has(job.id)) return true;
        if (!job.linkedFile || job.filename !== local.filename) return false;
        try {
          const file = this.filePath(job);
          return file && path.relative(file, local.file) === '';
        } catch { return false; }
      };
      const existing = candidates.find(job => {
        if (job.status === 'completed') {
          // A completed record can outlive its file. Respect the library's verified matches.
          return sameFile(job) || (sameDestination(job) && (!existingFiles || this.tasks.has(job.id)));
        }
        return ['queued', 'running'].includes(job.status) && sameDestination(job);
      });
      if (existing) {
        jobIds?.push(existing.id);
        const linked = batchSource && existing.sources?.find(item => item.id === batchSource.id);
        if (linked) linked.state = 'active';
        else if (batchSource) (existing.sources ||= []).push({ ...batchSource, ...(local && existing.status === 'completed' ? { reused: true } : {}) });
        if (local && existing.status === 'completed') reused++;
        continue;
      }
      const previous = candidates.find(job => sameDestination(job) && ['failed', 'cancelled'].includes(job.status));
      if (previous && this.controllers.has(previous.id)) {
        jobIds?.push(previous.id);
        if (includeFailures) failedUrls.push(book.url);
        continue;
      }
      if (local) {
        if (previous?.status === 'failed') cleanup.push(this.discardPartial({ ...previous }));
        const target = previous || {
          id: randomUUID(), book, attempts: 0, sources: [], createdAt: new Date().toISOString(),
        };
        if (batchSource) {
          const linked = target.sources?.find(item => item.id === batchSource.id);
          if (linked) Object.assign(linked, { state: 'active', reused: true });
          else (target.sources ||= []).push({ ...batchSource, reused: true });
        }
        Object.assign(target, {
          status: 'completed', message: '本地已有，已复用文件', reused: true, linkedFile: true,
          downloadRoot: path.dirname(local.file), filename: local.filename, finishedAt: new Date().toISOString(),
          progress: null,
        });
        delete target.folder;
        delete target.failureStage;
        delete target.autoPause;
        if (!previous) { this.jobs.push(target); candidates.push(target); }
        jobIds?.push(target.id);
        reused++;
        continue;
      }
      if (previous) {
        const linked = batchSource && previous.sources?.find(item => item.id === batchSource.id);
        if (linked) linked.state = 'active'; else if (batchSource) (previous.sources ||= []).push({ ...batchSource });
        jobIds?.push(previous.id);
        previous.status = 'queued'; previous.message = '等待重试'; added++; continue;
      }
      const id = randomUUID();
      const job = { id, book, status: 'queued', message: '等待下载', attempts: 0, sources: batchSource ? [{ ...batchSource }] : [], downloadRoot: this.directory, ...(folder ? { folder } : {}), createdAt: new Date().toISOString() };
      this.jobs.push(job);
      candidates.push(job);
      jobIds?.push(id);
      added++;
    }
    await Promise.all([this.save(), ...cleanup]);
    if (!this.closing && this.controlVersion === controlVersion && !this.autoPause && !this.recovery && !preserveExistingPause) {
      this.paused = false;
      this.manualPause = false;
    }
    this.onChange(); this.kick();
    return { added, skipped: books.length - added, ...(reused ? { reused } : {}), ...(jobIds && { jobIds }),
      ...(failedUrls.length && { failedUrls }) };
  }
  hasRunnableJobs() { return this.jobs.some(job => job.status === 'queued' && runnable(job)); }
  kick() {
    if (this.closing || this.paused) return;
    if (this.pumpTask) {
      if (this.tasks.size < this.concurrency && this.hasRunnableJobs()) this.wakePump?.();
      return;
    }
    this.pumpTask = this.pump().catch(error => { this.lastError = error.message; this.paused = true; }).finally(() => {
      this.pumpTask = null; this.busy = false; this.onChange();
      if (!this.closing && !this.paused && this.hasRunnableJobs()) this.kick();
    });
  }
  async action(action, id, ids = []) {
    if (this.closing) throw new Error('下载队列正在退出');
    const cleanup = [];
    const discard = job => {
      delete job.paused;
      job.progress = null;
      // An active writer owns its checkpoint until its transfer settles.
      if (this.controllers.has(job.id) || this.removingJobs.has(job.id) || !this.provider.discardPartial) return;
      const done = this.discardPartial(job).finally(() => {
        if (this.removingJobs.get(job.id)?.done === done) this.removingJobs.delete(job.id);
      });
      this.removingJobs.set(job.id, { url: job.book.url, done });
      cleanup.push(done);
    };
    const hold = (job, message) => {
      job.status = 'queued';
      job.message = message;
      if (job.progress) delete job.progress.speed;
      this.controllers.get(job.id)?.abort();
    };
    const cancel = (job, message) => {
      job.status = 'cancelled';
      job.message = message;
      this.controllers.get(job.id)?.abort();
      discard(job);
    };
    if (action === 'pause') {
      this.controlVersion++;
      this.paused = true;
      this.manualPause = true;
      if (this.autoPause) this.autoPause = { ...this.autoPause, manual: true };
      for (const job of this.jobs) if (job.status === 'running') hold(job, '已暂停，等待继续');
    }
    else if (action === 'resume') {
      this.controlVersion++;
      this.paused = false; this.lastError = ''; this.autoPause = null; this.recovery = null;
      this.manualPause = false;
      for (const job of this.jobs) if (job.autoPause) { delete job.autoPause; if (job.status === 'queued') job.message = '等待继续下载'; }
    }
    else if (action === 'clear' || action === 'clear-selected') {
      if (action === 'clear-selected' && (!Array.isArray(ids) || !ids.length || ids.length > 5000 || ids.some(value => typeof value !== 'string'))) throw new Error('请选择要清理的下载记录');
      const selected = action === 'clear-selected' ? new Set(ids) : null;
      this.jobs = this.jobs.filter(job => {
        if (job.sources?.length || (selected && !selected.has(job.id)) || ['queued', 'running'].includes(job.status)) return true;
        if (job.status === 'failed') discard(job);
        return false;
      });
    }
    else if (['batch-pause', 'batch-resume', 'batch-cancel', 'batch-delete', 'batch-delete-selected', 'batch-cancel-delete'].includes(action)) {
      const batchIds = ['batch-delete-selected', 'batch-cancel-delete'].includes(action) ? ids : [id];
      if (!Array.isArray(batchIds) || !batchIds.length || batchIds.length > 1000 || batchIds.some(value => typeof value !== 'string')) throw new Error('请选择要操作的书单记录');
      const selected = new Set(batchIds);
      const matched = this.jobs.filter(job => job.sources?.some(source => selected.has(source.id)));
      if (!matched.length) throw new Error('书单下载记录不存在');
      if (action === 'batch-pause') {
        for (const job of matched) for (const source of job.sources) if (selected.has(source.id) && source.state !== 'cancelled') source.state = 'paused';
        for (const job of matched) if (!activeSource(job) && ['queued', 'running'].includes(job.status)) {
          hold(job, '书单已暂停，等待继续');
        }
      } else if (action === 'batch-resume') {
        let resumed = false;
        for (const job of matched) for (const source of job.sources) if (selected.has(source.id) && source.state === 'paused') { source.state = 'active'; resumed = true; }
        if (!resumed) throw new Error('该书单当前不能继续');
        if (!this.autoPause && !this.recovery) this.lastError = '';
      } else if (action === 'batch-cancel') {
        for (const job of matched) for (const source of job.sources) if (selected.has(source.id)) source.state = 'cancelled';
        for (const job of matched) if (['queued', 'running'].includes(job.status) && !activeSource(job)) {
          if (!hasRemainingBatch(job)) cancel(job, '书单下载已取消');
          else hold(job, '等待其他书单继续');
        }
      } else {
        if (action !== 'batch-cancel-delete' && matched.some(job => ['queued', 'running'].includes(job.status))) {
          throw new Error('书单还有未完成的下载。请先取消任务，或确认取消并移除。');
        }
        const removeJobs = new Set();
        const waitFor = [];
        const removal = Promise.withResolvers();
        for (const job of matched) {
          job.sources = job.sources.filter(source => !selected.has(source.id));
          if (!job.sources.length) {
            removeJobs.add(job.id);
            const pending = this.removingJobs.get(job.id);
            if (pending) waitFor.push(pending.done);
            this.removingJobs.set(job.id, { url: job.book.url, done: removal.promise });
            if (['queued', 'running'].includes(job.status)) {
              cancel(job, '书单记录已删除');
            }
            if (this.tasks.has(job.id)) waitFor.push(this.tasks.get(job.id));
            if (!pending && !this.controllers.has(job.id) && ['cancelled', 'failed'].includes(job.status)) waitFor.push(this.discardPartial(job));
          } else if (!activeSource(job) && ['queued', 'running'].includes(job.status)) {
            if (hasRemainingBatch(job)) hold(job, '等待其他书单继续');
            else cancel(job, '书单下载已取消');
          }
        }
        try {
          if (waitFor.length) await Promise.allSettled(waitFor);
          this.jobs = this.jobs.filter(job => !removeJobs.has(job.id));
        } finally {
          for (const jobId of removeJobs) this.removingJobs.delete(jobId);
          removal.resolve();
        }
      }
    }
    else {
      const job = this.jobs.find(j => j.id === id);
      if (!job) throw new Error('任务不存在');
      if (this.removingJobs.has(id)) throw new Error('任务正在删除，请稍后重试');
      if (action === 'job-pause' && !job.paused && ['queued', 'running'].includes(job.status)) {
        job.paused = true;
        hold(job, '本书已暂停，等待继续');
      } else if (action === 'job-resume' && job.paused && job.status === 'queued') {
        delete job.paused;
        job.message = activeSource(job) ? '等待继续下载' : '书单已暂停，等待继续';
      } else if (action === 'cancel' && ['queued', 'running'].includes(job.status)) {
        cancel(job, '已取消');
      } else if (action === 'retry' && ['failed', 'cancelled'].includes(job.status)) {
        if (this.controllers.has(id)) throw new Error('任务正在取消，请稍后重试');
        if (!runnable(job)) throw new Error('所属书单已暂停或取消，请先继续书单或重新添加书籍');
        job.status = 'queued'; job.message = '等待重试';
        delete job.finishedAt;
        delete job.failureStage;
        this.paused = Boolean(this.manualPause || this.autoPause || this.recovery || this.lastError);
      } else throw new Error('当前任务状态不支持此操作');
    }
    await Promise.all([this.save(), ...cleanup]); this.kick();
  }
  run(job) {
    const controller = new AbortController();
    this.controllers.set(job.id, controller);
    job.status = 'running'; job.attempts = (job.attempts || 0) + 1; job.message = '正在打开书籍页面…';
    delete job.failureStage;
    const task = (async () => {
      try {
        await this.save();
        const jobDirectory = await this.transferDirectory(job);
        let result;
        for (let retry = 0; ; retry++) {
          let staleSpeed;
          try {
            controller.signal.throwIfAborted();
            let sample;
            result = await this.provider.download(job.book, jobDirectory, controller.signal, update => {
              if (job.status !== 'running' || controller.signal.aborted) return;
              if (typeof update === 'string') job.message = update;
              else {
                const { receivedBytes, totalBytes, percent } = update;
                const now = performance.now();
                if (Number.isFinite(receivedBytes)) {
                  if (!sample || receivedBytes < sample.bytes || update.transfer !== sample.transfer) {
                    sample = { bytes: receivedBytes, now, transfer: update.transfer };
                  }
                  else if (now - sample.now >= 350) {
                    const speed = Math.round((receivedBytes - sample.bytes) * 1000 / (now - sample.now));
                    sample = { bytes: receivedBytes, now, speed, transfer: update.transfer };
                    clearTimeout(staleSpeed);
                    if (speed) {
                      staleSpeed = setTimeout(() => {
                        if (job.status !== 'running' || controller.signal.aborted || !job.progress?.speed) return;
                        delete job.progress.speed;
                        this.onChange(job);
                      }, 2500);
                      staleSpeed.unref();
                    }
                  }
                }
                job.message = update.message;
                job.progress = { receivedBytes, totalBytes, percent, ...(sample?.speed && { speed: sample.speed }),
                  ...(['internal', 'browser'].includes(update.transfer) && { transfer: update.transfer }),
                  ...(typeof update.resumable === 'boolean' && { resumable: update.resumable }),
                  ...(update.transferStarted ? { transferStarted: true } : {}) };
              }
              this.onChange(job);
            }, job.id);
            break;
          } catch (error) {
            if (isDownloadLimit(error)) throw error;
            const delays = downloadHttpStatus(error) === 522 ? this.originRetryDelays : this.retryDelays;
            if (controller.signal.aborted || !isRetryableDownloadError(error) || retry >= delays.length) throw error;
            await this.refreshPartial(job);
            controller.signal.throwIfAborted();
            const delay = delays[retry];
            job.message = `${userFacingError(error)} ${Math.ceil(delay / 1000)} 秒后自动重试（${retry + 1}/${delays.length}）…`;
            await this.save();
            await waitForRetry(delay, controller.signal);
            if (controller.signal.aborted) throw new Error('已取消');
            job.attempts++;
            job.message = '正在重新打开书籍页面…';
            await this.save();
          } finally { clearTimeout(staleSpeed); }
        }
        // Only the provider can verify ownership of a late result. Never delete by filename.
        if (job.status !== 'cancelled') {
          delete job.paused;
          Object.assign(job, result);
          job.status = 'completed';
          job.message = result.reused ? '文件已存在，已跳过下载' : '已保存';
          job.progress = { receivedBytes: result.bytes, totalBytes: result.bytes, percent: 100 };
          job.finishedAt = new Date().toISOString();
        }
      } catch (e) {
        if (isDownloadLimit(e) && !controller.signal.aborted && job.status !== 'cancelled') {
          this.pauseForDownloadLimit(job, e);
        } else if (this.closing && job.status !== 'cancelled') {
          job.status = 'queued'; job.message = '服务已停止，等待继续';
        } else if (job.status !== 'cancelled' && !(controller.signal.aborted && job.status === 'queued')) {
          job.status = 'failed'; job.message = userFacingError(e);
          job.failureStage = downloadFailureStage(e);
          job.finishedAt = new Date().toISOString();
        }
      } finally {
        if (job.status === 'queued' || job.status === 'failed') await this.refreshPartial(job);
        // Successful transfers clean up as part of publication. A failed
        // record can be cleared while its final checkpoint is being read.
        if (job.status === 'cancelled' || (job.status === 'failed' &&
          (this.removingJobs.has(job.id) || !this.jobs.includes(job)))) await this.discardPartial(job);
        this.controllers.delete(job.id);
        await this.save();
      }
    })();
    this.tasks.set(job.id, task);
    void task.finally(() => this.tasks.delete(job.id)).catch(() => {});
    return task;
  }
  pauseForDownloadLimit(job, error) {
    const quota = error.code === 'DOWNLOAD_QUOTA_EXHAUSTED';
    const message = (quota ? error : downloadLimitError('request-limit', { httpStatus: 429 })).message;
    const reason = { kind: quota ? 'quota' : 'request-limit', message, detectedAt: new Date().toISOString(), ...(error.quota ? { quota: error.quota } : {}) };
    // A definite quota signal is stronger than an ambiguous rate-limit response.
    if (!this.autoPause || quota) this.autoPause = reason;
    this.paused = true; this.lastError = this.autoPause.message;
    job.status = 'queued'; job.message = this.autoPause.message; job.progress = null; job.autoPause = this.autoPause;
    delete job.finishedAt;
    for (const [id, controller] of this.controllers) {
      if (id === job.id) continue;
      const other = this.jobs.find(item => item.id === id);
      // Preserve already-received bytes: these files may finish despite the next-request limit.
      if (other?.status === 'running' && (other.progress?.saved || (!other.progress?.receivedBytes && !other.progress?.transferStarted))) {
        other.status = 'queued'; other.message = this.autoPause.message; other.autoPause = this.autoPause; other.progress = null;
        controller.abort();
      }
    }
  }
  async resumeAfterQuotaCheck(reason, quota) {
    if (this.closing || !this.paused || this.autoPause !== reason || reason?.kind !== 'quota' || reason.manual || this.lastError !== reason.message) return false;
    if (!Number.isInteger(quota?.used) || !Number.isInteger(quota?.limit) || quota.used < 0 || quota.limit <= 0 || quota.used >= quota.limit) return false;
    // A changed allowance could mean the login expired and the page belongs to a guest.
    if (!reason.quota?.limit || reason.quota.limit !== quota.limit) return false;
    await this.action('resume'); return true;
  }
  async waitForQuotaRecovery(quota, controlVersion = this.controlVersion) {
    if (this.closing || !this.paused || this.busy || this.controllers.size || controlVersion !== this.controlVersion) throw new Error('队列状态已变化，请先暂停下载后重新设置');
    if (this.lastError && this.lastError !== this.autoPause?.message) throw new Error('请先处理队列错误，再设置额度等待');
    if (!Number.isInteger(quota?.used) || !Number.isInteger(quota?.limit) || quota.limit <= 0 || quota.used < quota.limit) throw new Error('未确认每日额度已满，保持原队列状态');
    if (!this.hasRunnableJobs()) throw new Error('没有可自动继续的待下载任务，单独暂停的书单需手动解除');
    this.controlVersion++;
    this.manualPause = false;
    this.autoPause = { kind: 'quota', message: downloadLimitError().message, quota: { used: quota.used, limit: quota.limit }, detectedAt: new Date().toISOString() };
    this.lastError = this.autoPause.message;
    await this.save();
  }
  async pump() {
    if (this.busy || this.paused) return;
    this.busy = true; this.onChange();
    while (true) {
      if (!this.closing && !this.paused) {
        while (this.tasks.size < this.concurrency) {
          const job = this.jobs.find(item => item.status === 'queued' && !this.tasks.has(item.id) && runnable(item));
          if (!job) break;
          this.run(job);
        }
      }
      if (!this.tasks.size) break;
      // While a neighbouring transfer is running, a resumed book can take
      // a free slot without waiting for that transfer to complete.
      const wake = Promise.withResolvers();
      this.wakePump = () => wake.resolve(true);
      try {
        if (await Promise.race([...this.tasks.values(), wake.promise])) continue;
      }
      catch (error) {
        this.lastError ||= error.message;
        this.paused = true;
      } finally { this.wakePump = null; }
      if (!this.paused && this.hasRunnableJobs()) {
        await waitForRetry(this.delayMs, this.shutdownSignal.signal);
      }
    }
  }
  snapshot() { return { jobs: this.jobs, paused: this.paused, manualPause: this.manualPause, busy: this.busy, concurrency: this.concurrency, error: this.lastError, recovery: recoverySummary(this.recovery), autoPause: this.autoPause, quotaRecovery: this.quotaRecovery?.snapshot(), summary: summarizeJobs(this.jobs), batches: summarizeBatches(this.jobs) }; }
  async close() {
    this.closing = true;
    this.paused = true;
    this.shutdownSignal.abort();
    for (const controller of this.controllers.values()) controller.abort();
    await this.pumpTask;
    await Promise.allSettled(this.tasks.values());
    await this.saves;
  }
}
