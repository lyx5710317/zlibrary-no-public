import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile, readdir, writeFile, mkdir, rename, symlink } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { webdavFixture } from './fixtures/webdav.js';
import { webdavClient } from '../src/webdav-client.js';
import { importBook } from '../src/webdav-files.js';

async function setup(t) {
  const fixture = await webdavFixture();
  t.after(() => fixture.close());
  const local = await fixture.start('first');
  return { ...fixture, ...local };
}

test('WebDAV refuses to stage imports in a linked folder', async t => {
  const { api, config, files, defaultDirectory } = await setup(t);
  const redirected = path.join(defaultDirectory, 'other');
  await mkdir(redirected);
  await symlink(redirected, path.join(defaultDirectory, 'WebDAV'), process.platform === 'win32' ? 'junction' : 'dir');
  files.set('book.txt', Buffer.from('demo text'));
  await api('webdav/settings', config);
  await api('webdav/import', { paths: ['book.txt'] });
  assert.equal((await done(api))[0].status, 'failed');
  assert.deepEqual(await readdir(redirected), []);
});

test('failed WebDAV registration only rolls back an unchanged file created by that import', async t => {
  const { defaultDirectory: directory } = await setup(t);
  const body = Buffer.from('original text\n'.repeat(50));
  for (const change of ['replaced', 'edited', 'untouched']) {
    const name = change + '.txt';
    const target = path.join(directory, 'WebDAV', name);
    const changed = Buffer.alloc(body.length, 65);
    await assert.rejects(importBook({
      directory, job: { relative: name, name }, signal: new AbortController().signal,
      progress() {}, checkpoint() {},
      index: { lookup() {}, matching: () => [] },
      client: {
        inspect: async () => ({ self: { bytes: body.length } }),
        get: async (path, info, read) => read([body], body.length, 0),
      },
      library: {
        reservedForOtherBook: () => false,
        webdavCandidates: () => [],
        async addWebdav(file) {
          if (change === 'replaced') await rename(file, file + '.previous');
          if (change !== 'untouched') await writeFile(file, changed);
          throw new Error('database unavailable');
        },
      },
    }), /无法写入书库/);
    if (change === 'untouched') await assert.rejects(readFile(target), { code: 'ENOENT' });
    else assert.deepEqual(await readFile(target), changed);
  }
});

async function done(api) {
  for (let i = 0; i < 400; i++) {
    const { jobs } = await api();
    if (!jobs.some(job => ['queued', 'running'].includes(job.status))) return jobs;
    await delay(25);
  }
  assert.fail('WebDAV did not complete');
}

test('read-only connection, account-bound encryption, restart and clearing configuration', async t => {
  const { api, config, requests, dataDir, start, service, faults } = await setup(t);
  assert.equal((await api()).settings, null);
  await assert.rejects(api('webdav/test', { ...config, password: 'wrong' }), /认证失败/);
  await api('webdav/test', config);
  assert.equal(requests.length, 2);
  assert.ok(requests.every(r => r.method === 'PROPFIND' && r.depth === '1'));
  assert.equal((await api()).settings, null);
  await api('webdav/settings', config);
  assert.ok(!(await readFile(path.join(dataDir, 'webdav.json'), 'utf8')).includes(config.password));
  assert.ok(!JSON.stringify(await api()).includes(config.password));
  assert.ok(!JSON.stringify(await api('state')).includes(config.password));
  await service.close();
  const reopened = await start('first');
  const { settings } = await reopened.api();
  assert.equal(requests.length, 2);
  await reopened.api('webdav/test', settings);
  await assert.rejects(reopened.api('webdav/test', { ...settings, server: settings.server + 'other' }), /应用密码/);
  await assert.rejects(reopened.api('webdav/settings', { ...settings, username: 'different' }), /应用密码/);
  assert.equal(requests.length, 3);
  faults.redirect = true;
  await assert.rejects(reopened.api('webdav/test', settings), /跳转/);
  assert.equal(requests.length, 4);
  await reopened.api('webdav/settings', { clear: true });
  assert.equal((await reopened.api()).settings, null);
  await assert.rejects(reopened.api('webdav/list', {}), /先在/);
});

test('NAS pin is explicit, restricted to HTTPS on private IPv4 and bound to stored credentials', async t => {
  const { api, config, requests, service, start } = await setup(t);
  const fingerprint = 'a1'.repeat(32);
  const input = { ...config, fingerprint, server: 'https://192.168.1.2:5006/' };
  for (const server of [config.server, 'https://dav.example.com/', 'https://192.168.0.1.example.com/', 'https://172.32.0.1/']) {
    await assert.rejects(api('webdav/settings', { ...input, server }), /证书指纹/);
  }
  for (const pin of [true, 'ab12', 'xx'.repeat(32), '  ', 'AA:BB:CC']) {
    await assert.rejects(api('webdav/settings', { ...input, fingerprint: pin }), /指纹/);
  }
  const { settings } = await api('webdav/settings', input);
  assert.equal(settings.fingerprint, Array(32).fill('A1').join(':'));
  await service.close();
  const reopened = await start('first');
  assert.deepEqual((await reopened.api()).settings, settings);
  for (const pin of ['', 'ff'.repeat(32)]) {
    await assert.rejects(reopened.api('webdav/test', { ...settings, fingerprint: pin }), /应用密码/);
  }
  assert.equal(requests.length, 0);
});

test('folder confinement, invalid addresses, DAV XML and unsafe names', async t => {
  const { api, config, faults, files, requests } = await setup(t);
  for (const server of ['https://' + 'user:pw@dav.example/', 'https://dav.example/?auth=x', 'http://dav.example/', 'https://dav.example/%2e%2e/']) {
    await assert.rejects(api('webdav/settings', { ...config, server }));
  }
  await api('webdav/settings', config);
  for (const relative of ['../a.txt', '/a.txt', 'a/%2fsecret.txt', 'a\\file.txt', 'x.exe', 'NUL.pdf', 'book.txt:ads.pdf']) {
    await assert.rejects(api('webdav/import', { paths: [relative] }));
  }
  assert.equal(requests.length, 0);
  files.set('中文 % #1.txt', Buffer.from('可读正文'));
  files.set('忽略.exe', Buffer.from('ignored'));
  faults.extra = ['https://invalid.example/dav/我的书/跨站.txt', '/outside/other.txt', '/dav/我的书/%2F..%2Fbad.txt']
    .map(href => '<response xmlns="DAV:"><href>' + href + '</href><propstat><prop><resourcetype/></prop><status>HTTP/1.1 200 OK</status></propstat></response>').join('');
  const result = await api('webdav/list', {});
  assert.deepEqual(result.items.map(item => item.name), ['子目录', '中文 % #1.txt']);
  assert.equal(requests.at(-1).depth, '1');
  faults.xml = '<!DOCTYPE multistatus><multistatus xmlns="DAV:"/>';
  await assert.rejects(api('webdav/list', {}), /目录信息/);
  faults.xml = '<html>Login</html>';
  await assert.rejects(api('webdav/test', config), /目录信息/);
});

test('a fast PUT response cannot overtake the source finishing its final read', async t => {
  const fixture = await webdavFixture();
  t.after(() => fixture.close());
  const { config, files } = fixture;
  const client = webdavClient(config, config.password, new AbortController().signal);
  let finished = false;
  async function* source() {
    yield Buffer.from('a');
    yield Buffer.from('bc');
    // The HTTP peer can reply as soon as it has received Content-Length bytes.
    await delay(80);
    finished = true;
  }
  await client.upload('short.txt', source(), 3, async name => {
    assert.equal(finished, true);
    assert.equal(files.get(name).toString(), 'abc');
  });
  assert.equal(files.get('short.txt').toString(), 'abc');
  for (const size of [2, 4]) {
    await assert.rejects(client.upload('wrong.txt', source(), size, () => assert.fail('unexpected verification')), /上传内容/);
    assert.equal(files.has('wrong.txt'), false);
  }
  assert.ok(![...files.keys()].some(name => name.endsWith('.part')));
});

test('numbered WebDAV conflicts preserve full Unicode characters at the byte limit', async t => {
  const { api, config, files } = await setup(t);
  const stem = '文'.repeat(81) + 'a';
  const name = stem + '😀abc.txt';
  assert.equal(Buffer.byteLength(name), 255);
  files.set('子目录/' + name, Buffer.from('本地原文'));
  files.set(name, Buffer.from('不同的远端原件'));
  await api('webdav/settings', config);
  await api('webdav/import', { paths: ['子目录/' + name] });
  assert.equal((await done(api))[0].status, 'completed');
  await api('webdav/upload', { libraryId: (await api('library')).items[0].id });
  assert.equal((await done(api))[0].relative, stem + ' (2).txt');
  assert.equal(files.get(name).toString(), '不同的远端原件');
});

test('two libraries transfer Chinese filenames, compare contents and preserve conflicting versions', async t => {
  const { api, config, files, requests, start } = await setup(t);
  const name = '浮生 六记 #1 & 100%.txt';
  const first = Buffer.from('卷一 闺房记乐');
  const second = Buffer.from('卷二 闲情记趣');
  files.set('子目录/' + name, first);
  await api('webdav/settings', config);
  await api('webdav/import', { paths: ['子目录/' + name] });
  assert.equal((await done(api))[0].status, 'completed');
  const source = (await api('library')).items[0];
  assert.equal(source.source, 'webdav');
  assert.equal(source.downloadedAt, null);
  assert.ok(source.addedAt);
  assert.equal((await api('state')).queue.jobs.length, 0);
  const upload = () => api('webdav/upload', { libraryId: source.id });
  await upload();
  assert.equal((await done(api))[0].status, 'completed');
  assert.deepEqual(files.get(name), first);
  assert.equal(requests.find(item => item.method === 'PUT').create, '*');
  assert.equal(requests.find(item => item.method === 'MOVE').overwrite, 'F');
  await upload();
  assert.equal((await done(api))[0].status, 'skipped');
  assert.equal(requests.filter(item => item.method === 'PUT').length, 1);
  files.set(name, second);
  await upload();
  const changed = (await done(api))[0];
  assert.equal(changed.relative, name.replace('.txt', ' (2).txt'));
  assert.deepEqual(files.get(name), second);
  assert.deepEqual(files.get(changed.relative), first);
  const other = await start('second');
  await other.api('webdav/settings', config);
  const folder = path.join(other.defaultDirectory, 'WebDAV');
  await mkdir(folder);
  await writeFile(path.join(folder, name), '预先存在的本地书籍');
  await other.api('webdav/import', { paths: [name, '子目录/' + name, name] });
  const jobs = await done(other.api);
  assert.equal(jobs.length, 2);
  assert.ok(jobs.every(item => item.status === 'completed'));
  assert.equal((await other.api('library')).total, 2);
  assert.equal(await readFile(path.join(folder, name), 'utf8'), '预先存在的本地书籍');
  assert.deepEqual(await readFile(path.join(folder, jobs[0].savedAs)), first);
  assert.deepEqual(await readFile(path.join(folder, jobs[1].savedAs)), second);
  const gets = () => requests.filter(req => req.method === 'GET').length;
  const before = gets();
  await other.api('webdav/import', { paths: [name] });
  assert.equal((await done(other.api))[0].status, 'skipped');
  assert.equal(gets(), before);
  assert.equal((await other.api('library')).total, 2);
  assert.ok((await other.api()).lastSync);
});

test('importing a changed remote book preserves a missing local edition and its metadata', async t => {
  const { api, config, files, defaultDirectory } = await setup(t);
  const name = 'book.txt';
  const target = path.join(defaultDirectory, 'WebDAV', name);
  await api('webdav/settings', config);
  async function importText(text) {
    files.set(name, Buffer.from(text));
    await api('webdav/import', { paths: [name] });
    assert.equal((await done(api))[0].status, 'completed');
  }
  await importText('书名：甲\n旧内容');
  await rename(target, target + '.moved');
  await importText('书名：乙\n新内容');
  const { items } = await api('library');
  assert.equal(items.length, 2);
  assert.equal(items.find(row => row.title === '甲').availability, 'missing');
  assert.equal(items.find(row => row.title === '乙').filename, 'book (2).txt');
});

test('batch upload queues readable selections once and identifies any missing files', async t => {
  const { api, service, dataDir, config, files } = await setup(t);
  await api('webdav/settings', config);
  const paths = ['一本.txt', '二本.txt'].map(name => path.join(dataDir, name));
  for (const file of paths) await writeFile(file, path.basename(file));
  await service.importLibraryBooks(paths, 'link');
  const { items } = await api('library');
  const libraryIds = items.map(item => item.id);
  await assert.rejects(api('webdav/upload', { libraryIds: [...libraryIds, libraryIds[0]] }), /不同/);
  await assert.rejects(api('webdav/upload', { libraryIds: [] }), /请选择/);
  const { results } = await api('webdav/upload', { libraryIds: [...libraryIds, '00000000-0000-4000-8000-000000000000'] });
  assert.deepEqual(results.slice(0, 2), libraryIds.map(id => ({ id })));
  assert.match(results[2].error, /可用/);
  const jobs = await done(api);
  assert.equal(jobs.length, 2);
  assert.ok(jobs.every(job => job.status === 'completed'));
  for (const item of items) assert.equal(files.get(item.filename).toString(), item.filename);
  assert.equal((await api('library?syncStatus=synced')).total, 2);
});

test('partial and invalid imports stay out of library, retry works and MOVE failures clean staging files', async t => {
  const { api, config, faults, files, defaultDirectory } = await setup(t);
  const folder = path.join(defaultDirectory, 'WebDAV');
  files.set('broken.pdf', Buffer.from('invalid'));
  files.set('子目录/book.txt', Buffer.from('old content'));
  await api('webdav/settings', config);
  await api('webdav/import', { paths: ['broken.pdf'] });
  assert.match((await done(api))[0].message, /格式/);
  faults.drop = true;
  await api('webdav/import', { paths: ['子目录/book.txt'] });
  const failed = (await done(api))[0];
  assert.equal(failed.status, 'failed');
  assert.deepEqual(await readdir(folder), []);
  assert.equal((await api('library')).total, 0);
  faults.drop = false;
  await api('webdav/retry', { id: failed.id });
  assert.equal((await done(api))[0].status, 'completed');
  const libraryId = (await api('library')).items[0].id;
  faults.forbidden = true;
  await api('webdav/upload', { libraryId });
  const badUpload = (await done(api))[0];
  assert.match(badUpload.message, /权限/);
  assert.ok(![...files.keys()].some(name => name.endsWith('.part')));
  faults.forbidden = false;
  faults.race = Buffer.from('new content');
  await api('webdav/retry', { id: badUpload.id });
  assert.equal((await done(api))[0].status, 'completed');
  assert.equal(files.get('book.txt').toString(), 'new content');
  assert.equal(files.get('book (2).txt').toString(), 'old content');
  assert.ok(![...files.keys()].some(name => name.endsWith('.part')));
});

test('connection counts the selected level and diagnoses both directory mode mismatches', async t => {
  const { api, files, config, requests, faults } = await setup(t);
  files.set('one.epub', Buffer.from('book'));
  files.set('ignore.jpg', Buffer.from('image'));
  const managed = { ...config, managed: true };
  const flat = await api('webdav/test', config);
  assert.equal(flat.count, 1);
  assert.equal(flat.folder, config.folder);
  assert.equal(flat.canAdd, null);
  faults.privileges = ['read', 'bind'];
  const missing = await api('webdav/test', managed);
  assert.match(missing.message, /当前目录有 1 本，请关闭/);
  assert.equal(missing.folder, config.folder + '/Books');
  assert.equal(missing.missing, true);
  assert.equal(missing.canAdd, true);
  assert.deepEqual(missing.recommendation, { folder: config.folder, managed: false, count: 1 });
  files.delete('one.epub');
  files.set('Books/', null);
  files.set('Books/two.pdf', Buffer.from('book'));
  assert.deepEqual((await api('webdav/test', config)).recommendation,
    { folder: config.folder + '/Books', managed: true, count: 1 });
  faults.privileges = ['read', 'write-content'];
  const readOnly = await api('webdav/test', managed);
  assert.equal(readOnly.count, 1);
  assert.equal(readOnly.canAdd, false);
  delete faults.privileges;
  faults.rejectAclProperty = true;
  const legacy = await api('webdav/test', managed);
  assert.equal(legacy.count, 1);
  assert.equal(legacy.canAdd, null);
  assert.equal(legacy.missing, false);
  assert.ok(requests.every(r => r.method === 'PROPFIND'));
  const first = await api('webdav/settings', { ...config, initialBookInfo: true });
  assert.ok(first.policy.metadata && first.policy.covers && !first.policy.enabled);
  await api('webdav/policy', { ...first.policy, covers: false });
  assert.equal((await api('webdav/settings', { ...config, initialBookInfo: true })).policy.covers, false);
});

test('active import blocks settings changes, stops on shutdown and is explicitly retryable after restart', async t => {
  const { api, config, faults, files, service, start, requests } = await setup(t);
  const pdf = Buffer.alloc(12 * 1024 * 1024);
  pdf.write('%PDF-1.7\n');
  files.set('大文件.pdf', pdf);
  faults.stall = true;
  await api('webdav/settings', config);
  await api('webdav/import', { paths: ['大文件.pdf'] });
  // Progress starts at zero before the stalled response delivers its first byte.
  const state = await waitState(api, s => s.progress?.bytes > 0);
  assert.equal(state.progress.bytes, 1);
  assert.equal(service.isWorking(), true);
  await assert.rejects(api('webdav/settings', { clear: true }), /同步完成/);
  await service.close();
  const count = requests.length;
  const other = await start('first');
  const failed = (await other.api()).jobs[0];
  assert.equal(failed.status, 'failed');
  assert.equal(requests.length, count);
  assert.equal((await other.api('library')).total, 0);
  faults.stall = false;
  await other.api('webdav/retry', { id: failed.id });
  assert.equal((await done(other.api))[0].status, 'completed');
  const book = (await other.api('library')).items[0];
  assert.equal((await other.service.resolveLibraryFile(book.id)).bytes, pdf.length);
});

test('authentication failure stops the batch and corrected credentials allow individual retries', async t => {
  const { api, config, requests, files } = await setup(t);
  files.set('a.txt', Buffer.from('a'));
  files.set('b.txt', Buffer.from('b'));
  await api('webdav/settings', { ...config, password: 'invalid' });
  await api('webdav/import', { paths: ['a.txt', 'b.txt'] });
  const jobs = await done(api);
  assert.equal(requests.length, 1);
  assert.equal(jobs.length, 2);
  assert.ok(jobs.every(job => job.status === 'failed' && job.message.includes('认证失败')));
  await api('webdav/settings', config);
  await api('webdav/retry', { id: jobs[0].id });
  assert.deepEqual((await done(api)).map(job => job.status), ['completed', 'failed']);
  await api('webdav/settings', { clear: true });
  assert.deepEqual((await api()).jobs, []);
  assert.equal((await api('library')).total, 1);
  assert.equal(files.size, 4);
});

async function waitState(api, matches) {
  for (let attempt = 0; attempt < 300; attempt++) {
    const state = await api();
    if (matches(state)) return state;
    await delay(15);
  }
  assert.fail('timed out waiting for WebDAV queue state');
}

function largePdf() {
  const pdf = Buffer.alloc(1024 * 1024 + 31, 0x23);
  pdf.write('%PDF-1.7\n');
  pdf.fill(0x42, 65536);
  return pdf;
}

test('persistent index survives history eviction and restart, isolates remote roots and rechecks local edits', async t => {
  const { api, config, requests, files, service, start, dataDir } = await setup(t);
  files.set('索引.txt', Buffer.from('文件一'));
  await api('webdav/settings', config);
  const request = { paths: ['索引.txt'] };
  await api('webdav/import', request);
  const first = (await done(api))[0];
  assert.equal(first.status, 'completed');
  const persisted = JSON.parse(await readFile(path.join(dataDir, 'webdav-index.json'), 'utf8'));
  assert.equal(persisted.records.length, 1);
  assert.equal(persisted.records[0].relative, '索引.txt');
  assert.ok(persisted.records[0].device);
  assert.ok(!JSON.stringify(persisted).includes(config.password));
  assert.ok(!JSON.stringify(await api()).includes(dataDir));
  for (let batch = 0; batch < 2; batch++) {
    await api('webdav/import', { paths: Array.from({ length: 50 }, (_, i) => 'missing-' + batch + '-' + i + '.txt') });
    await done(api);
  }
  const state = await api();
  assert.equal(state.jobs.length, 100);
  assert.ok(!state.jobs.some(job => job.id === first.id));
  await service.close();
  const reopened = await start('first');
  const run = reopened.api;
  assert.equal((await run('library?syncStatus=synced')).total, 1);
  const count = () => requests.filter(item => item.method === 'GET').length;
  const before = count();
  await run('webdav/import', request);
  assert.equal((await done(run))[0].status, 'skipped');
  assert.equal(count(), before);
  await run('webdav/settings', { ...config, folder: '/我的书/子目录' });
  assert.equal((await run()).indexed, 0);
  assert.equal((await run('library?syncStatus=synced')).total, 0);
  await run('webdav/settings', { ...config, username: 'other' });
  assert.equal((await run()).indexed, 0);
  await run('webdav/settings', config);
  assert.equal((await run()).indexed, 1);
  const { id } = (await run('library')).items[0];
  const local = await reopened.service.resolveLibraryFile(id);
  await writeFile(local.file, '文件二');
  assert.equal((await run('library?syncStatus=changed')).total, 1);
  await run('webdav/import', request);
  assert.equal((await done(run))[0].status, 'completed');
  assert.equal(count(), before + 1);
  assert.equal(await readFile(local.file, 'utf8'), '文件二');
  assert.equal((await run('library')).total, 2);
  await run('webdav/settings', { clear: true });
  await assert.rejects(readFile(path.join(dataDir, 'webdav-index.json')), { code: 'ENOENT' });
  assert.equal((await run('library')).total, 2);
  assert.equal(files.get('索引.txt').toString(), '文件一');
});

test('pause saves a verified prefix across restart, resume requests the exact tail, cancel cleans only owned files', async t => {
  const { api, config, files, requests, faults, service, start, defaultDirectory } = await setup(t);
  const pdf = largePdf();
  files.set('断点.pdf', pdf);
  files.set('取消.pdf', pdf);
  files.set('排队.txt', Buffer.from('排队中'));
  const folder = path.join(defaultDirectory, 'WebDAV');
  await mkdir(folder);
  await writeFile(path.join(folder, '.zlibraryno-stranger.part'), 'other file');
  faults.stall = true;
  faults.prefix = 65536;
  await api('webdav/settings', config);
  await api('webdav/import', { paths: ['断点.pdf', '排队.txt'] });
  const state = await waitState(api, s => s.progress?.bytes === faults.prefix);
  assert.equal(state.progress.phase, 'downloading');
  assert.equal(state.batch.total, 2);
  await api('webdav/control', { action: 'pause' });
  const paused = await waitState(api, s => s.batch.paused === 2);
  assert.equal(paused.jobs[0].savedBytes, faults.prefix);
  assert.equal((await api('library')).total, 0);
  await service.close();
  const before = requests.length;
  const other = await start('first');
  const run = other.api;
  assert.equal((await run()).batch.paused, 2);
  assert.equal(requests.length, before);
  await run('webdav/control', { action: 'cancel', id: paused.jobs[1].id });
  faults.stall = false;
  await run('webdav/control', { action: 'resume' });
  const jobs = await done(run);
  assert.deepEqual(jobs.map(job => job.status), ['completed', 'cancelled']);
  const resumed = requests.findLast(item => item.method === 'GET');
  assert.equal(resumed.range, 'bytes=65536-');
  assert.ok(resumed.match);
  assert.deepEqual(await readFile(path.join(folder, '断点.pdf')), pdf);
  faults.stall = true;
  await run('webdav/import', { paths: ['取消.pdf'] });
  await waitState(run, s => s.progress?.bytes === faults.prefix);
  await run('webdav/control', { action: 'cancel' });
  assert.equal((await done(run))[0].status, 'cancelled');
  assert.deepEqual((await readdir(folder)).sort(), ['.zlibraryno-stranger.part', '断点.pdf']);
  assert.equal((await run('library')).total, 1);
  assert.deepEqual(files.get('取消.pdf'), pdf);
});

for (const mode of ['ignoreRange', 'badRange', 'changedRemote', 'changedPrefix']) {
  test('resume never splices an untrusted partial response: ' + mode, async t => {
    const { api, config, files, requests, faults, defaultDirectory } = await setup(t);
    const pdf = largePdf();
    files.set('大书.pdf', pdf);
    faults.stall = true;
    faults.prefix = 16384;
    await api('webdav/settings', config);
    await api('webdav/import', { paths: ['大书.pdf'] });
    await waitState(api, state => state.progress?.bytes === faults.prefix);
    await api('webdav/control', { action: 'pause' });
    const entry = (await done(api))[0];
    assert.equal(entry.status, 'paused');
    const folder = path.join(defaultDirectory, 'WebDAV');
    if (mode === 'changedRemote') pdf[100] ^= 1;
    if (mode === 'changedPrefix') {
      const [dir] = await readdir(folder);
      await writeFile(path.join(folder, dir, '大书.pdf'), Buffer.alloc(faults.prefix));
    }
    faults[mode] = true;
    faults.stall = false;
    await api('webdav/control', { action: 'resume', id: entry.id });
    assert.equal((await done(api))[0].status, 'completed');
    assert.deepEqual(await readFile(path.join(folder, '大书.pdf')), pdf);
    assert.deepEqual(await readdir(folder), ['大书.pdf']);
    const gets = requests.filter(r => r.method === 'GET');
    if (mode === 'changedRemote' || mode === 'changedPrefix') assert.equal(gets[1].range, undefined);
    else assert.equal(gets[1].range, 'bytes=16384-');
    if (mode === 'badRange') assert.equal(gets[2].range, undefined);
  });
}

test('a missing previous strong ETag leaves same-size books pending verification', async t => {
  const { api, config, files, faults } = await setup(t);
  faults.weak = true;
  files.set('旧记录.txt', Buffer.from('abc'));
  await api('webdav/settings', config);
  await api('webdav/import', { paths: ['旧记录.txt'] });
  await done(api);
  faults.weak = false;
  const plan = await api('webdav/compare', {});
  assert.equal(plan.items[0].status, 'unchecked');
  assert.ok(!plan.items[0].suggested);
});

test('weak ETags force re-reading, corruption blocks publication and bulk retry preserves changed remote copies', async t => {
  const { api, config, files, requests, faults, defaultDirectory } = await setup(t);
  faults.weak = true;
  files.set('子目录/一.txt', Buffer.from('one'));
  files.set('子目录/二.txt', Buffer.from('two'));
  await api('webdav/settings', config);
  await api('webdav/import', { paths: ['子目录/一.txt', '子目录/二.txt'] });
  await done(api);
  await api('webdav/import', { paths: ['子目录/一.txt'] });
  assert.equal((await done(api))[0].status, 'skipped');
  assert.equal(requests.filter(r => r.key === '子目录/一.txt' && r.method === 'GET').length, 2);
  const libraryIds = (await api('library')).items.map(book => book.id);
  faults.weak = false;
  faults.corrupt = true;
  await api('webdav/upload', { libraryIds });
  const failures = (await done(api)).slice(0, 2);
  assert.ok(failures.every(job => job.status === 'failed' && job.message.includes('校验失败')));
  assert.ok(!requests.some(r => r.method === 'MOVE'));
  assert.ok(![...files.keys()].some(name => name.endsWith('.part')));
  faults.corrupt = false;
  files.set('一.txt', Buffer.from('new'));
  await api('webdav/control', { action: 'retryAll' });
  assert.ok((await done(api)).slice(0, 2).every(job => job.status === 'completed'));
  assert.equal(files.get('一.txt').toString(), 'new');
  assert.equal(files.get('一 (2).txt').toString(), 'one');
  assert.equal(files.get('二.txt').toString(), 'two');
  files.delete('一.txt');
  const previous = (await api('library')).items.find(item => item.filename === '一.txt');
  await api('webdav/upload', { libraryId: previous.id });
  assert.equal((await done(api))[0].status, 'skipped');
  assert.equal(files.has('一.txt'), false);
  files.delete('二.txt');
  assert.equal(await readFile(path.join(defaultDirectory, 'WebDAV', '二.txt'), 'utf8'), 'two');
});

test('a cancelled upload only cleans its own verified temporary file, even across restart', async t => {
  const { api, config, files, faults, requests, dataDir, service, start } = await setup(t);
  await api('webdav/settings', config);
  const source = path.join(dataDir, '取消上传.txt');
  await writeFile(source, '独立测试书籍');
  await service.importLibraryBooks([source], 'link');
  const { id: libraryId } = (await api('library')).items[0];
  faults.stall = true;
  faults.noCleanup = true;
  await api('webdav/upload', { libraryId });
  const state = await waitState(api, value => value.progress?.phase === 'verifyRemote');
  await api('webdav/control', { action: 'cancel', id: state.jobs[0].id });
  assert.equal((await done(api))[0].status, 'cancelled');
  assert.equal((await api()).cleanupPending, 1);
  const tempName = requests.find(req => req.method === 'PUT').key;
  assert.ok(files.has(tempName));
  assert.equal(files.has('取消上传.txt'), false);
  assert.equal(requests.filter(req => req.method === 'DELETE' && req.match).length, 1);
  await service.close();
  faults.stall = false;
  faults.noCleanup = false;
  const count = requests.length;
  const other = await start('first');
  assert.equal((await other.api()).cleanupPending, 1);
  assert.equal(requests.length, count);
  await other.api('webdav/upload', { libraryId });
  assert.equal((await done(other.api))[0].status, 'completed');
  assert.ok(!files.has(tempName));
  assert.equal((await other.api()).cleanupPending, 0);
  assert.equal(files.get('取消上传.txt').toString(), '独立测试书籍');
  const gets = requests.filter(req => req.method === 'GET').length;
  await other.api('webdav/upload', { libraryId });
  assert.equal((await done(other.api))[0].status, 'skipped');
  assert.equal(requests.filter(req => req.method === 'GET').length, gets);
});

test('a changed temporary object is left alone and clearing a paused import removes its local staging file', async t => {
  const { api, config, files, faults, requests, dataDir, service, defaultDirectory } = await setup(t);
  await api('webdav/settings', config);
  const source = path.join(dataDir, '独立.txt');
  await writeFile(source, '临时数据');
  await service.importLibraryBooks([source], 'link');
  const { id: libraryId } = (await api('library')).items[0];
  faults.forbidden = faults.noCleanup = true;
  await api('webdav/upload', { libraryId });
  assert.equal((await done(api))[0].status, 'failed');
  const tempName = requests.find(req => req.method === 'PUT').key;
  files.set(tempName, Buffer.from('第三方内容'));
  faults.forbidden = faults.noCleanup = false;
  await api('webdav/upload', { libraryId });
  assert.equal((await done(api))[0].status, 'completed');
  assert.equal(files.get(tempName).toString(), '第三方内容');
  assert.equal(requests.filter(req => req.method === 'DELETE' && req.key === tempName).length, 1);
  faults.stall = true;
  files.set('测试.pdf', largePdf());
  await api('webdav/import', { paths: ['测试.pdf'] });
  await waitState(api, state => state.progress?.bytes === 1);
  await api('webdav/control', { action: 'pause' });
  assert.equal((await done(api))[0].status, 'paused');
  await api('webdav/settings', { clear: true });
  assert.deepEqual(await readdir(path.join(defaultDirectory, 'WebDAV')), []);
  assert.equal(await readFile(source, 'utf8'), '临时数据');
  assert.deepEqual(files.get('测试.pdf'), largePdf());
});
