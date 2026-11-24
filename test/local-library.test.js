import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, readdir, realpath, rename, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createLocalLibrary } from '../src/local-library.js';

const pdf = '%PDF-1.7\n演示用书页\n%%EOF\n';
const rootUrl = 'https://books.example';

async function fixture() {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'zlibrary-index-test-'));
  const jobs = [];
  const options = { dataDir, getJobs: () => jobs, filePath: job => job.path };
  return { dataDir, jobs, options };
}

function completed(file, id, format = 'PDF', extra = {}) {
  const book = { url: rootUrl + '/book/' + id + '/title', title: '阅读手册 ' + id, author: '演示作者', year: '2022', format, ...extra };
  return { id, status: 'completed', path: file, filename: path.basename(file), finishedAt: '2026-11-12T00:00:00.000Z', book };
}

test('backfills, deduplicates one physical path and keeps the saved index after queue history is deleted', async () => {
  const { dataDir, jobs, options } = await fixture();
  const file = path.join(dataDir, 'saved.pdf');
  await writeFile(file, pdf);
  jobs.push(completed(file, '123'), completed(file, '456'), { ...completed(file, '789'), status: 'failed' });
  const library = await createLocalLibrary(options);
  const list = await library.list({ query: '演示作者', format: 'pdf' });
  assert.equal(list.total, 1);
  assert.equal(list.items[0].title, '阅读手册 123');
  assert.equal(list.items[0].availability, 'available');
  assert.equal(list.items[0].filename, 'saved.pdf');
  assert.equal(Object.hasOwn(list.items[0], 'file'), false);
  const id = list.items[0].id;
  assert.equal(await library.sync(), false);
  jobs.length = 0;
  const restarted = await createLocalLibrary(options);
  assert.equal((await restarted.list()).items[0].id, id);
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

test('a moved book remains visible and accepts a format-verified relink that survives restart', async () => {
  const { dataDir, jobs, options } = await fixture();
  const file = path.join(dataDir, 'original.pdf');
  const moved = path.join(dataDir, 'moved.pdf');
  const disguised = path.join(dataDir, 'disguised.pdf');
  await writeFile(file, pdf);
  await writeFile(disguised, '<html>访问页面</html>');
  jobs.push(completed(file, '5'));
  const library = await createLocalLibrary(options);
  const id = (await library.list()).items[0].id;
  await rename(file, moved);
  assert.equal((await library.list()).items[0].availability, 'missing');
  assert.equal(await library.resolve(id), null);
  assert.equal((await library.findExisting([jobs[0].book])).size, 0);
  await assert.rejects(library.relink(id, disguised), /文件格式不匹配/);
  assert.equal(await library.relink(id, moved), true);
  const restarted = await createLocalLibrary(options);
  assert.equal((await restarted.list()).items[0].filename, 'moved.pdf');
  assert.equal((await restarted.resolve(id)).file, await realpath(moved));
  assert.equal((await restarted.findExisting([jobs[0].book])).get(jobs[0].book.url).file, await realpath(moved));
});

test('uses the successful-save snapshot and treats demo placeholders as their requested edition only in demo mode', async () => {
  const { dataDir, options } = await fixture();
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

test('restores the last index backup and archives the corrupted main generation', async () => {
  const { dataDir, options } = await fixture();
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

test('still backfills readable queue records when the index cannot be opened', async () => {
  const { dataDir, jobs, options } = await fixture();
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

test('keeps an inaccessible cross-system location private and deduplicates its history', async () => {
  const { dataDir, jobs, options } = await fixture();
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
