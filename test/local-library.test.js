import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { buffer } from 'node:stream/consumers';
import { test } from 'node:test';
import yazl from 'yazl';
import { createLocalLibrary, inspectLibraryImport, inspectLocalConversionSource } from '../src/local-library.js';

const pdf = '%PDF-1.7\n演示用书页\n%%EOF\n';
const rootUrl = 'https://books.example';

test('a repacked EPUB needs the correct type and a readable package with real spine entries', async t => {
  const { dataDir } = await fixture(t);
  const file = path.join(dataDir, 'repacked.epub');
  async function make({ mime = 'application/epub+zip', href = 'chapter.xhtml', duplicate = false, container = true } = {}) {
    const zip = new yazl.ZipFile();
    const result = buffer(zip.outputStream);
    const add = (name, content) => zip.addBuffer(Buffer.from(content), name, { compress: name !== 'mimetype' });
    add('notice.txt', 'Repacked');
    add('OPS/chapter.xhtml', '<html><body>Chapter one</body></html>');
    add('OPS/book.opf', '<package><manifest><item id="c" href="' + href + '"/></manifest><spine><itemref idref="c"/></spine></package>');
    if (container) add('META-INF/container.xml', '<container><rootfiles><rootfile full-path="OPS/book.opf"/></rootfiles></container>');
    add('mimetype', mime);
    if (duplicate) add('mimetype', mime);
    zip.end();
    await writeFile(file, await result);
  }
  await make();
  assert.equal((await inspectLibraryImport(file)).format, 'EPUB');
  assert.equal((await inspectLocalConversionSource(file)).format, 'EPUB');
  for (const bad of [{ mime: 'application/zip' }, { container: false }, { duplicate: true },
    { href: 'missing.xhtml' }, { href: 'https://example.invalid/chapter.xhtml' }]) {
    await make(bad);
    assert.equal(await inspectLibraryImport(file), null);
  }
});

async function fixture(t) {
  const temp = await realpath(tmpdir());
  const dataDir = await mkdtemp(path.join(temp, 'zlibrary-index-test-'));
  t.after(async () => {
    assert.equal(path.dirname(await realpath(dataDir)), temp);
    await rm(dataDir, { recursive: true, force: true });
  });
  const jobs = [];
  const options = { dataDir, getJobs: () => jobs, filePath: job => job.path };
  return { dataDir, jobs, options };
}

function completed(file, id, format = 'PDF', extra = {}) {
  const book = { url: rootUrl + '/book/' + id + '/title', title: '阅读手册 ' + id, author: '演示作者', year: '2022', format, ...extra };
  return { id, status: 'completed', path: file, filename: path.basename(file), finishedAt: '2026-11-12T00:00:00.000Z', book };
}

test('backfills, deduplicates one physical path and keeps the saved index after queue history is deleted', async t => {
  const { dataDir, jobs, options } = await fixture(t);
  const file = path.join(dataDir, 'saved.pdf');
  await writeFile(file, pdf);
  jobs.push(completed(file, '123'), { ...completed(file, '456'), reused: true, finishedAt: '2026-11-13T00:00:00.000Z' },
    { ...completed(file, '789'), status: 'failed' });
  const beforeIndexing = Date.now();
  const library = await createLocalLibrary(options);
  const list = await library.list({ query: '演示作者', format: 'pdf' });
  assert.equal(list.total, 1);
  assert.equal(list.items[0].title, '阅读手册 123');
  assert.equal(list.items[0].availability, 'available');
  assert.equal(list.items[0].filename, 'saved.pdf');
  assert.equal(list.items[0].downloadedAt, jobs[0].finishedAt);
  assert.ok(Date.parse(list.items[0].addedAt) >= beforeIndexing);
  assert.equal(list.items[0].addedAtEstimated, false);
  assert.equal(Object.hasOwn(list.items[0], 'file'), false);
  const id = list.items[0].id;
  assert.equal(await library.sync(), false);
  jobs.length = 0;
  const restarted = await createLocalLibrary(options);
  assert.equal(list.items[0].canTrash, true);
  assert.deepEqual((await restarted.list()).items[0], { ...list.items[0], canTrash: false });
  assert.equal((await restarted.list({}, new Map(), true)).items[0].canTrash, false);
  assert.equal(await restarted.resolveTrashable(id), null);
  assert.equal((await restarted.resolve(id)).file, await realpath(file));
  assert.deepEqual(await restarted.known([{ url: rootUrl + '/book/456/changed-name?query=other', format: 'PDF' }]), [
    { url: rootUrl + '/book/456/changed-name?query=other', format: 'PDF' },
  ]);
  assert.deepEqual(await restarted.known([
    { url: rootUrl + '/book/456/changed-name', format: 'EPUB' },
    { url: 'https://other.example/book/456/changed-name', format: 'PDF' },
    { url: rootUrl + '/book/789/changed-name', format: 'PDF' },
  ]), []);
});

test('matching queue paths cannot authorize trashing reused or linked originals', async t => {
  const { dataDir, jobs, options } = await fixture(t);
  for (const flags of [{ reused: true }, { linkedFile: true }, { reused: true, linkedFile: true }]) {
    const id = String(jobs.length);
    const file = path.join(dataDir, id + '.pdf');
    await writeFile(file, pdf);
    jobs.push({ ...completed(file, id), ...flags });
  }
  const library = await createLocalLibrary(options);
  const { items } = await library.list();
  assert.equal(items.length, jobs.length);
  for (const { id, canTrash } of items) {
    assert.equal(canTrash, false);
    assert.equal(await library.resolveTrashable(id), null);
    assert.equal(await library.trash(id, await library.resolve(id), () => assert.fail()), false);
  }
});

test('recovers legacy download times from completed transfers and keeps estimated addition times distinct', async t => {
  const { dataDir, jobs, options } = await fixture(t);
  const completedAt = '2026-11-14T11:00:00.000Z';
  const entries = ['downloaded', 'reused', 'no-history'].map(job => ({
    id: randomUUID(), file: null, filename: job + '.pdf', title: job, format: 'PDF',
    author: '', year: '', language: '', jobs: [job], editions: [], completedAt,
  }));
  jobs.push(completed('downloaded.pdf', 'downloaded'), { ...completed('reused.pdf', 'reused'), reused: true });
  const downloadedAt = jobs[0].finishedAt;
  await writeFile(path.join(dataDir, 'local-library.json'), JSON.stringify({ version: 1, entries }));

  await createLocalLibrary(options);
  jobs.length = 0;
  const restarted = await createLocalLibrary(options);
  const { items } = await restarted.list();
  for (const item of items) {
    assert.equal(item.addedAt, completedAt);
    assert.equal(item.addedAtEstimated, true);
    assert.equal(item.downloadedAt, item.title === 'downloaded' ? downloadedAt : null);
  }
  assert.equal(items.length, entries.length);
});

test('download lookups reuse the catalog and register only the requested newly completed book', async t => {
  const { dataDir, jobs, options } = await fixture(t);
  let queueReads = 0;
  options.getJobs = () => { queueReads++; return jobs; };
  for (const id of ['1', '2', '3']) await writeFile(path.join(dataDir, `${id}.pdf`), pdf);
  jobs.push(completed(path.join(dataDir, '1.pdf'), '1'));
  const library = await createLocalLibrary(options);
  const readsAfterStartup = queueReads;
  const firstId = await library.idForJob('1');
  assert.equal(await library.idForJob('1'), firstId);
  assert.equal(queueReads, readsAfterStartup);

  jobs.push(completed(path.join(dataDir, '2.pdf'), '2'), completed(path.join(dataDir, '3.pdf'), '3'));
  const secondId = await library.idForJob('2');
  assert.ok(secondId && secondId !== firstId);
  assert.equal(queueReads, readsAfterStartup + 1);
  const saved = JSON.parse(await readFile(path.join(dataDir, 'local-library.json'), 'utf8'));
  assert.deepEqual(new Set(saved.entries.map(item => item.id)), new Set([firstId, secondId]));
  assert.ok(await library.idForJob('3'));
});

test('a moved book remains visible and accepts a format-verified relink that survives restart', async t => {
  const { dataDir, jobs, options } = await fixture(t);
  const file = path.join(dataDir, 'original.pdf');
  const moved = path.join(dataDir, 'moved.pdf');
  const disguised = path.join(dataDir, 'disguised.pdf');
  await writeFile(file, pdf);
  await writeFile(disguised, '<html>访问页面</html>');
  jobs.push(completed(file, '5'));
  const library = await createLocalLibrary(options);
  const id = (await library.list()).items[0].id;
  assert.equal((await library.resolveTrashable(id)).file, await realpath(file));
  await writeFile(file, '<html>bad</html>');
  assert.equal((await library.list()).items[0].availability, 'invalid');
  await writeFile(file, pdf);
  assert.equal((await library.list()).items[0].availability, 'available');
  await rename(file, moved);
  assert.equal((await library.list()).items[0].availability, 'missing');
  assert.equal(await library.resolve(id), null);
  assert.equal((await library.findExisting([jobs[0].book])).size, 0);
  await assert.rejects(library.relink(id, disguised), /文件格式不匹配/);
  assert.equal(await library.relink(id, moved), true);
  const restarted = await createLocalLibrary(options);
  assert.equal((await restarted.list()).items[0].filename, 'moved.pdf');
  assert.equal(await restarted.resolveTrashable(id), null);
  assert.equal((await restarted.resolve(id)).file, await realpath(moved));
  assert.equal((await restarted.findExisting([jobs[0].book])).get(jobs[0].book.url).file, await realpath(moved));
});

test('registers a validated conversion once without treating it as the original website edition', async t => {
  const { dataDir, jobs, options } = await fixture(t);
  const input = path.join(dataDir, '原书.pdf');
  const output = path.join(dataDir, '派生版本.txt');
  const original = completed(input, 'converted', 'PDF', { language: 'chinese' });
  await writeFile(input, pdf);
  jobs.push(original);
  const library = await createLocalLibrary(options);
  const sourceId = await library.idForJob(original.id);
  const source = await library.conversionSource(sourceId);
  assert.equal(source.file, await realpath(input));
  assert.deepEqual({ title: source.title, author: source.author, year: source.year, language: source.language }, {
    title: original.book.title, author: original.book.author, year: '2022', language: 'chinese',
  });

  const registration = { sourceId, jobId: randomUUID(), file: output, format: 'TXT' };
  await writeFile(output, Buffer.from([0, 1, 2]));
  await assert.rejects(library.addDerived(registration), /转换文件格式不匹配/);
  assert.equal(await library.derivedIdForJob(registration.jobId), null);
  await writeFile(output, '转换后的正文。');
  const [id, duplicate] = await Promise.all([library.addDerived(registration), library.addDerived(registration)]);
  assert.equal(duplicate, id);
  await assert.rejects(library.addDerived({ ...registration, jobId: randomUUID() }), /已关联/);
  await assert.rejects(library.addDerived({ ...registration, format: 'EPUB' }), /不匹配/);
  assert.equal((await library.resolve(id)).file, await realpath(output));

  const { items } = await library.list({ query: original.book.title, format: 'TXT' });
  assert.equal(items.length, 1);
  assert.equal(items[0].derivedFrom, sourceId);
  assert.equal(items[0].author, original.book.author);
  assert.ok(Number.isFinite(Date.parse(items[0].addedAt)));
  assert.equal(items[0].addedAtEstimated, false);
  assert.equal(items[0].downloadedAt, null);
  assert.equal(Object.hasOwn(items[0], 'conversionJobId'), false);
  assert.deepEqual(await library.known([{ ...original.book, format: 'TXT' }]), []);
  assert.equal((await library.findExisting([original.book])).get(original.book.url).file, await realpath(input));

  await rename(output, path.join(dataDir, '移动后的派生版本.txt'));
  const restarted = await createLocalLibrary(options);
  assert.equal(await restarted.resolve(id), null);
  assert.equal(await restarted.derivedIdForJob(registration.jobId), id);
  assert.equal(await restarted.addDerived(registration), id);
  assert.equal((await restarted.list()).total, 2);
  const detail = await restarted.bookDetails(id);
  assert.equal(detail.book.availability, 'missing');
  assert.equal(detail.book.conversionJobId, registration.jobId);
  assert.equal(detail.lineage.original.id, sourceId);

  const demo = await createLocalLibrary({ ...options, dataDir: path.join(dataDir, 'demo'), demo: true, getJobs: () => [] });
  assert.equal(await demo.conversionSource(sourceId), null);
  assert.equal(await demo.derivedIdForJob(registration.jobId), null);
  await assert.rejects(demo.addDerived(registration), /演示模式/);
});

test('reads unindexed local conversion sources and only registers the validated output', async t => {
  const { dataDir, options } = await fixture(t);
  const input = path.join(dataDir, '我的书 扫描件.PDF');
  const disguising = path.join(dataDir, '不是 EPUB.epub');
  const unrecognized = path.join(dataDir, '只支持部分格式.mobi');
  const fb2 = path.join(dataDir, '书稿.fb2');
  const output = path.join(dataDir, '我的书 - 转换.txt');
  await Promise.all([writeFile(input, pdf), writeFile(disguising, '内容有误'),
    writeFile(unrecognized, '<FictionBook></FictionBook>'), writeFile(fb2, '<FictionBook></FictionBook>'),
    writeFile(output, '转换后的正文。')]);

  assert.equal(await inspectLocalConversionSource('relative.pdf'), null);
  assert.equal(await inspectLocalConversionSource(disguising), null);
  assert.equal(await inspectLocalConversionSource(unrecognized), null);
  assert.equal((await inspectLocalConversionSource(fb2)).format, 'FB2');
  const source = await inspectLocalConversionSource(input);
  assert.equal(source.file, await realpath(input));
  assert.equal(source.format, 'PDF');
  assert.equal(source.title, '我的书 扫描件');
  assert.equal(source.bytes, Buffer.byteLength(pdf));
  assert.equal((await inspectLocalConversionSource(output)).format, 'TXT');

  const library = await createLocalLibrary(options);
  assert.equal((await library.list()).total, 0);
  const request = { sourceTitle: source.title, jobId: randomUUID(), file: output, format: 'TXT' };
  const [id, repeated] = await Promise.all([library.addDerived(request), library.addDerived(request)]);
  assert.equal(id, repeated);
  assert.equal(await readFile(input, 'utf8'), pdf);
  const saved = JSON.parse(await readFile(path.join(dataDir, 'local-library.json'), 'utf8'));
  assert.equal(saved.entries.length, 1);
  assert.equal(saved.entries[0].localConversionJobId, request.jobId);
  assert.equal(Object.hasOwn(saved.entries[0], 'conversionJobId'), false);
  assert.equal(Object.hasOwn(saved.entries[0], 'derivedFrom'), false);

  const restarted = await createLocalLibrary(options);
  assert.deepEqual((await restarted.list()).items.map(({ id, title, converted }) => ({ id, title, converted })),
    [{ id, title: source.title, converted: true }]);
  assert.equal(await restarted.derivedIdForJob(request.jobId), id);
  assert.equal((await restarted.resolve(id)).file, await realpath(output));
  const detail = await restarted.bookDetails(id);
  assert.equal(detail.book.converted, true);
  assert.equal(detail.lineage.original, null);
  assert.ok(!JSON.stringify(detail).includes(request.jobId));
});

test('book details paginate related versions and resolve older chains without a source entry', async t => {
  const { dataDir, options } = await fixture(t);
  const root = randomUUID();
  const entry = (data = {}) => ({
    id: randomUUID(), title: '版本测试', format: 'TXT', file: null, filename: '书稿.txt', author: '', year: '',
    language: '', completedAt: '', jobs: [], editions: [], ...data,
  });
  const versions = Array.from({ length: 33 }, (_, i) => entry({
    derivedFrom: root, conversionJobId: randomUUID(), completedAt: new Date(i * 1000).toISOString(),
  }));
  const latest = entry({ derivedFrom: versions[0].id, conversionJobId: randomUUID(), completedAt: new Date(33_000).toISOString() });
  const orphaned = entry({ derivedFrom: randomUUID(), conversionJobId: randomUUID() });
  await writeFile(path.join(dataDir, 'local-library.json'), JSON.stringify({ version: 1, entries: [
    entry({ id: root }), ...versions, latest, orphaned,
  ] }));
  const library = await createLocalLibrary(options);
  const { lineage } = await library.bookDetails(latest.id, 2);
  assert.equal(lineage.original.id, root);
  assert.equal(lineage.parent.id, versions[0].id);
  assert.equal(lineage.page, 2);
  assert.equal(lineage.pages, 2);
  assert.equal(lineage.total, 33);
  assert.deepEqual(lineage.derived.map(item => item.id), [versions[0].id]);
  const missing = await library.bookDetails(orphaned.id);
  assert.equal(missing.book.availability, 'missing');
  assert.deepEqual(missing.lineage, { original: null, parent: null, derived: [], page: 1, pages: 1, total: 0 });
});

test('uses the successful-save snapshot and treats demo placeholders as their requested edition only in demo mode', async t => {
  const { dataDir, options } = await fixture(t);
  const file = path.join(dataDir, 'Pride.demo.txt');
  await writeFile(file, '演示下载占位文件（不是电子书）\nPride and Prejudice\n');
  const job = completed(file, 'example', 'EPUB');
  const library = await createLocalLibrary({ ...options, demo: true });
  assert.deepEqual(await Promise.all([library.sync([job]), library.sync([job])]), [true, false]);
  const { items } = await library.list({ format: 'DEMO' });
  assert.equal(items.length, 1);
  assert.equal(items[0].availability, 'available');
  assert.equal((await library.known([{ ...job.book, format: 'PDF' }])).length, 0);
  assert.ok((await library.findExisting([job.book])).has(job.book.url));
  const live = await createLocalLibrary(options);
  assert.equal(await live.resolve(items[0].id), null);
});

test('restores the last index backup and archives the corrupted main generation', async t => {
  const { dataDir, options } = await fixture(t);
  const library = await createLocalLibrary(options);
  const a = path.join(dataDir, 'a.pdf');
  const b = path.join(dataDir, 'b.pdf');
  await writeFile(a, pdf);
  await writeFile(b, pdf);
  await library.sync([completed(a, 'a')]);
  await library.sync([completed(b, 'b')]);
  const indexFile = path.join(dataDir, 'local-library.json');
  const corrupt = JSON.parse(await readFile(indexFile, 'utf8'));
  corrupt.entries[0].id = { toString: null };
  const damaged = JSON.stringify(corrupt);
  await writeFile(indexFile, damaged);
  const restarted = await createLocalLibrary(options);
  const contents = await restarted.list();
  assert.equal(contents.total, 1);
  assert.match(contents.warning, /从备份恢复/);
  const archived = (await readdir(dataDir)).find(name => name.startsWith('local-library.json.corrupt-'));
  assert.equal(await readFile(path.join(dataDir, archived), 'utf8'), damaged);
});

test('still backfills readable queue records when the index cannot be opened', async t => {
  const { dataDir, jobs, options } = await fixture(t);
  const file = path.join(dataDir, 'a.pdf');
  await writeFile(file, pdf);
  await mkdir(path.join(dataDir, 'local-library.json'));
  jobs.push(completed(file, 'a'));
  const library = await createLocalLibrary(options);
  const result = await library.list();
  assert.equal(result.items[0].availability, 'available');
  assert.match(result.warning, /暂时无法写入/);
  await assert.rejects(library.relink(result.items[0].id, file), /暂时无法写入/);
});

test('keeps an inaccessible cross-system location private and deduplicates its history', async t => {
  const { dataDir, jobs, options } = await fixture(t);
  const runningOnWindows = process.platform === 'win32';
  const previous = runningOnWindows ? '/Volumes/OldBooks' : 'G:\\OldBooks';
  const foreign = runningOnWindows ? path.posix : path.win32;
  const expected = foreign.join(previous, 'Archived', 'history.pdf');
  for (const id of ['a', 'b']) jobs.push({
    ...completed('history.pdf', id),
    path: null,
    downloadRoot: previous,
    folder: 'Archived',
    foreignDownloadRoot: true,
  });
  const library = await createLocalLibrary(options);
  const list = await library.list();
  assert.equal(list.total, 1);
  assert.equal(list.items[0].availability, 'missing');
  assert.equal(list.items[0].canRelink, true);
  assert.ok(!JSON.stringify(list).includes('OldBooks'));
  assert.equal(await library.resolve(list.items[0].id), null);
  const saved = JSON.parse(await readFile(path.join(dataDir, 'local-library.json'), 'utf8'));
  assert.equal(saved.entries[0].file, expected);
});
