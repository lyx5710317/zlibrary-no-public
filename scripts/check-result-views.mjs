import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
const origin = process.env.TEST_ORIGIN || 'http://127.0.0.1:3210';
const live = process.argv.includes('--live');
const longTitle = '这是一段用来检查紧凑网格标题截断的文字'.repeat(5);
const releaseFirstCover = Promise.withResolvers();
const browser = await chromium.launch({ channel: 'chrome', headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 1080 } });
  const errors = []; let submitted = null, retried = false;
  let savedSearchLayout = null, searchRequest, firstCoverRequests = 0;
  page.on('pageerror', error => errors.push(error.message));
  // Never create real download jobs in a display test, including --live.
  await page.route('**/api/queue/add', route => { submitted = route.request().postDataJSON().books; return route.fulfill({ json: { added: submitted.length, skipped: 0 } }); });
  await page.route('**/api/search/layout', route => {
    if (route.request().method() === 'POST') savedSearchLayout = route.request().postDataJSON().layout;
    return route.fulfill({ json: { layout: savedSearchLayout } });
  });
  await page.addInitScript(() => {
    if (!localStorage.getItem('zlibrary.resultLayout')) localStorage.setItem('zlibrary.resultLayout', 'cards');
  });
  if (!live) {
    const books = [
      { id: '/book/1/test', url: 'https://zh.z-library.sk/book/1/test', title: '有封面的书', author: '作者甲', format: 'EPUB', year: '2020', language: '中文', size: '1 MB', cover: 'https://covers.example/good.png' },
      { id: '/book/2/test', url: 'https://zh.z-library.sk/book/2/test', title: '封面加载失败的书', author: '作者乙', format: 'PDF', cover: 'https://covers.example/missing.png' },
      { id: '/book/3/test', url: 'https://zh.z-library.sk/book/3/test', title: '没有封面的书', author: '作者丙', format: 'PDF' },
      { id: '/book/4/test', url: 'https://zh.z-library.sk/book/4/test', title: '有封面的书', author: '作者甲', format: 'PDF', edition: '第二版' },
      { id: '/book/5/test', url: 'https://zh.z-library.sk/book/5/test', title: '有封面的书', author: '作者乙', format: 'EPUB' },
    ];
    const denseBooks = [...books, ...Array.from({ length: 7 }, (_, index) => ({
      id: `/book/${index + 6}/test`,
      url: `https://zh.z-library.sk/book/${index + 6}/test`,
      title: index === 0 ? longTitle : `网格样本 ${index + 6}`,
      cover: index === 6 ? 'https://covers.example/later.png' : '',
    }))];
    await page.route('**/api/search', route => {
      searchRequest = route.request().postDataJSON();
      const { query, page } = searchRequest;
      if (query === 'retry' && !retried) {
        retried = true;
        return route.fulfill({ status: 503, json: { error: '样本：站点暂不可用' } });
      }
      const results = {
        missing: [],
        retry: [],
        'grid-density': denseBooks,
        'grid-single': books.slice(0, 1),
      };
      return route.fulfill({ json: {
        books: Object.hasOwn(results, query) ? results[query] : page === 1 ? books : books.slice(1, 3),
        page,
        hasNext: query === 'test' && page === 1,
      } });
    });
    await page.route('**/api/library/known', route => route.fulfill({ json: { books: [{ url: books[3].url, format: books[3].format }] } }));
    const coverImage = {
      contentType: 'image/png',
      headers: { 'Cache-Control': 'no-store' },
      body: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64'),
    };
    await page.route('https://covers.example/good.png', async route => {
      firstCoverRequests++;
      await releaseFirstCover.promise;
      await route.fulfill(coverImage);
    });
    await page.route('https://covers.example/later.png', route => route.fulfill(coverImage));
    await page.route('https://covers.example/missing.png', route => route.fulfill({ status: 404, body: 'not found' }));
  }
  await page.goto(origin);
  await page.waitForFunction(() => localStorage.getItem('zlibrary.resultLayout') === 'grid');
  assert.equal(await page.locator('[data-layout="grid"]').getAttribute('aria-pressed'), 'true');
  if (!live) await page.locator('#toggle-filters').click();
  if (!live) await page.locator('#search-filters [name="format"]').selectOption('EPUB');
  await page.locator('#query').fill(live ? 'Pride and Prejudice' : 'test');
  await page.locator('#search-submit').click();
  await page.waitForSelector('.book-card', { timeout: 60000 });
  const firstCover = page.locator('.book-card').first().locator('.book-cover-image');
  if (!live) {
    assert.equal(await page.locator('.book-card h3').first().isVisible(), true, 'Titles must be readable while covers are downloading');
    assert.equal(await firstCover.getAttribute('loading'), 'eager');
    assert.equal(await firstCover.getAttribute('fetchpriority'), 'high');
    releaseFirstCover.resolve();
  }
  await page.waitForSelector('.cover.has-image', { timeout: 30000 });
  assert.ok(await page.locator('.has-image .book-cover-image').first().evaluate(img => img.naturalWidth > 0));
  if (!live) {
    await firstCover.evaluate(img => { img.dataset.loadedFixtureCover = 'true'; });
    await page.waitForFunction(() => document.querySelectorAll('.book-card')[1].querySelector('.book-cover-image') === null);
    assert.equal(await page.locator('.book-card').nth(1).locator('.cover-book').isVisible(), true);
    assert.equal(await page.locator('.book-card').nth(2).locator('.cover-book').isVisible(), true);
    assert.equal(await page.locator('.book-card').nth(4).locator('[data-edition-group]').count(), 0);
    const second = page.locator('.book-card').nth(1);
    await second.click({ button: 'right' });
    assert.equal(await page.getByRole('menuitem', { name: '比较版本' }).count(), 0);
    await page.getByRole('menuitem', { name: '下载', exact: true }).click();
    assert.equal(submitted[0].id, '/book/2/test');
    const first = page.locator('.book-card').first();
    await first.locator('.book-menu-trigger').focus();
    await page.keyboard.press('Shift+F10');
    await page.keyboard.press('End');
    assert.ok(await page.getByRole('menuitem', { name: '比较版本' }).evaluate(el => document.activeElement === el));
    await page.keyboard.press('Enter');
    const comparison = page.locator('#edition-comparison');
    await comparison.waitFor();
    assert.equal(await comparison.getByRole('checkbox').count(), 2);
    assert.match(await comparison.innerText(), /第二版/);
    await comparison.locator('.local-edition:not([hidden])').waitFor();
    await comparison.getByRole('checkbox').nth(1).check();
    assert.equal(await page.locator('.book-card').nth(3).locator('.cover-check').isChecked(), true);
    await comparison.getByRole('checkbox').nth(1).uncheck();
    await page.locator('#close-edition-comparison').click();
  }
  await page.locator('.cover-check').first().check();
  await page.locator('[data-layout="cover"]').click();
  assert.equal(await page.locator('#book-grid').evaluate(el => el.classList.contains('cover-view')), true);
  assert.equal(await page.locator('.book-card h3').first().isVisible(), false);
  assert.equal(await page.locator('.book-cover-link').first().isVisible(), true);
  assert.equal(await page.locator('.cover-check').first().isChecked(), true);
  if (!live) {
    await page.locator('[data-edition-group]').first().click();
    await page.locator('#edition-comparison').waitFor();
    await page.locator('#next-page').click();
    await page.getByText('第 2 页', { exact: true }).waitFor();
    await page.locator('[data-layout="grid"]').click();
    assert.equal(await page.locator('#page-number').textContent(), '第 2 页');
    assert.equal(await page.locator('#search-filters [name="format"]').inputValue(), 'EPUB');
    assert.equal(searchRequest.filters.format, 'EPUB');
    assert.equal(await page.locator('#selected-count').innerText(), '1');
    await page.locator('#prev-page').click();
    await page.getByText('第 1 页', { exact: true }).waitFor();
    assert.equal(await firstCover.getAttribute('data-loaded-fixture-cover'), 'true', 'Returning to the first page must reuse its loaded cover');
    assert.equal(await firstCover.evaluate(img => img.parentElement.classList.contains('has-image')), true);
    assert.equal(firstCoverRequests, 1, 'Returning to the first page must not request the loaded cover again');
    assert.equal(await page.locator('.cover-check').first().isChecked(), true);
    await page.locator('[data-layout="cover"]').click();
  }
  await mkdir('test-results', { recursive: true });
  await page.screenshot({ path: `test-results/results-${live ? 'live' : 'fixture'}-cover.png` });
  const singleDownload = page.locator('.book-card').first().getByRole('button', { name: '下载', exact: true });
  await singleDownload.click();
  await page.locator('#search-ready-text').filter({ hasText: /^已加入下载队列 · 1 本(?: · 总队列已暂停)?$/ }).waitFor();
  assert.equal(submitted?.length, 1);
  assert.equal(await page.locator('.cover-check').first().isChecked(), true);
  await page.locator('[data-layout="list"]').click();
  assert.equal(await page.locator('#book-grid').evaluate(el => el.classList.contains('list-view')), true);
  assert.equal(await page.locator('.cover-check').first().isChecked(), true);
  assert.equal(await page.locator('#selected-count').innerText(), '1');
  await page.screenshot({ path: `test-results/results-${live ? 'live' : 'fixture'}-list.png` });
  await page.locator('[data-layout="grid"]').click();
  assert.equal(await page.locator('.book-card h3').first().isVisible(), true);
  assert.equal(await page.locator('.book-cover-link').first().isVisible(), true);
  assert.equal(await page.locator('.cover-check').first().isChecked(), true);
  await page.screenshot({ path: `test-results/results-${live ? 'live' : 'fixture'}-grid.png` });
  await page.locator('[data-layout="list"]').click();
  await page.locator('#download-selected').click();
  await page.waitForFunction(() => document.querySelector('#selected-count').textContent === '0');
  assert.equal(submitted?.length, 1);
  await page.locator('#search-ready').getByRole('button', { name: '查看下载管理' }).waitFor();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.locator('[data-layout="cover"]').click();
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'Cover tiles must fit mobile width');
  const layoutSaved = page.waitForResponse(response => new URL(response.url()).pathname === '/api/search/layout'
    && response.request().method() === 'POST' && response.request().postDataJSON().layout === 'list' && response.ok());
  await page.locator('[data-layout="list"]').click();
  await layoutSaved;
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'List must fit mobile width');
  await page.locator('.book-card').first().scrollIntoViewIfNeeded();
  await page.screenshot({ path: `test-results/results-${live ? 'live' : 'fixture'}-mobile.png` });
  if (!live) {
    await page.locator('[data-layout="grid"]').click();
    await page.locator('#query').fill('grid-density');
    await page.locator('#search-submit').click();
    const cards = page.locator('.book-card');
    await cards.nth(11).waitFor();
    const laterCover = cards.nth(11).locator('.book-cover-image');
    assert.equal(await laterCover.getAttribute('loading'), 'lazy');
    assert.equal(await laterCover.getAttribute('fetchpriority'), 'auto');
    const coverStage = cards.first().locator('.cover');
    assert.equal(await coverStage.evaluate(cover => getComputedStyle(cover).backgroundColor), 'rgba(0, 0, 0, 0)',
      'Grid covers must not sit on a full-width colored backing');
    assert.ok((await coverStage.boundingBox()).height <= 120, 'Cover stage must stay compact');
    const longHeading = page.locator('.book-card h3').filter({ hasText: longTitle });
    assert.equal(await longHeading.getAttribute('title'), longTitle);
    assert.ok(await longHeading.evaluate(title => {
      const { lineHeight } = getComputedStyle(title);
      return title.getBoundingClientRect().height <= 2 * parseFloat(lineHeight) + 1
        && title.scrollHeight > title.clientHeight;
    }), 'Long book title must be clipped to two lines');
    for (const [width, minColumns] of [[1440, 6], [1280, 5], [700, 3]]) {
      await page.setViewportSize({ width, height: 900 });
      const grid = await cards.evaluateAll(books => ({
        overflow: document.documentElement.scrollWidth > innerWidth,
        cards: books.map(card => {
          const { top, height } = card.getBoundingClientRect();
          const download = card.querySelector('[data-download-index]').getBoundingClientRect();
          return { top, height, actionOffset: download.bottom - top, overflow: card.scrollWidth > card.clientWidth + 1 };
        }),
      }));
      const first = grid.cards[0];
      const columns = grid.cards.filter(card => Math.abs(card.top - first.top) <= 1).length;
      assert.ok(columns >= minColumns, `Expected at least ${minColumns} books per row at ${width}px, got ${columns}`);
      assert.equal(grid.overflow, false, `Grid must fit at ${width}px`);
      for (const card of grid.cards) {
        assert.equal(card.overflow, false, `Card content must fit at ${width}px`);
        assert.ok(Math.abs(card.height - first.height) <= 1, `Mixed book cards must stay equally tall at ${width}px`);
        assert.ok(Math.abs(card.actionOffset - first.actionOffset) <= 1, `Download buttons must align at ${width}px`);
      }
    }
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.locator('#query').fill('grid-single');
    await page.locator('#search-submit').click();
    await page.waitForFunction(() => document.querySelectorAll('.book-card').length === 1);
    assert.ok((await cards.first().boundingBox()).width <= 192, 'A single result must keep the compact card width');
    await page.setViewportSize({ width: 390, height: 844 });
    await page.locator('[data-layout="list"]').click();

    await page.locator('#query').fill('retry');
    await page.locator('#search-submit').click();
    await page.locator('#retry-search').waitFor();
    assert.match(await page.locator('#search-message').textContent(), /暂不可用/);
    await page.locator('#retry-search').click();
    await page.getByRole('heading', { name: '未找到匹配书籍' }).waitFor();
    assert.equal(await page.locator('#retry-search').isVisible(), false);
  }
  await page.evaluate(() => localStorage.removeItem('zlibrary.resultLayout'));
  await page.reload();
  await page.waitForFunction(() => document.querySelector('[data-layout="list"]').getAttribute('aria-pressed') === 'true');
  assert.equal(await page.locator('[data-layout="list"]').getAttribute('aria-pressed'), 'true');
  if (!live) {
    let accountStatus = 'not-open';
    let searchAccess = null;
    let browserOpen = false;
    let serviceOnline = true;
    let demo = false;
    let theme = 'light';
    let loginRequests = 0;
    let sessionChecks = 0;
    let sessionRetries = 0;
    await page.route('**/api/state', async route => {
      if (!serviceOnline) return route.abort('connectionrefused');
      const response = await route.fetch();
      const state = await response.json();
      return route.fulfill({
        response,
        json: { ...state, demo, appearance: { theme }, browserSession: { ...state.browserSession, open: browserOpen, searchAccess },
          siteTrust: { ...state.siteTrust, status: demo ? 'demo' : 'verified' } },
      });
    });
    // Losing the event stream exercises the app's existing fast state polling without shutting down the server.
    await page.route('**/api/events?*', route => route.abort('connectionrefused'));
    await page.route('**/api/browser/session', route => {
      if (route.request().method() === 'POST') {
        assert.equal(accountStatus, 'unreachable');
        sessionRetries++;
        accountStatus = 'logged-in';
        return route.fulfill({ json: { status: accountStatus } });
      }
      assert.equal(route.request().method(), 'GET');
      sessionChecks++;
      return route.fulfill({ json: { status: accountStatus } });
    });
    await page.route('**/api/login', route => {
      assert.equal(route.request().method(), 'POST');
      loginRequests++;
      browserOpen = true;
      return route.fulfill({ json: { message: '示例登录浏览器已打开' } });
    });
    await page.route('**/api/appearance', route => {
      theme = route.request().postDataJSON().theme;
      return route.fulfill({ json: { theme } });
    });

    await page.setViewportSize({ width: 1440, height: 1080 });
    await page.reload();
    const status = page.locator('#sidebar-status');
    const dot = status.locator('.status-dot');
    const recheck = page.locator('#settings-recheck');
    const footer = page.locator('.page-footer');
    const expectStatus = async (label, tone) => {
      await page.locator('#sidebar-status[data-tone="' + tone + '"] #sidebar-status-text')
        .filter({ hasText: new RegExp('^' + label + '$') }).waitFor();
      assert.equal(await status.evaluate(button => button.tabIndex >= 0), true);
      assert.equal(await status.isEnabled(), true);
    };
    const dotColor = () => dot.evaluate(el => getComputedStyle(el).backgroundColor.match(/\d+/g).slice(0, 3).map(Number));
    const footerLayout = () => footer.evaluate(element => {
      const outer = element.getBoundingClientRect();
      return {
        rightGap: outer.right - element.firstElementChild.getBoundingClientRect().right,
        bottomGap: innerHeight - outer.bottom,
        top: outer.top,
      };
    });
    await expectStatus('待检查账号', 'neutral');
    assert.equal(sessionChecks, 0, 'Automatic checks must wait for an existing dedicated browser');
    assert.equal(await page.locator('#mode, #session-state').count(), 0);
    assert.equal(await status.evaluate(button => Boolean(button.querySelector('[role="status"]'))), true);
    assert.equal(await dot.getAttribute('aria-hidden'), 'true');
    assert.equal((await footer.textContent()).trim(), '@ZlibraryNo');
    const shortFooter = await footerLayout();
    assert.ok(shortFooter.rightGap <= 1, 'Signature must align with the right edge of the footer');
    assert.ok(shortFooter.bottomGap >= -1 && shortFooter.bottomGap <= 64, 'Short-page footer must stay near the window bottom');

    await status.click();
    await recheck.waitFor();
    browserOpen = true;
    accountStatus = 'login-required';
    await recheck.click();
    await expectStatus('请登录账号', 'login');
    const [loginRed, loginGreen] = await dotColor();
    assert.ok(loginRed > loginGreen, 'Login-required dot must be red');
    await status.focus();
    await page.keyboard.press('Enter');
    await page.getByText('示例登录浏览器已打开', { exact: true }).waitFor();
    await page.locator('#settings-login:not(:disabled)').waitFor();
    assert.equal(loginRequests, 1);

    accountStatus = 'logged-in';
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await expectStatus('正常运行', 'ok');
    const [normalRed, normalGreen] = await dotColor();
    assert.ok(normalGreen > normalRed, 'Confirmed running dot must be green');

    for (const [access, label] of [['denied', '搜索被拒绝'], ['rate-limited', '搜索频率受限']]) {
      searchAccess = access;
      await page.evaluate(() => window.dispatchEvent(new Event('focus')));
      await expectStatus(label, 'attention');
      assert.match(await page.locator('#settings-account-status').textContent(), /已登录/);
      assert.match(await page.locator('#browser-session').textContent(), /已登录/);
      assert.equal(await page.locator('#login').isVisible(), false);
      assert.equal(loginRequests, 1);
    }
    searchAccess = null;
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await expectStatus('正常运行', 'ok');

    accountStatus = 'unreachable';
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await expectStatus('连接检查失败', 'attention');
    assert.equal(sessionRetries, 0);
    await recheck.click();
    await expectStatus('正常运行', 'ok');
    assert.equal(sessionRetries, 1);
    assert.equal(loginRequests, 1);

    accountStatus = 'verification';
    await recheck.click();
    await expectStatus('请完成验证', 'attention');
    const [verifyRed, verifyGreen, verifyBlue] = await dotColor();
    assert.ok(verifyRed >= verifyGreen && verifyGreen > verifyBlue, 'Verification dot must be amber');

    accountStatus = 'denied';
    await recheck.click();
    await expectStatus('站点拒绝访问', 'attention');
    assert.equal(await page.locator('#settings-login').textContent(), '重新连接');
    assert.match(await page.locator('#browser-session').textContent(), /普通浏览器/);
    await page.locator('#account-diagnostics').click();
    await page.locator('#check-environment').waitFor();
    await page.locator('[data-settings="site-settings-title"]').click();
    await page.locator('#settings-login').click();
    await expectStatus('站点拒绝访问', 'attention');
    assert.equal(loginRequests, 2);
    accountStatus = 'rate-limited';
    await recheck.click();
    await expectStatus('访问频率受限', 'attention');
    assert.match(await page.locator('#browser-session').textContent(), /429/);

    serviceOnline = false;
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await expectStatus('服务连接异常', 'error');
    assert.equal(await page.locator('#connection-error').isVisible(), true);
    accountStatus = 'logged-in';
    serviceOnline = true;
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await expectStatus('正常运行', 'ok');
    assert.equal(await page.locator('#connection-error').isVisible(), false);

    await page.setViewportSize({ width: 390, height: 700 });
    await page.locator('.nav[data-view="settings"]').click();
    await page.locator('[data-settings="appearance-title"]').click();
    await page.locator('input[name="appearance-theme"][value="dark"]').check();
    await page.locator('[data-settings="site-settings-title"]').click();
    await page.locator('html[data-theme="dark"]').waitFor({ state: 'attached' });
    await expectStatus('正常运行', 'ok');
    assert.equal(await status.isVisible(), true);
    const [darkRed, darkGreen] = await dotColor();
    assert.ok(darkGreen > darkRed, 'Confirmed running dot should remain green in the dark theme');
    // The browser may close between fetching /state and /browser/session.
    accountStatus = 'not-open';
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await expectStatus('上次已登录', 'neutral');
    browserOpen = false;
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await page.locator('#browser-session').filter({ hasText: '未打开' }).waitFor({ state: 'attached' });
    await expectStatus('上次已登录', 'neutral');
    await page.evaluate(() => window.scrollTo(0, 0));
    const longFooter = await footerLayout();
    const settingsBottom = await page.locator('#view-settings').evaluate(view => view.getBoundingClientRect().bottom);
    assert.ok(longFooter.top >= settingsBottom && longFooter.bottomGap < 0, 'Long-page footer must follow the active content');
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'Session controls must fit mobile width');

    demo = true;
    await page.reload();
    await expectStatus('演示模式', 'neutral');
    assert.equal(await page.locator('#demo-banner').isVisible(), true);
    assert.equal(await recheck.isVisible(), false);
  }
  assert.deepEqual(errors, []);
  if (!live) console.log('PASS (fixtures): compact card sizing, responsive grid density, sidebar status, keyboard login, focus recheck, disconnect/recovery, dark/mobile layout, and footer placement.');
  console.log(`PASS (${live ? 'real website + real covers' : 'fixtures'}): cover/grid/list, saved layout, selection, edition comparison, local badges, individual/bulk queue actions, retry/empty search, and mobile width. No books downloaded.`);
} finally { releaseFirstCover.resolve(); await browser.close(); }
