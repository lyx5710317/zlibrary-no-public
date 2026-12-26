import { publishPosition, readingScope, readPosition, syncRecords } from './webdav-reading.js';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { atomicJson } from './utils.js';
import { bookSpace, SyncError, webdavClient, webdavSettings } from './webdav-client.js';
import { bookName, importBook, localHash, remoteHash, uploadBook } from './webdav-files.js';
import { enabledAssets, syncAssets } from './webdav-assets.js';
import { openWebdavIndex } from './webdav-index.js';
import { discardPartial } from './webdav-stage.js';
import { syncPolicy } from './webdav-plan.js';
import { createWebdavAutomation } from './webdav-automation.js';

const maxPending = 50;
const active = job => job.status === 'queued' || job.status === 'running';
const pendingJob = job => active(job) || job.status === 'paused';
const jobKey = job => job.direction === 'upload' ? 'upload:' + job.libraryId : 'import:' + job.relative;
const queued = (row, batchId, policy) => ({ ...row, assets: enabledAssets(policy), id: randomUUID(), batchId, status: 'queued' });
function retryRow(job) {
  const { name, direction, partial } = job;
  return { name, direction, stamp: job.stamp, expected: job.expected, receipt: job.receipt,
    ...(direction === 'upload' ? { libraryId: job.libraryId } : { relative: job.relative, partial }) };
}
const now = () => new Date().toISOString();
const failed = (job, message) => ({ ...job, status: 'failed', message, finishedAt: now() });
const sameAccount = (a, b) => a?.server === b.server && a.username === b.username && a.fingerprint === b.fingerprint;
const empty = () => ({ version: 1, settings: null, jobs: [], lastSync: null, policy: syncPolicy() });

function message(error) {
  if (error instanceof SyncError) return error.message;
  if (error.code === 'ENOSPC') return '本地磁盘空间不足。';
  return '同步失败，请检查本地文件、目录权限和可用空间。';
}

export async function createWebdavSync({ dataDir, demo, credentials, library, getDirectory, onChange, isWifi, syncExports }) {
  const file = path.join(dataDir, 'webdav.json');
  const available = !demo && !!credentials;
  const shutdown = new AbortController();
  const readingTasks = new Set();
  const catalog = available && await openWebdavIndex(dataDir);
  let current;
  let data = empty(), warning = '', progress = null, worker, changes = Promise.resolve();
  if (available) {
    try {
      const saved = JSON.parse(await readFile(file, 'utf8'));
      if (saved.version !== 1 || !Array.isArray(saved.jobs) || saved.jobs.length > 100) throw new Error();
      if (saved.settings) {
        const settings = webdavSettings(saved.settings);
        if (typeof saved.secret !== 'string' || !saved.secret) throw new Error();
        const jobs = saved.jobs.map(job => {
          if (!['import', 'upload'].includes(job.direction) || typeof job.id !== 'string'
              || !['queued', 'running', 'completed', 'failed', 'skipped', 'paused', 'cancelled'].includes(job.status)
              || bookName(job.name) !== job.name || (job.direction === 'import' && bookName(job.relative) !== job.name)
              || (!pendingJob(job) && !Number.isFinite(Date.parse(job.finishedAt)))) throw new Error();
          return active(job) ? failed(job, '上次同步中断，可手动重试。') : job;
        });
        if (saved.lastSync && !Number.isFinite(Date.parse(saved.lastSync))) throw new Error();
        const temporary = Array.isArray(saved.temporary) ? saved.temporary.filter(item =>
          typeof item?.name === 'string' && typeof item.etag === 'string') : [];
        let policy;
        try { policy = syncPolicy(saved.policy); }
        catch { policy = syncPolicy(); warning = '同步偏好无法读取，自动同步已关闭。'; }
        data = { version: 1, settings, secret: saved.secret, lastSync: saved.lastSync, jobs, temporary, policy };
      }
    } catch (error) {
      if (error.code !== 'ENOENT') warning = '无法读取 WebDAV 配置，请重新设置。';
    }
  }

  const automation = createWebdavAutomation({ state: () => data, library, catalog, connect, submit: submitPlan,
    signal: shutdown.signal, onChange, isWifi });

  function snapshot() {
    const batchId = data.jobs.find(pendingJob)?.batchId || data.jobs[0]?.batchId;
    const group = batchId && data.jobs.filter(job => job.batchId === batchId);
    return {
      available, warning: warning || catalog?.warning || '', settings: data.settings, lastSync: data.lastSync, progress,
      policy: data.policy, automation: automation.snapshot(),
      indexed: data.settings ? catalog.session(data.settings).size : 0,
      cleanupPending: data.temporary?.length || 0,
      batch: group && { total: group.length, finished: group.filter(job => !pendingJob(job)).length,
        failed: group.filter(job => job.status === 'failed').length, paused: group.filter(job => job.status === 'paused').length },
      jobs: data.jobs.map(({ id, direction, name, relative, savedAs, status, message, finishedAt, partial, automatic }) =>
        ({ id, direction, name, relative, savedAs, status, message, finishedAt, automatic,
          ...(partial?.bytes && status !== 'running' && { savedBytes: partial.bytes }) })),
    };
  }

  // Queue edits, configuration changes and transfer completions share one atomic journal.
  function change(work) {
    const task = changes.then(async () => {
      const next = await work();
      const retained = new Set(next.jobs.map(job => job.partial?.id).filter(Boolean));
      const discarded = data.jobs.filter(job => job.partial && !retained.has(job.partial.id));
      try { await atomicJson(file, next, { mode: 0o600 }); }
      catch { throw new SyncError('无法保存同步记录，请检查数据目录权限和可用空间。'); }
      // Journal first so a failed save never destroys a resumable file.
      // Keep the previous snapshot visible until local cleanup has settled.
      for (const job of discarded) await discardPartial(job);
      data = next;
      warning = '';
    });
    changes = task.catch(() => {});
    return task;
  }

  function ensureAvailable() {
    if (!available) throw new SyncError('请在桌面正式模式中使用 WebDAV 同步。');
    if (shutdown.signal.aborted) throw new SyncError('程序正在退出。');
  }

  async function passwordFor(settings, input) {
    if (input?.password) {
      if (typeof input.password !== 'string' || input.password.length > 2048 || /[\0\r\n]/.test(input.password)) {
        throw new SyncError('应用密码格式无效。');
      }
      return input.password;
    }
    if (!sameAccount(data.settings, settings)) throw new SyncError('请为此服务器和用户名填写应用密码。');
    try {
      const stored = JSON.parse(await credentials.open(data.secret));
      if (!sameAccount(stored, settings) || !stored.password) throw new Error();
      return stored.password;
    } catch { throw new SyncError('无法读取保存的应用密码，请重新填写。'); }
  }

  async function connect(input, signal = shutdown.signal, trackTemporary) {
    ensureAvailable();
    const settings = input ? webdavSettings(input) : data.settings;
    if (!settings) throw new SyncError('请先在「设置 → 同步」配置 WebDAV。');
    const password = await passwordFor(settings, input);
    return webdavClient(settings, password, signal, trackTemporary);
  }

  async function save(input) {
    ensureAvailable();
    await change(async () => {
      if (readingTasks.size || data.jobs.some(active)) throw new SyncError('请等同步完成后再修改配置。');
      if (input.clear === true) {
        await catalog.clear();
        return empty();
      }
      const settings = webdavSettings(input);
      const password = await passwordFor(settings, input);
      const { server, username, fingerprint } = settings;
      let secret;
      try { secret = await credentials.seal(JSON.stringify({ server, username, fingerprint, password })); }
      catch { throw new SyncError('系统凭据存储不可用，未保存应用密码。'); }
      const keep = sameAccount(data.settings, settings) && data.settings.folder === settings.folder && data.settings.managed === settings.managed;
      const next = keep ? data : empty();
      if (!data.settings && input.initialBookInfo === true) {
        next.policy = syncPolicy({ metadata: true, covers: true });
      }
      return { ...next, settings, secret };
    });
    automation.reset();
    return snapshot();
  }

  async function savePolicy(input) {
    ensureAvailable();
    const policy = syncPolicy(input);
    await change(() => {
      if (!data.settings) throw new SyncError('请先保存 WebDAV 配置。');
      if (data.jobs.some(job => !job.automatic && active(job)) &&
          enabledAssets(policy).join() !== enabledAssets(data.policy).join()) throw new SyncError('请等手动任务完成后再修改附属文件范围。');
      const jobs = data.jobs.map(job => {
        if (!job.automatic || !pendingJob(job)) return job;
        if (job === current?.job) {
          if (!current.committing) { current.stop = 'cancel'; current.controller.abort(); }
          return job;
        }
        return { ...job, partial: undefined, status: 'cancelled', finishedAt: now(), message: '同步设置已更改。' };
      });
      return { ...data, jobs, policy };
    });
    automation.reset();
    onChange?.();
    return snapshot();
  }

  async function submitPlan(config, rows, automatic) {
    let count = 0;
    await change(() => {
      ensureAvailable();
      if (config.settings !== data.settings || config.policy !== data.policy || (automatic && !data.policy.enabled)) {
        throw new SyncError('配置已变化，请重新查看差异。');
      }
      const pending = data.jobs.filter(pendingJob);
      const keys = new Set(pending.map(jobKey));
      const added = [];
      const batchId = randomUUID();
      for (const row of rows) {
        if (keys.has(jobKey(row))) {
          if (automatic) continue;
          throw new SyncError('所选任务重复或正在同步，请重新查看差异。');
        }
        if (pending.length + added.length >= maxPending) {
          if (automatic) break;
          throw new SyncError('同步队列最多容纳 50 本，请稍后再试。');
        }
        keys.add(jobKey(row));
        added.push(queued({ ...row, automatic }, batchId, data.policy));
      }
      count = added.length;
      return { ...data, jobs: [...pending, ...added, ...data.jobs.filter(job => !pendingJob(job))].slice(0, 100) };
    });
    run();
    onChange?.();
    return count;
  }

  async function test(input) {
    const settings = webdavSettings(input);
    const client = await connect(input);
    const { folder, managed = false } = settings;
    const options = { directory: true, list: true, permissions: true };
    const space = bookSpace(client, settings);
    const selected = await space.inspect('', options).catch(error => {
      if (![400, 403, 405, 501].includes(error.status)) throw error;
      return space.inspect('', { ...options, permissions: false });
    });
    const booksFolder = (folder === '/' ? '' : folder) + '/Books';
    const count = selected.items.filter(visibleBook).length;
    let message = '连接成功 · ' + (managed ? 'Books 子目录' : '当前目录') + ' · ' + count + ' 本。';
    let recommendation = null;
    if (!count && (managed || selected.items.some(item => item.directory && item.name === 'Books'))) {
      const other = await client.inspect(managed ? '' : 'Books', { directory: true, list: true, optional: true });
      const found = other?.items.filter(visibleBook).length;
      if (found) {
        recommendation = { folder: managed ? folder : booksFolder, managed: !managed, count: found };
        message += (managed ? '当前目录有 ' : 'Books 子目录有 ') + found + ' 本，请'
          + (managed ? '关闭' : '开启') + '「使用托管目录」后重新测试。';
      }
    }
    return { count, managed, folder: managed ? booksFolder : folder, missing: !!selected.missing,
      canAdd: selected.self.canAdd ?? null, mismatch: !!recommendation, recommendation,
      message, availableBytes: selected.self.availableBytes };
  }

  function visibleBook(item) {
    if (item.directory) return false;
    try { return !!bookName(item.name); } catch { return false; }
  }

  async function list({ folder = '' }) {
    const { items } = await bookSpace(await connect(), data.settings).inspect(folder, { directory: true, list: true });
    const visible = items.filter(item => item.directory ? item.name !== '.zlibraryno' : visibleBook(item))
      .map(({ name, directory, bytes }) => ({ name, directory, bytes }));
    visible.sort((a, b) => Number(b.directory) - Number(a.directory) || a.name.localeCompare(b.name, 'zh-CN'));
    return { folder, items: visible };
  }

  async function prepare(direction, input) {
    if (direction === 'upload') {
      const file = await library.resolve(input.libraryId);
      if (!file || file.format === 'DEMO') throw new SyncError('请选择书库中可用的电子书。');
      return [{ name: bookName(file.filename), libraryId: input.libraryId, direction }];
    }
    if (!Array.isArray(input.paths) || !input.paths.length || input.paths.length > maxPending) {
      throw new SyncError('每批请选择 1 到 50 本电子书。');
    }
    return [...new Set(input.paths)].map(relative => ({ relative, name: bookName(relative), direction: 'import' }));
  }

  async function enqueue(direction, input) {
    ensureAvailable();
    const batch = direction === 'upload' && input.libraryIds !== undefined;
    const results = [];
    await change(async () => {
      if (!data.settings) throw new SyncError('请先在「设置 → 同步」配置 WebDAV。');
      let retry;
      if (direction === 'retry') {
        retry = data.jobs.find(job => job.id === input.id && job.status === 'failed');
        if (!retry) throw new SyncError('找不到可重试的同步记录。');
      }
      const pending = data.jobs.filter(pendingJob);
      let added;
      if (batch) {
        const ids = input.libraryIds;
        if (!Array.isArray(ids) || !ids.length || ids.length > maxPending || new Set(ids).size !== ids.length
          || !ids.every(id => typeof id === 'string' && id.length === 36)) throw new SyncError('每批请选择 1 到 50 本不同的电子书。');
        const uploading = new Set(pending.filter(job => job.direction === 'upload').map(job => job.libraryId));
        added = [];
        for (const id of ids) {
          try {
            if (uploading.has(id)) throw new SyncError('正在同步，请勿重复提交。');
            if (pending.length + added.length >= maxPending) throw new SyncError('同步队列已满，请稍后再试。');
            added.push(...await prepare('upload', { libraryId: id }));
            results.push({ id });
          } catch (error) { results.push({ id, error: message(error) }); }
        }
        if (!added.length) return data;
      } else {
        const rows = retry ? [retryRow(retry)] : await prepare(direction, input);
        added = rows.filter(row => !pending.some(job => job.direction === row.direction
          && (row.direction === 'upload' ? row.libraryId === job.libraryId : row.relative === job.relative)));
        if (!added.length) throw new SyncError('所选书籍正在同步，请勿重复提交。');
      }
      if (pending.length + added.length > maxPending) throw new SyncError('同步队列最多容纳 50 本，请稍后再试。');
      const batchId = randomUUID();
      const history = data.jobs.filter(job => !pendingJob(job) && job !== retry);
      return { ...data, jobs: [...pending, ...added.map(row => queued(row, batchId, data.policy)), ...history].slice(0, 100) };
    });
    run();
    return batch ? { results } : snapshot();
  }

  async function control({ action, id }) {
    ensureAvailable();
    if (!['pause', 'resume', 'cancel', 'retryAll'].includes(action)) throw new SyncError('无法识别同步操作。');
    await change(() => {
      if (!data.settings) throw new SyncError('请先配置 WebDAV。');
      if (action === 'retryAll') {
        const pending = data.jobs.filter(pendingJob);
        const seen = new Set(pending.map(jobKey));
        const retry = [];
        for (const job of data.jobs) {
          if (seen.has(jobKey(job))) continue;
          seen.add(jobKey(job));
          if (job.status === 'failed' && pending.length + retry.length < maxPending) retry.push(job);
        }
        if (!retry.length) throw new SyncError('没有可重新提交的失败任务，或队列已满。');
        const batchId = randomUUID();
        return { ...data, jobs: [...pending, ...retry.map(item => queued(retryRow(item), batchId, data.policy)),
          ...data.jobs.filter(job => !pendingJob(job) && !retry.includes(job))] };
      }
      const jobs = data.jobs.map(job => {
        if (id !== undefined && id !== job.id) return job;
        if (action === 'resume') return job.status === 'paused' ? { ...job, status: 'queued', message: undefined } : job;
        if (job.status === 'running' && job === current?.job) {
          // Once a MOVE or library commit starts, finish recording the actual outcome.
          if (!current.committing) {
            current.stop = action;
            current.controller.abort();
          }
          return job;
        }
        if (action === 'pause' && job.status === 'queued') return { ...job, status: 'paused' };
        if (action === 'cancel' && (pendingJob(job) || (id && job.status === 'failed' && job.partial))) {
          return { ...job, partial: undefined, status: 'cancelled', finishedAt: now(), message: undefined };
        }
        return job;
      });
      return { ...data, jobs: [...jobs.filter(pendingJob), ...jobs.filter(job => !pendingJob(job))] };
    });
    onChange?.();
    run();
    return snapshot();
  }

  async function transfer(task) {
    const { job, controller } = task;
    const policy = data.policy;
    const signal = AbortSignal.any([controller.signal, shutdown.signal]);
    const trackTemporary = (name, etag) => change(() => {
      const temporary = (data.temporary || []).filter(item => item.name !== name);
      if (etag) temporary.push({ name, etag });
      return { ...data, temporary };
    });
    const client = await connect(undefined, signal, trackTemporary);
    // No network activity on startup. Only retry an acknowledged staging file on the same account.
    const pending = data.temporary?.[0];
    if (pending) {
      try {
        await client.releaseTemporary(pending.name, pending.etag);
        await trackTemporary(pending.name, null);
      } catch (error) {
        if (error.status === 401 || error.status === 429 || signal.aborted) throw error;
      }
    }
    const index = catalog.session(data.settings);
    const options = {
      library, client: bookSpace(client, data.settings), job, directory: getDirectory(), signal, index,
      checkpoint: () => change(() => data),
      progress(bytes, total, phase) {
        if (phase === 'committing' || phase === 'registering') task.committing = true;
        progress = { id: job.id, bytes, total, phase };
      },
    };
    let result, local;
    if (job.receipt) {
      // Retry only the attachments. Never restore a book deleted after its commit.
      result = { ...job.receipt };
      local = await library.resolve(result.libraryId);
      const remote = await options.client.inspect(result.relative, { optional: true });
      const known = result.etag && remote?.self.etag === result.etag && remote.self.bytes === result.bytes;
      if (!local || local.bytes !== result.bytes || !remote || remote.self.directory
          || await localHash(local, signal, options.progress) !== result.digest
          || (!known && (await remoteHash(options.client, result.relative, remote.self, options.progress, result.bytes)).digest !== result.digest)) {
        throw new SyncError('原书已变化或移除，请重新查看差异。');
      }
      result.etag = remote.self.etag;
    } else {
      ({ local, ...result } = await (job.direction === 'upload' ? uploadBook(options) : importBook(options)));
    }
    const completed = { ...job, ...result, receipt: undefined, status: result.skipped ? 'skipped' : 'completed', finishedAt: now() };
    local ||= await library.resolve(completed.libraryId);
    index.record(completed, local);
    const selected = enabledAssets(data.policy).filter(key => job.assets?.includes(key));
    const managed = !!data.settings.managed;
    if (selected.length || (managed && job.direction === 'upload')) {
      job.receipt = { ...result, libraryId: completed.libraryId, relative: completed.relative };
      task.committing = false;
      options.progress(0, null, 'attachments');
      await catalog.flush();
      await options.checkpoint();
      if (job.automatic && data.policy !== policy) {
        completed.message = '同步偏好已变更，本次未继续同步附属文件。';
        return completed;
      }
      const count = await syncAssets({ ...options, client, managed, syncExports, selected, book: { ...completed, local } });
      completed.bookSaved = true;
      if (selected.length) completed.message = count ? '已同步 ' + count + ' 项附属文件' : '没有可同步的附属文件';
      if (count && job.direction === 'import') completed.message += '，已保存到 WebDAV/附属文件';
      completed.finishedAt = now();
    }
    return completed;
  }

  function run() {
    if (worker || shutdown.signal.aborted || !data.jobs.some(active)) return;
    worker = (async () => {
      while (!shutdown.signal.aborted) {
        await changes;
        const job = data.jobs.find(active);
        if (!job || shutdown.signal.aborted) break;
        job.status = 'running';
        const task = current = { job, controller: new AbortController() };
        let result, stopBatch = false, watch;
        try {
          if (job.automatic && data.policy.wifiOnly) {
            const check = async () => {
              if (!await automation.canConnect() && !task.committing && !task.stop) {
                task.stop = 'wifi';
                task.controller.abort();
              }
            };
            await check();
            task.controller.signal.throwIfAborted();
            watch = setInterval(check, 6000);
            watch.unref();
          }
          result = await transfer(task);
        }
        catch (error) {
          stopBatch = error.status === 401 || error.status === 429;
          if (task.stop === 'pause') result = { ...job, status: 'paused' };
          else if (task.stop === 'wifi') result = { ...job, status: 'paused', message: '请连接 Wi-Fi 后继续。' };
          else if (task.stop === 'cancel') result = { ...job, status: 'cancelled', partial: undefined, finishedAt: now() };
          else result = failed(job, shutdown.signal.aborted ? '同步中断，可手动重试。' : message(error));
          if (job.receipt) {
            result.bookSaved = true;
            result.message = '附属文件未完成。' + (result.message || '');
            if (!job.receipt.skipped) result.message = '原书已保存。' + result.message;
          }
        } finally { clearInterval(watch); }
        task.committing = true;
        await catalog.flush();
        await change(() => {
          const rest = data.jobs.filter(item => item !== job);
          const pending = rest.filter(pendingJob).map(item => {
            if (task.stop === 'wifi' && item.automatic && active(item)) return { ...item, status: 'paused', message: result.message };
            return stopBatch && active(item) ? failed(item, result.message) : item;
          });
          const jobs = result.status === 'paused' ? [result, ...pending] : [...pending, result];
          return { ...data, jobs: [...jobs, ...rest.filter(item => !pendingJob(item))],
            lastSync: ['completed', 'skipped'].includes(result.status) ? result.finishedAt : data.lastSync };
        });
        progress = null;
        current = undefined;
        onChange?.(result);
      }
    })().catch(error => {
      progress = null;
      current = undefined;
      warning = message(error);
      data.jobs = data.jobs.map(item => active(item) ? failed(item, warning) : item);
      onChange?.();
    }).finally(() => { worker = null; run(); });
  }

  async function exchange(store, sha, request) {
    await changes;
    ensureAvailable();
    const target = readingScope(data.settings);
    if (!target || target.key !== request.scope || sha !== request.digest) {
      throw new SyncError('网盘设置或原书已变化，请重新打开阅读记录。');
    }
    if (request.action === 'auto') return { auto: await store.automatic(sha, target.key, request.enabled) };
    if (request.automatic) {
      if (!await store.automatic(sha, target.key)) throw new SyncError('本书未开启自动合并。');
      if (data.policy.wifiOnly && !await automation.canConnect()) {
        throw new SyncError('未确认连接 Wi-Fi，已跳过本次自动合并。');
      }
    }
    const client = await connect(null, AbortSignal.any([shutdown.signal, AbortSignal.timeout(90000)]));
    if (target.key !== readingScope(data.settings)?.key) throw new SyncError('网盘设置已变化，请重新打开。');
    if (request.action === 'publish') {
      if (!(await store.load(sha)).progress.includes(request.percent)) throw new SyncError('请选择已导入的进度。');
      return { position: await publishPosition(client, sha, request.compared, request.percent) };
    }
    if (!['read', 'sync'].includes(request.action)) throw new SyncError('无效的同步操作。');
    const position = await readPosition(client, sha);
    const result = await syncRecords(client, store, sha, request.action === 'sync');
    return { ...result, position };
  }

  return {
    snapshot, save, test, list, enqueue, control, savePolicy, trigger: automation.trigger,
    readingTarget: () => available ? readingScope(data.settings) : null,
    async reading(store, sha, request) {
      ensureAvailable();
      const task = exchange(store, sha, request);
      readingTasks.add(task);
      try { return await task; }
      finally { readingTasks.delete(task); }
    },
    compare() { ensureAvailable(); return automation.compare(); },
    async apply(input) { ensureAvailable(); await automation.apply(input); return snapshot(); },
    usesBooks: ids => data.jobs.some(job => pendingJob(job) && ids.has(job.libraryId)),
    libraryStatuses() {
      const statuses = new Map();
      if (!data.settings) return statuses;
      const seen = new Set();
      for (const job of data.jobs) {
        if (!job.libraryId || seen.has(job.libraryId)) continue;
        seen.add(job.libraryId);
        if (pendingJob(job)) statuses.set(job.libraryId, 'pending');
        if (job.status === 'failed') statuses.set(job.libraryId, 'failed');
      }
      for (const record of catalog.session(data.settings).values()) {
        if (record.invalidated) continue;
        const existing = statuses.get(record.libraryId);
        if (!existing || existing.checkedAt < record.checkedAt) statuses.set(record.libraryId, record);
      }
      return statuses;
    },
    isWorking: () => readingTasks.size > 0 || !!worker || automation.isWorking(),
    async close() {
      shutdown.abort();
      await Promise.allSettled(readingTasks);
      await automation.close();
      await worker;
      await changes;
    },
  };
}
