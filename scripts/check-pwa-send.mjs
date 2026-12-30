import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { chromium, webkit } from 'playwright-core';
import { defaultSite } from '../src/site-trust.js';
import { buildSearchUrl } from '../src/utils.js';
import { startPwa } from './pwa-login.mjs';

const engine = process.env.PWA_BROWSER === 'webkit' ? webkit : chromium;
const browser = await engine.launch(engine === chromium ? { channel: process.env.BROWSER_CHANNEL || 'chrome' } : {});
const site = { site: defaultSite, expiresAt: '2099-02-01' };
const service = await startPwa({ port: 0, getSite: async () => site });
const origin = service.origin;
try {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  page.setDefaultTimeout(engine === webkit ? 35000 : 9000);
  const errors = [], unexpected = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('request', req => {
    if (req.method() !== 'GET' || !req.url().startsWith(origin + '/')) unexpected.push(req.url());
  });
  // No third-party navigation, uploads or native sharing. Observe the exact handoff.
  await page.addInitScript(() => {
    window.transfers = [];
    window.links = [];
    document.addEventListener('click', event => {
      const a = event.target.closest('a');
      if (!a || a.origin === location.origin || a.download) return;
      event.preventDefault();
      window.links.push(a.href);
    });
    Object.defineProperties(navigator, {
      canShare: { value: data => !window.noShare && data.files.length === 1 },
      share: { value: async data => {
        if (window.cancel) throw new DOMException('Cancelled', 'AbortError');
        if (window.reject) throw new DOMException('Blocked', 'NotAllowedError');
        const file = data.files[0];
        window.transfers.push({ fields: Object.keys(data), name: file.name, type: file.type,
          bytes: Array.from(new Uint8Array(await file.arrayBuffer())) });
      } },
    });
  });
  const open = async () => {
    await page.goto(origin + '/send.html', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#site-login[href]');
    await page.waitForFunction(() => navigator.serviceWorker?.controller);
  };
  await open();
  assert.ok(await page.isVisible('#keywords'));
  assert.ok(await page.isVisible('.direct-share'));
  assert.equal(await page.getAttribute('#site-login', 'target'), null);
  assert.equal(await page.getAttribute('#search-site', 'target'), null);
  assert.equal(await page.getAttribute('#test-download', 'href'), 'https://www.gutenberg.org/ebooks/11.epub3.images');
  await page.tap('#site-login');
  const query = '一本书 & A? #3';
  await page.fill('#keywords', query);
  await page.tap('#search-site');
  assert.equal(await page.getAttribute('#search-site', 'href'), buildSearchUrl(defaultSite, query, { format: 'EPUB' }));
  await page.tap('[data-format="pdf"]');
  assert.equal(await page.getAttribute('#search-site', 'href'), buildSearchUrl(defaultSite, query, { format: 'PDF' }));
  await page.tap('#search-site');
  await page.tap('[data-format=""]');
  await page.tap('#search-site');
  assert.deepEqual(await page.evaluate(() => window.links), [defaultSite + '/', ...['EPUB', 'PDF', ''].map(format =>
    buildSearchUrl(defaultSite, query, { format }))]);
  await page.fill('#keywords', 'https://other.invalid/');
  assert.equal(await page.getAttribute('#search-site', 'href'), null);
  assert.equal(await page.getAttribute('#site-login', 'href'), defaultSite + '/');
  await page.tap('#use-sample');
  await page.waitForSelector('.send-now');
  assert.equal(await page.locator('[data-to],.send-other').count(), 0);
  assert.equal(await page.innerText('.send-now'), '分享这本书');
  assert.ok(await page.isHidden('.share-help a'));
  assert.equal(await page.evaluate(() => window.transfers.length), 0);
  for (const [width, colorScheme, primary] of [[320, 'dark', 'rgb(146, 198, 225)'], [390, 'light', 'rgb(112, 169, 201)']]) {
    await page.setViewportSize({ width, height: 844 });
    await page.emulateMedia({ colorScheme });
    for (const selector of ['#search-site', '.send-now']) {
      await page.waitForFunction(([selector, primary]) =>
        getComputedStyle(document.querySelector(selector)).backgroundColor === primary, [selector, primary]);
      assert.ok((await page.locator(selector).boundingBox()).height >= 44);
    }
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  }
  const expected = Buffer.from(await (await fetch(origin + '/sample.epub')).arrayBuffer());
  if (engine === chromium) {
    const [saved] = await Promise.all([page.waitForEvent('download'), page.tap('.save-copy')]);
    assert.deepEqual(await readFile(await saved.path()), expected);
  }
  await page.tap('.send-now');
  await page.waitForFunction(() => window.transfers.length === 1);
  assert.deepEqual(await page.evaluate(() => window.transfers[0]), {
    fields: ['files'], name: '岛上的两盏灯.epub', type: 'application/epub+zip', bytes: Array.from(expected),
  });
  assert.match(await page.textContent('.send-state'), /菜单已关闭.*接收应用确认/);
  assert.doesNotMatch(await page.textContent('.send-state'), /导入成功|微信读书|Kindle/);
  assert.equal(await page.innerText('.send-now'), '再分享一次');
  assert.equal(await page.evaluate(() => window.transfers.length), 1);
  await page.evaluate(() => { window.cancel = true; });
  await page.tap('.send-now');
  assert.match(await page.textContent('.send-state'), /已取消/);
  assert.equal(await page.innerText('.send-now'), '分享这本书');
  assert.ok(await page.isEnabled('.send-now'));
  await page.evaluate(() => { window.cancel = false; window.reject = true; });
  await page.tap('.send-now');
  assert.match(await page.textContent('.send-state'), /无法通过/);
  assert.ok(await page.isVisible('.share-help[open]'));
  assert.deepEqual(await page.locator('.share-help a').evaluateAll(links => links.map(a => a.href)),
    ['https://weread.qq.com/web/upload', 'https://www.amazon.com/sendtokindle']);
  await page.evaluate(() => { window.reject = false; });
  await page.tap('.send-now');
  await page.waitForFunction(() => window.transfers.length === 2);
  assert.deepEqual(await page.evaluate(() => window.transfers[1]), await page.evaluate(() => window.transfers[0]));
  assert.match(await page.textContent('.send-state'), /接收应用确认/);
  await page.tap('.remove-file');
  assert.equal(await page.getAttribute('.save-copy', 'href'), null);
  const pick = async (name, buffer) => {
    await page.setInputFiles('.book-input', { name, mimeType: 'application/octet-stream', buffer });
  };
  for (const [name, bytes] of [['empty.epub', ''], ['fake.epub', '<html>login'], ['bad.pdf', 'bad'],
    ['error.txt', '<!doctype html>'], ['book.exe', 'text']]) {
    await pick(name, Buffer.from(bytes));
    await page.waitForSelector('.send-state[data-error]');
    assert.ok(await page.isHidden('.send-now'));
  }
  const pdf = Buffer.from('%PDF-1.4\nexample');
  await pick('读物.pdf', pdf);
  await page.waitForSelector('.send-now');
  assert.ok(await page.isHidden('.share-help a'));
  await page.tap('.send-now');
  await page.waitForFunction(() => window.transfers.length === 3);
  assert.equal(await page.innerText('.send-now'), '再分享一次');
  assert.deepEqual(await page.evaluate(() => window.transfers[2].bytes), Array.from(pdf));
  await page.evaluate(() => { window.noShare = true; });
  await pick('很长的中文书名'.repeat(10) + '.txt', Buffer.from('你好，世界'));
  await page.waitForFunction(() => document.querySelector('.send-state').textContent.includes('浏览器无法分享'));
  assert.ok(await page.isHidden('.send-now'));
  assert.ok(await page.isVisible('.share-help[open]'));
  for (const width of [320, 390, 768]) {
    await page.setViewportSize({ width, height: 844 });
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  }
  await page.tap('.remove-file');
  await page.evaluate(() => { window.noShare = false; });
  await pick('手动选书.epub', expected);
  await page.tap('.send-now');
  await page.waitForFunction(() => window.transfers.length === 4);
  assert.deepEqual(await page.evaluate(() => window.transfers[3].bytes), Array.from(expected));
  assert.equal(await page.evaluate(() => localStorage.length + sessionStorage.length), 0);
  assert.deepEqual(unexpected, []);
  site.expiresAt = '2000-01-01';
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => document.getElementById('source-note').textContent.includes('已过期'));
  assert.ok(await page.isHidden('#quick-search'));
  assert.equal(await page.getAttribute('#search-site', 'href'), null);
  assert.ok(await page.isHidden('#site-login'));
  site.expiresAt = '2099-02-01';
  await open();
  await service.close();
  await open();
  assert.ok(await page.isHidden('#pair-link'));
  await pick('本机.txt', Buffer.from('从本机文件中选书'));
  await page.tap('.send-now');
  await page.waitForFunction(() => window.transfers.length === 1);
  assert.equal(await page.evaluate(() => window.transfers[0].type), 'text/plain');
  assert.deepEqual(errors, []);
  console.log(engine.name() + ' passed: search links, sample, local files, mocked shares, cancel, fallback, expiry and server off');
} finally {
  await browser.close();
  await service.close();
}
