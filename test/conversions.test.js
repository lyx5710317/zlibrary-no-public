import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { createConversions } from '../src/conversions.js';

async function fixture(t, convert) {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'zlib-conversion-'));
  const libraryId = randomUUID();
  const original = Buffer.from('第一章\n\n转换前保留的正文。');
  const source = { title: '测试书籍', format: 'EPUB', author: '示例作者', file: path.join(dataDir, '只读来源.epub'), bytes: original.length, mtime: 1, ctime: 1 };
  await writeFile(source.file, original);
  const published = new Map();
  const library = {
    conversionSource: async id => id === libraryId ? { ...source } : null,
    derivedIdForJob: async jobId => published.get(jobId)?.id,
    async addDerived({ sourceId, jobId, file, format }) {
      assert.equal(sourceId, libraryId);
      assert.equal(format, 'TXT');
      assert.equal(await readFile(file, 'utf8'), '转换结果');
      assert.notEqual(file, source.file);
      const id = randomUUID();
      published.set(jobId, { id, file });
      return id;
    },
  };
  const options = { dataDir, library, locate: async () => '/calibre', convert };
  const services = [];
  const open = overrides => {
    const service = createConversions({ ...options, ...overrides });
    services.push(service);
    return service;
  };
  t.after(async () => {
    for (const service of services) await service.close();
    await rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  return { open, dataDir, libraryId, source, original, published };
}

async function waitFor(service, id, status) {
  const until = Date.now() + 3000;
  let job;
  do {
    job = (await service.snapshot()).jobs.find(item => item.id === id);
    if (job?.status === status) return job;
    await setTimeout(15);
  } while (Date.now() < until);
  assert.fail(`Expected ${status}, got ${job?.status}: ${job?.error || ''}`);
}

test('conversion requests are idempotent and finished jobs reference the derived book after restart', async t => {
  let invoked = 0;
  let libraryUpdates = 0;
  const { open, dataDir, libraryId, source, original, published } = await fixture(t, async ({ input, output }) => {
    invoked++;
    assert.equal(input, source.file);
    await writeFile(output, '转换结果');
  });
  const service = open({ onLibraryChange: () => libraryUpdates++ });
  const request = { libraryId, format: 'TXT', requestId: randomUUID() };
  const [{ job: first }, { job: second }] = await Promise.all([service.start(request), service.start(request)]);
  assert.equal(first.id, second.id);
  await assert.rejects(service.start({ ...request, format: 'EPUB' }), /已用于其他书籍或格式/);
  const completed = await waitFor(service, first.id, 'completed');
  assert.equal(completed.resultLibraryId, published.get(first.id).id);
  assert.equal(invoked, 1);
  assert.equal(libraryUpdates, 1);
  assert.deepEqual(await readFile(source.file), original);
  assert.ok(!JSON.stringify(await service.snapshot()).includes(dataDir));
  await service.close();
  assert.equal((await open().start(request)).job.resultLibraryId, completed.resultLibraryId);
});

test('cancelling a running job aborts conversion and removes its staged file before another job starts', async t => {
  const begun = Promise.withResolvers();
  const ended = Promise.withResolvers();
  let count = 0;
  const { open, libraryId, dataDir, published } = await fixture(t, async ({ output, signal }) => {
    count++;
    await writeFile(output, '转换结果');
    if (count === 1) {
      begun.resolve();
      await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
      ended.resolve();
      signal.throwIfAborted();
    }
  });
  const service = open();
  const { job: first } = await service.start({ libraryId, format: 'TXT', requestId: randomUUID() });
  await begun.promise;
  const { job: second } = await service.start({ libraryId, format: 'TXT', requestId: randomUUID() });
  assert.equal((await service.cancel({ id: first.id })).job.status, 'cancelled');
  await ended.promise;
  await waitFor(service, second.id, 'completed');
  assert.equal(published.has(first.id), false);
  assert.deepEqual(await readdir(path.join(dataDir, 'converted-books')), [second.id]);
});

test('restart reconciles indexed output and cleans interrupted staging files', async t => {
  const { open, dataDir, libraryId, published } = await fixture(t);
  const committed = randomUUID();
  const incomplete = randomUUID();
  const resultLibraryId = randomUUID();
  published.set(committed, { id: resultLibraryId });
  const stageDir = path.join(dataDir, 'converted-books', incomplete);
  await mkdir(stageDir, { recursive: true });
  await writeFile(path.join(stageDir, 'pending.txt'), '未完成的文件');
  const jobs = [committed, incomplete].map(id => ({
    id, requestId: randomUUID(), sourceLibraryId: libraryId, sourceTitle: '测试书籍',
    sourceFormat: 'EPUB', format: 'TXT', status: 'running', fingerprint: '0'.repeat(64), createdAt: '2026-11-24', updatedAt: '2026-11-24',
  }));
  const record = path.join(dataDir, 'conversions.json');
  await writeFile(record, JSON.stringify({ version: 1, jobs }));
  const snapshot = await open().snapshot();
  assert.equal(snapshot.jobs.find(job => job.id === committed).resultLibraryId, resultLibraryId);
  assert.equal(snapshot.jobs.find(job => job.id === incomplete).status, 'interrupted');
  assert.deepEqual(await readdir(path.join(dataDir, 'converted-books')), []);
  assert.deepEqual(JSON.parse(await readFile(record, 'utf8')).jobs.map(job => job.status), ['completed', 'interrupted']);
});

test('missing Calibre does not enqueue work and demo never launches conversion', async t => {
  const { open, libraryId } = await fixture(t);
  const request = { libraryId, format: 'TXT', requestId: randomUUID() };
  const service = open({ locate: async () => null });
  await assert.rejects(service.start(request), /未检测到 Calibre/);
  assert.deepEqual(await service.snapshot(), { available: false, jobs: [] });
  const demo = open({ demo: true, locate: async () => assert.fail('Demo must not locate Calibre') });
  await assert.rejects(demo.start(request), /演示书籍无法转换/);
  assert.deepEqual(await demo.snapshot(), { available: false, jobs: [] });
});
