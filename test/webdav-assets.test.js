import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { PNG } from 'pngjs';
import { webdavFixture } from './fixtures/webdav.js';

const hash = data => createHash('sha256').update(data).digest('hex');
const all = { metadata: true, covers: true, markdown: true, jsonl: true };
async function setup(t, managed = false) {
  const dav = await webdavFixture();
  t.after(() => dav.close());
  const config = { ...dav.config, managed };
  async function device(name, policy) {
    const local = await dav.start(name, { allowExports: true });
    await local.api('webdav/settings', config);
    if (policy) await local.api('webdav/policy', policy);
    return local;
  }
  const local = await device('a');
  async function add(name = '随笔.txt', content = '作者：甲\n第一章\n这是一本随笔。') {
    const file = path.join(local.dataDir, name);
    await writeFile(file, content);
    assert.equal((await local.service.importLibraryBooks([file], 'link')).added, 1);
    return (await local.api('library')).items.find(item => item.filename === name).id;
  }
  async function generate(libraryId) {
    const { selectionId } = await local.service.selectExportDirectory(local.dataDir);
    const { job } = await local.api('conversions/start', { libraryId, format: 'EXPORT', requestId: randomUUID(),
      exportFormats: ['markdown', 'jsonl'], destinationId: selectionId });
    for (let n = 0; n < 200; n++) {
      const found = (await local.api('conversions')).jobs.find(item => item.id === job.id);
      if (found.status === 'completed') return local.service.resolveExportDirectory(job.id);
      assert.notEqual(found.status, 'failed', found.error);
      await delay(25);
    }
    assert.fail('export did not complete');
  }
  return { ...dav, ...local, config, device, add, generate };
}
async function done(api, action, input) {
  await api('webdav/' + action, input);
  for (let n = 0; n < 350; n++) {
    const { jobs } = await api();
    if (!jobs.some(item => ['queued', 'running'].includes(item.status))) return jobs[0];
    await delay(25);
  }
  assert.fail('sync did not complete');
}
async function attachmentFolder(device) {
  const base = path.join(device.defaultDirectory, 'WebDAV', '附属文件');
  const names = await readdir(base);
  assert.equal(names.length, 1);
  return path.join(base, names[0]);
}

test('WebDAV reuses a differently cased Mac folder and releases both book and attachment stages', async t => {
  const { api, add, device } = await setup(t);
  const name = '随笔.txt';
  await api('webdav/policy', { metadata: true });
  const upload = await done(api, 'upload', { libraryId: await add(name) });
  assert.equal(upload.status, 'completed', upload.message);
  const other = await device('second', { metadata: true });
  const alternate = path.join(other.defaultDirectory, 'webdav');
  await mkdir(alternate, { recursive: true });
  const receipt = await done(other.api, 'import', { paths: [name] });
  const contents = await readdir(path.join(other.defaultDirectory, 'WebDAV'));
  assert.ok(!contents.some(item => item.startsWith('.zlibraryno-')));
  assert.equal(receipt.status, 'completed', receipt.message);
  assert.ok(await readFile(path.join(await attachmentFolder(other), 'metadata.json')));
});

test('ordinary mode creates no extra directories, quota can block a new upload without blocking deduplication', async t => {
  const { api, requests, faults, add, files, config } = await setup(t);
  const libraryId = await add();
  for (const kind of Object.keys(all)) assert.equal((await api()).policy[kind], false);
  await assert.rejects(api('webdav/policy', { jsonl: 'true' }), /无效/);
  faults.quota = 0;
  assert.equal((await api('webdav/test', config)).availableBytes, 0);
  assert.equal((await api('webdav/compare', {})).availableBytes, 0);
  assert.match((await done(api, 'upload', { libraryId })).message, /空间不足/);
  assert.ok(requests.every(item => item.method === 'PROPFIND'));
  faults.quota = -1;
  assert.equal((await api('webdav/test', config)).availableBytes, undefined);
  assert.equal((await done(api, 'upload', { libraryId })).status, 'completed');
  faults.quota = 0;
  assert.equal((await done(api, 'upload', { libraryId })).status, 'skipped');
  assert.equal(files.size, 3);
  assert.equal(requests.filter(item => item.method === 'PUT').length, 1);
});

test('managed mode reads without creating directories, exports and imports all assets, reuses snapshots and isolates settings', async t => {
  const { files, api, add, device, config, requests, generate, dataDir } = await setup(t, true);
  const name = '随笔 & 诗.fb2';
  const picture = PNG.sync.write(new PNG({ width: 4, height: 7 }));
  const libraryId = await add(name, '<FictionBook xmlns:l="http://www.w3.org/1999/xlink"><description><title-info>' +
    '<book-title>旧书</book-title><author><nickname>甲</nickname></author><lang>zh</lang>' +
    '<coverpage><image l:href="#front"/></coverpage></title-info></description><body><section><p>第一段文字。</p></section></body>' +
    '<binary id="front">' + picture.toString('base64') + '</binary></FictionBook>');
  const exported = await generate(libraryId);
  await writeFile(path.join(exported, 'other.txt'), 'private text');
  await api('webdav/policy', all);
  assert.deepEqual((await api('webdav/list', {})).items, []);
  assert.equal((await api('webdav/compare', {})).items[0].suggested, 'upload');
  assert.ok(requests.every(r => r.method === 'PROPFIND'));
  const first = await done(api, 'upload', { libraryId });
  assert.equal(first.status, 'completed', first.message);
  assert.match(first.message, /已同步 4/);
  assert.ok(files.has('Books/' + name));
  assert.equal(files.has(name), false);
  const paths = [...files.keys()].filter(key => files.get(key));
  assert.equal(paths.length, 7);
  for (const folder of ['Metadata', 'Covers', 'Exports', '.zlibraryno/manifests', '.zlibraryno/devices']) {
    assert.ok(paths.some(file => file.startsWith(folder + '/')), folder);
  }
  for (const key of paths) {
    const value = files.get(key).toString();
    for (const privateValue of [dataDir, libraryId, config.password, config.username, 'private text']) assert.ok(!value.includes(privateValue));
  }
  const count = requests.filter(row => row.method === 'PUT').length;
  const plan = await api('webdav/compare', {});
  assert.equal(plan.items[0].status, 'same');
  assert.equal(plan.items[0].suggested, '');
  const again = await done(api, 'apply', { token: plan.token, selected: [{ id: plan.items[0].id, direction: 'upload' }] });
  assert.equal(again.status, 'skipped', again.message);
  assert.equal(requests.filter(row => row.method === 'PUT').length, count);
  const b = await device('b', all);
  const receipt = await done(b.api, 'import', { paths: [name] });
  assert.equal(receipt.status, 'completed', receipt.message);
  assert.match(receipt.message, /已同步 4/);
  const destination = await attachmentFolder(b);
  for (const filename of ['book.md', 'corpus.jsonl']) {
    assert.deepEqual(await readFile(path.join(destination, filename)), await readFile(path.join(exported, filename)));
  }
  assert.equal(JSON.parse(await readFile(path.join(destination, 'metadata.json'))).title, '旧书');
  const book = (await b.api('library')).items[0];
  const bytes = await fetch(b.service.origin + book.cover);
  assert.equal(bytes.headers.get('content-type'), 'image/jpeg');
  assert.ok((await readFile(path.join(b.dataDir, 'local-library.json'), 'utf8')).includes('syncedCover'));
  await writeFile(path.join(destination, 'book.md'), '本地笔记');
  assert.equal((await done(b.api, 'import', { paths: [name] })).status, 'skipped');
  assert.equal(await readFile(path.join(destination, 'book.md'), 'utf8'), '本地笔记');
  assert.equal((await readdir(destination)).filter(key => key.endsWith('.md')).length, 2);
  requests.length = 0;
  assert.equal((await done(b.api, 'import', { paths: [name] })).status, 'skipped');
  assert.ok(!requests.some(item => item.method === 'GET' && item.key.startsWith('Exports/')));
  const plain = await api('webdav/settings', { ...config, managed: false });
  assert.equal(plain.indexed, 0);
  assert.equal(plain.policy.metadata, false);
  assert.ok(!(await api('webdav/list', {})).items.some(item => item.name === '.zlibraryno'));
});

test('attachment failure preserves a confirmed book, retry after restart does not resend it or restore a removed one', async t => {
  const { api, add, files, faults, service, start } = await setup(t);
  const libraryId = await add();
  await api('webdav/policy', { metadata: true });
  faults.noMkcol = true;
  const failed = await done(api, 'upload', { libraryId });
  assert.equal(failed.status, 'failed');
  assert.match(failed.message, /原书已保存/);
  assert.ok(files.get('随笔.txt'));
  assert.equal((await api()).indexed, 1);
  await service.close();
  const b = await start('a');
  faults.noMkcol = false;
  const result = await done(b.api, 'retry', { id: failed.id });
  assert.equal(result.status, 'completed', result.message);
  assert.match(result.message, /已同步 1/);
  const meta = [...files.keys()].find(key => key.endsWith('.json') && key.includes('/Metadata/'));
  files.set(meta, Buffer.from('broken'));
  const corrupt = await done(b.api, 'upload', { libraryId });
  assert.equal(corrupt.status, 'failed');
  assert.equal(files.get(meta).toString(), 'broken');
  files.delete('随笔.txt');
  const retry = await done(b.api, 'retry', { id: corrupt.id });
  assert.match(retry.message, /已变化或移除/);
  assert.equal(files.has('随笔.txt'), false);
});

test('manual edits and non-selected exports never leave the source device, old copies can be supplemented', async t => {
  const { api, add, files, generate, device, requests } = await setup(t);
  const libraryId = await add();
  const exported = await generate(libraryId);
  await writeFile(path.join(exported, 'book.md'), 'private edits');
  await api('webdav/policy', { markdown: true });
  assert.match((await done(api, 'upload', { libraryId })).message, /已修改/);
  assert.equal(files.size, 3);
  await api('webdav/policy', { jsonl: true });
  const retry = await done(api, 'upload', { libraryId });
  assert.equal(retry.status, 'skipped', retry.message);
  assert.match(retry.message, /已同步 1/);
  assert.ok(![...files.keys()].some(file => file.endsWith('.md')));
  const other = await device('reader');
  requests.length = 0;
  assert.equal((await done(other.api, 'import', { paths: ['随笔.txt'] })).status, 'completed');
  assert.ok(!requests.some(row => row.key.includes('.zlibraryno')));
  await other.api('webdav/policy', { jsonl: true, mode: 'download' });
  const plan = await other.api('webdav/compare', {});
  assert.deepEqual(plan.items[0].choices, ['import']);
  const extra = await done(other.api, 'apply', { token: plan.token, selected: [{ id: plan.items[0].id, direction: 'import' }] });
  assert.equal(extra.status, 'skipped', extra.message);
  assert.deepEqual(await readdir(await attachmentFolder(other)), ['corpus.jsonl']);
});

test('corrupt manifest is rejected, never uses a path from another device, does not undo the book import', async t => {
  const { api, add, files, device, requests } = await setup(t);
  const libraryId = await add();
  await api('webdav/policy', { metadata: true });
  await done(api, 'upload', { libraryId });
  const manifest = [...files.keys()].find(key => key.includes('/manifests/') && key.endsWith('.json'));
  const original = files.get(manifest);
  files.set(manifest, Buffer.from('bad'));
  const other = await device('b', { metadata: true });
  const result = await done(other.api, 'import', { paths: ['随笔.txt'] });
  assert.equal(result.status, 'failed');
  assert.match(result.message, /校验失败/);
  assert.equal((await other.api('library')).total, 1);
  const value = JSON.parse(original);
  value.assets.metadata.sha256 = '../../unrelated';
  const payload = Buffer.from(JSON.stringify(value));
  files.delete(manifest);
  files.set(manifest.replace(hash(original), hash(payload)), payload);
  assert.match((await done(other.api, 'retry', { id: result.id })).message, /校验失败/);
  assert.ok(!requests.some(item => item.key.includes('unrelated')));
  assert.equal((await other.api('library')).total, 1);
});

test('supplementing a verified pair never recreates an original deleted after preview', async t => {
  const { api, add, files, requests } = await setup(t);
  const libraryId = await add();
  await done(api, 'upload', { libraryId });
  await api('webdav/policy', { metadata: true });
  const plan = await api('webdav/compare', {});
  assert.equal(plan.items[0].status, 'same');
  files.delete('随笔.txt');
  requests.length = 0;
  const result = await done(api, 'apply', { token: plan.token, selected: [{ id: plan.items[0].id, direction: 'upload' }] });
  assert.match(result.message, /已变化或移除/);
  assert.ok(requests.every(item => item.method === 'PROPFIND'));
  assert.ok(!files.has('随笔.txt'));
});

test('automatic upload honors the saved asset whitelist, managed mode is opt-in and never moves an old book', async t => {
  const { api, service, start, add, files } = await setup(t, true);
  files.set('随笔.txt', Buffer.from('普通目录的书籍'));
  await add();
  await api('webdav/policy', { mode: 'upload', enabled: true, startup: true, metadata: true });
  await service.close();
  const other = await start('a');
  let job;
  for (let n = 0; n < 250; n++) {
    job = (await other.api()).jobs[0];
    if (job && !['queued', 'running'].includes(job.status)) break;
    await delay(25);
  }
  assert.equal(job?.status, 'completed', job?.message);
  assert.equal(job.automatic, true);
  assert.match(job.message, /已同步 1/);
  assert.equal(files.get('随笔.txt').toString(), '普通目录的书籍');
  assert.ok(files.has('Books/随笔.txt'));
  assert.ok(files.has('Metadata/'));
  assert.ok(!files.has('Covers/') && !files.has('Exports/'));
});
