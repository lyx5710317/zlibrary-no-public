import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, rename, rmdir, unlink } from 'node:fs/promises';
import path from 'node:path';
import { convertWithCalibre, findCalibre } from './convert-calibre.js';
import { limitDownloadFilename } from './download-name.js';
import { atomicJson, safeFilename } from './utils.js';

const formats = new Map([['TXT', 'EPUB'], ['EPUB', 'TXT']]);
const statuses = new Set(['queued', 'running', 'completed', 'failed', 'cancelled', 'interrupted']);
const idPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const interruptedMessage = '转换已中断，请从书库重新提交。';

function isId(value) {
  return typeof value === 'string' && idPattern.test(value);
}

function pending(job) {
  return job.status === 'queued' || job.status === 'running';
}

function sourceFingerprint(source) {
  return createHash('sha256').update(JSON.stringify([source.file, source.bytes, source.mtime, source.ctime])).digest('hex');
}

function validJob(job) {
  return isId(job?.id) && isId(job.requestId) && isId(job.sourceLibraryId)
    && formats.has(job.sourceFormat) && formats.get(job.sourceFormat) === job.format
    && statuses.has(job.status) && /^[a-f0-9]{64}$/.test(job.fingerprint)
    && typeof job.sourceTitle === 'string' && job.sourceTitle.length <= 500
    && typeof job.createdAt === 'string' && typeof job.updatedAt === 'string'
    && (job.error === undefined || typeof job.error === 'string')
    && (job.resultLibraryId === undefined || isId(job.resultLibraryId));
}

function present(job) {
  const { id, sourceLibraryId, sourceTitle, sourceFormat, format, status, createdAt, updatedAt, resultLibraryId, error } = job;
  return { id, sourceLibraryId, sourceTitle, sourceFormat, format, status, createdAt, updatedAt,
    ...(resultLibraryId && { resultLibraryId }), ...(error && { error }) };
}

function withStatus(job, status, fields = {}) {
  return { ...job, status, updatedAt: new Date().toISOString(), ...fields };
}

export function createConversions({ dataDir, demo, library, onLibraryChange = () => {}, onError = () => {},
  locate = findCalibre, convert = convertWithCalibre }) {
  const storage = path.join(dataDir, 'conversions.json');
  const outputRoot = path.join(dataDir, 'converted-books');
  let jobs;
  let writes = Promise.resolve();
  let worker, active, closeTask;
  let closing = false;
  let dirty = false;

  function filesFor(job) {
    const directory = path.join(outputRoot, job.id);
    const extension = '.' + job.format.toLowerCase();
    const filename = limitDownloadFilename(`${safeFilename(job.sourceTitle)} - 转换${extension}`);
    return { directory, staged: path.join(directory, 'pending' + extension), file: path.join(directory, filename) };
  }

  async function discard(files) {
    // Only clean up known paths in a real directory, including after an unclean shutdown.
    const directory = await lstat(files.directory).catch(() => null);
    if (!directory?.isDirectory()) return;
    await unlink(files.staged).catch(() => {});
    await unlink(files.file).catch(() => {});
    await rmdir(files.directory).catch(() => {});
  }

  async function load() {
    if (jobs) return jobs;
    if (demo) return jobs = [];
    let saved;
    try {
      saved = JSON.parse(await readFile(storage, 'utf8'));
      if (saved?.version !== 1 || !Array.isArray(saved.jobs) || !saved.jobs.every(validJob)
          || new Set(saved.jobs.map(job => job.id)).size !== saved.jobs.length
          || new Set(saved.jobs.map(job => job.requestId)).size !== saved.jobs.length) throw new Error();
    } catch (error) {
      if (error.code === 'ENOENT') return jobs = [];
      throw new Error('转换任务记录无法读取，请检查数据目录中的 conversions.json。');
    }
    if (!saved.jobs.some(pending)) return jobs = saved.jobs;
    const recovered = [];
    for (const job of saved.jobs) {
      if (!pending(job)) { recovered.push(job); continue; }
      const resultLibraryId = await library.derivedIdForJob(job.id);
      if (resultLibraryId) recovered.push(withStatus(job, 'completed', { resultLibraryId }));
      else {
        await discard(filesFor(job));
        recovered.push(withStatus(job, 'interrupted', { error: interruptedMessage }));
      }
    }
    await atomicJson(storage, { version: 1, jobs: recovered });
    return jobs = recovered;
  }

  function change(work, { keepOnError = false, flush = false } = {}) {
    const operation = writes.then(async () => {
      const current = await load();
      const { next = current, value } = await work(current);
      if (next !== current || (flush && dirty)) {
        try {
          await atomicJson(storage, { version: 1, jobs: next });
          dirty = false;
        } catch (error) {
          if (!keepOnError) throw error;
          dirty = true;
          onError(error);
        }
        jobs = next;
      }
      return value;
    });
    writes = operation.catch(() => {});
    return operation;
  }

  function replace(current, job, updated) {
    return { next: current.map(item => item.id === job.id ? updated : item), value: updated };
  }

  async function snapshot() {
    await change(() => ({}));
    const available = !demo && Boolean(await locate());
    return { available, jobs: jobs.filter((job, index) => pending(job) || index >= jobs.length - 30).reverse().map(present) };
  }

  async function start({ libraryId, format, requestId } = {}) {
    if (demo) throw new Error('演示书籍无法转换，请使用真实书库。');
    if (!isId(libraryId) || !isId(requestId) || !formats.has(format)) throw new Error('转换参数无效，请重新选择书籍和格式。');
    const job = await change(async current => {
      const previous = current.find(item => item.requestId === requestId);
      if (previous) {
        if (previous.sourceLibraryId !== libraryId || previous.format !== format) throw new Error('此转换请求已用于其他书籍或格式。');
        return { value: previous };
      }
      if (closing) throw new Error('程序正在退出。');
      if (current.filter(pending).length >= 20) throw new Error('转换队列已满，请稍后再试。');
      if (!await locate()) throw new Error('未检测到 Calibre，请安装后重试。');
      const source = await library.conversionSource(libraryId);
      if (!source) throw new Error('源文件无法读取，请在书库中检查或重新关联。');
      if (formats.get(source.format) !== format) throw new Error('当前支持 TXT 与 EPUB 互转。');
      if (closing) throw new Error('程序正在退出。');
      const createdAt = new Date().toISOString();
      const job = { id: randomUUID(), requestId, sourceLibraryId: libraryId, sourceTitle: source.title, sourceFormat: source.format,
        fingerprint: sourceFingerprint(source), format, status: 'queued', createdAt, updatedAt: createdAt };
      return { next: [...current, job], value: job };
    });
    kick();
    return { job: present(job) };
  }

  async function cancel({ id } = {}) {
    if (!isId(id)) throw new Error('转换任务编号无效。');
    const job = await change(current => {
      const found = current.find(item => item.id === id);
      if (!found) throw new Error('找不到转换任务。');
      if (found.status === 'cancelled') return { value: found };
      if (!pending(found)) throw new Error('该转换任务已结束。');
      if (active?.id === id) active.controller.abort();
      return replace(current, found, withStatus(found, 'cancelled'));
    });
    return { job: present(job) };
  }

  async function run(job, signal) {
    const files = filesFor(job);
    let ownsDirectory = false;
    let published = false;
    let message = '未检测到 Calibre，请安装后重试。';
    try {
      const tool = await locate();
      if (!tool) throw new Error();
      message = '源文件已变更或无法读取，请从书库重新提交。';
      const source = await library.conversionSource(job.sourceLibraryId);
      if (!source || sourceFingerprint(source) !== job.fingerprint) throw new Error();
      signal.throwIfAborted();
      message = '无法创建转换文件，请检查数据目录的权限和可用空间。';
      await mkdir(outputRoot, { recursive: true });
      await mkdir(files.directory);
      ownsDirectory = true;
      try {
        await convert({ executable: tool, input: source.file, output: files.staged, signal, title: source.title, author: source.author });
      } catch (error) {
        message = error.message;
        throw error;
      }
      message = '转换期间源文件已变更，请重新提交。';
      const original = await library.conversionSource(job.sourceLibraryId);
      if (!original || sourceFingerprint(original) !== job.fingerprint) throw new Error();
      message = '转换结果无法登记到书库，请检查输出文件和数据目录。';
      await change(async current => {
        const found = current.find(item => item.id === job.id);
        if (!pending(found) || signal.aborted || closing) return {};
        await rename(files.staged, files.file);
        const resultLibraryId = await library.addDerived({ sourceId: job.sourceLibraryId, jobId: job.id, file: files.file, format: job.format });
        published = true;
        onLibraryChange();
        return replace(current, found, withStatus(found, 'completed', { resultLibraryId }));
      }, { keepOnError: true });
    } catch {
      await change(current => {
        const found = current.find(item => item.id === job.id);
        if (!pending(found)) return {};
        const status = closing ? 'interrupted' : signal.aborted ? 'cancelled' : 'failed';
        const fields = status === 'interrupted' ? { error: interruptedMessage } : status === 'failed' ? { error: message } : {};
        return replace(current, found, withStatus(found, status, fields));
      }, { keepOnError: true });
    } finally {
      if (ownsDirectory && !published) await discard(files);
    }
  }

  async function pump() {
    while (!closing) {
      const job = await change(current => {
        if (closing) return {};
        const found = current.find(item => item.status === 'queued');
        if (!found) return {};
        active = { id: found.id, controller: new AbortController() };
        return replace(current, found, withStatus(found, 'running'));
      });
      if (!job) return;
      await run(job, active.controller.signal);
      active = undefined;
    }
  }

  function kick() {
    if (worker || closing || !jobs?.some(job => job.status === 'queued')) return;
    let failed = false;
    worker = pump().catch(error => { failed = true; onError(error); }).finally(() => {
      active = undefined;
      worker = undefined;
      if (!failed) kick();
    });
  }

  function close() {
    closing = true;
    active?.controller.abort();
    closeTask ??= (async () => {
      await worker;
      await writes;
      if (!jobs?.some(pending) && !dirty) return;
      await change(current => ({ next: current.map(job => pending(job) ? withStatus(job, 'interrupted', { error: interruptedMessage }) : job) }), { flush: true });
    })();
    return closeTask;
  }

  return { snapshot, start, cancel, close, isWorking: () => Boolean(worker) };
}
