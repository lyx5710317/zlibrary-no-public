import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createTransfers, prependTransfer } from '../src/transfers.js';
import { startLibrary } from '../src/server.js';

test('history rotation keeps a pending transfer even when it is the oldest', () => {
  const history = Array.from({length: 499}, (_, id) => ({id, status: 'sent'}));
  const pending = {id: 499, status: 'sending'};
  const next = prependTransfer({id: 500, status: 'sending'}, [...history, pending]);
  assert.equal(next.length, 500);
  assert.equal(next.at(-1), pending);
  assert.equal(next.at(-2).id, 497);
});

async function fixture(t) {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'library-transfers-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const file = path.join(dataDir, 'book.epub');
  await writeFile(file, 'test contents');
  const library = {
    idForJob: async id => id === 'job' ? 'book' : null,
    resolve: async id => ['book', 'duplicate'].includes(id) ? { file, filename: 'book.epub', format: 'EPUB', bytes: 13 } : null,
  };
  return { dataDir, library };
}

test('KOReader uses trusted directory copies, locks the whole selection and restores per-book outcomes', async t => {
  const base = await fixture(t);
  const transfers = createTransfers(base);
  const entered = Promise.withResolvers(), resume = Promise.withResolvers();
  const copy = async (_file, signal) => {
    assert.equal(signal.aborted, false);
    entered.resolve();
    await resume.promise;
    return { filename: 'book (2).epub', skipped: false };
  };
  const active = () => true;
  await assert.rejects(transfers.send({ target: 'koreader', libraryId: 'book' }), /请选择传书目标/);
  await assert.rejects(transfers.sendKOReader(Array(51).fill('book'), copy, active), /50/);
  assert.equal(await transfers.sendKOReader(['book'], copy, () => false), null);
  assert.deepEqual((await transfers.snapshot()).history, []);
  const sending = transfers.sendKOReader(['book', 'missing', 'book'], copy, active);
  await entered.promise;
  assert.equal(transfers.usesBooks(new Set(['missing'])), true);
  assert.equal((await transfers.snapshot()).history[0].status, 'sending');
  await assert.rejects(transfers.sendKOReader(['book'], copy, active), /正在传书/);
  const [interrupted] = (await createTransfers(base).snapshot()).history;
  assert.equal(interrupted.status, 'interrupted');
  resume.resolve();
  const results = await sending;
  assert.equal(results.length, 2);
  const [sent, failed] = results;
  assert.equal(sent.filename, 'book (2).epub');
  assert.match(failed.error, /关联/);
  assert.equal(transfers.usesBooks(new Set(['book', 'missing'])), false);
  await transfers.sendKOReader(['book'], async file => ({ filename: file.filename, skipped: true }), active);
  await transfers.sendKOReader(['duplicate'], async () => { throw new Error(base.dataDir); }, active);
  const { history } = await createTransfers(base).snapshot();
  assert.deepEqual(history.map(row => row.status), ['failed', 'skipped', 'failed', 'sent']);
  assert.ok(history.every(row => row.target === 'koreader'));
  assert.ok(!JSON.stringify(history).includes(path.basename(base.dataDir)));
  await assert.rejects(transfers.confirmImport(history[0].id), /微信读书/);
});

test('shares a local file between entry points, blocks concurrent and duplicate sends, and persists results', async t => {
  const base = await fixture(t);
  let calls = 0;
  let enter, release;
  const entered = new Promise(resolve => { enter = resolve; });
  const pending = new Promise(resolve => { release = resolve; });
  const adapters = { weread: { async send() { calls++; enter(); await pending; return { status: 'unconfirmed', message: '请检查目标书架' }; } } };
  const transfers = createTransfers({ ...base, adapters });
  assert.deepEqual(await transfers.preview({ jobId: 'job' }), { libraryId: 'book', filename: 'book.epub', format: 'EPUB', bytes: 13 });
  await assert.rejects(transfers.preview({ jobId: 'missing' }), /找不到可用/);
  const first = transfers.send({ jobId: 'job', target: 'weread' });
  await entered;
  await assert.rejects(transfers.send({ libraryId: 'book', target: 'weread' }), /正在处理/);
  assert.equal((await transfers.snapshot()).history[0].status, 'sending');
  release();
  assert.equal((await first).status, 'unconfirmed');

  const restarted = createTransfers({ ...base, adapters });
  assert.equal((await restarted.send({ libraryId: 'duplicate', target: 'weread' })).duplicate, true);
  assert.equal(calls, 1);
  assert.equal((await restarted.send({ libraryId: 'book', target: 'weread', resend: true })).status, 'unconfirmed');
  assert.equal(calls, 2);
});

test('persists only sealed SMTP credentials and converts interrupted attempts to uncertain records', async t => {
  const base = await fixture(t);
  const credentials = { seal: async secret => `sealed-${Buffer.from(secret).toString('base64')}` };
  const transfers = createTransfers({ ...base, credentials, adapters: { weread: {} } });
  const setup = { target: 'kindle', sender: 'sender@example.com', recipient: 'device@kindle.com', host: 'smtp.example.com', port: 465 };
  const snapshot = await transfers.save({ ...setup, secret: 'example-smtp-secret' });
  assert.equal(snapshot.targets.find(item => item.id === 'kindle').ready, true);
  assert.doesNotMatch(JSON.stringify(snapshot), /secret|sealed-/);
  const file = path.join(base.dataDir, 'transfers.json');
  const stored = JSON.parse(await readFile(file, 'utf8'));
  assert.match(stored.kindleSecret, /^sealed-/);
  assert.doesNotMatch(JSON.stringify(stored), /example-smtp-secret/);
  await transfers.save({ ...setup, recipient: 'other@kindle.com' });
  await transfers.save({ target: 'kindle', remove: true });
  assert.equal(JSON.parse(await readFile(file, 'utf8')).kindleSecret, undefined);

  await writeFile(file, JSON.stringify({ version: 1, settings: {}, history: [
    { id: 'record', libraryId: 'book', target: 'weread', status: 'sending', message: '正在传书' },
  ] }));
  const restored = createTransfers({ ...base, adapters: { weread: {} } });
  assert.equal((await restored.snapshot()).history[0].status, 'unconfirmed');
});

test('confirms an old WeRead record without another upload and preserves the confirmation across restart', async t => {
  const base = await fixture(t);
  const file = path.join(base.dataDir, 'transfers.json');
  const time = '2026-11-24T01:00:00.000Z';
  await writeFile(file, JSON.stringify({ version: 1, settings: {}, history: [
    { id: 'weread-record', target: 'weread', status: 'unconfirmed', filename: 'book.epub', time, message: '请检查目标书架' },
    { id: 'kindle-record', target: 'kindle', status: 'unconfirmed', filename: 'book.epub', time },
    { id: 'weread-failed', target: 'weread', status: 'failed', filename: 'book.epub', time },
  ] }));
  const adapters = { weread: { send() { assert.fail('Manual confirmation must not upload'); } } };
  const transfers = createTransfers({ ...base, adapters });
  await assert.rejects(transfers.confirmImport('kindle-record'), /找不到微信读书/);
  await assert.rejects(transfers.confirmImport('weread-failed'), /只有待确认/);
  const { record } = await transfers.confirmImport('weread-record');
  assert.equal(record.status, 'imported');
  assert.equal(record.time, time);
  assert.ok(Number.isFinite(Date.parse(record.confirmedAt)));
  assert.deepEqual((await transfers.confirmImport('weread-record')).record, record);
  const restarted = createTransfers({ ...base, adapters });
  assert.deepEqual((await restarted.snapshot()).history[0], record);
});

test('serves transfer endpoints with the local client guard and keeps demo offline', async t => {
  const { dataDir } = await fixture(t);
  const service = await startLibrary({ dataDir, defaultDirectory: path.join(dataDir, 'books'), demo: true });
  try {
    const settings = await fetch(`${service.origin}/api/transfers`).then(response => response.json());
    assert.equal(settings.demo, true);
    assert.equal(settings.targets.length, 3);
    assert.equal((await fetch(`${service.origin}/transfer.js`)).status, 200);
    const send = await fetch(`${service.origin}/api/transfers/test`, { method: 'POST' });
    assert.equal(send.status, 403);
    const preview = await fetch(`${service.origin}/api/transfers/book`, {
      method: 'POST', headers: { 'X-Local-Client': '1', 'Content-Type': 'application/json' }, body: JSON.stringify({ libraryId: 'missing' }),
    });
    assert.equal(preview.status, 400);
    assert.match((await preview.json()).error, /找不到可用/);
    const probe = await fetch(`${service.origin}/api/transfers/test`, {
      method: 'POST', headers: { 'X-Local-Client': '1', 'Content-Type': 'application/json' }, body: JSON.stringify({ target: 'weread' }),
    });
    assert.equal((await probe.json()).status, 'demo');
  } finally {
    await service.close();
  }
});
