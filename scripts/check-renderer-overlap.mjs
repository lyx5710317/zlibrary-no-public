import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { startLibrary } from '../src/server.js';

const tempRoot = await realpath(tmpdir());
const fixture = await mkdtemp(path.join(tempRoot, 'zlib-renderer-overlap-'));
assert.equal(path.dirname(fixture), tempRoot);
let service, browser;
try {
  service = await startLibrary({
    demo: true, dataDir: path.join(fixture, 'data'), defaultDirectory: path.join(fixture, 'books'),
  });
  browser = await chromium.launch({ channel: 'chrome', headless: true });
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.addInitScript(() => {
    window.EventSource = class extends EventTarget {
      constructor() {
        super();
        window.fixtureEvents = this;
        setTimeout(() => this.onopen?.(), 0);
      }
    };
  });
  const nav = name => page.locator(`.nav[data-view="${name}"]`);
  const search = async query => {
    await page.locator('#query').fill(query);
    await page.locator('#search-submit').click();
  };
  await page.goto(service.origin);
  await page.locator('#demo-banner:not([hidden])').waitFor();
  assert.equal(await nav('search').getAttribute('aria-current'), 'page');

  const addStarted = Promise.withResolvers();
  const allowAdd = Promise.withResolvers();
  await page.route('**/api/queue/add', async route => {
    addStarted.resolve(route.request().postDataJSON().books);
    await allowAdd.promise;
    await route.fulfill({ json: { added: 1, skipped: 0 } });
  });
  // A library change can arrive while the first search badge check is still reading.
  const lookupStarted = Promise.withResolvers();
  const finishLookup = Promise.withResolvers();
  let lookups = 0;
  await page.route('**/api/library/known', async route => {
    const { books } = route.request().postDataJSON();
    const index = lookups++;
    if (index === 0) {
      lookupStarted.resolve();
      await finishLookup.promise;
    }
    await route.fulfill({ json: { books: index === 1 ? [books[0]] : [] } });
  });
  await search('a');
  await lookupStarted.promise;
  const notifyLibrary = () => page.evaluate(() => window.fixtureEvents.dispatchEvent(new Event('library')));
  await notifyLibrary();
  finishLookup.resolve();
  const badge = page.locator('.book-card').first().locator('.local-edition');
  await badge.waitFor({ timeout: 5000 });
  await notifyLibrary();
  await badge.waitFor({ state: 'hidden', timeout: 5000 });

  const selected = page.locator('.book-card .cover-check');
  await selected.first().check();
  await page.locator('#download-selected').click();
  assert.equal((await addStarted.promise).length, 1);
  await selected.nth(1).check();
  assert.equal(await page.locator('#download-selected').isDisabled(), true);
  allowAdd.resolve();
  await page.locator('#selected-count').filter({ hasText: /^1$/ }).waitFor();
  assert.equal(await selected.first().isChecked(), false);
  assert.equal(await selected.nth(1).isChecked(), true);

  // A submitted edition can be explicitly re-selected while an old request
  // finishes. A cancelled download still winding down is not a duplicate.
  const resubmitStarted = Promise.withResolvers();
  const resubmitAllowed = Promise.withResolvers();
  await page.route('**/api/queue/add', async route => {
    const { books } = route.request().postDataJSON();
    resubmitStarted.resolve(books);
    await resubmitAllowed.promise;
    await route.fulfill({ json: { added: 1, skipped: 1, failedUrls: [books[0].url] } });
  });
  await selected.first().check();
  await page.locator('#download-selected').click();
  assert.equal((await resubmitStarted.promise).length, 2);
  await selected.first().uncheck();
  await selected.first().check();
  resubmitAllowed.resolve();
  await page.locator('#search-ready-text').filter({ hasText: /未加入|已有任务/ }).waitFor({ timeout: 5000 });
  assert.equal(await selected.first().isChecked(), true);
  assert.equal(await selected.nth(1).isChecked(), true);
  assert.equal(await page.locator('#selected-count').textContent(), '2');
  assert.match(await page.locator('#search-ready-text').textContent(), /未加入/);
  assert.doesNotMatch(await page.locator('#search-ready-text').textContent(), /已有任务/);

  const searchStarted = Promise.withResolvers();
  const allowSearch = Promise.withResolvers();
  await page.route('**/api/search', async route => {
    searchStarted.resolve();
    await allowSearch.promise;
    await route.fulfill({
      json: {
        books: [{ id: 'late', title: '过期搜索结果', url: 'https://demo.example/book/1/late' }],
        page: 1, hasNext: false,
      },
    });
  });
  await search('Walden');
  await searchStarted.promise;
  await nav('settings').click();
  assert.equal(await nav('settings').getAttribute('aria-current'), 'page');
  assert.equal(await nav('search').getAttribute('aria-current'), null);
  await page.locator('#site-url').fill('https://demo.example');
  const saved = page.waitForResponse(response => new URL(response.url()).pathname === '/api/settings');
  page.once('dialog', async dialog => {
    assert.match(dialog.message(), /搜索结果和勾选/);
    await dialog.accept();
  });
  await page.locator('#settings-form button[type="submit"]').click();
  assert.equal((await saved).status(), 200);
  await page.getByText('账号设置已保存', { exact: true }).waitFor();
  await page.locator('#settings-form button[type="submit"]:disabled').waitFor();
  allowSearch.resolve();
  await nav('search').click();
  await page.waitForFunction(() => !document.querySelector('#search-submit').disabled);
  assert.equal(await page.locator('.book-card').count(), 0);
  assert.equal(await page.locator('#results-toolbar').isVisible(), false);

  const oldState = await (await page.request.get(new URL('/api/state', service.origin).href)).json();
  const newQueue = { ...oldState.queue, paused: false };
  const pollStarted = Promise.withResolvers();
  const allowPoll = Promise.withResolvers();
  let polls = 0;
  await page.route('**/api/state', async route => {
    if (++polls === 1) {
      pollStarted.resolve();
      await allowPoll.promise;
      await route.fulfill({ json: oldState });
    } else await route.fulfill({ json: { ...oldState, queue: newQueue } });
  });
  await page.route('**/api/browser/check', route => route.fulfill({ json: { message: '示例会话已检查' } }));
  await page.route('**/api/quota-recovery', route => route.fulfill({ json: { settings: oldState.settings } }));
  await nav('settings').click();
  await page.locator('[data-settings="diagnostics-title"]').click();
  await page.locator('#check-browser').click();
  await pollStarted.promise;
  await page.evaluate(queue => {
    window.fixtureEvents.dispatchEvent(new MessageEvent('queue', { data: JSON.stringify(queue) }));
    window.queueTitles = [];
    const title = document.querySelector('#queue-control-title');
    new MutationObserver(() => window.queueTitles.push(title.textContent)).observe(title, { childList: true });
  }, newQueue);
  await page.locator('[data-settings="download-settings-title"]').click();
  await page.locator('#quota-recovery-options summary').click();
  const quotaSaved = page.waitForResponse(response => new URL(response.url()).pathname === '/api/quota-recovery');
  await page.locator('#quota-recovery-form button[type="submit"]').click();
  await quotaSaved;
  await page.waitForFunction(() => document.querySelector('#quota-recovery-form button[type="submit"]').disabled);
  // Let the mutation ask for a refresh while the first poll still holds the stale snapshot.
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(resolve)));
  allowPoll.resolve();
  await page.waitForFunction(() => !document.querySelector('#quota-recovery-form button[type="submit"]').disabled);
  assert.ok(polls >= 2, 'Expected a follow-up refresh after the concurrent mutation');
  assert.doesNotMatch((await page.evaluate(() => window.queueTitles)).join(' '), /总队列已暂停/);

  const booklist = {
    id: 'overlap', title: '读取完毕的测试书单', url: 'https://demo.example/booklist/1/demo/overlap.html',
    running: false, complete: true, pages: 1,
    books: [{ id: 'one', title: '书单中的测试书', url: 'https://demo.example/book/1/demo', format: 'EPUB' }],
  };
  const importStarted = Promise.withResolvers();
  const allowImport = Promise.withResolvers();
  await page.route('**/api/booklist/import', async route => {
    importStarted.resolve();
    await allowImport.promise;
    await route.fulfill({ json: { ...booklist, title: '正在读取测试书单', running: true, complete: false, pages: 0, books: [] } });
  });
  await nav('booklist').click();
  await page.locator('#website-booklist-url').fill(booklist.url + '?ref=fixture#section');
  await page.locator('#import-website-booklist').click();
  await importStarted.promise;
  await page.evaluate(data => {
    window.fixtureEvents.dispatchEvent(new MessageEvent('booklist', { data: JSON.stringify(data) }));
  }, booklist);
  await page.getByText('书单中的测试书', { exact: true }).waitFor();
  allowImport.resolve();
  await page.locator('#import-website-booklist:not(:disabled)').waitFor();
  assert.equal(await page.locator('#website-booklist-title').textContent(), booklist.title);
  assert.equal(await page.locator('#website-booklist-url').inputValue(), booklist.url);

  const books = Array.from({ length: 100 }, (_, index) => ({
    id: 'row' + index, title: '书目 ' + index, url: 'https://demo.example/book/' + index + '/more', format: 'EPUB',
  }));
  const emitBooklist = data => page.evaluate(data => {
    window.fixtureEvents.dispatchEvent(new MessageEvent('booklist', { data: JSON.stringify(data) }));
  }, data);
  const partial = { ...booklist, id: 'partial', running: true, complete: false, books: books.slice(0, 50) };
  await emitBooklist(partial);
  const all = page.locator('#website-booklist-select-all');
  await page.locator('[data-website-book="row0"]').uncheck();
  await all.check();
  assert.equal(await page.locator('[data-website-book]:checked').count(), 50);
  await all.uncheck();
  for (const index of [1, 3, 8]) await page.locator('[data-website-book="row' + index + '"]').check();
  await page.locator('[data-website-book="row8"]').focus();
  await emitBooklist({ ...partial, running: false, complete: true, books, pages: 2 });
  assert.equal(await page.evaluate(() => document.activeElement.dataset.websiteBook), 'row8');
  assert.equal(await page.locator('#download-website-selected').textContent(), '下载所选（3）');
  await page.locator('#website-booklist-next').click();
  assert.equal(await page.locator('[data-website-book]:checked').count(), 0);
  const submitted = Promise.withResolvers();
  await page.route('**/api/booklist/download', route => {
    submitted.resolve(route.request().postDataJSON());
    return route.fulfill({ json: { added: 3, skipped: 0 } });
  });
  await page.locator('#download-website-selected').click();
  assert.deepEqual(await submitted.promise, { booklistId: 'partial', ids: ['row1', 'row3', 'row8'] });

  const pageTwoStarted = Promise.withResolvers();
  const allowOldPage = Promise.withResolvers();
  const libraryTargets = [];
  await page.route('**/api/library?*', async route => {
    const target = Number(new URL(route.request().url()).searchParams.get('page'));
    libraryTargets.push(target);
    if (libraryTargets.length === 2) {
      pageTwoStarted.resolve();
      await allowOldPage.promise;
    }
    await route.fulfill({ json: { items: [], page: target, pages: 2, total: 35 } });
  });
  await nav('library').click();
  await page.getByText('第 1 / 2 页', { exact: true }).waitFor();
  await page.locator('#local-library-next').click();
  await pageTwoStarted.promise;
  await page.evaluate(() => window.dispatchEvent(new Event('library:update')));
  await page.getByText('第 2 / 2 页', { exact: true }).waitFor();
  allowOldPage.resolve();
  assert.deepEqual(libraryTargets, [1, 2, 2]);
  assert.deepEqual(errors, []);
  console.log('PASS: overlapping search, queue submissions, booklist import, polling and library pagination preserve the latest interaction.');
} finally {
  await browser?.close();
  await service?.close();
  await rm(fixture, { recursive: true, force: true });
}
