import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { webdavFixture } from './fixtures/webdav.js';
import { createLocalLibrary } from '../src/local-library.js';
import { createWebdavSync } from '../src/webdav-sync.js';

async function setup(t) {
  const fixture = await webdavFixture();
  t.after(() => fixture.close());
  const local = await fixture.start('main');
  await local.api('webdav/settings', fixture.config);
  async function add(name, content) {
    const file = path.join(local.dataDir, name);
    await writeFile(file, content);
    assert.equal((await local.service.importLibraryBooks([file], 'link')).added, 1);
    return file;
  }
  return { ...fixture, ...local, add };
}

async function settled(api, expected = state => state.jobs.length) {
  for (let n = 0; n < 350; n++) {
    const state = await api();
    if (expected(state) && !state.automation.checking && !state.jobs.some(job => ['queued', 'running'].includes(job.status))) return state;
    await delay(25);
  }
  assert.fail('sync did not complete');
}
const suggestions = plan => plan.items.filter(row => row.suggested).map(row => ({ id: row.id, direction: row.suggested }));

test('preview uses only read-only listing, exposes no paths, submits only selected directions and protects both copies', async t => {
  const { api, add, files, requests, dataDir } = await setup(t);
  await add('本地.txt', '原书');
  await add('冲突.txt', '旧内容');
  await add('同名.txt', 'abc');
  files.set('远端.txt', Buffer.from('云端'));
  files.set('冲突.txt', Buffer.from('另一份内容'));
  files.set('同名.txt', Buffer.from('xyz'));
  files.set('子目录/保留.txt', Buffer.from('never selected'));
  const plan = await api('webdav/compare', {});
  assert.equal(plan.folders, 1);
  assert.equal(plan.items.length, 4);
  assert.equal(plan.items.find(item => item.local === '冲突.txt').status, 'conflict');
  assert.equal(plan.items.find(item => item.local === '同名.txt').status, 'unchecked');
  assert.ok(!JSON.stringify(plan).includes(path.basename(dataDir) + '\\'));
  assert.ok(plan.items.every(item => !item.stamp && !item.libraryId && !item.etag));
  assert.deepEqual(requests.map(r => r.method), ['PROPFIND']);
  assert.equal((await api()).jobs.length, 0);
  assert.equal((await api('library')).total, 3);
  const selected = suggestions(plan);
  assert.deepEqual(selected.map(row => row.direction).sort(), ['import', 'upload']);
  await assert.rejects(api('webdav/apply', { token: plan.token, selected: [{ id: selected[0].id, direction: 'import' }] }), /预览/);
  await api('webdav/apply', { token: plan.token, selected });
  await assert.rejects(api('webdav/apply', { token: plan.token, selected }), /过期/);
  const finished = await settled(api);
  assert.equal(finished.batch.finished, 2);
  assert.equal(finished.batch.failed, 0);
  assert.equal(files.get('本地.txt').toString(), '原书');
  assert.equal(files.get('同名.txt').toString(), 'xyz');
  assert.equal((await api('library')).total, 4);
  const again = await api('webdav/compare', {});
  assert.equal(again.items.filter(row => row.status === 'same').length, 2);
  assert.equal(suggestions(again).length, 0);
  const conflict = again.items.find(item => item.local === '冲突.txt');
  await api('webdav/apply', { token: again.token, selected: [{ id: conflict.id, direction: 'upload' }] });
  await settled(api);
  assert.equal(files.get('冲突.txt').toString(), '另一份内容');
  assert.equal(files.get('冲突 (2).txt').toString(), '旧内容');
  assert.equal((await api('webdav/compare', {})).items.find(row => row.local === '冲突.txt').status, 'same');
});

test('server rejects stale selection, detects changed inputs, resets policy on folder switch and rejects invalid directions', async t => {
  const { api, add, files, requests, config } = await setup(t);
  const file = await add('甲.txt', '一');
  files.set('乙.txt', Buffer.from('二'));
  const plan = await api('webdav/compare', {});
  await writeFile(file, '本地变更');
  files.set('乙.txt', Buffer.from('远端变更'));
  await api('webdav/apply', { token: plan.token, selected: suggestions(plan) });
  const result = await settled(api);
  assert.equal(result.batch.failed, 2);
  assert.ok(requests.every(r => r.method === 'PROPFIND'));
  assert.equal((await api('library')).total, 1);
  await assert.rejects(api('webdav/policy', { enabled: 'true' }), /无效/);
  await assert.rejects(api('webdav/policy', { mode: 'delete' }), /无效/);
  await assert.rejects(api('webdav/policy', { enabled: true, mode: 'download', startup: false }), /时机/);
  await api('webdav/policy', { mode: 'upload', startup: true, enabled: true });
  const before = await api('webdav/compare', {});
  assert.ok(before.items.every(row => !row.choices.includes('import')));
  await api('webdav/settings', { ...config, folder: '/我的书/子目录' });
  assert.equal((await api()).policy.enabled, false);
  await assert.rejects(api('webdav/apply', { token: before.token, selected: suggestions(before) }), /过期/);
  assert.ok(requests.every(r => r.method === 'PROPFIND'));
});

for (const mode of ['both', 'upload', 'download']) {
  test('opt-in at startup honors ' + mode + ', leaves conflicts alone and never mirrors deletion', async t => {
    const { api, add, files, service, start, requests } = await setup(t);
    const original = await add('甲.txt', '一');
    await add('冲突.txt', '不同版本');
    files.set('乙.txt', Buffer.from('二'));
    files.set('冲突.txt', Buffer.from('异'));
    await api('webdav/policy', { enabled: true, startup: true, mode });
    assert.equal(requests.length, 0);
    await service.close();
    const other = await start('main');
    const completion = await settled(other.api, state => state.automation.last);
    assert.equal(completion.policy.mode, mode);
    assert.equal(completion.jobs.length, mode === 'both' ? 2 : 1);
    assert.ok(completion.jobs.every(job => job.automatic && job.status === 'completed'));
    assert.equal(files.has('甲.txt'), mode !== 'download');
    const remote = (await other.api('library')).items.find(item => item.filename === '乙.txt');
    assert.equal(Boolean(remote), mode !== 'upload');
    assert.equal(files.get('冲突.txt').toString(), '异');
    assert.ok(!files.has('冲突 (2).txt'));
    if (mode !== 'download') files.delete('甲.txt');
    if (remote) await other.api('library/remove', { ids: [remote.id] });
    await other.service.close();
    const restarted = await start('main');
    const after = await settled(restarted.api, state => state.automation.last);
    assert.equal(after.jobs.length, completion.jobs.length);
    assert.equal(await readFile(original, 'utf8'), '一');
    assert.equal(files.get('乙.txt').toString(), '二');
    assert.equal(files.has('甲.txt'), false);
    assert.equal((await restarted.api('library')).total, 2);
    const second = await restarted.api('webdav/compare', {});
    assert.equal(suggestions(second).length, 0);
    if (remote) assert.ok(second.items.some(row => row.status === 'localMissing'));
    if (mode !== 'download') assert.ok(second.items.some(row => row.status === 'remoteMissing'));
  });
}

test('Wi-Fi only fails closed before any WebDAV connection and still permits explicit manual preview', async t => {
  const { api, add, service, start, requests } = await setup(t);
  await add('仅无线.txt', '本地');
  await api('webdav/policy', { enabled: true, startup: true, wifiOnly: true });
  await service.close();
  const offline = await start('main', { isWifi: () => { throw new Error('unknown'); } });
  const state = await settled(offline.api, state => state.automation.last);
  assert.equal(state.jobs.length, 0);
  assert.match(state.automation.last.message, /Wi-Fi/);
  assert.equal(requests.length, 0);
  assert.equal((await offline.api('webdav/compare', {})).items.length, 1);
  assert.equal(requests.length, 1);
  await offline.service.close();
  const online = await start('main', { isWifi: () => true });
  assert.equal((await settled(online.api)).jobs[0].status, 'completed');
});

test('fresh conversion uploads only its new output and local import never triggers a whole-library upload', async t => {
  const { api, add, files, requests } = await setup(t);
  await api('webdav/policy', { enabled: true, afterDownload: false, afterConversion: true, originals: false });
  await add('第一本.txt', '第一章\n测试内容');
  await add('另一本.txt', '另一份文档');
  await delay(450);
  assert.equal(requests.length, 0);
  const source = (await api('library')).items.find(item => item.filename === '第一本.txt');
  await api('conversions/start', { libraryId: source.id, format: 'EPUB', requestId: randomUUID() });
  const state = await settled(api);
  assert.equal(state.jobs.length, 1);
  assert.match(state.jobs[0].name, /\.epub$/i);
  assert.equal(state.jobs[0].status, 'completed');
  assert.ok(files.has(state.jobs[0].name));
  assert.ok(!files.has('第一本.txt') && !files.has('另一本.txt'));
  const plan = await api('webdav/compare', {});
  assert.equal(suggestions(plan).length, 0);
});

test('the download hook ignores reused paths, relinks and history and merges new completions', async t => {
  const { dataDir, files, requests, config } = await setup(t);
  const root = path.join(dataDir, 'isolated');
  await mkdir(root);
  const jobs = [];
  let sync;
  const library = await createLocalLibrary({ dataDir: root, getJobs: () => jobs, filePath: job => job.path,
    onDownloaded: ids => sync?.trigger('download', ids) });
  sync = await createWebdavSync({ dataDir: root, library, getDirectory: () => root,
    credentials: { seal: async value => Buffer.from(value).toString('base64'), open: async secret => Buffer.from(secret, 'base64').toString() } });
  t.after(() => sync.close());
  await sync.save(config);
  await sync.savePolicy({ enabled: true, afterDownload: true, afterConversion: false });
  for (const extra of [{ reused: true }, { linkedFile: true }, {}, {}]) {
    const filename = '下载' + jobs.length + '.txt';
    const file = path.join(root, filename);
    await writeFile(file, filename);
    jobs.push({ id: randomUUID(), filename, path: file, book: { title: filename, format: 'TXT' },
      status: 'completed', finishedAt: new Date().toISOString(), ...extra });
    await library.sync();
  }
  const state = await settled(sync.snapshot);
  assert.equal(state.jobs.length, 2);
  assert.equal(requests.filter(r => r.method === 'PUT').length, 2);
  assert.ok(files.has('下载2.txt') && files.has('下载3.txt'));
  await library.sync();
  assert.equal(sync.isWorking(), false);
});

test('a failed manual lookup cannot turn a remote deletion into an automatic upload', async t => {
  const { api, add, files, requests, service, start } = await setup(t);
  await add('原书.txt', '远端已删除');
  const libraryId = (await api('library')).items[0].id;
  await api('webdav/upload', { libraryId });
  await settled(api);
  files.delete('原书.txt');
  await api('webdav/import', { paths: ['原书.txt'] });
  const failed = await settled(api);
  assert.equal(failed.jobs[0].status, 'failed');
  assert.equal(failed.indexed, 0);
  await api('webdav/policy', { enabled: true, mode: 'upload', startup: true });
  await service.close();
  const other = await start('main');
  await settled(other.api, state => state.automation.last);
  assert.equal(requests.filter(req => req.method === 'PUT').length, 1);
  assert.equal(files.has('原书.txt'), false);
  const plan = await other.api('webdav/compare', {});
  assert.equal(plan.items[0].status, 'remoteMissing');
  assert.equal(suggestions(plan).length, 0);
});

test('disabling automation cancels its pending and running imports without deleting remote books', async t => {
  const { api, files, faults, service, start } = await setup(t);
  files.set('小说.txt', Buffer.from('云端正文'));
  files.set('文集.txt', Buffer.from('云端文集'));
  faults.stall = true;
  await api('webdav/policy', { enabled: true, mode: 'download', startup: true });
  await service.close();
  const other = await start('main');
  for (let n = 0; n < 250 && !(await other.api()).progress?.bytes; n++) await delay(15);
  assert.equal((await other.api()).progress.bytes, 1);
  await other.api('webdav/policy', { enabled: false });
  const finished = await settled(other.api);
  assert.equal(finished.jobs.length, 2);
  assert.ok(finished.jobs.every(row => row.status === 'cancelled'));
  assert.equal((await other.api('library')).total, 0);
  assert.equal(files.get('小说.txt').toString(), '云端正文');
  assert.equal(files.get('文集.txt').toString(), '云端文集');
});
