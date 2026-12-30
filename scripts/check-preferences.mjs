// Headless UI fixtures. All transfer and MCP requests stay inside this test.
import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { startLibrary } from '../src/server.js';
import { defaultMcpPermissions } from '../src/mcp-tool-access.js';

const temp = await realpath(tmpdir());
const root = await mkdtemp(path.join(temp, 'zlib-preferences-'));
let browser, service;
try {
  service = await startLibrary({ demo: true, dataDir: path.join(root, 'data'), defaultDirectory: path.join(root, 'downloads') });
  browser = await chromium.launch({ channel: process.env.BROWSER_CHANNEL || 'chrome', headless: true });
  const page = await browser.newPage({ viewport: { width: 1280, height: 820 } });
  const errors = [], grants = [], transfers = [], previews = [];
  page.on('pageerror', error => errors.push(error.message));
  page.setDefaultTimeout(5000);
  const mcp = { enabled: false, available: true, ready: false, permissions: { ...defaultMcpPermissions } };
  for (const suffix of ['', '/activity']) await page.route('**/api/mcp' + suffix, route => route.fulfill({ json: mcp }));
  await page.route('**/api/mcp/settings', route => {
    const payload = route.request().postDataJSON();
    grants.push(payload);
    Object.assign(mcp, payload, { ready: payload.enabled });
    return route.fulfill({ json: mcp });
  });
  await page.route('**/api/ai/preference', route => route.fulfill({ json: {
    available: true, source: 'rules', sources: { rules: { available: true }, model: { state: 'available' }, api: { available: false } },
  } }));
  const targets = ['kindle', 'boox'].map(id => ({ id, label: id, ready: false, formats: ['EPUB'] }));
  const snapshot = { credentials: 'system', targets, history: [], demo: false };
  await page.route('**/api/transfers', route => route.fulfill({ json: snapshot }));
  await page.route('**/api/transfers/*', route => {
    const action = route.request().url().split('/').at(-1);
    const payload = route.request().postDataJSON();
    if (action === 'book') {
      previews.push(payload);
      return route.fulfill({ json: { libraryId: 'one', filename: 'fixture.epub', bytes: 42, format: 'EPUB' } });
    }
    transfers.push(action);
    const target = targets.find(item => item.id === payload.target);
    if (action === 'settings') {
      const { secret, ...settings } = payload;
      target.ready = !payload.remove;
      target.settings = target.ready ? settings : null;
      return route.fulfill({ json: snapshot });
    }
    if (action === 'test') {
      assert.deepEqual(Object.keys(payload), ['target']);
      return target.settings.url?.endsWith('2')
        ? route.fulfill({ status: 400, json: { error: '连接失败' } })
        : route.fulfill({ json: { message: '连接成功' } });
    }
    return route.abort();
  });
  await page.goto(service.origin);
  const click = selector => page.locator(selector).click();
  const waitText = (selector, hasText) => page.locator(selector).filter({ hasText }).waitFor();
  async function respond(selector, accept, pattern) {
    let text = '';
    page.once('dialog', dialog => {
      text = dialog.message();
      return accept ? dialog.accept() : dialog.dismiss();
    });
    await click(selector);
    assert.match(text, pattern);
    assert.doesNotMatch(text, /fixture-secret/);
  }
  await click('.nav[data-view="ai"]');
  const titles = [];
  for (const pane of ['preference', 'model', 'api', 'mcp']) {
    if (pane === 'model') await click('#ai-preference-model');
    if (pane === 'api') {
      await click('[data-ai-settings="preference"]');
      await click('#ai-preference-api');
    }
    if (pane === 'mcp') await click('[data-ai-settings="mcp"]');
    titles.push(await page.locator('#ai-' + pane + '-pane .settings-section-title').boundingBox());
  }
  for (const title of titles) for (const key of ['x', 'y', 'height']) assert.ok(Math.abs(title[key] - titles[0][key]) <= 1, JSON.stringify(titles));
  for (const width of [700, 560]) {
    await page.setViewportSize({ width, height: 640 });
    const positions = await page.evaluate(() => [...document.querySelectorAll('[data-ai-settings]')].map(button => {
      button.click();
      const pane = document.getElementById(button.getAttribute('aria-controls'));
      const box = pane.querySelector('h2').getBoundingClientRect();
      return [box.left, box.top, box.height, pane.scrollWidth - pane.clientWidth];
    }));
    for (const pos of positions) {
      assert.ok(pos[3] <= 1, JSON.stringify(positions));
      for (const i of [0, 1, 2]) assert.ok(Math.abs(pos[i] - positions[0][i]) <= 1, JSON.stringify(positions));
    }
  }
  await page.setViewportSize({ width: 1280, height: 820 });
  await click('#mcp-permission-details summary');
  await page.check('#mcp-permissions [name="pdfText"]');
  await waitText('#mcp-toggle', '保存权限并启用');
  await respond('#mcp-toggle', false, /读取 PDF 页文字/);
  await click('#mcp-activity-button');
  await respond('#mcp-popover-toggle', false, /客户端的模型服务/);
  assert.equal(grants.length, 0);
  assert.equal(await page.isChecked('#mcp-popover-toggle'), false);
  await respond('#mcp-popover-toggle', true, /读取 PDF 页文字/);
  await waitText('#mcp-toggle', '关闭本地 MCP');
  await page.keyboard.press('Escape');
  await page.locator('#mcp-activity-popover').waitFor({ state: 'hidden' });
  assert.deepEqual(grants[0], { enabled: true, permissions: { ...defaultMcpPermissions, pdfText: true } });
  await click('#mcp-toggle');
  await waitText('#mcp-toggle', '启用本地 MCP');
  await page.uncheck('#mcp-permissions [name="pdfText"]');
  await respond('#mcp-toggle', true, /保存以下权限/);
  await waitText('#mcp-toggle', '关闭本地 MCP');
  assert.deepEqual(grants[2], { enabled: true, permissions: defaultMcpPermissions });

  for (const [source, target] of [['queue', 'boox'], ['library', 'kindle']]) {
    await click('.nav[data-view="' + source + '"]');
    const payload = source === 'queue' ? { jobId: 'job' } : { libraryId: 'one' };
    await page.evaluate(async input => (await import('/transfer.js')).openTransfer(input), payload);
    await page.check('#transfer-target [value="' + target + '"]');
    await click('#transfer-setup');
    const form = '#' + target + '-transfer-settings';
    const test = form + ' [data-transfer-test]';
    const feedback = form + ' [data-transfer-feedback]';
    if (target === 'boox') {
      await page.fill('#boox-address', 'http://192.168.1.1');
      await click(test);
      await waitText(feedback, /192.168.1.1.*连接成功/);
      await page.fill('#boox-address', 'http://192.168.1.2');
      await waitText(test, '保存并测试');
      await click(test);
      await waitText(feedback, /192.168.1.2.*连接失败/);
      assert.deepEqual(transfers, ['settings', 'test', 'settings', 'test']);
    } else {
      await page.fill(form + ' [name="recipient"]', 'reader@kindle.com');
      await page.fill(form + ' [name="sender"]', 'test@gmail.com');
      await page.fill(form + ' [name="secret"]', 'fixture-secret');
      await click(test);
      await waitText(feedback, /smtp.gmail.com:465.*连接成功/);
      assert.equal(await page.inputValue(form + ' [name="secret"]'), '');
    }
    await waitText(test, '测试已保存配置');
    await click('#transfer-return');
    await page.waitForSelector('#transfer-target [value="' + target + '"]:checked');
    assert.deepEqual(previews.slice(-2), [payload, payload]);
    assert.equal(await page.locator('.nav.active').getAttribute('data-view'), source);
    await page.keyboard.press('Escape');
    await click('.nav[data-view="settings"]');
    await click(form + ' .transfer-more summary');
    const clear = form + ' [data-transfer-remove]';
    const pattern = target === 'kindle' ? /授权码.*\n.*@kindle.com/ : /192.168.1.2/;
    const count = transfers.length;
    await respond(clear, false, pattern);
    assert.equal(transfers.length, count);
    await respond(clear, true, pattern);
    await waitText(feedback, '已清除传书设置');
    assert.equal(transfers.length, count + 1);
  }
  assert.ok(!transfers.includes('send'));
  assert.deepEqual(errors, []);
  console.log('PASS: AI title alignment and shortcuts, both MCP grant paths, saved transfer tests, clear and return without sending.');
} finally {
  await browser?.close();
  await service?.close();
  assert.equal(path.dirname(await realpath(root)), temp);
  await rm(root, { recursive: true, force: true, maxRetries: 5 });
}
