import { catalog, queryLibrary } from '../src/library-query.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, readdir, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createLocalLibrary } from '../src/local-library.js';
import { createLibraryImporter } from '../src/library-import.js';
import { startLibrary } from '../src/server.js';
import { writeEpub } from '../src/convert-ebook.js';
import { PNG } from 'pngjs';

async function fixture(t) {
  const temp = await realpath(tmpdir());
  const root = await mkdtemp(path.join(temp, 'zlib-library-import-'));
  const dataDir = path.join(root, 'data'), folder = path.join(root, '待导入'), books = path.join(root, 'downloads');
  await mkdir(folder);
  await mkdir(dataDir);
  const jobs = [];
  const options = { dataDir, filePath: job => job.path, getJobs: () => jobs };
  const library = await createLocalLibrary(options);
  const importer = createLibraryImporter({ library, getDirectory: () => books });
  const file = (name, text) => writeFile(path.join(folder, name), text);
  let service;
  t.after(async () => {
    await importer.close();
    await service?.close();
    assert.equal(path.dirname(await realpath(root)), temp);
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  });
  return { dataDir, library, folder, books, file, importer, jobs, options,
    start: async () => service = await startLibrary({ dataDir, defaultDirectory: books, allowExports: true }) };
}

test('sync filters skip unrelated disk reads and honour cancellation between batches', async () => {
  const index = catalog(Array.from({ length: 65 }, (_, id) => ({ id, jobs: [], title: String(id) })));
  const statuses = new Map(index.ordered.map(({ entry }) => [entry.id, { local: String(entry.id), bytes: 1 }]));
  statuses.set(0, 'failed');
  statuses.set(1, 'pending');
  statuses.delete(2);
  for (const [id, syncStatus] of ['failed', 'pending', 'unknown'].entries()) {
    const rows = await queryLibrary(index, { syncStatus }, () => assert.fail(), statuses);
    assert.deepEqual(rows.map(row => row.entry.id), [id]);
  }
  const controller = new AbortController();
  let calls = 0;
  await assert.rejects(queryLibrary(index, { syncStatus: 'changed' }, () => {
    calls++;
    controller.abort();
    return { availability: 'missing' };
  }, statuses, controller.signal), { name: 'AbortError' });
  assert.equal(calls, 16);
});

test('copy mode never grants trash access to a pre-existing original in the destination', async t => {
  const { file, folder, library, importer, books } = await fixture(t);
  const original = path.join(books, '本地导入', 'original.txt');
  await mkdir(path.dirname(original), { recursive: true });
  await writeFile(original, 'user text');
  await file('original.txt', 'user text');
  assert.equal((await importer.start([folder], 'copy')).added, 1);
  const [entry] = (await library.list()).items;
  assert.equal(entry.mode, 'link');
  assert.equal(entry.canTrash, false);
  assert.equal(await library.resolveTrashable(entry.id), null);
  assert.equal(await readFile(original, 'utf8'), 'user text');
});

test('a missing copy keeps its library identity when another book has the same filename', async t => {
  const { file, folder, library, importer, options } = await fixture(t);
  await file('book.txt', '书名：甲\n旧内容');
  await importer.start([folder], 'copy');
  const [first] = (await library.list()).items;
  const original = (await library.resolve(first.id)).file;
  await rename(original, original + '.moved');
  await file('book.txt', '书名：乙\n新内容');
  assert.equal((await importer.start([folder], 'copy')).added, 1);
  const restarted = await createLocalLibrary(options);
  assert.equal(await restarted.resolve(first.id), null);
  const [second] = (await restarted.list({ availability: 'available' })).items;
  assert.equal(second.filename, 'book (2).txt');
  assert.equal(second.title, '乙');
  assert.ok(await restarted.resolveTrashable(second.id));
  assert.equal(await readFile(original + '.moved', 'utf8'), '书名：甲\n旧内容');

  // Restoring the exact missing content should keep its book ID.
  await file('book.txt', '书名：甲\n旧内容');
  await importer.start([folder], 'copy');
  assert.equal((await library.list()).total, 2);
  assert.equal((await library.resolve(first.id)).file, original);
});

test('copy mode can number a conflicting filename at the filesystem length limit', async t => {
  const { file, folder, importer, books } = await fixture(t);
  const name = 'a'.repeat(251) + '.txt';
  await file(name, 'first');
  assert.equal((await importer.start([folder], 'copy')).added, 1);
  await file(name, 'second');
  assert.equal((await importer.start([folder], 'copy')).added, 1);
  const copies = path.join(books, '本地导入');
  assert.equal(await readFile(path.join(copies, name), 'utf8'), 'first');
  assert.equal(await readFile(path.join(copies, 'a'.repeat(247) + ' (2).txt'), 'utf8'), 'second');
});

test('trash rechecks contents and only forgets files successfully moved by the OS', async t => {
  const { file, folder, library, importer } = await fixture(t);
  await file('one.txt', 'old text');
  await file('two.txt', 'other text');
  await importer.start([folder], 'copy');
  const [a, b] = (await library.list()).items;
  const original = await library.resolve(a.id);
  await writeFile(original.file, 'x'.repeat(original.bytes));
  assert.equal(await library.resolveTrashable(a.id), null);
  assert.equal(await library.trash(a.id, await library.resolve(a.id), () => assert.fail()), false);
  const copy = await library.resolve(b.id);
  assert.equal(await library.trash(b.id, { ...copy, ctime: -1 }, () => assert.fail()), false);
  assert.equal(await library.trash(b.id, copy, () => false), false);
  assert.equal((await library.list()).total, 2);
  assert.equal(await library.trash(b.id, copy, async target => {
    await rename(target, target + '.trashed');
    return true;
  }), true);
  assert.deepEqual((await library.list()).items.map(item => item.id), [a.id]);
});

test('recursive copy skips duplicate content and invalid books, protects filename conflicts, retains metadata and survives restart', async t => {
  const { file, folder, library, importer, books, options } = await fixture(t);
  const text = '书名：书信集\n作者：甲\n出版社：甲社\n出版年份：2020\n语言：zh\nISBN: 9780306406157\n正文';
  await mkdir(path.join(folder, '子目录'));
  await file('同名.txt', text);
  await file('另一名称.txt', text);
  await file('子目录/同名.txt', text.replace('正文', '后记'));
  await file('坏文件.pdf', 'plain');
  await file('不导入.js', 'plain');
  await writeEpub(path.join(folder, 'alt.epub'), [{ text: '第一章' }], { title: '书信集', author: '甲', language: 'chinese' });
  const progress = [];
  const result = await importer.start([folder], 'copy', update => progress.push(update));
  assert.equal(result.added, 3);
  assert.equal(result.duplicate, 1);
  assert.equal(result.failed, 1);
  assert.equal(result.related, 3);
  assert.ok(progress.some(item => item.phase === 'import'));
  assert.equal((await readdir(path.join(books, '本地导入'))).length, 3);
  const entries = await library.list({ source: 'local', query: '书信集' });
  assert.equal(entries.total, 3);
  for (const book of entries.items) {
    assert.equal(book.author, '甲');
    assert.equal(book.editions.length, 2);
    assert.equal(book.mode, 'copy');
    assert.equal(book.canTrash, true);
    assert.equal((await library.resolveTrashable(book.id)).file, (await library.resolve(book.id)).file);
    assert.equal(book.downloadedAt, null);
    assert.ok(book.addedAt);
    assert.equal(book.file, undefined);
    if (book.format === 'TXT') {
      assert.equal(book.isbn, '9780306406157');
      assert.equal(book.publisher, '甲社');
      assert.equal(book.year, '2020');
    } else assert.ok(book.cover);
  }
  assert.equal((await importer.start([folder], 'copy')).duplicate, 4);
  await rename(folder, folder + '-moved');
  const reopened = await createLocalLibrary(options);
  assert.equal((await reopened.list({ query: '9780306406157', availability: 'available' })).total, 2);
  assert.equal((await reopened.list({ query: '甲社', language: '中文' })).total, 2);
});

test('link, filter, sort, mark as opened, remove and re-import without altering originals or resurrecting downloads', async t => {
  const { file, folder, library, importer, jobs, options } = await fixture(t);
  await file('A.txt', '作者：李\n语言：ja\n一');
  await file('B.txt', '作者：陈\n第二本测试书籍');
  await file('C.pdf', '%PDF-1.4\n<< /Title (End) /Author (Wang) /CreationDate (D:20101231) >>\n%%EOF');
  const pathA = path.join(folder, 'A.txt');
  jobs.push({ id: 'job', status: 'completed', filename: 'A.txt', path: pathA, finishedAt: '2026-12-12T01:00:00Z',
    book: { title: 'A', format: 'TXT', language: 'ja' } });
  await library.sync();
  const result = await importer.start([folder], 'link');
  assert.equal(result.added, 2);
  assert.equal(result.duplicate, 1);
  const { items } = await library.list({ sort: 'title', direction: 'asc' });
  assert.deepEqual(items.map(book => book.title), ['A', 'B', 'End']);
  assert.equal(items[2].author, 'Wang');
  assert.equal(items[2].year, '2010');
  assert.equal(items[0].source, 'download');
  assert.equal(items[2].mode, 'link');
  assert.equal(items[2].canTrash, false);
  assert.equal(await library.resolveTrashable(items[2].id), null);
  assert.equal((await library.list({ sort: 'bytes' })).items[0].id, items[2].id);
  assert.equal((await library.list({ language: '日语' })).total, 1);
  assert.equal((await library.list({ syncStatus: 'synced' }, new Map([[items[1].id, 'synced']]))).total, 1);
  await library.markOpened(items[1].id);
  assert.equal((await library.list({ sort: 'openedAt' })).items[0].id, items[1].id);
  await rename(path.join(folder, 'C.pdf'), path.join(folder, 'D.pdf'));
  assert.equal((await library.list({ availability: 'missing' })).total, 1);
  await library.relink(items[2].id, path.join(folder, 'D.pdf'));
  assert.equal((await library.list({ availability: 'missing' })).total, 0);
  assert.deepEqual(await library.remove([items[0].id, items[1].id]), { removed: 2 });
  assert.match(await readFile(pathA, 'utf8'), /作者/);
  assert.match(await readFile(path.join(folder, 'B.txt'), 'utf8'), /第二本/);
  const restarted = await createLocalLibrary(options);
  assert.equal((await restarted.list()).total, 1);
  assert.equal(await restarted.idForJob('job'), null);
  assert.equal((await importer.start([pathA], 'link')).added, 1);
});

test('read FB2 and Kindle metadata, embedded covers, UTF-16 TXT labels and a DJVU filename', async t => {
  const { folder, importer, file, library } = await fixture(t);
  const picture = PNG.sync.write(new PNG({ width: 3, height: 5 }));
  await file('小说.fb2', '<FictionBook xmlns:l="http://www.w3.org/1999/xlink"><description><title-info>' +
    '<book-title>随笔</book-title><author><nickname>甲</nickname></author><lang>zh</lang>' +
    '<coverpage><image l:href="#front"/></coverpage></title-info><publish-info><publisher>南方</publisher>' +
    '<year>1990</year></publish-info></description><body/><binary id="front">' + picture.toString('base64') + '</binary></FictionBook>');
  await file('旧版.txt', Buffer.from('\ufeff书名：随笔\n作者：甲\n语言：zh-CN\n', 'utf16le'));
  await file('讲义 - 王先生.djv', 'AT&TFORM0000DJVU');
  for (const format of ['mobi', 'azw3']) {
    const header = Buffer.alloc(600);
    header.write('BOOKMOBI', 60);
    header.writeUInt16BE(2, 76);
    header.writeUInt32BE(100, 78);
    header.writeUInt32BE(600, 86);
    header.write('MOBI', 116);
    header.writeUInt32BE(232, 120);
    header.writeUInt32BE(65001, 128);
    header.writeUInt32BE(1, 208);
    header.write('EXTH', 348);
    const records = [[100, '作者乙'], [503, '标题 ' + format], [524, 'en'], [201, Buffer.alloc(4)]];
    header.writeUInt32BE(records.length, 356);
    let at = 360;
    for (const [code, value] of records) {
      const data = Buffer.from(value);
      header.writeUInt32BE(code, at);
      header.writeUInt32BE(data.length + 8, at + 4);
      data.copy(header, at + 8);
      at += data.length + 8;
    }
    header.writeUInt32BE(at - 348, 352);
    await file('书.' + format, Buffer.concat([header, picture]));
  }
  assert.equal((await importer.start([folder], 'link')).added, 5);
  const { items } = await library.list();
  for (const item of items) {
    if (item.format === 'DJVU') {
      assert.equal(item.title, '讲义');
      assert.equal(item.author, '王先生');
      continue;
    }
    const kindle = ['MOBI', 'AZW3'].includes(item.format);
    assert.equal(item.title, kindle ? '标题 ' + item.format.toLowerCase() : '随笔');
    assert.equal(item.author, kindle ? '作者乙' : '甲');
    assert.equal(item.languageLabel, kindle ? '英语' : '中文');
    if (item.format !== 'TXT') assert.ok((await library.cover(item.id))?.image);
  }
});

test('stop import retains finished items, never follows directory links and never overwrites files', async t => {
  const { library, folder, importer, file, books } = await fixture(t);
  await file('test.txt', '原书');
  await file('other.txt', '另一本');
  await mkdir(path.join(books, '本地导入'), { recursive: true });
  await writeFile(path.join(books, '本地导入', 'test.txt'), '已有文件');
  const result = await importer.start([path.join(folder, 'other.txt'), path.join(folder, 'test.txt')], 'copy', update => {
    if (update.current === 2) importer.cancel();
  });
  assert.equal(result.cancelled, true);
  assert.equal(result.added, 1);
  assert.equal((await library.list()).items[0].filename, 'test (2).txt');
  assert.equal(await readFile(path.join(books, '本地导入', 'test.txt'), 'utf8'), '已有文件');
  assert.equal((await readdir(path.join(books, '本地导入'))).length, 2);
  await symlink(books, path.join(folder, 'outside'), process.platform === 'win32' ? 'junction' : 'dir');
  const remaining = await importer.start([folder], 'link');
  assert.equal(remaining.added, 1);
  assert.equal(remaining.duplicate, 1);
});

test('native import only, cross-page selection, batch conversion and two-format export use a single directory grant', async t => {
  const { folder, file, start } = await fixture(t);
  for (let i = 0; i < 34; i++) await file('书 ' + i + '.txt', '测试内容 ' + i);
  const service = await start();
  const post = async (route, data) => {
    const response = await fetch(service.origin + '/api/' + route, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-local-client': '1' }, body: JSON.stringify(data),
    });
    return { status: response.status, ...await response.json() };
  };
  assert.equal((await post('library/import', { roots: [folder] })).status, 404);
  assert.equal((await service.importLibraryBooks([folder], 'link')).added, 34);
  const { items } = await post('library/selection', { format: 'TXT', source: 'local' });
  assert.equal(items.length, 34);
  const ids = items.slice(0, 2).map(item => item.id);
  const selected = await service.selectExportDirectory(folder);
  const batch = { ids, format: 'EXPORT', destinationId: selected.selectionId, exportFormats: ['markdown', 'jsonl'] };
  const exports = await post('conversions/batch', batch);
  assert.ok(exports.results.every(row => row.jobId));
  assert.equal((await post('conversions/batch', batch)).status, 400);
  const converted = await post('conversions/batch', { ids, format: 'EPUB' });
  assert.ok(converted.results.every(row => row.jobId));
  for (let i = 0; i < 250; i++) {
    const { jobs } = await (await fetch(service.origin + '/api/conversions')).json();
    if (jobs.every(row => row.status === 'completed')) {
      assert.equal(jobs.length, 4);
      assert.equal((await post('library/selection', { version: 'converted' })).items.length, 2);
      assert.equal((await post('library/remove', { ids })).removed, 2);
      return;
    }
    if (jobs.some(row => row.status === 'failed')) assert.fail(JSON.stringify(jobs));
    await delay(40);
  }
  assert.fail('batch did not complete');
});
