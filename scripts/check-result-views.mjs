import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
const origin = process.env.TEST_ORIGIN || 'http://127.0.0.1:3210';
const live = process.argv.includes('--live');
const browser = await chromium.launch({ channel: 'chrome', headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 1080 } });
  const errors = []; let submitted = null, retried = false;
  page.on('pageerror', error => errors.push(error.message));
  // Never create real download jobs in a display test, including --live.
  await page.route('**/api/queue/add', route => { submitted = route.request().postDataJSON().books; return route.fulfill({ json: { added: submitted.length, skipped: 0 } }); });
  if (!live) {
    const books = [
      { id: '/book/1/test', url: 'https://zh.z-library.sk/book/1/test', title: '有封面的书', author: '作者甲', format: 'EPUB', year: '2020', language: '中文', size: '1 MB', cover: 'https://covers.example/good.png' },
      { id: '/book/2/test', url: 'https://zh.z-library.sk/book/2/test', title: '封面加载失败的书', author: '作者乙', format: 'PDF', cover: 'https://covers.example/missing.png' },
      { id: '/book/3/test', url: 'https://zh.z-library.sk/book/3/test', title: '没有封面的书', author: '作者丙', format: 'PDF' },
      { id: '/book/4/test', url: 'https://zh.z-library.sk/book/4/test', title: '有封面的书', author: '作者甲', format: 'PDF', edition: '第二版' },
      { id: '/book/5/test', url: 'https://zh.z-library.sk/book/5/test', title: '有封面的书', author: '作者乙', format: 'EPUB' },
    ];
    await page.route('**/api/search', route => {
      const { query } = route.request().postDataJSON();
      if (query === 'retry' && !retried) {
        retried = true;
        return route.fulfill({ status: 503, json: { error: '样本：站点暂不可用' } });
      }
      return route.fulfill({ json: { books: ['missing', 'retry'].includes(query) ? [] : books, page: 1, hasNext: false } });
    });
    await page.route('**/api/library/known', route => route.fulfill({ json: { books: [{ url: books[3].url, format: books[3].format }] } }));
    await page.route('https://covers.example/good.png', route => route.fulfill({ contentType: 'image/png', body: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64') }));
    await page.route('https://covers.example/missing.png', route => route.fulfill({ status: 404, body: 'not found' }));
  }
  await page.goto(origin);
  await page.locator('#query').fill(live ? 'Pride and Prejudice' : 'test');
  await page.locator('#search-submit').click();
  await page.waitForSelector('.book-card', { timeout: 60000 });
  await page.waitForSelector('.cover.has-image', { timeout: 30000 });
  assert.ok(await page.locator('.has-image .book-cover-image').first().evaluate(img => img.naturalWidth > 0));
  if (!live) {
    await page.waitForFunction(() => document.querySelectorAll('.book-card')[1].querySelector('.book-cover-image') === null);
    assert.equal(await page.locator('.book-card').nth(1).locator('.cover-book').isVisible(), true);
    assert.equal(await page.locator('.book-card').nth(2).locator('.cover-book').isVisible(), true);
    assert.equal(await page.locator('.book-card').nth(4).locator('[data-edition-group]').count(), 0);
    await page.locator('.book-card').first().getByRole('button', { name: '比较版本' }).click();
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
  await page.locator('[data-layout="list"]').click();
  assert.equal(await page.locator('#book-grid').evaluate(el => el.classList.contains('list-view')), true);
  assert.equal(await page.locator('.cover-check').first().isChecked(), true);
  assert.equal(await page.locator('#selected-count').innerText(), '1');
  await mkdir('test-results', { recursive: true });
  await page.screenshot({ path: `test-results/results-${live ? 'live' : 'fixture'}-list.png` });
  await page.locator('[data-layout="cards"]').click();
  assert.equal(await page.locator('.cover-check').first().isChecked(), true);
  await page.screenshot({ path: `test-results/results-${live ? 'live' : 'fixture'}-cards.png` });
  await page.locator('[data-layout="list"]').click();
  await page.locator('#download-selected').click();
  await page.waitForFunction(() => document.querySelector('#selected-count').textContent === '0');
  assert.equal(submitted?.length, 1);
  await page.locator('#search-ready').getByRole('button', { name: '查看下载管理' }).waitFor();
  await page.setViewportSize({ width: 390, height: 844 });
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'List must fit mobile width');
  await page.locator('.book-card').first().scrollIntoViewIfNeeded();
  await page.screenshot({ path: `test-results/results-${live ? 'live' : 'fixture'}-mobile.png` });
  if (!live) {
    await page.locator('#query').fill('retry');
    await page.locator('#search-submit').click();
    await page.locator('#retry-search').waitFor();
    assert.match(await page.locator('#search-message').textContent(), /暂不可用/);
    await page.locator('#retry-search').click();
    await page.getByRole('heading', { name: '没有找到符合条件的书籍' }).waitFor();
    assert.equal(await page.locator('#retry-search').isVisible(), false);
  }
  await page.reload();
  assert.equal(await page.locator('[data-layout="list"]').getAttribute('aria-pressed'), 'true');
  if (!live) {
    let checks = [];
    await page.route('**/api/state', async route => {
      const response = await route.fetch();
      return route.fulfill({ response, json: { ...await response.json(), demo: false } });
    });
    await page.route('**/api/diagnostics', route => route.fulfill({ json: { checks } }));
    await page.reload();
    const session = page.locator('#session-state');
    const recheck = page.locator('#check-session-top');
    await recheck.waitFor();
    for (const [code, label] of [
      ['SESSION_NOT_OPEN', '账号未检测'], ['SESSION_LOGIN_REQUIRED', '需登录'],
      ['SESSION_VERIFICATION_REQUIRED', '需验证'], ['SESSION_LOGGED_IN', '已登录'],
      ['SESSION_ACCESS_DENIED', '站点异常'],
    ]) {
      checks = [{ id: 'session', code }];
      await recheck.click();
      await page.waitForFunction(expected => document.querySelector('#session-state').textContent === expected, label);
    }
    assert.equal(await session.isVisible(), true);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'Session controls must fit mobile width');
  }
  assert.deepEqual(errors, []);
  console.log(`PASS (${live ? 'real website + real covers' : 'fixtures'}): covers, card/list switch, selection, edition comparison, local badges, queue link, retry/empty search, and mobile width. No books downloaded.`);
} finally { await browser.close(); }
