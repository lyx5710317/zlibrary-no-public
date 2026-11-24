import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { BooklistCompletions } from '../src/booklist-completions.js';

const title = '科学探索';
const batchJob = (status, fields = {}) => ({ status, sources: [{ id: 'science', title }], ...fields });

async function fixture(t, options) {
  const directory = await mkdtemp(path.join(tmpdir(), 'zlib-booklist-completions-'));
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const file = path.join(directory, 'completions.json');
  return new BooklistCompletions(file, options);
}

test('a booklist completion persists separate counts, publishes once and allows a new round after retry', async t => {
  const delivered = [];
  const completions = await fixture(t, { onNotify: record => delivered.push(record.id) });
  const done = [
    ...Array.from({ length: 28 }, () => batchJob('completed')),
    ...Array.from({ length: 3 }, () => batchJob('failed')),
    batchJob('completed', { reused: true }),
    batchJob('completed', { sources: [{ id: 'science', title, reused: true }] }),
    batchJob('cancelled'),
  ];
  const running = [batchJob('running'), ...done.slice(1)];
  await completions.init(running);
  await completions.setSystemEnabled(true);
  await completions.reconcile(running);
  assert.deepEqual(completions.snapshot().records, []);
  await completions.reconcile(done);
  await completions.reconcile(done);
  const [record] = completions.snapshot().records;
  assert.equal(delivered.length, 1);
  assert.deepEqual(
    [record.completed, record.failed, record.existing, record.cancelled, record.total, record.unread],
    [28, 3, 2, 1, 34, true],
  );
  assert.equal((await completions.markRead(record.id)).records[0].unread, false);
  const restarted = new BooklistCompletions(completions.file, { onNotify: item => delivered.push(item.id) });
  await restarted.init(done);
  assert.deepEqual(restarted.snapshot(), completions.snapshot());
  assert.equal(delivered.length, 1);
  await restarted.setSystemEnabled(false);
  const retried = done.map((item, index) => index === 28 ? batchJob('queued') : item);
  await restarted.reconcile(retried);
  retried[28] = batchJob('completed');
  await restarted.reconcile(retried);
  const updated = restarted.snapshot();
  assert.equal(updated.records.length, 2);
  assert.equal(updated.records[0].completed, 29);
  assert.equal(updated.records[0].failed, 2);
  assert.equal(updated.records[0].unread, true);
  assert.equal(delivered.length, 1);
});

test('a cancelled booklist can finish while shared tasks continue for another booklist', async t => {
  const completions = await fixture(t);
  const shared = [
    { id: 'science', title, state: 'active' },
    { id: 'reading', title: '周末阅读', state: 'active' },
  ];
  await completions.init([batchJob('running', { sources: shared })]);
  await completions.reconcile([batchJob('running', { sources: [{ ...shared[0], state: 'cancelled' }, shared[1]] })]);
  const [record] = completions.snapshot().records;
  assert.equal(record.batchId, 'science');
  assert.equal(record.cancelled, 1);
  assert.equal(completions.snapshot().records.length, 1);
});

test('repairs a corrupt completion history without rotating over the valid backup', async t => {
  const history = await fixture(t);
  const jobs = [batchJob('completed')];
  await history.init(jobs);
  await history.setSystemEnabled(true);
  const original = await readFile(history.file, 'utf8');
  const backup = history.file + '.bak';
  await writeFile(backup, original);
  await writeFile(history.file, 'interrupted write');

  const restored = new BooklistCompletions(history.file);
  await restored.init(jobs);
  assert.deepEqual(restored.snapshot(), history.snapshot());
  assert.equal(await readFile(history.file, 'utf8'), original);
  assert.equal(await readFile(backup, 'utf8'), original);
});
