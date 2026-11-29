import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { createCalibreNoHandoff } from '../src/calibreno-handoff.js';
import { createMcpHandoffs } from '../src/mcp-handoffs.js';

async function fixture(t) {
  const temp = await realpath(tmpdir());
  const root = await mkdtemp(path.join(temp, 'zlib-mcp-handoffs-'));
  const inbox = path.join(root, '私人待整理');
  const filename = '繁體中文 Ａ Ｅ試驗.TXT';
  const source = path.join(root, filename);
  const bytes = Buffer.from('供隔离验收的正文。');
  const libraryId = randomUUID();
  const jobId = 'test-download-id';
  let unblock;
  const blocked = new Promise(resolve => { unblock = resolve; });
  await mkdir(inbox);
  await writeFile(source, bytes);
  const calibreNoHandoff = createCalibreNoHandoff({ dataDir: root, preferencesPath: path.join(root, 'preferences.json'), library: {
    async idForJob(id) { return id === jobId ? libraryId : null; },
    async conversionSource(id) {
      if (id !== libraryId) return null;
      await blocked;
      const info = await stat(source);
      return { file: source, filename, title: '隔离样书', format: 'TXT', bytes: info.size, mtime: info.mtimeMs, ctime: info.ctimeMs };
    },
  } });
  t.after(async () => {
    unblock();
    await calibreNoHandoff.close();
    const resolved = await realpath(root);
    assert.equal(path.dirname(resolved), temp);
    await rm(resolved, { recursive: true, force: true, maxRetries: 5 });
  });
  return { root, inbox, filename, source, bytes, jobId, libraryId, calibreNoHandoff, unblock,
    tools: createMcpHandoffs({ calibreNoHandoff }) };
}

async function waitAttempt(tools, attemptId) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const result = await tools.get({ attemptId });
    if (result.attempt.state !== 'sending') return result;
    await setTimeout(15);
  }
  assert.fail('CalibreNo send attempt did not finish');
}

test('Agent publishes asynchronously into the desktop-selected folder and trusts only a matching receipt', async t => {
  const { inbox, source, bytes, filename, jobId, libraryId, calibreNoHandoff, unblock, tools } = await fixture(t);
  assert.deepEqual(await tools.list({}), { available: true, configured: false, page: 1, pages: 1, total: 0, items: [] });
  await assert.rejects(tools.send({ jobId }), { code: 'HANDOFF_NOT_CONFIGURED' });
  assert.equal(await calibreNoHandoff.getDirectory(), null);
  await calibreNoHandoff.setDirectory(inbox);
  const { attempt } = await tools.send({ jobId });
  assert.equal(attempt.state, 'sending');
  assert.deepEqual(await tools.send({ jobId }), { attempt });
  assert.equal((await tools.get({ attemptId: attempt.id })).attempt.state, 'sending');
  assert.equal((await tools.list({ jobId })).total, 0);
  await assert.rejects(tools.send({ libraryId }), { code: 'HANDOFF_BUSY' });

  unblock();
  const published = await waitAttempt(tools, attempt.id);
  const handoffId = published.attempt.handoffId;
  assert.equal(published.attempt.state, 'published');
  assert.equal(published.item.state, 'waiting');
  assert.equal(published.item.filename, filename);
  assert.equal(published.item.libraryId, libraryId);
  assert.equal(published.item.jobId, jobId);
  assert.deepEqual(await readFile(path.join(inbox, handoffId, filename)), bytes);
  assert.deepEqual(await readFile(source), bytes);

  const receiptFile = path.join(inbox, handoffId, 'receipt.json');
  const targetLibraryId = randomUUID();
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const receipt = { version: 1, id: handoffId, sha256, status: 'added', libraryId: targetLibraryId, bookId: 52, raw: source };
  await writeFile(receiptFile, JSON.stringify({ ...receipt, bookId: undefined }));
  assert.equal((await tools.get({ handoffId })).item.state, 'waiting');
  await writeFile(receiptFile, JSON.stringify({ ...receipt, sha256: '0'.repeat(64) }));
  assert.equal((await tools.get({ handoffId })).item.state, 'waiting');
  await writeFile(receiptFile, JSON.stringify({ ...receipt, status: 'review' }));
  const review = (await tools.get({ attemptId: attempt.id })).item;
  assert.equal(review.state, 'review');
  assert.equal(review.targetLibraryId, undefined);
  assert.equal(review.targetBookId, undefined);

  await writeFile(receiptFile, JSON.stringify(receipt));
  const listed = await tools.list({ jobId });
  assert.equal(listed.configured, true);
  assert.deepEqual(listed.items, [{ ...review, state: 'added', targetLibraryId, targetBookId: 52 }]);
  const serialized = JSON.stringify({ listed, published, attempt });
  for (const value of [inbox, source, sha256]) assert.ok(!serialized.includes(value));

  const repeated = await tools.send({ libraryId });
  const resolved = await waitAttempt(tools, repeated.attempt.id);
  assert.equal(resolved.item.state, 'added');
  assert.equal(resolved.attempt.handoffId, handoffId);
  assert.equal((await tools.list({})).total, 1);
  const reopened = createMcpHandoffs({ calibreNoHandoff });
  await assert.rejects(reopened.get({ attemptId: attempt.id }), { code: 'HANDOFF_ATTEMPT_NOT_FOUND' });
  assert.deepEqual((await reopened.get({ handoffId })).item, listed.items[0]);
});

test('Agent reads paginated and older handoffs by durable ID and retains original job lookup', async t => {
  const { root, inbox, libraryId, filename, calibreNoHandoff, tools } = await fixture(t);
  await calibreNoHandoff.setDirectory(inbox);
  const records = Array.from({ length: 120 }, () => ({ id: randomUUID(), libraryId, format: 'TXT', title: '隔离历史',
    createdAt: new Date().toISOString(), filename, sourceName: filename, directory: inbox, bytes: 1, sha256: '0'.repeat(64) }));
  const oldest = records.at(-1);
  oldest.jobId = 'no-longer-in-queue';
  await writeFile(path.join(root, 'calibreno-handoffs.json'), JSON.stringify({ version: 1, items: records }));
  const page = await tools.list({ page: 6 });
  assert.deepEqual([page.page, page.pages, page.total, page.items.length], [6, 6, 120, 20]);
  const exact = (await tools.get({ handoffId: oldest.id })).item;
  assert.deepEqual(exact, page.items.at(-1));
  assert.equal(exact.state, 'failed');
  assert.equal(exact.retryable, true);
  assert.deepEqual((await tools.list({ jobId: oldest.jobId })).items, [exact]);
  await assert.rejects(tools.get({ handoffId: randomUUID() }), { code: 'HANDOFF_NOT_FOUND' });
});

test('Agent sees a failed attempt when the download has no usable book yet', async t => {
  const { inbox, calibreNoHandoff, tools } = await fixture(t);
  await calibreNoHandoff.setDirectory(inbox);
  const { attempt } = await tools.send({ jobId: 'unfinished-download' });
  const failed = await waitAttempt(tools, attempt.id);
  assert.equal(failed.attempt.state, 'failed');
  assert.equal(failed.attempt.errorCode, 'HANDOFF_SOURCE_UNAVAILABLE');
  assert.ok(failed.attempt.error);
  assert.equal(failed.item, undefined);
  assert.equal((await tools.list({})).total, 0);
});
