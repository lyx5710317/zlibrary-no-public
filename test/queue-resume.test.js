import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { DownloadQueue } from '../src/queue.js';
import { downloadHttp, discardPartial, readPartial } from '../src/http-download.js';
import { until, waitForIdle } from './fixtures/queue.js';

const book = n => ({ title: 'Book ' + n, url: 'https://library.example/book/' + n + '/abc' });
const result = { filename: 'example.epub', bytes: 100 };
const progress = { receivedBytes: 20, totalBytes: 100, percent: 20 };
const stopped = signal => new Promise((_, reject) => {
  if (signal.aborted) reject(signal.reason);
  else signal.addEventListener('abort', () => reject(signal.reason), { once: true });
});

async function setup(t, provider, options = {}) {
  const directory = await mkdtemp(path.join(tmpdir(), 'zlib-queue-resume-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const queue = new DownloadQueue({ directory, file: path.join(directory, 'queue.json'), provider,
    delayMs: 0, retryDelays: [0], ...options });
  await queue.init();
  t.after(() => queue.close());
  return queue;
}

test('single pause checkpoints actual bytes and does not interrupt another book, including a restart', async t => {
  const calls = [], saved = new Map();
  const provider = {
    async download(item, dir, signal, report, key) {
      calls.push(key);
      if (item.title === 'Book 2' || saved.delete(key)) return result;
      report({ message: '正在传输文件…', transfer: 'internal', resumable: true, ...progress, bookToken: 'private' });
      try { await stopped(signal); }
      finally { saved.set(key, { ...progress, receivedBytes: 24, percent: 24 }); }
    },
    async readPartial(dir, key) { return saved.get(key); },
    async discardPartial(dir, key) { saved.delete(key); },
  };
  const first = await setup(t, provider, { concurrency: 2 });
  await first.add([book(1), book(2)]);
  const [one, two] = first.jobs;
  await until(() => one.progress?.receivedBytes === 20);
  assert.equal(one.progress.transfer, 'internal');
  assert.equal(one.progress.resumable, true);
  assert.equal(one.progress.bookToken, undefined);
  await first.action('job-pause', one.id);
  await waitForIdle(first);
  assert.equal(one.paused, true);
  assert.equal(one.status, 'queued');
  assert.equal(one.progress.receivedBytes, 24);
  assert.equal(two.status, 'completed');
  assert.equal(first.paused, false);
  await first.close();
  const restored = await setup(t, provider, { file: first.file, directory: first.directory });
  assert.equal(restored.jobs[0].progress.percent, 24);
  await restored.action('resume');
  await waitForIdle(restored);
  assert.equal(calls.length, 2);
  await restored.action('job-resume', one.id);
  await waitForIdle(restored);
  assert.deepEqual(calls.sort(), [one.id, two.id, one.id].sort());
  assert.equal(restored.jobs[0].status, 'completed');
  assert.ok(!restored.jobs[0].paused);
  assert.equal(saved.size, 0);
});

test('an individually resumed book takes a free slot while its neighbour continues', async t => {
  const calls = [];
  const queue = await setup(t, {
    async download(item, dir, signal) {
      calls.push(item.title);
      if (item.title === 'Book 1') await stopped(signal);
      return result;
    },
  }, { concurrency: 2 });
  await queue.action('pause');
  await queue.add([book(1), book(2)]);
  const [first, second] = queue.jobs;
  await queue.action('job-pause', second.id);
  await queue.action('resume');
  await until(() => calls.length === 1);
  await queue.action('job-resume', second.id);
  await until(() => second.status === 'completed');
  assert.deepEqual(calls, ['Book 1', 'Book 2']);
  assert.equal(first.status, 'running');
  await queue.action('cancel', first.id);
  await waitForIdle(queue);
});

test('individual holds and batch/global holds stay independent regardless of resume order', async t => {
  let transfers = 0;
  const queue = await setup(t, { async download() { transfers++; return result; } });
  await queue.action('pause');
  await queue.add([book(1)], { source: { title: 'Reading', id: 'reading' } });
  const job = queue.jobs[0];
  await queue.action('job-pause', job.id);
  await queue.action('batch-pause', 'reading');
  await queue.action('job-resume', job.id);
  await queue.action('resume');
  await waitForIdle(queue);
  assert.equal(transfers, 0);
  await queue.action('job-pause', job.id);
  await queue.action('batch-resume', 'reading');
  await waitForIdle(queue);
  assert.equal(transfers, 0);
  await queue.action('pause');
  await queue.action('job-resume', job.id);
  await waitForIdle(queue);
  assert.equal(transfers, 0);
  await queue.action('resume');
  await waitForIdle(queue);
  assert.equal(transfers, 1);
  await assert.rejects(queue.action('job-pause', job.id), /当前任务状态/);
});

test('a failed partial remains available for retry or is discarded when its queue record is cleared', async t => {
  const leftovers = new Map(), discarded = [];
  const queue = await setup(t, {
    async download(item, dir, signal, report, key) {
      if (leftovers.delete(key)) return result;
      leftovers.set(key, { ...progress });
      throw new Error('offline');
    },
    async readPartial(dir, key) { return leftovers.get(key); },
    async discardPartial(dir, key) { discarded.push([dir, key]); leftovers.delete(key); },
  });
  await queue.add([book(1), book(2)]);
  await waitForIdle(queue);
  const [first, second] = queue.jobs;
  assert.equal(first.status, 'failed');
  assert.equal(first.progress.percent, 20);
  await queue.action('clear-selected', null, [second.id]);
  assert.deepEqual(discarded, [[queue.directory, second.id]]);
  assert.ok(leftovers.has(first.id));
  await queue.action('retry', first.id);
  await waitForIdle(queue);
  assert.equal(first.status, 'completed');
  assert.equal(leftovers.size, 0);
});

test('midstream HTTP interruption retries using the same stable job identity', async t => {
  const attempts = [];
  const queue = await setup(t, {
    async download(item, dir, signal, report, key) {
      attempts.push(key);
      if (attempts.length === 1) throw Object.assign(Error('interrupted'), { code: 'DOWNLOAD_INTERRUPTED' });
      return result;
    },
    async readPartial() { return progress; },
  });
  await queue.add([book(1)]);
  await waitForIdle(queue);
  assert.deepEqual(attempts, [queue.jobs[0].id, queue.jobs[0].id]);
  assert.equal(queue.jobs[0].status, 'completed');
});

test('cancel waits for transfer settlement before deleting its own checkpoint even after a pause', async t => {
  const finished = Promise.withResolvers();
  let entered = false;
  const discarded = [];
  const queue = await setup(t, {
    async download(item, dir, signal) {
      entered = true;
      try { await stopped(signal); } finally { await finished.promise; }
    },
    async readPartial() { return progress; },
    async discardPartial(dir, key) { discarded.push([dir, key]); },
  });
  try {
    await queue.add([book(1)], { source: { id: 'a', title: 'Reading' } });
    await until(() => entered);
    const [job] = queue.jobs;
    await queue.action('job-pause', job.id);
    await queue.action('cancel', job.id);
    assert.deepEqual(discarded, []);
    finished.resolve();
    await waitForIdle(queue);
    assert.deepEqual(discarded, [[queue.directoryFor(job), job.id]]);
    assert.equal(job.status, 'cancelled');
    assert.ok(!job.paused);
    assert.equal(job.progress, null);
  } finally { finished.resolve(); }
});

test('an interrupted download recovers real bytes after a crash, without speed or automatic restart', async t => {
  const queue = await setup(t, {
    async download() { assert.fail('recovered job must stay paused'); },
    async readPartial() { return progress; },
  });
  await writeFile(queue.file, JSON.stringify([{ id: 'retry', book: book(1), attempts: 1,
    status: 'running', progress: { receivedBytes: 98, percent: 98, speed: 390 } }]));
  await queue.init();
  assert.equal(queue.jobs[0].status, 'queued');
  assert.equal(queue.jobs[0].progress.receivedBytes, progress.receivedBytes);
  assert.equal(queue.jobs[0].progress.speed, undefined);
  assert.equal(queue.paused, true);
  assert.ok(!queue.busy);
});

test('shutdown stores a real HTTP checkpoint and explicit resume after restart requests only missing bytes', async t => {
  const prefix = Buffer.alloc(8192, 65), suffix = Buffer.alloc(8192, 66);
  const total = prefix.length + suffix.length, ranges = [];
  const provider = {
    readPartial, discardPartial,
    async download(item, dir, signal, onProgress, resumeKey) {
      const filename = 'sample.bin';
      const info = await downloadHttp({
        url: item.url, destination: path.join(dir, filename), resumeKey, signal, onProgress,
        async fetchImpl(url, { headers }) {
          ranges.push(headers.range);
          const common = { etag: '"edition-1"', 'content-type': 'application/octet-stream' };
          if (headers.range) return new Response(suffix, { status: 206, headers: {
            ...common, 'content-range': 'bytes ' + prefix.length + '-' + (total - 1) + '/' + total,
            'content-length': String(suffix.length),
          } });
          return new Response(new ReadableStream({ start(controller) { controller.enqueue(prefix); } }), {
            headers: { ...common, 'content-length': String(total) },
          });
        },
      });
      return { filename, bytes: info.size };
    },
  };
  const first = await setup(t, provider);
  await first.add([book(1)]);
  await until(() => first.jobs[0].progress?.receivedBytes === prefix.length);
  await first.close();
  const restored = await setup(t, provider, { file: first.file, directory: first.directory });
  const [job] = restored.jobs;
  assert.equal(job.progress.percent, 50);
  assert.equal(job.progress.saved, true);
  assert.equal(restored.paused, true);
  assert.deepEqual(ranges, [undefined]);
  await restored.action('resume');
  await waitForIdle(restored);
  assert.equal(job.status, 'completed');
  assert.deepEqual(ranges, [undefined, 'bytes=8192-']);
  assert.deepEqual(await readFile(restored.filePath(job)), Buffer.concat([prefix, suffix]));
  assert.equal(await readPartial(restored.directory, job.id), null);
});

test('stalled or unsupported transfers clear stale speed and never promise unavailable resume bytes', async t => {
  const queue = await setup(t, {
    async download(item, dir, signal, report) {
      report({ ...progress, transfer: 'browser', resumable: false, message: 'start' });
      await delay(400);
      report({ ...progress, transfer: 'browser', resumable: false, receivedBytes: 40, message: 'more' });
      await stopped(signal);
    },
    async readPartial() { return null; },
  });
  await queue.add([book(1)]);
  const [job] = queue.jobs;
  await until(() => job.progress?.speed > 0);
  assert.equal(job.progress.transfer, 'browser');
  await until(() => !job.progress?.speed);
  await queue.action('job-pause', job.id);
  await waitForIdle(queue);
  assert.equal(job.progress, null);
  assert.match(job.message, /重新下载/);
  assert.equal(JSON.parse(await readFile(queue.file, 'utf8'))[0].progress, null);
});

test('checkpoint access never traverses an invalid or linked batch directory', { skip: process.platform === 'win32' }, async t => {
  const paths = [];
  const queue = await setup(t, {
    async readPartial(dir) { paths.push(dir); },
    async discardPartial(dir) { paths.push(dir); },
  });
  await symlink(queue.directory, path.join(queue.directory, 'linked'));
  await writeFile(queue.file, JSON.stringify(['../outside', 'linked'].map((folder, i) =>
    ({ id: String(i), book: book(i), attempts: 1, status: 'running', folder }))));
  await queue.init();
  for (const job of queue.jobs) await queue.action('cancel', job.id);
  assert.deepEqual(paths, []);
});
