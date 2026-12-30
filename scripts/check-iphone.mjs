// All URLs are fulfilled locally. No login credentials or live downloads.
import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright-core';
import { readFile } from 'node:fs/promises';
import { defaultSite as configuredSite } from '../src/site-trust.js';
import { buildIphone } from './iphone.mjs';
import { sampleBook } from './pwa-sample.mjs';

const engine = process.env.PWA_BROWSER === 'webkit' ? webkit : chromium;
const browser = await engine.launch(engine === chromium ? { channel: 'chrome' } : {});
try {
  const { live: release, preview, expiresAt } = await buildIphone();
  const defaultSite = 'https://books.invalid';
  assert.ok(release.includes('@match        ' + configuredSite + '/*'));
  const live = release.replaceAll(configuredSite, defaultSite);
  const { file } = await sampleBook();
  const page = await browser.newPage({ isMobile: true, hasTouch: true, viewport: { width: 390, height: 844 } });
  page.setDefaultTimeout(engine === webkit ? 27000 : 7000);
  const errors = [], calls = [], outside = [];
  page.on('pageerror', e => errors.push(e.message));
  // Only in this test expose the shadow root so Playwright can interact with the controls.
  await page.addInitScript(() => {
    const attach = Element.prototype.attachShadow;
    Element.prototype.attachShadow = function (options) { return attach.call(this, { ...options, mode: 'open' }); };
    // A browser redirect may leave Playwright routing. Emulate only its final URL.
    const get = window.fetch.bind(window);
    window.fetch = async (url, options) => {
      if (options.mode !== 'same-origin' || options.credentials !== 'same-origin') throw new Error('unexpected options');
      const response = await get(url, options);
      const target = response.headers.get('X-Fixture-Location');
      if (target) Object.defineProperty(response, 'url', { value: new URL(target, url).href });
      return response;
    };
    window.sent = [];
    Object.defineProperties(navigator, {
      canShare: { value: ({ files }) => files.length === 1 },
      share: { value: async ({ files }) => window.sent.push({
        name: files[0].name, type: files[0].type, data: Array.from(new Uint8Array(await files[0].arrayBuffer())),
      }) },
    });
  });
  let scenario = 'normal', unblock;
  const session = '<a href="/logout">退出</a>';
  const card = '<z-bookcard href="/book/42/test" extension="epub" author="作者" title="岛上的两盏灯"></z-bookcard>';
  await page.route('**/*', async route => {
    const url = new URL(route.request().url());
    const html = (body, status = 200) => route.fulfill({ status, contentType: 'text/html; charset=utf-8', body });
    const redirect = location => route.fulfill({ contentType: 'text/html', body: '<main>redirected</main>', headers: { 'X-Fixture-Location': location } });
    if (url.href === 'https://preview.invalid/') return html(preview);
    if (url.origin !== defaultSite) { outside.push(url.href); return route.abort(); }
    const path = url.pathname;
    if (path === '/') return html('<!DOCTYPE html><meta name="viewport" content="width=device-width,initial-scale=1">' +
      (scenario === 'loggedOut' ? '<a href="/login">登录</a>' : session));
    if (path.startsWith('/s/') && scenario === 'alreadyOpen') {
      return html('<!DOCTYPE html><meta name="viewport" content="width=device-width,initial-scale=1">' +
        session + '<div id="searchResultBox"></div>');
    }
    calls.push(url);
    if (path.startsWith('/s/')) {
      if (scenario === 'expire') return html('<input type="password">');
      if (scenario === 'denied') return html('Access denied', 403);
      if (scenario === 'verify') return html('<title>Just a moment</title>Verify you are human');
      if (scenario === 'rate') return html('too many', 429);
      if (scenario === 'empty') return html('<div id="searchResultBox"><p class="no-results">没有结果</p></div>');
      if (scenario === 'hold') await new Promise(resolve => { unblock = resolve; });
      const other = new URL(url);
      other.searchParams.set('page', '2');
      return html(session + '<div id="searchResultBox">' + card.repeat(2) +
        '<z-bookcard href="https://other.invalid/book/1/ab" title="外站"></z-bookcard>' +
        '<div hidden><z-bookcard href="/book/3/b" title="隐藏"></z-bookcard></div>' +
        '<script>window.untrusted=true</script><img src="https://other.invalid/cover"></div>' +
        '<a rel="next" href="' + other + '">下一页</a>');
    }
    if (path === '/book/42/test') {
      if (scenario === 'quota') return html('<div>今日下载次数已用完</div><a href="/dl/42/test">下载</a>');
      if (scenario === 'version') return redirect('/book/43/test');
      return html('<a href="/dl/42/wrong" class="reader-link">线上阅读</a>' +
        '<a aria-disabled="true" href="/dl/42/wrong">下载</a><a hidden href="/dl/42/wrong">下载</a>' +
        '<a href="https://other.invalid/dl/42/wrong">下载</a>' +
        (scenario === 'noFile' ? '' : '<a href="/dl/42/test" class="addDownloadedBook">下载</a>'));
    }
    if (path === '/book/43/test') return html('<a href="/dl/43/test">下载</a>');
    if (path === '/dl/42/test') {
      if (scenario === 'bad') return route.fulfill({ contentType: 'application/octet-stream', body: '<!doctype html>not a book' });
      if (scenario === 'cdn') return redirect('https://other.invalid/file.epub');
      return route.fulfill({ contentType: 'application/epub+zip', body: file });
    }
    return html('未知', 404);
  });

  const tap = id => page.tap('#' + id);
  const base = defaultSite + '/';
  const wait = selector => page.waitForSelector(selector);
  const run = async () => { await page.goto(base); await page.addScriptTag({ content: live }); };
  const error = async pattern => {
    await wait('#status[data-error]');
    assert.match(await page.innerText('#status'), pattern);
    assert.equal(page.url(), base);
  };
  scenario = 'loggedOut';
  await run();
  assert.ok(await page.isHidden('#panel'));
  await wait('#launch');
  await tap('launch');
  assert.ok(await page.locator('.mark').evaluate(img => img.src.startsWith('data:image/png;base64,') && img.naturalWidth > 0));
  for (const [width, colorScheme, primary] of [[320, 'dark', 'rgb(146, 198, 225)'], [390, 'light', 'rgb(112, 169, 201)']]) {
    await page.setViewportSize({ width, height: 760 });
    await page.emulateMedia({ colorScheme });
    assert.equal(await page.locator('#submit').evaluate(button => getComputedStyle(button).backgroundColor), primary);
    assert.ok(await page.locator('#panel').evaluate(el => el.scrollWidth <= el.clientWidth));
  }
  await tap('files');
  await tap('sample');
  await wait('#save[href]');
  assert.match(await page.innerText('#size'), /内置样书/);
  assert.equal(calls.length, 0);
  await page.tap('.send-now');
  await page.waitForFunction(() => window.sent.length === 1);
  assert.deepEqual(await page.evaluate(() => window.sent[0].data), Array.from(file));
  await tap('clear');
  await tap('find');
  await tap('website');
  await wait('#launch');
  assert.match(await page.innerText('#launch'), /返回/);
  await page.evaluate(() => { document.querySelector('a').href = '/logout'; });
  await wait('dialog[open]');
  await tap('website');
  await wait('#launch');
  await tap('launch');
  scenario = 'alreadyOpen';
  const opened = base + 's/' + encodeURIComponent('已经搜索') + '?extensions%5B0%5D=epub&languages%5B%5D=chinese&page=2';
  await page.goto(opened);
  await page.addScriptTag({ content: live });
  await wait('dialog[open]');
  await page.evaluate(card => { document.getElementById('searchResultBox').innerHTML = card; }, card.replace('extension=', 'style="display:block;height:40px" extension='));
  await wait('#results li');
  assert.equal(await page.inputValue('#query'), '已经搜索');
  assert.equal(await page.inputValue('#language'), 'chinese');
  assert.equal(await page.inputValue('#format'), 'EPUB');
  assert.match(await page.innerText('#number'), /第 2 页/);
  await page.tap('li button');
  await wait('#confirm');
  assert.equal(calls.length, 0);
  assert.equal(page.url(), opened);
  scenario = 'normal';
  await run();
  await wait('dialog[open]');
  assert.equal(calls.length, 0);
  await page.fill('#query', '作者 & A?#');
  for (const [name, pattern] of [['expire', /登录/], ['denied', /拒绝/], ['verify', /验证/], ['rate', /频繁/]]) {
    scenario = name;
    await tap('submit');
    await error(pattern);
    assert.ok(await page.isHidden('#confirm'));
  }
  scenario = 'empty';
  await tap('submit');
  await page.waitForFunction(() => document.querySelector('#zlibraryno-iphone').shadowRoot.getElementById('hint').textContent.includes('没有找到'));
  scenario = 'hold';
  await tap('submit');
  await wait('#cancel');
  await tap('cancel');
  await error(/已取消/);
  unblock?.();
  scenario = 'normal';
  await tap('submit');
  await wait('li button');
  assert.equal(await page.locator('#results li').count(), 1);
  assert.equal(decodeURIComponent(calls.at(-1).pathname), '/s/作者 & A?#');
  assert.equal(calls.at(-1).searchParams.get('extensions[]'), 'epub');
  assert.equal(await page.evaluate(() => window.untrusted), undefined);
  await tap('next');
  await wait('li button');
  assert.equal(calls.at(-1).searchParams.get('page'), '2');
  await tap('prev');
  await page.tap('li button');
  await wait('#confirm');
  assert.ok(calls.every(url => url.pathname.startsWith('/s/')));
  for (const [name, pattern] of [['quota', /额度/], ['noFile', /下载按钮/], ['version', /版本/], ['bad', /格式/], ['cdn', /跨站|其他站点/]]) {
    const index = calls.length;
    scenario = name;
    await tap('confirm');
    await error(pattern);
    assert.ok(await page.isHidden('#finished'));
    assert.equal(calls.slice(index).filter(url => url.pathname.startsWith('/dl/')).length, ['bad', 'cdn'].includes(name) ? 1 : 0);
  }
  scenario = 'normal';
  await tap('confirm');
  await wait('#save[href]');
  assert.equal(page.url(), base);
  assert.deepEqual(calls.slice(-2).map(url => url.pathname), ['/book/42/test', '/dl/42/test']);
  assert.match(await page.textContent('#filename'), /岛上的两盏灯\.epub/);
  if (engine === chromium) {
    const [download] = await Promise.all([page.waitForEvent('download'), tap('save')]);
    assert.deepEqual(await readFile(await download.path()), file);
  }
  await page.tap('.send-now');
  await page.waitForFunction(() => window.sent.length === 1);
  assert.match(await page.innerText('.send-state'), /接收应用确认/);
  assert.equal(await page.innerText('.send-now'), '再分享一次');
  await page.tap('.send-now');
  await page.waitForFunction(() => window.sent.length === 2);
  const sent = await page.evaluate(() => window.sent);
  assert.equal(sent.length, 2);
  assert.deepEqual(sent[0], { name: '岛上的两盏灯.epub', type: 'application/epub+zip', data: Array.from(file) });
  assert.deepEqual(sent[1], sent[0]);
  assert.equal(await page.evaluate(() => localStorage.length + sessionStorage.length), 0);
  for (const width of [320, 390, 768]) {
    await page.setViewportSize({ width, height: 760 });
    assert.ok(await page.locator('#panel').evaluate(el => el.scrollWidth <= el.clientWidth));
  }
  await tap('clear');
  assert.ok(await page.isHidden('#finished'));
  assert.equal(await page.getAttribute('#save', 'href'), null);
  const before = calls.length;
  await page.goto(base);
  await page.addScriptTag({ content: live.replace(expiresAt, '2000-01-01') });
  await page.fill('#query', 'expired');
  await tap('submit');
  await error(/过期/);
  assert.equal(calls.length, before);
  await page.goto('https://preview.invalid/');
  await tap('submit');
  await page.tap('li button');
  await tap('confirm');
  await wait('#save[href]');
  assert.equal(calls.length, before);
  assert.deepEqual(outside, []);
  assert.deepEqual(errors, []);
  console.log(engine.name(), browser.version(), 'passed: embedded sample, login return, rendered and fetched results, paging, blocked/expired/cancel, quota, version, file and shares, demo');
} finally { await browser.close(); }
