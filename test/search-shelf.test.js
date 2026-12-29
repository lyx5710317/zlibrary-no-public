import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { searchShelf } from '../src/search-shelf.js';

const site = 'https://books.example.org';
const book = { url: site + '/book/1/abc?ticket=private#chapter', title: 'One', format: 'EPUB',
  cover: site + '/private.jpg', session: 'private' };
async function fixture(t) {
  const data = await mkdtemp(path.join(tmpdir(), 'search-shelf-'));
  t.after(() => rm(data, { recursive: true, force: true }));
  return { data, file: path.join(data, 'search-shelf.json'), shelf: await searchShelf(data) };
}

test('saved editions retain only public details across restart and survive a failed write request', async t => {
  const { data, file, shelf } = await fixture(t);
  await shelf.update({ action: 'save', book }, site);
  await assert.rejects(shelf.update({ action: 'save', book }, 'https://different.example.org'), /当前站点/);
  await Promise.all([shelf.update({ action: 'save', book: { ...book, title: 'New' } }, site),
    shelf.update({ action: 'save', book: { ...book, format: 'PDF' } }, site)]);
  await shelf.flush();
  assert.doesNotMatch(await readFile(file, 'utf8'), /private|ticket|chapter|session|cover/);
  const reopened = await searchShelf(data);
  const books = reopened.read().later;
  assert.deepEqual(books.map(b => b.format), ['PDF', 'EPUB']);
  assert.equal(books[1].title, 'New');
  await reopened.update({ action: 'remove', url: books[0].url, format: 'PDF' });
  assert.deepEqual(reopened.read().later, [books[1]]);
});

test('recent terms persist without any implicit search restrictions', async t => {
  const { data, file, shelf } = await fixture(t);
  const filters = { language: 'english', yearFrom: '1999', format: 'epub' };
  await Promise.all('12345673'.split('').map(term => shelf.update({ action: 'search', term, filters })));
  assert.doesNotMatch(await readFile(file, 'utf8'), /filters|grouped|onlyNew/);
  await writeFile(file, JSON.stringify({ ...shelf.read(), filters, grouped: true, onlyNew: true }));
  const reopened = await searchShelf(data);
  assert.deepEqual(reopened.read(), { later: [], history: ['3', '7', '6', '5', '4', '2'] });
  await reopened.update({ action: 'forget', term: '7' });
  assert.deepEqual(reopened.read().history, ['3', '6', '5', '4', '2']);
  await reopened.update({ action: 'clear' });
  assert.deepEqual((await searchShelf(data)).read(), { later: [], history: [] });
});

test('corrupt saved search files are not overwritten', async t => {
  const { data, file } = await fixture(t);
  await writeFile(file, '{"later":');
  await assert.rejects(searchShelf(data), /原文件已保留/);
  assert.equal(await readFile(file, 'utf8'), '{"later":');
});
