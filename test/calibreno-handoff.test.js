import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { calibreNoHandoffPreferences, createCalibreNoHandoff } from '../src/calibreno-handoff.js';

async function fixture(t) {
  const root = await mkdtemp(path.join(tmpdir(), 'zlib-calibreno-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directory = path.join(root, 'shared 收件箱');
  const filename = '繁體中文 Ａ測試.TXT';
  const file = path.join(root, filename);
  const libraryId = randomUUID();
  const jobId = 'download-test-1';
  const library = {
    idForJob: async id => id === jobId ? libraryId : null,
    async conversionSource(id) {
      if (id !== libraryId) return null;
      const info = await stat(file);
      return { file, filename, format: 'TXT', title: '測試正文', bytes: info.size, mtime: info.mtimeMs, ctime: info.ctimeMs };
    },
  };
  const service = options => createCalibreNoHandoff({ dataDir: root, directory, library, ...options });
  return { root, directory, file, filename, libraryId, jobId, service };
}

test('CalibreNo handoff publishes a complete copy, reuses the identifier and reads scoped receipts after restart', async t => {
  const { directory, file, filename, libraryId, jobId, service } = await fixture(t);
  const content = Buffer.from('繁體中文\n日本語の本文。', 'utf8');
  await writeFile(file, content);
  const first = service();
  assert.deepEqual((await first.snapshot()).items, []);
  const targetLibraryId = randomUUID();
  const { item } = await first.send({ jobId, targetLibraryId });
  assert.equal(item.state, 'waiting');
  assert.equal(item.libraryId, libraryId);
  assert.equal(item.jobId, jobId);
  const publication = path.join(directory, item.id);
  const manifest = JSON.parse(await readFile(path.join(publication, 'manifest.json'), 'utf8'));
  const sha256 = createHash('sha256').update(content).digest('hex');
  assert.deepEqual(manifest, { version: 1, id: item.id, filename, sourceName: filename,
    bytes: content.length, sha256, targetLibraryId });
  assert.deepEqual((await readdir(directory)).sort(), ['.zlibraryno-handoff.json', item.id]);
  assert.deepEqual((await readdir(publication)).sort(), ['manifest.json', filename]);
  assert.deepEqual(await readFile(path.join(publication, filename)), content);
  assert.deepEqual(await readFile(file), content);
  assert.equal((await first.send({ libraryId, targetLibraryId })).item.id, item.id);

  const receiptFile = path.join(publication, 'receipt.json');
  const receipt = { version: 1, id: item.id, sha256, status: 'added', libraryId: targetLibraryId, bookId: 37 };
  await writeFile(receiptFile, JSON.stringify({ ...receipt, libraryId: randomUUID() }));
  assert.equal((await first.snapshot()).items[0].state, 'waiting');
  await writeFile(receiptFile, JSON.stringify({ ...receipt, sha256: '0'.repeat(64) }));
  assert.equal((await first.snapshot()).items[0].state, 'waiting');
  await writeFile(receiptFile, '{"version":1');
  assert.equal((await first.snapshot()).items[0].state, 'waiting');
  await first.close();

  const reopened = service();
  await writeFile(receiptFile, JSON.stringify({ ...receipt, status: 'review', localPath: file }));
  const review = (await reopened.snapshot({ jobId })).items[0];
  assert.equal(review.state, 'review');
  assert.equal(review.targetBookId, undefined);
  assert.equal(review.localPath, undefined);
  await writeFile(receiptFile, JSON.stringify(receipt));
  const added = (await reopened.snapshot({ libraryId })).items[0];
  assert.equal(added.state, 'added');
  assert.equal(added.targetBookId, 37);
  assert.equal(added.targetLibraryId, targetLibraryId);
  assert.deepEqual((await reopened.snapshot({ jobId: 'unrelated' })).items, []);

  // If the ready directory was lost, the same manual send can safely republish its identifier.
  assert.equal(path.dirname(publication), directory);
  await rm(publication, { recursive: true });
  assert.equal((await reopened.snapshot()).items[0].state, 'failed');
  assert.equal((await reopened.snapshot()).items[0].retryable, true);
  assert.equal((await reopened.send({ libraryId, targetLibraryId })).item.id, item.id);
  assert.deepEqual(await readFile(path.join(publication, filename)), content);
});

test('CalibreNo handoff leaves a changed version distinct and disables sending on the web or in demos', async t => {
  const { file, filename, libraryId, service } = await fixture(t);
  await writeFile(file, 'first');
  const handoff = service();
  const a = (await handoff.send({ libraryId })).item;
  await writeFile(file, 'different contents');
  const b = (await handoff.send({ libraryId })).item;
  assert.notEqual(a.id, b.id);
  assert.equal(await readFile(path.join(a.directory, a.id, filename), 'utf8'), 'first');
  assert.equal(await readFile(path.join(b.directory, b.id, filename), 'utf8'), 'different contents');
  assert.deepEqual((await handoff.snapshot({ capability: '1' })).items, []);
  assert.deepEqual((await handoff.snapshot()).items.map(item => item.id), [b.id, a.id]);
  for (const disabled of [service({ directory: undefined }), service({ demo: true })]) {
    assert.deepEqual(await disabled.snapshot(), { available: false, formats: [], items: [] });
    await assert.rejects(disabled.send({ libraryId }), /桌面版/);
  }
});

test('first send needs a chosen folder and changing it preserves older and legacy receipts', async t => {
  const { root, directory: legacyDirectory, file, filename, libraryId, service } = await fixture(t);
  const preferencesPath = calibreNoHandoffPreferences(root);
  const options = { directory: undefined, preferencesPath, legacyDirectory };
  const first = service(options);
  const oldId = randomUUID();
  const oldName = '舊書.txt';
  const oldDigest = createHash('sha256').update('old').digest('hex');
  await mkdir(path.join(legacyDirectory, oldId), { recursive: true });
  await writeFile(path.join(root, 'calibreno-handoffs.json'), JSON.stringify({ version: 1, items: [{
    id: oldId, libraryId, format: 'TXT', title: '舊書', sourceName: oldName, bytes: 3, sha256: oldDigest,
    createdAt: new Date().toISOString(),
  }] }));
  await writeFile(path.join(legacyDirectory, oldId, 'book.txt'), 'old');
  await writeFile(path.join(legacyDirectory, oldId, 'manifest.json'), JSON.stringify({
    version: 1, id: oldId, filename: 'book.txt', sourceName: oldName, bytes: 3, sha256: oldDigest,
  }));
  await writeFile(path.join(legacyDirectory, oldId, 'receipt.json'), JSON.stringify({
    version: 1, id: oldId, sha256: oldDigest, status: 'added', libraryId: randomUUID(), bookId: 17,
  }));
  assert.equal(await first.getDirectory(), null);
  const noFolder = await first.snapshot();
  assert.equal(noFolder.available, true);
  assert.equal(noFolder.configured, false);
  assert.equal(noFolder.items[0].targetBookId, 17);
  await writeFile(file, 'body');
  await assert.rejects(first.send({ libraryId }), /先选择待整理文件夹/);

  const firstChoice = path.join(root, '待整理 一');
  await mkdir(firstChoice);
  const selected = await realpath(firstChoice);
  assert.equal(await first.setDirectory(selected), selected);
  assert.deepEqual(JSON.parse(await readFile(preferencesPath, 'utf8')), { version: 1, directory: selected });
  assert.deepEqual(JSON.parse(await readFile(path.join(selected, '.zlibraryno-handoff.json'), 'utf8')), { version: 1 });
  const sent = (await first.send({ libraryId })).item;
  assert.equal(sent.filename, filename);
  await first.close();

  const reopened = service(options);
  assert.equal(await reopened.getDirectory(), selected);
  assert.equal((await reopened.snapshot()).configured, true);
  const second = path.join(root, '待整理 二');
  await mkdir(second);
  const newDirectory = await reopened.setDirectory(second);
  const resent = (await reopened.send({ libraryId })).item;
  assert.notEqual(resent.id, sent.id);
  const records = (await reopened.snapshot({ libraryId })).items;
  assert.deepEqual(records.map(({ id, directory }) => [id, directory]), [
    [resent.id, newDirectory], [sent.id, selected], [oldId, legacyDirectory],
  ]);
  assert.equal(records[2].targetBookId, 17);
  assert.equal(await reopened.getDirectory(sent.id), selected);
  assert.equal(await reopened.getDirectory(oldId), legacyDirectory);
  assert.equal(await readFile(path.join(newDirectory, resent.id, filename), 'utf8'), 'body');
});
