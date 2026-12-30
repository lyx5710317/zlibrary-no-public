import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { declaredBytes, findExistingDownload } from '../src/existing-download.js';
import { bookFilename, booklistFolder, publishDownload } from '../src/download-name.js';
import { LibraryProvider } from '../src/provider.js';

const book = { title: 'Fixture Book', author: 'Test Author', year: '2020', format: 'EPUB', size: '1 MB' };

test('bookFilename uses title(author)-year and omits missing metadata cleanly', () => {
  assert.equal(bookFilename(book), 'Fixture Book(Test Author)-2020.epub');
  assert.equal(bookFilename({ title: '红楼梦', author: '曹雪芹', format: 'PDF' }), '红楼梦(曹雪芹).pdf');
  assert.equal(bookFilename({ title: '红楼梦', year: '1791', format: 'PDF' }), '红楼梦-1791.pdf');
  assert.equal(bookFilename({ title: '红楼梦', format: 'PDF' }), '红楼梦.pdf');
});

test('declaredBytes parses common website sizes', () => {
  assert.equal(declaredBytes('4.28 MB'), Math.round(4.28 * 1024 ** 2));
  assert.equal(declaredBytes('1,024 KB'), 1024 * 1024);
  assert.equal(declaredBytes(''), 0);
});

test('long Unicode book titles, author names and booklist paths keep valid characters', () => {
  for (const metadata of [
    { title: 'a'.repeat(174) + '📖', format: 'EPUB' },
    { title: '书', author: 'a'.repeat(63) + '📖', year: 'b'.repeat(23) + '📖', format: 'PDF' },
  ]) {
    const name = bookFilename(metadata);
    assert.ok(name.isWellFormed());
    assert.doesNotMatch(name, /\uFFFD/u);
  }
  const title = '书目.'.repeat(53);
  const folder = booklistFolder(title);
  assert.ok(Buffer.byteLength(folder) <= 255);
  assert.notEqual(folder, booklistFolder(title + '二'));
  assert.equal(booklistFolder(folder), folder);
});

test('findExistingDownload reuses a valid current canonical or numbered file', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'zlib-existing-'));
  try {
    const payload = Buffer.alloc(1024 * 1024); payload.set([0x50, 0x4b, 0x03, 0x04]);
    await writeFile(path.join(directory, 'Fixture Book(Test Author)-2020 (2).epub'), payload);
    assert.deepEqual(await findExistingDownload(directory, book), { filename: 'Fixture Book(Test Author)-2020 (2).epub', bytes: payload.length, reused: true });
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('multibyte paths leave room for numbered temporary files and retain historical reuse', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'zlib-long-name-'));
  const metadata = { title: '阅读'.repeat(37) + '📖', format: 'PDF' };
  const originalFilename = bookFilename(metadata);
  const payload = Buffer.from('%PDF-fixture');
  try {
    assert.ok(Buffer.byteLength(`${originalFilename}.${randomUUID()}.part`) > 255);
    await writeFile(path.join(directory, originalFilename), payload);
    assert.equal((await findExistingDownload(directory, metadata)).filename, originalFilename);

    const stage = async name => {
      const temp = path.join(directory, randomUUID() + '.part');
      await writeFile(temp, payload);
      return (await publishDownload(temp, name, payload.length, new AbortController().signal)).filename;
    };
    const filename = await stage(originalFilename);
    const numbered = await stage(originalFilename);
    assert.notEqual(filename, originalFilename);
    assert.match(numbered, / \(2\)\.pdf$/);
    assert.ok(Buffer.byteLength(`${numbered}.${randomUUID()}.part`) <= 255);
    assert.doesNotMatch(filename, /\uFFFD/u);
    const differentTitle = await stage(bookFilename({ ...metadata, title: metadata.title + '二' }));
    assert.doesNotMatch(differentTitle, / \(\d+\)\.pdf$/);
    assert.equal((await findExistingDownload(directory, metadata)).filename, filename);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('findExistingDownload rejects a wrong signature or implausible size', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'zlib-existing-'));
  try {
    await writeFile(path.join(directory, 'Fixture Book(Test Author)-2020.epub'), Buffer.alloc(1024 * 1024));
    await writeFile(path.join(directory, 'Fixture Book(Test Author)-2020 (2).epub'), Buffer.from([0x50, 0x4b, 0x03, 0x04]));
    assert.equal(await findExistingDownload(directory, book), null);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('provider skips the website and browser when a verified file already exists', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'zlib-existing-'));
  try {
    const payload = Buffer.alloc(1024 * 1024); payload.set([0x50, 0x4b, 0x03, 0x04]);
    await writeFile(path.join(directory, 'Fixture Book - Test Author.epub'), payload);
    const provider = new LibraryProvider({
      getSettings: () => { throw new Error('website should not be opened'); },
      dataDir: directory,
      demo: false,
      headless: true,
    });
    const updates = [];
    const result = await provider.download(book, directory, new AbortController().signal, update => updates.push(update));
    assert.deepEqual(result, { filename: 'Fixture Book - Test Author.epub', bytes: payload.length, reused: true });
    assert.equal(provider.context, null);
    assert.equal(updates.at(-1).message, '文件已存在，已跳过下载');
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('reuses decomposed Finder filenames, preserving the actual spelling and numbered suffix', async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'zlib-finder-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const metadata = { title: 'Café de Flore', author: 'André', format: 'PDF' };
  const filename = 'Café de Flore(André) (2).pdf'.normalize('NFD');
  await writeFile(path.join(directory, filename), '%PDF-book');
  const result = await findExistingDownload(directory, metadata);
  assert.equal(result?.filename, filename);
});

test('an invalid AZW3 payload cannot be marked as an existing book', async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'zlib-kindle-existing-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const metadata = { title: 'Existing', format: 'AZW3' };
  const filename = bookFilename(metadata);
  const file = path.join(directory, filename);
  await writeFile(file, '<html>Not an ebook</html>');
  assert.equal(await findExistingDownload(directory, metadata), null);
  const payload = Buffer.alloc(120);
  payload.write('BOOKMOBI', 60);
  await writeFile(file, payload);
  assert.equal((await findExistingDownload(directory, metadata)).filename, filename);
});

test('cancelling on publication rolls back only unchanged downloads and leaves no staging files', async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'zlib-cancel-save-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const provider = new LibraryProvider({ demo: true, dataDir: directory });
  const filename = bookFilename(book, '', { demo: true });
  for (const replace of [false, true]) {
    const controller = new AbortController();
    await assert.rejects(provider.download(book, directory, controller.signal, () => {
      if (replace) writeFileSync(path.join(directory, filename), 'user file');
      controller.abort();
    }), { name: 'AbortError' });
    assert.deepEqual(await readdir(directory), replace ? [filename] : []);
  }
  assert.equal(await readFile(path.join(directory, filename), 'utf8'), 'user file');
});
