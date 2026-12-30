import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { chromium, webkit } from 'playwright-core';
import { startLibrary } from '../src/server.js';
import { defaultSite } from '../src/site-trust.js';
import { createBridge } from './pwa-bridge.mjs';
import { startPwa } from './pwa-login.mjs';
import { sampleDesktop } from '../test/pwa-book-fixture.js';

const engine = process.env.PWA_BROWSER === 'webkit' ? webkit : chromium;
const browser = await engine.launch(engine === chromium ? { channel: process.env.BROWSER_CHANNEL || 'chrome' } : {});
const root = await mkdtemp(path.join(tmpdir(), 'zlibraryno-pwa-'));
const files = path.join(root, 'books');
const desktop = await startLibrary({ demo: true, dataDir: path.join(root, 'data'), defaultDirectory: files, port: 0 });
let state = 'login-required';
const actions = [], errors = [];
const queries = [];
const bridge = createBridge({
  locate: async () => ({ profile: 'test', pid: process.pid, port: Number(new URL(desktop.origin).port) }),
  act: async (_, action) => { actions.push(action); return state; },
  search: async (_, query) => {
    if (query === 'rejected') return { error: 'denied' };
    queries.push(query);
    return { source: 'website', page: 1, books: [
      { title: 'Pride and Prejudice', author: 'Jane Austen', year: '1813', format: 'TXT', url: defaultSite + '/book/1/demo' },
      { title: '<img src=x>超长中文书名' + 'A'.repeat(180), url: 'https://example.org/private' },
    ] };
  },
});
let sample;
const service = await startPwa({
  port: 0, bridge: (...args) => (sample?.bridge || bridge)(...args),
  getSite: async () => ({ site: defaultSite, expiresAt: '2099-01-01' }),
});
try {
  const pc = await browser.newPage();
  const phone = await browser.newPage({ isMobile: true, hasTouch: true, viewport: { width: 390, height: 844 } });
  for (const page of [pc, phone]) {
    page.setDefaultTimeout(engine === webkit ? 45000 : 8000);
    page.on('pageerror', error => errors.push(error.message));
  }
  // Mock at the fetch boundary. WebKit can skip Playwright routing on a controlled page.
  await phone.addInitScript(site => {
    const fetchLocal = window.fetch.bind(window);
    window.directAttempts = [];
    window.fetch = async (url, options) => {
      const target = new URL(url, location.href);
      if (target.origin === location.origin) return fetchLocal(url, options);
      if (target.href !== site + '/') throw new Error('Unexpected site');
      window.directAttempts.push([options.mode, options.credentials, options.redirect]);
      if (!window.fixture) throw new TypeError('Cross-origin read denied');
      const response = new Response(window.fixture, { headers: { 'Content-Type': 'text/html' } });
      Object.defineProperty(response, 'url', { value: target.href });
      return response;
    };
  }, defaultSite);

  await Promise.all([pc.goto(service.origin, { waitUntil: 'commit' }),
    phone.goto(service.origin + '/?phone', { waitUntil: 'commit' })]);
  await pc.waitForSelector('#safari-test');
  assert.equal(await pc.textContent('#safari-host'), new URL(defaultSite).hostname);
  assert.ok(await pc.isVisible('#extension-setup'));
  assert.equal(await pc.getAttribute('#get-iphone', 'href'), './ZlibraryNo-iPhone.zip');
  assert.ok(await pc.isHidden('#iphone-scan'));
  assert.ok(await phone.isHidden('#extension-setup'));
  assert.ok(await pc.isHidden('#bridge'));
  assert.ok(await pc.isHidden('#invite'));
  assert.deepEqual(actions, []);
  await pc.click('#toggle-tools');
  await pc.waitForSelector('#desktop-state[data-tone=warn]');
  await pc.click('#toggle-tools');
  assert.ok(await pc.isHidden('#bridge'));
  await pc.click('#toggle-tools');
  await phone.waitForSelector('#pair-form');
  for (const [width, colorScheme] of [[320, 'dark'], [390, 'light']]) {
    await phone.setViewportSize({ width, height: 568 });
    await phone.emulateMedia({ colorScheme });
    const bottom = await phone.locator('#permission').evaluate(el => el.getBoundingClientRect().bottom);
    assert.ok(bottom <= 568, 'Pairing notice must be visible without scrolling at ' + width + ' px, got ' + bottom);
    assert.ok(await phone.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    assert.ok(await phone.isHidden('#sample'));
    assert.ok(await phone.isHidden('#direct'));
    assert.match(await phone.innerText('#permission'), /15 分钟.*账号和 Cookie 留在电脑/);
    assert.match(await phone.innerText('#intro'), /勿将配对码发给他人/);
  }
  await phone.setViewportSize({ width: 390, height: 844 });
  await phone.tap('#try summary');
  await phone.tap('#sample');
  await phone.waitForSelector('#read');
  await phone.waitForSelector('#received-delivery');
  await phone.waitForSelector('#received-delivery .share-help');
  assert.equal(await phone.locator('#received-delivery [data-to]').count(), 0);
  assert.equal(await phone.getAttribute('#received-delivery .share-help a:last-of-type', 'href'), 'https://www.amazon.com/sendtokindle');
  assert.match(await phone.innerText('#book-title'), /岛上的两盏灯/);
  assert.ok(await phone.isHidden('#pair-form'));
  if (engine === chromium) {
    const expected = await (await fetch(service.origin + '/sample.epub')).arrayBuffer();
    const [file] = await Promise.all([phone.waitForEvent('download'), phone.tap('#save-file')]);
    assert.deepEqual(await readFile(await file.path()), Buffer.from(expected));
  }
  await phone.tap('#read');
  await phone.waitForSelector('#reader[open]');
  await phone.tap('#next');
  assert.match(await phone.textContent('#reader-text'), /回家的小路/);
  await phone.tap('#close-reader');
  await phone.tap('#back-books');
  await phone.waitForSelector('#pair-form');
  assert.ok(await phone.isHidden('#received-delivery'));
  assert.equal(await phone.getAttribute('#save-file', 'href'), null);
  assert.deepEqual(actions, ['read']);
  assert.deepEqual(queries, []);
  await pc.click('#open');
  await pc.waitForSelector('#open:enabled');
  assert.deepEqual(actions, ['read', 'open']);
  await pc.click('#issue');
  await pc.waitForSelector('#pair-code');
  const code = (await pc.locator('#pair-code').innerText()).replace(/\s/g, '');
  await phone.fill('#code', '00000000');
  await phone.tap('#pair-form button');
  await phone.waitForSelector('#desktop-state[data-tone=warn]');
  assert.match(await phone.innerText('#desktop-state'), /配对码不正确/);
  state = 'logged-in';
  await phone.fill('#code', code);
  await phone.tap('#pair-form button');
  await phone.waitForSelector('#desktop-state[data-tone=yes]');
  assert.ok(await phone.isHidden('#sample'));
  assert.deepEqual(actions, ['read', 'open', 'check']);
  assert.ok(await phone.locator('#search').isHidden());
  assert.ok(await phone.locator('#open').isHidden());
  assert.equal(await phone.locator('input[type=password]').count(), 0);
  for (const width of [320, 390, 768]) {
    await phone.setViewportSize({ width, height: 844 });
    assert.ok(await phone.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  }
  assert.deepEqual(await phone.evaluate(() => window.directAttempts), []);
  await phone.tap('#web summary');
  await phone.tap('#direct');
  await phone.waitForSelector('#direct-state[data-tone=warn]');
  assert.equal(await phone.getAttribute('#desktop-state', 'data-tone'), 'yes');
  await phone.evaluate(() => { window.fixture = '<a href="https://other.invalid/logout">exit</a>'; });
  await phone.tap('#direct');
  await phone.waitForSelector('#direct-state[data-tone=""]');
  await phone.evaluate(() => { window.fixture = '<form action="/logout"></form><script>document.body.textContent="unexpected"</script>'; });
  await phone.tap('#direct');
  await phone.waitForSelector('#direct-state[data-tone=yes]');
  assert.match(await phone.innerText('#direct-state'), /站点首页可读[\s\S]*电脑登录状态和下载权限仍需单独检查/);
  assert.match(await phone.innerText('#desktop-state'), /电脑检测到登录标记/);
  assert.deepEqual(await phone.evaluate(() => window.directAttempts), Array(3).fill(['cors', 'include', 'error']));

  await pc.click('#revoke');
  await pc.waitForSelector('#invite-message');
  await phone.tap('#check');
  await phone.waitForSelector('#pair-form');
  assert.match(await phone.innerText('#desktop-state'), /撤销/);
  await pc.check('#allow-search');
  await pc.click('#issue');
  await pc.waitForSelector('#pair-code');
  await phone.fill('#code', (await pc.locator('#pair-code').innerText()).replace(/\s/g, ''));
  await phone.tap('#pair-form button');
  await phone.waitForSelector('#submit-search:enabled');
  await phone.fill('#query', 'rejected');
  await phone.tap('#submit-search');
  await phone.waitForSelector('#desktop-state[data-tone=warn]');
  assert.match(await phone.innerText('#desktop-state'), /站点拒绝访问/);
  assert.ok(await phone.isHidden('#search-form'));
  await phone.tap('#disconnect');
  await phone.waitForSelector('#pair-form');
  await pc.check('#allow-search');
  await pc.click('#issue');
  await pc.waitForSelector('#pair-code');
  await phone.fill('#code', (await pc.locator('#pair-code').innerText()).replace(/\s/g, ''));
  const [paired] = await Promise.all([
    phone.waitForResponse(response => response.url().endsWith('/pair')),
    phone.tap('#pair-form button'),
  ]);
  await phone.waitForSelector('#query');
  await phone.fill('#query', 'https://example.org/');
  await phone.tap('#submit-search');
  await phone.waitForSelector('#search-status[data-error]');
  assert.deepEqual(queries, []);
  await phone.fill('#query', 'Pride and Prejudice');
  await phone.tap('#submit-search');
  await phone.waitForSelector('#books li');
  assert.deepEqual(queries, ['Pride and Prejudice']);
  assert.equal(await phone.locator('#books li').count(), 2);
  assert.equal(await phone.locator('#books img, #books a').count(), 0);
  assert.match(await phone.innerText('#books'), /Jane Austen/);
  assert.ok(await phone.locator('#search-form').isHidden());
  const replay = await phone.evaluate(async token => {
    const response = await fetch('./search', {
      method: 'POST',
      headers: { 'X-ZlibraryNo': 'pwa', 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
      body: JSON.stringify({ query: 'Pride and Prejudice' }),
    });
    return [response.status, (await response.json()).error];
  }, (await paired.json()).token);
  assert.deepEqual(replay, [403, 'no-search']);
  assert.equal(queries.length, 1);
  for (const width of [320, 390, 768]) {
    await phone.setViewportSize({ width, height: 844 });
    assert.ok(await phone.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  }
  await phone.tap('#disconnect');
  await phone.waitForSelector('#pair-form');
  assert.equal(await phone.locator('#books li').count(), 0);
  await pc.check('#allow-search');
  await pc.check('#allow-book');
  await pc.click('#issue');
  await pc.waitForSelector('#pair-code');
  await phone.fill('#code', (await pc.locator('#pair-code').innerText()).replace(/\s/g, ''));
  await phone.tap('#pair-form button');
  await phone.waitForSelector('#submit-search:enabled');
  await phone.fill('#query', 'Pride and Prejudice');
  await phone.tap('#submit-search');
  await phone.locator('.choose').first().tap();
  await phone.waitForSelector('#consent');
  assert.equal(await phone.isEnabled('#download'), false);
  await phone.tap('#back-books');
  await phone.locator('.choose').first().tap();
  await phone.waitForSelector('#consent');
  assert.equal(await phone.isChecked('#permitted'), false);
  await phone.check('#permitted');
  await phone.tap('#download');
  await phone.waitForSelector('#receive');
  await phone.tap('#receive');
  await phone.waitForSelector('#save-file');
  const names = await readdir(files);
  assert.equal(names.length, 1);
  const original = await readFile(path.join(files, names[0]), 'utf8');
  if (engine === chromium) {
    const [file] = await Promise.all([phone.waitForEvent('download'), phone.tap('#save-file')]);
    assert.equal(await readFile(await file.path(), 'utf8'), original);
  }
  await phone.tap('#read');
  await phone.waitForSelector('#reader[open]');
  assert.equal(await phone.textContent('#reader-text'), original);
  await phone.tap('#close-reader');
  await phone.tap('#disconnect');
  assert.equal(await phone.getAttribute('#save-file', 'href'), null);
  assert.equal(await phone.textContent('#reader-text'), '');
  await phone.waitForSelector('#pair-form');
  sample = await sampleDesktop();
  await phone.setViewportSize({ width: 390, height: 844 });
  await pc.check('#allow-search');
  await pc.check('#allow-book');
  await pc.click('#issue');
  await pc.waitForSelector('#pair-code');
  await phone.fill('#code', (await pc.locator('#pair-code').innerText()).replace(/\s/g, ''));
  await phone.tap('#pair-form button');
  await phone.waitForSelector('#submit-search:enabled');
  await phone.fill('#query', '海边来信');
  await phone.tap('#submit-search');
  await phone.locator('.choose').first().tap();
  await phone.check('#permitted');
  await phone.tap('#download');
  await phone.tap('#receive');
  if (engine === chromium) {
    const [file] = await Promise.all([phone.waitForEvent('download'), phone.tap('#save-file')]);
    assert.deepEqual(await readFile(await file.path()), sample.bytes);
  }
  await phone.tap('#read');
  await phone.waitForSelector('#reader[open]');
  assert.match(await phone.textContent('#reader-text'), /蓝色信封/);
  await phone.setViewportSize({ width: 320, height: 568 });
  assert.ok(await phone.evaluate(() => document.querySelector('#reader').scrollWidth <= innerWidth));
  await phone.selectOption('#chapter', { index: 1 });
  assert.match(await phone.textContent('#reader-text'), /回信交给了风/);
  await phone.tap('#prev');
  await phone.tap('#next');
  assert.match(await phone.textContent('#reader-text'), /回信交给了风/);
  await phone.tap('#prev');
  assert.match(await phone.textContent('#reader-text'), /蓝色信封/);
  await phone.tap('#close-reader');
  await phone.tap('#disconnect');
  assert.equal(sample.sent.length, 1);
  await phone.waitForFunction(() => navigator.serviceWorker?.controller);
  const entries = await phone.evaluate(async () => {
    const cache = await caches.open((await caches.keys())[0]);
    return (await cache.keys()).map(req => new URL(req.url).pathname);
  });
  assert.deepEqual(entries.sort(), ['/app.js', '/catalog.json', '/delivery.js', '/icon-180.png', '/icon-192.png', '/icon-512.png',
    '/index.html', '/manifest.json', '/pickup.js', '/send.css', '/send.html', '/send.js', '/style.css']);
  assert.equal(await phone.evaluate(() => localStorage.length + sessionStorage.length), 0);
  await service.close();
  await phone.goto(service.origin + '/?offline', { waitUntil: 'domcontentloaded' });
  await phone.waitForSelector('#notice');
  assert.ok(await phone.locator('#bridge').isHidden());
  assert.deepEqual(errors, []);
  console.log(engine.name() + ' ' + browser.version() + ' passed: pairing, search, replay 403, revoke, desktop queue, TXT and EPUB reading, offline shell');
} finally {
  await browser.close();
  await service.close();
  sample?.close();
  await desktop.close();
  await rm(root, { recursive: true, force: true, maxRetries: 4 });
}
