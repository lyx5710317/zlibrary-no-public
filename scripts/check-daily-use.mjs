import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { startLibrary } from '../src/server.js';
import { defaultSite } from '../src/site-trust.js';

const root = await realpath(tmpdir());
const dir = await mkdtemp(path.join(root, 'zlib-daily-'));
assert.equal(path.dirname(dir), root);
let app, browser;
try {
  app = await startLibrary({ demo: true, dataDir: path.join(dir, 'data'), defaultDirectory: path.join(dir, 'books') });
  browser = await chromium.launch({ channel: 'chrome', headless: true });
  const context = await browser.newContext({ viewport: { width: 1024, height: 768 } });
  await context.route('**/*', route => new URL(route.request().url()).origin === app.origin ? route.fallback() : route.abort());
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  const books = ['EPUB', 'PDF', 'MOBI'].map((format, i) => ({
    title: i < 2 ? 'The book' : 'Other', author: 'Author', id: '/book/' + i, url: defaultSite + '/book/' + i, format
  }));
  const requests = [];
  await page.route('**/api/search', route => {
    const request = route.request().postDataJSON();
    requests.push(request);
    const matches = books.filter(b => !request.filters.format || b.format === request.filters.format);
    return route.fulfill({ json: { books: matches, page: 1, hasNext: false } });
  });
  await page.route('**/api/library/known', route => route.fulfill({ json: { books: [books[0]] } }));
  const onSave = action => page.waitForResponse(r => r.url().endsWith('/api/search/shelf') &&
    r.request().method() === 'POST' && r.request().postDataJSON().action === action && r.ok());
  const filters = async () => {
    if (!await page.isVisible('#search-filters')) await page.click('#toggle-filters');
  };
  await page.goto(app.origin);
  assert.equal(await page.locator('#list-filters input[type=checkbox]').count(), 0);
  assert.equal(await page.locator('#group-results, #only-new').count(), 0);
  const submit = () => Promise.all([onSave('search'), page.click('#search-submit')]);
  const visible = page.locator('#book-grid .book-card:visible .format-tag');
  const unrestricted = { format: '', language: '', yearFrom: '', yearTo: '' };
  await page.fill('#query', 'testing');
  await submit();
  await page.waitForSelector('#book-grid .local-edition:visible');
  assert.deepEqual(requests.at(-1).filters, unrestricted);
  assert.deepEqual(await visible.allTextContents(), ['EPUB', 'PDF', 'MOBI']);
  await page.click('[data-edition-group="0"]');
  assert.equal(await page.locator('#edition-comparison-rows .edition-option').count(), 2);
  await page.check('#select-all');
  assert.equal(await page.textContent('#selected-count'), '3');
  await Promise.all([onSave('save'), page.click('[data-later-index="1"]')]);
  await page.waitForSelector('[data-later-index="1"][aria-pressed=true]');
  await filters();
  const format = page.locator('#search-filters [name=format]');
  await format.selectOption('PDF');
  await page.fill('#search-filters [name=yearFrom]', '1890');
  await page.selectOption('#search-filters [name=language]', 'english');
  await submit();
  assert.deepEqual(requests.at(-1).filters, { ...unrestricted, format: 'PDF', yearFrom: '1890', language: 'english' });
  assert.deepEqual(await visible.allTextContents(), ['PDF']);
  await page.fill('#query', 'another title');
  assert.equal(await page.locator('#filter-summary button').count(), 0);
  await submit();
  assert.deepEqual(requests.at(-1).filters, unrestricted);
  assert.deepEqual(await visible.allTextContents(), ['EPUB', 'PDF', 'MOBI']);
  await format.selectOption('EPUB');
  await submit();
  assert.deepEqual(await visible.allTextContents(), ['EPUB']);
  await page.reload();
  await page.waitForSelector('#recent-searches button');
  assert.equal(await format.inputValue(), '');
  assert.equal(await page.inputValue('#search-filters [name=yearFrom]'), '');
  await page.click('#show-later');
  await page.waitForSelector('#later-list .later-row');
  assert.match(await page.textContent('#later-list'), /The book.*PDF/);
  await Promise.all([onSave('remove'), page.locator('#later-list button').last().click()]);
  await page.click('#close-later');
  await Promise.all([onSave('forget'), page.click('#recent-searches button[aria-label]')]);
  await Promise.all([onSave('clear'), page.click('#recent-searches > button')]);
  await filters();
  await format.selectOption('PDF');
  await page.click('#reset-filters');
  assert.equal(await format.inputValue(), '');
  await page.reload({ waitUntil: 'networkidle' });
  assert.equal(await page.inputValue('#search-filters [name=yearFrom]'), '');
  assert.equal(await page.isVisible('#recent-searches'), false);
  assert.doesNotMatch(await page.textContent('#show-later'), /1/);
  assert.deepEqual(errors, []);
  console.log('PASS daily use: source order, all editions, local badges, opt-in filters, new keywords, bookmarks and history');
} finally {
  await browser?.close();
  await app?.close();
  await rm(dir, { recursive: true, force: true });
}
