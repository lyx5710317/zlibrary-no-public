import test from 'node:test';
import assert from 'node:assert/strict';
import { webdavFixture } from './fixtures/webdav.js';

const digest = 'd'.repeat(64);
const ko = '.zlibraryno/koreader/' + digest + '/';
const active = '.zlibraryno/progress/' + digest + '/';
const note = { kind: '书签', page: '8', chapter: '', text: '', note: '', time: '' };
const json = data => Buffer.from(JSON.stringify({ version: 1, sha256: digest, revision: 1, ...data }));

async function device(dav, name) {
  const { api, service } = await dav.start(name);
  await api('webdav/settings', dav.config);
  const key = service.koTarget().key;
  return {
    store: service.koRecords, api, key,
    run: (action, extra) => service.koExchange(digest, { action, scope: key, digest, ...extra }),
  };
}

test('read only, non-destructive sync, progress compare and protection against changed account or file', async t => {
  const dav = await webdavFixture();
  t.after(dav.close);
  const pc = await device(dav, 'pc'), other = await device(dav, 'other');
  await pc.store.merge(digest, { progress: 35, notes: [note] });
  const first = await pc.run('read');
  assert.equal(first.position.point, null);
  assert.equal(dav.files.has(ko), false);
  assert.equal((await pc.run('sync')).sent, true);
  const object = JSON.parse(dav.files.get(ko + '000000000001.json'));
  assert.deepEqual(object.notes, [['书签', '8', '', '', '', '']]);
  assert.deepEqual((await other.run('read')).data.notes, [note]);
  await other.store.merge(digest, { progress: 72, notes: [{ ...note, page: '10' }] });
  const merged = await other.run('sync');
  assert.equal(merged.sent, true);
  assert.equal((await pc.run('sync')).sent, false);
  assert.deepEqual((await pc.store.load(digest)).progress, [35, 72]);
  assert.equal(dav.files.has(active), false);
  const position = await other.run('publish', { compared: merged.position, percent: 72 });
  assert.equal(position.position.revision, 1);
  await assert.rejects(pc.run('publish', { compared: first.position, percent: 35 }), /重新读取/);
  assert.equal(JSON.parse(dav.files.get(active + '000000000001.json')).percent, 72);
  await pc.run('auto', { enabled: true });
  assert.equal(await pc.store.automatic(digest, pc.key), true);
  await assert.rejects(pc.run('sync', { digest: 'e'.repeat(64) }), /变化/);
  await pc.api('webdav/settings', { ...dav.config, folder: '/其他' });
  await assert.rejects(pc.run('sync'), /变化/);
  assert.equal(await pc.store.automatic(digest, 'other'), false);
});

test('automatic exchange respects per-book permission and Wi-Fi policy', async t => {
  const dav = await webdavFixture();
  t.after(dav.close);
  const { service, api } = await dav.start('offline', { isWifi: () => false });
  await api('webdav/settings', dav.config);
  await api('webdav/policy', { enabled: true, wifiOnly: true });
  const scope = service.koTarget().key;
  const sync = () => service.koExchange(digest, { digest, scope, action: 'sync', automatic: true });
  await assert.rejects(sync(), /未开启/);
  await service.koExchange(digest, { digest, scope, action: 'auto', enabled: true });
  await assert.rejects(sync(), /Wi-Fi/);
  assert.equal(dav.files.has(ko), false);
});

test('concurrent MOVE loss merges the winner and preserves the Android block locator', async t => {
  const dav = await webdavFixture();
  t.after(dav.close);
  const pc = await device(dav, 'pc');
  await pc.store.merge(digest, { progress: 72, notes: [note] });
  dav.faults.race = json({ progress: [30], notes: [['划线', '4', '卷一', '正文', '笔记', '']] });
  const result = await pc.run('sync');
  assert.equal(result.sent, true);
  assert.equal(result.data.notes.length, 2);
  assert.equal(JSON.parse(dav.files.get(ko + '000000000002.json')).notes[0][4], '笔记');
  assert.equal((await pc.run('sync')).sent, false);
  dav.files.set('.zlibraryno/progress/', null);
  dav.files.set(active, null);
  dav.files.set(active + '000000000001.json', json({ percent: 72, block: 111, offset: 5, label: '第十二章' }));
  const { position } = await pc.run('read');
  assert.equal(position.point.block, 111);
  const same = await pc.run('publish', { compared: position, percent: 72 });
  assert.deepEqual(same.position, position);
  assert.equal(dav.files.has(active + '000000000002.json'), false);
  assert.equal([...dav.files.keys()].some(key => key.endsWith('.part')), false);
});

test('corrupt data and mismatched hashes never replace notes', async t => {
  const dav = await webdavFixture();
  t.after(dav.close);
  const pc = await device(dav, 'pc');
  await pc.store.merge(digest, { progress: 10, notes: [note] });
  dav.faults.corrupt = true;
  await assert.rejects(pc.run('sync'));
  assert.equal(dav.files.has(ko + '000000000001.json'), false);
  dav.faults.corrupt = false;
  for (const bad of [{ sha256: 'b'.repeat(64) }, { progress: [101] }, { notes: [[]] }, { revision: 2 }]) {
    dav.files.set(ko + '000000000001.json', json({ progress: [50], notes: [], ...bad }));
    await assert.rejects(pc.run('sync'), /无效/);
    assert.deepEqual(await pc.store.load(digest), { progress: [10], notes: [note] });
    assert.equal(dav.files.has(ko + '000000000002.json'), false);
  }
});

test('reading exchange blocks account replacement and is joined during shutdown', async t => {
  const dav = await webdavFixture();
  t.after(dav.close);
  const { api, service } = await dav.start('busy');
  await api('webdav/settings', dav.config);
  const scope = service.koTarget().key;
  const entered = Promise.withResolvers(), finish = Promise.withResolvers();
  service.koRecords.automatic = async () => { entered.resolve(); return finish.promise; };
  const task = service.koExchange(digest, { action:'auto', scope, digest, enabled:true });
  try {
    await entered.promise;
    assert.equal(service.isWorking(), true);
    await assert.rejects(api('webdav/settings', { clear:true }), /同步完成/);
    assert.equal(service.koTarget().key, scope);
  } finally { finish.resolve(true); }
  assert.deepEqual(await task, { auto:true });
  assert.equal(service.isWorking(), false);
});
