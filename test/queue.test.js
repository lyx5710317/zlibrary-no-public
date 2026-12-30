import test from 'node:test';
import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DownloadQueue, isRetryableDownloadError } from '../src/queue.js';
import { downloadHttpError, userFacingError } from '../src/download-errors.js';
import { until, waitForIdle } from './fixtures/queue.js';

test('browser messages hide raw navigation traces, and storage errors remain actionable', () => {
  const error = new Error('page.goto: net::ERR_CONNECTION_RESET at https://example.org/?session=private');
  assert.match(userFacingError(error), /连接中断/);
  assert.doesNotMatch(userFacingError(error), /private|goto|https/);
  assert.match(userFacingError(new Error('net::ERR_CERT_DATE_INVALID')), /安全连接/);
  assert.match(userFacingError({ code: 'ENOSPC' }), /磁盘空间不足/);
  assert.equal(userFacingError(new Error('需要登录')), '需要登录');
});

async function setup(t, download, options = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'zlib-queue-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const queue = new DownloadQueue({ file: path.join(dir, 'queue.json'), directory: dir, provider: { download }, delayMs: 0, ...options });
  await queue.init(); t.after(() => queue.close()); return queue;
}
const book = (id = 1) => ({ title: `Book ${id}`, url: `https://example.com/book/${id}/hash` });

test('initial persistence failure pauses the pump and releases active controllers', async t => {
  let downloads = 0;
  const queue = await setup(t, async () => { downloads++; return { filename: 'unused', bytes: 1 }; });
  await mkdir(queue.file);
  queue.jobs.push({ id: 'blocked-save', book: book(), sources: [], status: 'queued', attempts: 0 });
  queue.paused = false; queue.kick();
  await until(() => !queue.busy && queue.paused);
  assert.equal(downloads, 0); assert.equal(queue.controllers.size, 0); assert.equal(queue.tasks.size, 0);
  assert.equal(queue.jobs[0].status, 'failed'); assert.ok(queue.lastError);
});

test('a failure saving one completed download keeps shutdown waiting for sibling cleanup', async t => {
  const first = Promise.withResolvers(), second = Promise.withResolvers();
  let entered = 0, stopped = false;
  const queue = await setup(t, async item => {
    entered++;
    await (item.url === book().url ? first.promise : second.promise);
    return { filename: item.title + '.epub', bytes: 1 };
  }, { concurrency: 2, onPersist(jobs) {
    if (jobs[0].status === 'completed') throw new Error('disk unavailable');
  } });
  try {
    await queue.add([book(), book(2)]);
    await until(() => entered === 2);
    first.resolve();
    await until(() => queue.paused && queue.lastError.includes('disk unavailable'));
    assert.equal(queue.busy, true);
    const shutdown = queue.close().then(() => { stopped = true; });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(stopped, false);
    second.resolve();
    await shutdown;
    assert.equal(queue.tasks.size, 0);
  } finally { first.resolve(); second.resolve(); }
});

test('shutdown interrupts the delay between queued downloads', { timeout: 7000 }, async t => {
  const queue = await setup(t, async () => ({ filename: 'book.epub', bytes: 1 }), { delayMs: 30000 });
  await queue.add([book(), book(2)]);
  await until(() => queue.busy && queue.tasks.size === 0 && queue.jobs[0].status === 'completed');
  await queue.close();
  assert.equal(queue.jobs[1].status, 'queued');
});

test('a disconnected legacy download directory preserves history and allows startup', async t => {
  const queue = await setup(t, async () => assert.fail('startup must not download'));
  const unavailable = path.join(queue.directory, 'unavailable-drive');
  await writeFile(unavailable, 'Simulate an inaccessible directory');
  const original = { id: 'legacy', book: book(), status: 'completed', filename: 'old.epub', downloadRoot: unavailable,
    sources: [{ id: 'old-list', title: 'Old list', state: 'active' }] };
  await writeFile(queue.file, JSON.stringify([original]));
  await queue.init();
  assert.deepEqual(queue.jobs, [original]);
});

test('malformed legacy paths cannot block startup or reuse an unavailable file', async t => {
  const queue = await setup(t, async () => assert.fail('a verified local file should be reused'));
  const local = { filename: 'book.epub', file: path.join(queue.directory, 'book.epub'), root: queue.directory, bytes: 1 };
  const malformed = [
    { id: 'bad-filename', book: book(), status: 'completed', downloadRoot: queue.directory, filename: 42, sources: [{ id: 'old-list', title: 'Old list' }] },
    { id: 'bad-folder', book: book(), status: 'completed', downloadRoot: queue.directory, filename: local.filename, folder: 42, linkedFile: true },
    { id: 'bad-root', book: book(), status: 'completed', downloadRoot: 42, filename: local.filename },
  ];
  await writeFile(queue.file, JSON.stringify(malformed));
  await queue.init();
  assert.equal(queue.filePath(queue.jobs[0]), null);
  assert.equal(queue.filePath({ filename: '..' }), null);
  assert.deepEqual(await queue.add([book()], { existingFiles: new Map([[book().url, local]]) }), { added: 0, skipped: 1, reused: 1 });
  assert.equal(queue.jobs.length, 4);
});

test('an enqueue interrupted during file discovery cannot mutate a closed queue', async t => {
  const queue = await setup(t, async () => assert.fail('closed queue must not download'));
  const pending = Promise.withResolvers();
  queue.knownCompletedJobs = () => pending.promise;
  const enqueued = queue.add([book()], { includeJobs: true });
  await queue.close();
  pending.resolve(new Set());
  await assert.rejects(enqueued, /正在退出/u);
  assert.deepEqual(queue.jobs, []);
});

test('cancelling while the running status is being persisted skips the download', async t => {
  const saving = Promise.withResolvers(), saved = Promise.withResolvers();
  let downloads = 0;
  const queue = await setup(t, async () => {
    downloads++;
    return { filename: 'unexpected.epub', bytes: 1 };
  }, {
    async onPersist(jobs) {
      if (jobs.some(job => job.status === 'running')) { saving.resolve(); await saved.promise; }
    },
  });
  try {
    await queue.add([book()]);
    await saving.promise;
    const cancelled = queue.action('cancel', queue.jobs[0].id);
    saved.resolve();
    await cancelled;
    await waitForIdle(queue);
    assert.equal(downloads, 0);
    assert.equal(queue.jobs[0].status, 'cancelled');
  } finally { saved.resolve(); }
});

test('adding a book during batch deletion waits for cleanup and creates a surviving record', async t => {
  const started = Promise.withResolvers(), cleanup = Promise.withResolvers();
  let attempts = 0;
  const queue = await setup(t, async () => {
    if (++attempts === 1) {
      started.resolve();
      await cleanup.promise;
      throw new Error('旧任务已取消');
    }
    return { filename: 'book.epub', bytes: 1 };
  }, { concurrency: 2 });
  try {
    await queue.add([book()], { source: { id: 'old-list', title: '相同的书单目录' } });
    await started.promise;
    const oldId = queue.jobs[0].id;
    await assert.rejects(queue.action('batch-delete', 'old-list'), /未完成/);
    const removing = queue.action('batch-cancel-delete', null, ['old-list']);
    const adding = queue.add([book()], { source: { id: 'new-list', title: '相同的书单目录' }, includeJobs: true });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(attempts, 1);
    cleanup.resolve();
    await removing;
    const result = await adding;
    await waitForIdle(queue);
    assert.equal(result.added, 1);
    assert.notEqual(result.jobIds[0], oldId);
    assert.deepEqual(queue.jobs.map(job => [job.id, job.status]), [[result.jobIds[0], 'completed']]);
  } finally { cleanup.resolve(); }
});

test('a completed history entry with a missing file does not block a new download', async t => {
  let downloads = 0;
  const queue = await setup(t, async () => {
    downloads++;
    return { filename: 'book.epub', bytes: 1 };
  });
  const original = { id: 'missing', book: book(), status: 'completed', filename: 'missing.epub', downloadRoot: queue.directory, sources: [] };
  queue.jobs.push(original);
  const result = await queue.add([book()], { existingFiles: new Map(), includeJobs: true });
  assert.equal(result.added, 1);
  assert.notEqual(result.jobIds[0], original.id);
  await waitForIdle(queue);
  assert.equal(downloads, 1);
  assert.equal(queue.jobs[0].status, 'completed');
});

test('downloads serially, skips duplicates and persists completion', async t => {
  let active = 0, peak = 0;
  const queue = await setup(t, async () => { active++; peak = Math.max(peak, active); await new Promise(r => setTimeout(r, 15)); active--; return { filename: 'book.epub', bytes: 10 }; });
  const result = await queue.add([book(), book(), book(2)]);
  assert.deepEqual(result, { added: 2, skipped: 1 });
  await waitForIdle(queue);
  assert.equal(peak, 1); assert.ok(queue.jobs.every(j => j.status === 'completed'));
  assert.equal(JSON.parse(await readFile(queue.file, 'utf8')).length, 2);
  assert.equal((await queue.add([book()])).skipped, 1);
});
test('runs up to the configured number of downloads concurrently', async t => {
  let active = 0, peak = 0, release;
  const gate = new Promise(resolve => { release = resolve; });
  const queue = await setup(t, async b => {
    active++; peak = Math.max(peak, active);
    await gate; active--;
    return { filename: `${b.title}.epub`, bytes: 1 };
  }, { concurrency: 3 });
  try {
    await queue.add([book(), book(2), book(3), book(4)]);
    await until(() => peak === 3);
    assert.equal(queue.snapshot().concurrency, 3);
    assert.equal(queue.jobs.filter(job => job.status === 'running').length, 3);
  } finally {
    release();
  }
  await waitForIdle(queue);
  assert.equal(peak, 3); assert.ok(queue.jobs.every(job => job.status === 'completed'));
});

test('a pause made during an add remains in effect after its save finishes', async t => {
  const firstSave = Promise.withResolvers();
  const releaseSave = Promise.withResolvers();
  let downloads = 0;
  const queue = await setup(t, async () => { downloads++; return { filename: 'unused', bytes: 1 }; }, {
    onPersist: async () => { firstSave.resolve(); await releaseSave.promise; },
  });
  const added = queue.add([book()]);
  await firstSave.promise;
  const paused = queue.action('pause');
  releaseSave.resolve();
  await Promise.all([added, paused]);
  await waitForIdle(queue);
  assert.equal(downloads, 0);
  assert.equal(queue.paused, true);
  assert.equal(queue.jobs[0].status, 'queued');
});

test('a partial match submission names only the books still being cancelled', async t => {
  const started = Promise.withResolvers(), cleanup = Promise.withResolvers();
  const queue = await setup(t, async () => {
    started.resolve();
    await cleanup.promise;
    throw new Error('cancelled transfer');
  });
  try {
    await queue.add([book()]);
    await started.promise;
    await queue.action('cancel', queue.jobs[0].id);
    await queue.action('pause');
    const result = await queue.add([book(), book(2)], { includeFailures: true });
    assert.deepEqual(result, { added: 1, skipped: 1, failedUrls: [book().url] });
    assert.deepEqual(queue.jobs.map(job => job.status), ['cancelled', 'queued']);
  } finally {
    cleanup.resolve();
    await waitForIdle(queue);
  }
});

test('resuming does not start the same job while its cancelled transfer is cleaning up', async t => {
  const cleanup = [Promise.withResolvers(), Promise.withResolvers()];
  const attempts = new Map();
  const queue = await setup(t, async b => {
    const attempt = (attempts.get(b.url) || 0) + 1;
    attempts.set(b.url, attempt);
    if (attempt === 1 && b.url === book().url) {
      await cleanup[0].promise;
      throw new Error('first transfer cancelled');
    }
    if (attempt === 1 && b.url === book(2).url) await cleanup[1].promise;
    return { filename: b.title + '.epub', bytes: 1 };
  }, { concurrency: 2 });
  try {
    await queue.add([book(), book(2), book(3)]);
    await until(() => attempts.size === 2);
    await queue.action('pause');
    await queue.action('resume');
    cleanup[1].resolve();
    await until(() => attempts.has(book(3).url));
    assert.equal(attempts.get(book().url), 1);
  } finally {
    for (const gate of cleanup) gate.resolve();
    await waitForIdle(queue);
  }
  assert.equal(attempts.get(book().url), 2);
  assert.ok(queue.jobs.every(job => job.status === 'completed'));
});
test('a failed book does not interrupt later downloads and can be retried separately', async t => {
  let fail = true;
  const queue = await setup(t, async () => { if (fail) { fail = false; throw new Error('额度不足'); } return { filename: 'x', bytes: 10 }; });
  await queue.add([book(), book(2)]); await waitForIdle(queue);
  assert.equal(queue.paused, false); assert.deepEqual(queue.jobs.map(j => j.status), ['failed', 'completed']);
  await queue.action('retry', queue.jobs[0].id); await waitForIdle(queue);
  assert.deepEqual(queue.jobs.map(j => j.status), ['completed', 'completed']);
  assert.equal(queue.jobs[0].attempts, 2);
});

test('adding and retrying while manually paused never restarts unrelated downloads', async t => {
  const calls = [];
  const queue = await setup(t, async b => {
    calls.push(b.url);
    if (calls.length === 1) throw new Error('fixture failure');
    return { filename: b.title + '.epub', bytes: 1 };
  });
  await queue.add([book()]);
  await waitForIdle(queue);
  await queue.action('pause');
  await queue.add([book(2)]);
  assert.equal(queue.paused, true);
  await queue.action('retry', queue.jobs[0].id);
  assert.equal(queue.paused, true);
  assert.deepEqual(calls, [book().url]);
  assert.ok(queue.jobs.every(job => job.status === 'queued'));
  await queue.action('resume');
  await waitForIdle(queue);
  assert.deepEqual(calls, [book().url, book().url, book(2).url]);
});

test('removing the last active list cancels a shared job whose other list was cancelled', async t => {
  const queue = await setup(t, async () => assert.fail('cancelled book should not start'));
  await queue.action('pause');
  for (const id of ['first', 'second']) {
    await queue.add([book()], { source: { id, title: 'Same' }, preservePause: true });
  }
  await queue.action('batch-cancel', 'first');
  assert.equal(queue.jobs[0].status, 'queued');
  await assert.rejects(queue.action('batch-delete-selected', null, ['second']), /未完成/);
  assert.equal(queue.jobs[0].sources.length, 2);
  await queue.action('batch-cancel-delete', null, ['second']);
  assert.equal(queue.jobs[0].status, 'cancelled');
  await assert.rejects(queue.action('retry', queue.jobs[0].id), /书单/);
  assert.equal(queue.snapshot().summary.queued, 0);
});

test('transient download gateway failures retry automatically with a fresh attempt', async t => {
  let calls = 0;
  const queue = await setup(t, async () => {
    calls++;
    if (calls < 3) throw new Error('下载服务器返回 HTTP 504（网关超时）。请稍后重试，或选择其他版本。其他书籍会继续下载。');
    return { filename: 'recovered.epub', bytes: 42 };
  }, { retryDelays: [0, 0, 0] });
  await queue.add([book()]);
  await waitForIdle(queue);
  assert.equal(calls, 3);
  assert.equal(queue.jobs[0].status, 'completed');
  assert.equal(queue.jobs[0].attempts, 3);
  assert.equal(queue.jobs[0].filename, 'recovered.epub');
});

test('Chrome response-code failures are classified as retryable when no HTTP status is exposed', () => {
  assert.equal(isRetryableDownloadError(new Error('Chrome 网络请求失败（net::ERR_HTTP_RESPONSE_CODE_FAILURE）')), true);
  assert.equal(isRetryableDownloadError(Object.assign(new Error('下载启动超时'), { code: 'DOWNLOAD_START_TIMEOUT' })), true);
  assert.equal(isRetryableDownloadError(new Error('下载服务器返回 HTTP 410。请重新获取链接或选择其他版本。')), true);
  assert.equal(isRetryableDownloadError(new Error('下载服务器返回 HTTP 429')), false);
  assert.equal(isRetryableDownloadError(new Error('下载服务器返回 HTTP 522（请求失败）')), true);
  assert.equal(isRetryableDownloadError(downloadHttpError(522)), true);
  assert.equal(isRetryableDownloadError(downloadHttpError(403)), false);
});

test('HTTP 522 retries with origin-specific backoff and can recover', async t => {
  let calls = 0;
  const queue = await setup(t, async () => {
    if (++calls < 3) throw downloadHttpError(522);
    return { filename: 'recovered.epub', bytes: 42 };
  }, { originRetryDelays: [0, 0, 0] });
  await queue.add([book()]); await waitForIdle(queue);
  assert.equal(calls, 3); assert.equal(queue.jobs[0].status, 'completed');
  assert.deepEqual(queue.retryDelays, [5000, 15000, 30000]);
});

test('permanent HTTP 522 exhausts bounded retries without blocking the next book', async t => {
  let failures = 0;
  const queue = await setup(t, async b => {
    if (b.url === book().url) { failures++; throw downloadHttpError(522); }
    return { filename: 'next.epub', bytes: 42 };
  }, { originRetryDelays: [0, 0, 0] });
  await queue.add([book(), book(2)]); await waitForIdle(queue);
  assert.equal(failures, 4);
  assert.deepEqual(queue.jobs.map(job => job.status), ['failed', 'completed']);
  assert.match(queue.jobs[0].message, /522（网站源站连接超时）/);
});

test('pause interrupts HTTP 522 backoff and resume starts a fresh attempt', async t => {
  let calls = 0;
  const queue = await setup(t, async () => {
    if (++calls === 1) throw downloadHttpError(522);
    return { filename: 'recovered.epub', bytes: 42 };
  });
  assert.deepEqual(queue.originRetryDelays, [30000, 60000, 120000]);
  await queue.add([book()]); await until(() => queue.jobs[0]?.message.includes('30 秒后自动重试'));
  await queue.action('pause'); await waitForIdle(queue);
  assert.equal(calls, 1); assert.equal(queue.jobs[0].status, 'queued');
  await queue.action('resume'); await waitForIdle(queue);
  assert.equal(calls, 2); assert.equal(queue.jobs[0].status, 'completed');
});

test('clear-selected removes only selected finished records', async t => {
  const queue = await setup(t, async b => ({ filename: `${b.title}.epub`, bytes: 1 }));
  await queue.add([book(), book(2), book(3)]); await waitForIdle(queue);
  const [first, second, third] = queue.jobs;
  await queue.action('clear-selected', null, [first.id, third.id]);
  assert.deepEqual(queue.jobs.map(job => job.id), [second.id]);
  await assert.rejects(() => queue.action('clear-selected', null, []), /请选择/);
});

test('booklist batch counts include skipped completed files and live byte progress', async t => {
  let events = 0, sawProgress = false;
  const queue = await setup(t, async (b, dir, signal, update) => {
    update({ message: '传输中', receivedBytes: 25, totalBytes: 100, percent: 25 });
    await new Promise(resolve => setTimeout(resolve, 10));
    return { filename: 'book.pdf', bytes: 100 };
  });
  queue.onChange = () => { events++; if (queue.jobs.some(j => j.progress?.percent === 25)) sawProgress = true; };
  const source = { id: 'list1', title: '书单' };
  await queue.add([book()], { source }); await waitForIdle(queue);
  const result = await queue.add([book(), book(2)], { source });
  await waitForIdle(queue);
  assert.deepEqual(result, { added: 1, skipped: 1 });
  assert.equal(queue.snapshot().batches[0].total, 2);
  assert.equal(queue.snapshot().batches[0].completed, 2);
  assert.equal(queue.snapshot().batches[0].percent, 100);
  assert.ok(events > 3 && sawProgress);
});

test('booklist batches pause and resume independently', async t => {
  const attempts = new Map();
  const queue = await setup(t, async (b, dir, signal) => {
    const attempt = (attempts.get(b.url) || 0) + 1; attempts.set(b.url, attempt);
    if (b.title.startsWith('Paused') && attempt === 1) return new Promise((resolve, reject) => {
      if (signal.aborted) reject(new Error('abort'));
      else signal.addEventListener('abort', () => reject(new Error('abort')), { once: true });
    });
    return { filename: `${b.title}.epub`, bytes: 1 };
  }, { concurrency: 2 });
  const pausedBooks = [
    { ...book(11), title: 'Paused 1' },
    { ...book(12), title: 'Paused 2' },
  ];
  await queue.add(pausedBooks, { source: { id: 'paused-list', title: '暂停书单' } });
  await until(() => attempts.size === 2);
  await queue.action('batch-pause', 'paused-list');
  await waitForIdle(queue);
  assert.equal(queue.paused, false, 'pausing one booklist must not pause the global queue');
  assert.ok(queue.jobs.every(job => job.status === 'queued'));
  assert.equal(queue.snapshot().batches[0].state, 'paused');

  await queue.add([{ ...book(13), title: 'Other list' }], { source: { id: 'other-list', title: '其他书单' } });
  await until(() => queue.jobs.some(job => job.book.title === 'Other list' && job.status === 'completed'));
  assert.ok(queue.jobs.filter(job => job.book.title.startsWith('Paused')).every(job => job.status === 'queued'));

  await queue.action('batch-resume', 'paused-list');
  await waitForIdle(queue);
  assert.ok(queue.jobs.every(job => job.status === 'completed'));
  assert.equal(queue.snapshot().batches.find(batch => batch.id === 'paused-list').state, 'active');
});

test('booklist batches can be cancelled and selected records can be deleted', async t => {
  const queue = await setup(t, async (b, directory) => {
    const filename = `${b.title}.epub`;
    await mkdir(directory, { recursive: true });
    await writeFile(path.join(directory, filename), 'downloaded');
    return { filename, bytes: 10 };
  });
  await queue.add([book(21)], { source: { id: 'keep-list', title: '保留书单' } });
  await queue.add([book(22)], { source: { id: 'remove-list', title: '删除书单' } });
  await waitForIdle(queue);
  await queue.action('batch-cancel', 'keep-list');
  assert.equal(queue.snapshot().batches.find(batch => batch.id === 'keep-list').state, 'cancelled');
  await queue.action('batch-delete-selected', null, ['remove-list']);
  assert.deepEqual(queue.snapshot().batches.map(batch => batch.id), ['keep-list']);
  assert.equal(queue.jobs.length, 1);
  assert.equal(queue.jobs[0].book.title, 'Book 21');
  await access(path.join(queue.directory, '删除书单', 'Book 22.epub'));
});

test('booklists use sanitized independent folders and dedupe within each folder', async t => {
  const directories = [];
  const queue = await setup(t, async (b, directory) => { directories.push(directory); return { filename: `${b.title}.epub`, bytes: 1 }; });
  const first = { id: 'list-a', title: '财经/周刊' };
  await queue.add([book()], { source: first }); await waitForIdle(queue);
  assert.equal(queue.jobs[0].folder, '财经_周刊');
  assert.equal(directories[0], path.join(queue.directory, '财经_周刊'));

  const repeated = await queue.add([book()], { source: { id: 'list-a-new', title: '财经/周刊' } });
  assert.deepEqual(repeated, { added: 0, skipped: 1 });
  assert.equal(queue.jobs.length, 1);

  await queue.add([book()], { source: { id: 'list-b', title: '另一个书单' } }); await waitForIdle(queue);
  await queue.add([book()]); await waitForIdle(queue);
  assert.equal(queue.jobs.length, 3);
  assert.deepEqual(directories.slice(1), [path.join(queue.directory, '另一个书单'), queue.directory]);
});

test('changing the configured root affects new jobs while old jobs keep their path', async t => {
  const directories = [];
  const queue = await setup(t, async (b, directory) => { directories.push(directory); return { filename: `${b.title}.epub`, bytes: 1 }; });
  const originalRoot = queue.directory;
  await queue.add([book()]); await waitForIdle(queue);
  const originalJob = queue.jobs[0];

  const newRoot = path.join(originalRoot, 'custom-library');
  queue.setDirectory(newRoot);
  await queue.add([book(2)]); await waitForIdle(queue);

  assert.deepEqual(directories, [originalRoot, newRoot]);
  assert.equal(originalJob.downloadRoot, originalRoot);
  assert.equal(queue.jobs[1].downloadRoot, newRoot);
  assert.equal(queue.filePath(originalJob), path.join(originalRoot, originalJob.filename));
  assert.equal(queue.filePath(queue.jobs[1]), path.join(newRoot, queue.jobs[1].filename));
});

test('re-adding a failed booklist retries its existing entry without inflating the batch total', async t => {
  let fail = true;
  const queue = await setup(t, async () => { if (fail) throw new Error('test failure'); return { filename: 'book.pdf', bytes: 1 }; });
  const options = { source: { id: 'same-list', title: 'Same list' } };
  await queue.add([book()], options); await waitForIdle(queue);
  fail = false;
  await queue.add([book()], options); await waitForIdle(queue);
  assert.equal(queue.jobs.length, 1); assert.equal(queue.jobs[0].attempts, 2);
  assert.equal(queue.snapshot().batches[0].total, 1); assert.equal(queue.snapshot().batches[0].completed, 1);
});
test('cancelling an active download aborts it without marking it failed', async t => {
  const queue = await setup(t, async (b, dir, signal) => new Promise((resolve, reject) => {
    if (signal.aborted) reject(new Error('abort'));
    else signal.addEventListener('abort', () => reject(new Error('abort')), { once: true });
  }));
  await queue.add([book()]); await until(() => queue.jobs[0].status === 'running');
  await queue.action('cancel', queue.jobs[0].id); await waitForIdle(queue);
  assert.equal(queue.jobs[0].status, 'cancelled');
});

test('cancelling during a completed-file lookup preserves the reused file', async t => {
  const lookup = Promise.withResolvers();
  const finishLookup = Promise.withResolvers();
  const filename = 'existing.epub';
  const queue = await setup(t, async () => {
    lookup.resolve();
    await finishLookup.promise;
    return { filename, bytes: 12, reused: true };
  });
  const file = path.join(queue.directory, filename);
  await writeFile(file, 'already here');
  await queue.add([book()]);
  await lookup.promise;
  try {
    await queue.action('cancel', queue.jobs[0].id);
  } finally {
    finishLookup.resolve();
    await waitForIdle(queue);
  }
  assert.equal(queue.jobs[0].status, 'cancelled');
  assert.equal(await readFile(file, 'utf8'), 'already here');
});
test('cancelling one concurrent download does not abort its neighbour', async t => {
  const queue = await setup(t, async (b, dir, signal) => {
    if (b.title === 'Book 1') return new Promise((resolve, reject) => {
      if (signal.aborted) reject(new Error('abort'));
      else signal.addEventListener('abort', () => reject(new Error('abort')), { once: true });
    });
    await new Promise(resolve => setTimeout(resolve, 30));
    return { filename: `${b.title}.epub`, bytes: 1 };
  }, { concurrency: 2 });
  await queue.add([book(), book(2)]); await until(() => queue.jobs.every(job => job.status === 'running'));
  await queue.action('cancel', queue.jobs[0].id); await waitForIdle(queue);
  assert.deepEqual(queue.jobs.map(job => job.status), ['cancelled', 'completed']);
});
test('pause aborts active concurrent downloads and resume continues them', async t => {
  const attempts = new Map();
  const queue = await setup(t, async (b, dir, signal) => {
    const attempt = (attempts.get(b.url) || 0) + 1; attempts.set(b.url, attempt);
    if (attempt > 1 || b.title === 'Book 3') return { filename: `${b.title}.epub`, bytes: 1 };
    return new Promise((resolve, reject) => {
      if (signal.aborted) reject(new Error('abort'));
      else signal.addEventListener('abort', () => reject(new Error('abort')), { once: true });
    });
  }, { concurrency: 2 });
  await queue.add([book(), book(2), book(3)]);
  await until(() => attempts.size === 2);
  await queue.action('pause'); await waitForIdle(queue);
  assert.equal(queue.paused, true);
  assert.deepEqual(queue.jobs.map(job => job.status), ['queued', 'queued', 'queued']);
  assert.ok(queue.jobs.every(job => job.message === '已暂停，等待继续' || job.message === '等待下载'));
  await queue.action('resume'); await waitForIdle(queue);
  assert.deepEqual(queue.jobs.map(job => job.status), ['completed', 'completed', 'completed']);
});
test('manual pause survives restart, additions and retries until explicitly resumed', async t => {
  const first = await setup(t, async () => { throw new Error('failed'); });
  await first.add([book()]);
  await waitForIdle(first);
  await first.action('pause');
  await first.add([book(2)]);
  await first.close();
  const calls = [];
  const reopened = await setup(t, async item => {
    calls.push(item.title);
    return { filename: item.title + '.epub', bytes: 1 };
  }, { file: first.file, directory: first.directory });
  assert.equal(reopened.snapshot().manualPause, true);
  await reopened.add([book(3)]);
  await reopened.action('retry', reopened.jobs[0].id);
  await waitForIdle(reopened);
  assert.deepEqual(calls, []);
  assert.equal(reopened.paused, true);
  await reopened.action('resume');
  await waitForIdle(reopened);
  assert.equal(calls.length, 3);
  assert.equal(JSON.parse(await readFile(first.file + '.state.json')).manualPause, false);
});

test('restart recovers running jobs but waits for explicit resume', async t => {
  const queue = await setup(t, async () => ({ filename: 'x', bytes: 1 }));
  await writeFile(queue.file, JSON.stringify([{ id: 'test', book: book(), status: 'running', attempts: 1 }]));
  await queue.init();
  assert.equal(queue.jobs[0].status, 'queued'); assert.equal(queue.paused, true); assert.equal(queue.busy, false);
});

test('startup migrates completed legacy booklist files into their named folder', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'zlib-queue-migrate-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const queueFile = path.join(dir, 'queue.json');
  const filename = 'Legacy Book.epub', variantFilename = 'Legacy Book (2).epub';
  const payload = Buffer.alloc(1024); payload.set([0x50, 0x4b, 0x03, 0x04]);
  const variantPayload = Buffer.from(payload); variantPayload[100] = 1;
  const legacyBook = { title: 'Legacy Book', format: 'EPUB', size: '1 KB', url: 'https://example.com/book/legacy/hash' };
  await writeFile(path.join(dir, filename), payload);
  await writeFile(path.join(dir, variantFilename), variantPayload);
  await writeFile(queueFile, JSON.stringify([
    { id: 'legacy', book: legacyBook, status: 'completed', filename, bytes: payload.length, sources: [{ id: 'old-list', title: '旧/书单' }] },
    { id: 'variant', book: { ...legacyBook, url: 'https://example.com/book/variant/hash' }, status: 'completed', filename: variantFilename, bytes: variantPayload.length, sources: [{ id: 'old-list', title: '旧/书单' }] },
  ]));
  const queue = new DownloadQueue({ file: queueFile, directory: dir, provider: { download: async () => {} }, delayMs: 0 });
  await queue.init(); t.after(() => queue.close());
  assert.equal(queue.jobs[0].folder, '旧_书单');
  assert.equal(queue.filePath(queue.jobs[0]), path.join(dir, '旧_书单', filename));
  assert.equal(queue.filePath(queue.jobs[1]), path.join(dir, '旧_书单', variantFilename));
  await access(path.join(dir, '旧_书单', filename));
  await access(path.join(dir, '旧_书单', variantFilename));
  await assert.rejects(access(path.join(dir, filename)));
  await assert.rejects(access(path.join(dir, variantFilename)));
  assert.equal(JSON.parse(await readFile(queueFile, 'utf8'))[0].folder, '旧_书单');
});

test('graceful shutdown preserves an interrupted download for resume', async t => {
  const queue = await setup(t, async (b, dir, signal) => new Promise((resolve, reject) => {
    if (signal.aborted) reject(new Error('abort'));
    else signal.addEventListener('abort', () => reject(new Error('abort')), { once: true });
  }));
  await queue.add([book()]); await until(() => queue.jobs[0].status === 'running');
  await queue.close();
  assert.equal(queue.jobs[0].status, 'queued');
  assert.equal(JSON.parse(await readFile(queue.file, 'utf8'))[0].status, 'queued');
});

test('late cancellation cannot remove a file replaced by the user while the browser was closing', async t => {
  const published = Promise.withResolvers(), release = Promise.withResolvers();
  const filename = 'late.pdf';
  const queue = await setup(t, async (_book, dir) => {
    await writeFile(path.join(dir, filename), 'download');
    published.resolve();
    await release.promise;
    return { filename, bytes: 8 };
  });
  await queue.add([book()]);
  await published.promise;
  const file = path.join(queue.directory, filename);
  try {
    await writeFile(file, 'external');
    await queue.action('cancel', queue.jobs[0].id);
  } finally { release.resolve(); await waitForIdle(queue); }
  assert.equal(await readFile(file, 'utf8'), 'external');
});
