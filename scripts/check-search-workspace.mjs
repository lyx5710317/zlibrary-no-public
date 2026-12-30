import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { startLibrary } from '../src/server.js';

const tempRoot = await realpath(tmpdir());
const fixture = await mkdtemp(path.join(tempRoot, 'zlib-search-workspace-'));
assert.equal(path.dirname(fixture), tempRoot);

function book(id, title, author, format = 'EPUB') {
  return { id: `/book/${id}/fixture`, url: `https://books.invalid/book/${id}/fixture`, title, author, format, year: '1817', language: 'English', size: '2 MB' };
}

const author = 'Austen, Jane';
const firstPageBook = book(1, 'Sense and Sensibility', author);
const selectedBook = book(2, 'Northanger Abbey', author);
const sameEditionGroup = book(3, 'Northanger Abbey', author, 'PDF');
const unknownAuthorBook = book(4, 'Untitled manuscript', '佚名');
const independentBook = book(5, 'Independent result', 'Independent author');
const siteNextPage = 'https://books.invalid/s/Austen%20reading?extensions%5B%5D=epub&page=2&view=list';
const sitePreviousPage = 'https://books.invalid/s/Austen%20reading?extensions%5B%5D=epub&view=list';
const detailDescription = 'An independent detail fixture with <markup> kept as text.';
const allowFirstSearch = Promise.withResolvers();
const allowClosedSearch = Promise.withResolvers();
const closedSearchSettled = Promise.withResolvers();
const allowDetails = Promise.withResolvers();
const requests = [];
const queued = [];
let service, browser;

try {
  service = await startLibrary({ demo: true, dataDir: path.join(fixture, 'data'), defaultDirectory: path.join(fixture, 'books') });
  browser = await chromium.launch({ channel: 'chrome', headless: true });
  const context = await browser.newContext({ viewport: { width: 1000, height: 720 } });
  await context.route('**/*', route => new URL(route.request().url()).origin === service.origin ? route.fallback() : route.abort());
  const page = await context.newPage();
  page.setDefaultTimeout(10000);
  const errors = [];
  let recoveryAttempts = 0;
  page.on('pageerror', error => errors.push(error.message));

  await page.route('**/api/search', async route => {
    const request = route.request().postDataJSON();
    requests.push(request);
    const { query, page: number } = request;
    if (query === 'Denied search' || query === 'Limited search') {
      const denied = query === 'Denied search';
      return route.fulfill({ status: 400, json: { needsUser: true,
        code: denied ? 'SITE_ACCESS_DENIED' : 'SITE_RATE_LIMITED', error: denied ? '搜索被拒绝' : '搜索频率受限',
        noticeId: denied ? 'fixture-notice' : undefined } });
    }
    const reply = (books, pagination = {}) => route.fulfill({ json: { books, page: number, hasNext: false, ...pagination } });
    if (query === 'Austen reading' && number === 1) {
      await allowFirstSearch.promise;
      return reply([firstPageBook], { hasNext: true, nextPageUrl: siteNextPage });
    }
    if (query === 'Austen reading') return reply([selectedBook, sameEditionGroup, unknownAuthorBook], { previousPageUrl: sitePreviousPage });
    if (query === '追忆似水年华') {
      recoveryAttempts++;
      if (recoveryAttempts === 1) return route.fulfill({ status: 400, json: { error: '网站要求登录，请登录后重试。', needsUser: true } });
      if (recoveryAttempts === 2) return reply([firstPageBook], { warning: '网页结果尚未完整载入，已显示可读取的书籍。' });
      return reply([firstPageBook, selectedBook]);
    }
    if (query === 'Independent search') return reply([independentBook]);
    if (query === author) return reply([book(6, 'Author search result', author)]);
    if (query === independentBook.author) return reply([independentBook]);
    if (query === 'Closed while loading') {
      await allowClosedSearch.promise;
      try { await reply([book(7, 'Discard this result', 'Old author')]); }
      catch (error) { if (!route.request().failure()) throw error; }
      finally { closedSearchSettled.resolve(); }
      return;
    }
    return reply([]);
  });
  await page.route('**/api/search/book-details', async route => {
    await allowDetails.promise;
    await route.fulfill({ json: { details: { description: detailDescription, publisher: 'Fixture Press', isbn: '9780141439792' } } });
  });
  await page.route('**/api/queue/add', route => {
    queued.push(...route.request().postDataJSON().books);
    return route.fulfill({ json: { added: 1, skipped: 0 } });
  });

  const query = page.locator('#query');
  const tabs = page.locator('#search-tabs [data-search-tab]');
  const currentTab = page.locator('#search-tabs [data-search-tab][aria-selected="true"]');
  const newTab = page.locator('#new-search-tab');
  const card = page.locator('.book-card');
  const format = page.locator('#search-filters [name="format"]');
  const filterToggle = page.locator('#toggle-filters');
  const compare = page.locator('#edition-comparison');
  const searchRequest = keyword => page.waitForRequest(request => new URL(request.url()).pathname === '/api/search'
    && request.postDataJSON().query === keyword);
  const titleButton = bookCard => bookCard.locator('h3 [data-search-book-index]');
  const submit = async keyword => {
    await query.fill(keyword);
    await page.locator('#search-submit').click();
  };

  await page.goto(service.origin);
  await page.locator('#demo-banner:not([hidden])').waitFor();
  assert.equal(await tabs.count(), 1);
  // Simulate two long lists independent of fixture length and font metrics.
  await page.evaluate(() => {
    for (const view of document.querySelectorAll('#view-search, #view-booklist')) {
      const rows = document.createElement('pre');
      rows.className = 'fixture-rows';
      rows.textContent = 'sample book\n'.repeat(100);
      view.append(rows);
    }
  });
  await page.evaluate(() => window.scrollTo(0, 240));
  await page.locator('.nav[data-view="booklist"]').click();
  assert.equal(await page.evaluate(() => scrollY), 0);
  await page.evaluate(() => window.scrollTo(0, 120));
  await page.locator('.nav[data-view="search"]').click();
  assert.equal(await page.evaluate(() => scrollY), 240);
  await page.locator('.nav[data-view="booklist"]').click();
  assert.equal(await page.evaluate(() => scrollY), 120);
  await page.locator('.nav[data-view="search"]').click();
  await page.evaluate(() => document.querySelectorAll('.fixture-rows').forEach(el => el.remove()));
  await page.evaluate(() => window.scrollTo(0, 0));
  await filterToggle.click();
  await format.selectOption('EPUB');
  const firstSearch = searchRequest('Austen reading');
  await submit('Austen reading');
  await firstSearch;
  await newTab.click();
  assert.equal(await query.inputValue(), '');
  assert.equal(await format.inputValue(), '');
  await submit('Independent search');
  await titleButton(card.first()).filter({ hasText: 'Independent result' }).waitFor();
  const firstResponse = page.waitForResponse(response => new URL(response.url()).pathname === '/api/search'
    && response.request().postDataJSON().query === 'Austen reading');
  allowFirstSearch.resolve();
  await firstResponse;
  assert.equal(await titleButton(card.first()).textContent(), 'Independent result');
  assert.equal(await currentTab.textContent(), 'Independent search');

  const originalTab = tabs.filter({ hasText: 'Austen reading' });
  await originalTab.click();
  await titleButton(card.first()).filter({ hasText: firstPageBook.title }).waitFor();
  assert.equal(await query.inputValue(), 'Austen reading');
  assert.equal(await format.inputValue(), 'EPUB');
  assert.equal(await filterToggle.getAttribute('aria-expanded'), 'true');
  await card.first().locator('.cover-check').check();
  await page.locator('#next-page').click();
  await page.getByText('第 2 页', { exact: true }).waitFor();
  assert.equal(requests.at(-1).filters.format, 'EPUB');
  assert.equal(requests.at(-1).pageUrl, siteNextPage);
  assert.equal(requests[1].pageUrl, undefined);
  assert.equal(requests[1].filters.format || '', '');
  assert.deepEqual(await card.locator('h3').allTextContents(), [selectedBook.title, sameEditionGroup.title, unknownAuthorBook.title]);
  assert.equal(await page.locator('#search-message').isHidden(), true);
  await query.fill('Unsubmitted draft');
  await format.selectOption('PDF');
  await page.getByText('筛选已更改，搜索后生效。', { exact: true }).waitFor();
  assert.match(await page.locator('#results-meta').textContent(), /EPUB/);
  await page.locator('#prev-page').click();
  await page.getByText('第 1 页', { exact: true }).waitFor();
  assert.equal(requests.at(-1).query, 'Austen reading');
  assert.equal(requests.at(-1).filters.format, 'EPUB');
  assert.equal(requests.at(-1).pageUrl, sitePreviousPage);
  assert.match(await page.locator('#results-meta').textContent(), /EPUB/);
  assert.equal(await format.inputValue(), 'PDF');
  assert.equal(await card.first().locator('.cover-check').isChecked(), true);
  await page.locator('#next-page').click();
  await page.getByText('第 2 页', { exact: true }).waitFor();
  assert.equal(requests.at(-1).pageUrl, siteNextPage);
  await format.selectOption('EPUB');
  await card.first().locator('.cover-check').check();
  await card.first().locator('[data-edition-group]').click();
  await compare.waitFor();
  assert.equal(await card.filter({ hasText: unknownAuthorBook.title }).locator('.search-author-link').count(), 0);

  const dialog = page.locator('#search-book-dialog');
  const detailRequest = page.waitForRequest(request => new URL(request.url()).pathname === '/api/search/book-details');
  await titleButton(card.first()).scrollIntoViewIfNeeded();
  const scrollPosition = await page.evaluate(() => scrollY);
  await titleButton(card.first()).click();
  await dialog.waitFor();
  assert.equal(await page.locator('#search-book-title').textContent(), selectedBook.title);
  assert.match(await dialog.innerText(), /EPUB/);
  assert.equal(await page.locator('#search-book-source').getAttribute('href'), selectedBook.url);
  assert.deepEqual((await detailRequest).postDataJSON(), { url: selectedBook.url });
  allowDetails.resolve();
  await page.locator('#search-book-description').filter({ hasText: detailDescription }).waitFor();
  assert.equal(await page.locator('#search-book-description markup').count(), 0);
  assert.match(await dialog.innerText(), /Fixture Press/);
  assert.match(await dialog.innerText(), /9780141439792/);
  const queueReply = page.waitForResponse(response => new URL(response.url()).pathname === '/api/queue/add');
  await page.locator('#search-book-download').click();
  assert.equal((await queueReply).ok(), true);
  assert.equal(queued.length, 1);
  assert.equal(queued[0].url, selectedBook.url);
  assert.equal(queued[0].format, selectedBook.format);
  await page.locator('#search-book-close').click();
  await dialog.waitFor({ state: 'hidden' });
  assert.equal(await compare.isVisible(), true);
  assert.equal(await page.locator('#selected-count').textContent(), '2');
  assert.equal(await titleButton(card.first()).evaluate(element => document.activeElement === element), true);
  // Chromium hides the dialog and restores focus before dispatching the close
  // event that restores the scroll offset after the queue notice appeared.
  await page.waitForFunction(position => window.scrollY === position, scrollPosition);

  await page.locator('[data-layout="cover"]').click();
  await card.first().locator('.book-cover-link').click();
  await dialog.waitFor();
  await dialog.locator('.search-author-link').filter({ hasText: author }).click();
  await dialog.waitFor({ state: 'hidden' });
  await page.locator('#results-title').filter({ hasText: author }).waitFor();
  assert.equal(await query.inputValue(), author);
  assert.equal(requests.at(-1).query, author);
  assert.equal(requests.at(-1).page, 1);
  assert.equal(requests.at(-1).pageUrl, undefined);
  assert.equal(await tabs.count(), 3);
  assert.equal(context.pages().length, 1, 'Opening details and author results must stay in the app');

  await originalTab.click();
  assert.equal(await query.inputValue(), 'Unsubmitted draft');
  assert.equal(await format.inputValue(), 'EPUB');
  assert.equal(await page.locator('#page-number').textContent(), '第 2 页');
  assert.equal(await page.locator('#selected-count').textContent(), '2');
  assert.equal(await card.first().locator('.cover-check').isChecked(), true);
  assert.equal(await compare.isVisible(), true);

  await newTab.click();
  const closingSearch = searchRequest('Closed while loading');
  await submit('Closed while loading');
  await closingSearch;
  const id = await currentTab.getAttribute('data-search-tab');
  await page.locator(`[data-close-search-tab="${id}"]`).click();
  allowClosedSearch.resolve();
  await closedSearchSettled.promise;
  await originalTab.click();
  assert.equal(await tabs.count(), 3);
  assert.equal(await query.inputValue(), 'Unsubmitted draft');
  assert.equal(await page.getByText('Discard this result', { exact: true }).count(), 0);

  const otherTab = tabs.filter({ hasText: 'Independent search' });
  await otherTab.click();
  await card.first().locator('.cover-check').check();
  await page.evaluate(() => {
    const spacer = document.createElement('div');
    spacer.id = 'scroll-test';
    spacer.style.height = '1800px';
    document.querySelector('#view-search').append(spacer);
    window.scrollTo(0, 180);
  });
  const settingsSubmit = page.locator('#settings-form button[type="submit"]');
  await page.locator('.nav[data-view="settings"]').click();
  assert.equal(await settingsSubmit.isDisabled(), true);
  const startup = page.locator('#restore-session-on-start');
  const prior = await startup.inputValue();
  await startup.selectOption(prior === 'on' ? 'off' : 'on');
  assert.equal(await settingsSubmit.isEnabled(), true);
  await startup.selectOption(prior);
  assert.equal(await settingsSubmit.isDisabled(), true);
  await startup.selectOption(prior === 'on' ? 'off' : 'on');
  await settingsSubmit.click();
  await page.getByText('账号设置已保存', { exact: true }).waitFor();
  assert.equal(await settingsSubmit.isDisabled(), true);
  await page.locator('.nav[data-view="search"]').click();
  assert.equal(await page.evaluate(() => scrollY), 180);
  assert.equal(await card.first().locator('.cover-check').isChecked(), true);
  await originalTab.click();
  assert.equal(await page.locator('#page-number').textContent(), '第 2 页');
  assert.equal(await page.locator('#selected-count').textContent(), '2');
  await otherTab.click();
  await page.evaluate(() => document.getElementById('scroll-test').remove());
  await page.locator('[data-layout="list"]').click();
  const directAuthorSearch = searchRequest(independentBook.author);
  await card.first().locator('.search-author-link').click();
  assert.equal((await directAuthorSearch).postDataJSON().page, 1);
  await titleButton(card.first()).filter({ hasText: independentBook.title }).waitFor();
  assert.equal(await tabs.count(), 4);
  assert.equal(await query.inputValue(), independentBook.author);
  for (let remaining = 3; remaining > 0; remaining--) {
    await currentTab.press('Delete');
    assert.equal(await tabs.count(), remaining);
  }
  await currentTab.press('Delete');
  assert.equal(await tabs.count(), 1);
  assert.equal(await query.inputValue(), '');
  assert.equal(await card.count(), 0);
  let notices = 0, logins = 0;
  await page.route('**/api/login', route => { logins++; return route.fulfill({ json: {} }); });
  await page.route('**/api/browser/search-notice', route => {
    assert.deepEqual(route.request().postDataJSON(), { noticeId: 'fixture-notice' });
    return route.fulfill({ json: { shown: ++notices === 1 } });
  });
  await submit('Denied search');
  const showNotice = page.locator('#search-show-notice');
  await showNotice.waitFor();
  assert.equal(await page.locator('#search-open-login').isVisible(), false);
  assert.equal(await page.locator('#retry-search').isVisible(), false);
  const beforeNotice = requests.length;
  await showNotice.click();
  await showNotice.click();
  await showNotice.waitFor({ state: 'hidden' });
  assert.equal(notices, 2);
  const local = page.waitForRequest(request => {
    const url = new URL(request.url());
    return url.pathname === '/api/library' && url.searchParams.get('query') === 'Denied search';
  }, { timeout: 5000 });
  await page.locator('#search-local').click();
  await local;
  assert.equal(await page.locator('#local-library-query').inputValue(), 'Denied search');
  await page.locator('.nav[data-view="search"]').click();
  assert.equal(requests.length, beforeNotice);
  assert.equal(logins, 0);
  await submit('Limited search');
  await page.locator('#search-message').filter({ hasText: '搜索频率受限' }).waitFor();
  assert.equal(await page.locator('#retry-search').isVisible(), false);
  assert.equal(await page.locator('#search-open-login').isVisible(), false);
  assert.equal(await showNotice.isVisible(), false);
  await submit('追忆似水年华');
  await page.locator('#search-open-login').waitFor();
  assert.equal(await page.locator('#search-empty').isVisible(), false);
  await filterToggle.click();
  await format.selectOption('PDF');
  await page.locator('#retry-search').click();
  await page.locator('#search-message').filter({ hasText: '结果尚未完整载入' }).waitFor();
  assert.equal(requests.at(-1).filters.format, '');
  assert.match(await page.locator('#results-meta').textContent(), /全部格式/);
  assert.equal(await page.locator('#search-draft-note').isVisible(), true);
  assert.equal(await page.locator('#search-open-login').isVisible(), false);
  await card.first().locator('.cover-check').check();
  await page.locator('#retry-search').click();
  await page.locator('#search-recovery').waitFor({ state: 'hidden' });
  await card.nth(1).waitFor();
  assert.equal(await card.first().locator('.cover-check').isChecked(), true);
  assert.deepEqual(requests.filter(request => request.query === '追忆似水年华').map(request => request.page), [1, 1, 1]);
  await page.locator('#search-submit').click();
  await page.locator('#results-meta').filter({ hasText: 'PDF' }).waitFor();
  assert.equal(await page.locator('#search-draft-note').isVisible(), false);
  await submit('No result fixture');
  await page.locator('#search-empty').waitFor();
  assert.equal(await page.locator('#search-open-login').isVisible(), false);
  assert.equal(context.pages().length, 1);
  assert.deepEqual(errors, []);
  console.log('PASS: search tabs preserve independent filters, website pagination links, source order, selections and comparison. Author links open an independent search and details download the displayed edition.');
} finally {
  allowFirstSearch.resolve();
  allowClosedSearch.resolve();
  allowDetails.resolve();
  await browser?.close();
  await service?.close();
  await rm(fixture, { recursive: true, force: true });
}
