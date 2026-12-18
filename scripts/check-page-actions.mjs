import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { startLibrary } from '../src/server.js';

const temp = await realpath(tmpdir());
const root = await mkdtemp(path.join(temp, 'zlib-page-tests-'));
assert.equal(path.dirname(await realpath(root)), temp);
let service, browser;
try {
  service = await startLibrary({ demo: true, dataDir: path.join(root, 'data'), defaultDirectory: path.join(root, 'books') });
  browser = await chromium.launch({ channel: 'chrome', headless: true });
  const page = await browser.newPage({ viewport: { width: 1360, height: 850 } });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/*', route => new URL(route.request().url()).origin === service.origin ? route.continue() : route.abort());
  await page.addInitScript(() => {
    window.pickers = [];
    window.desktopLibrary = {
      onMenuCommand(handler) { window.menuCommand = handler; },
      menuItems: async () => ['booklist', 'convert', 'settings'].map(id => ({ id, label: id })),
      runMenuItem: id => window.menuCommand(id),
      chooseBooklistText: async () => { window.pickers.push('booklist'); return 'New draft'; },
      chooseConversionFile: async () => { window.pickers.push('convert'); return null; },
    };
  });
  const click = selector => page.locator(selector).first().click();
  const nav = view => click('.nav[data-view="' + view + '"]');
  const text = page.locator('#booklist-text');
  const chooseMatch = async () => {
    await click('#match-list');
    await page.locator('#match-results [data-match-id]').first().check();
    await page.locator('#download-matches:enabled').waitFor();
  };
  const checkStale = async () => {
    assert.equal(await page.locator('#text-results').isVisible(), false);
    assert.equal(await page.locator('#download-matches').isDisabled(), true);
    assert.equal(await page.locator('[data-match-id]:checked').count(), 0);
  };
  const commands = [];
  await page.route('**/api/queue/action', route => {
    commands.push(route.request().postDataJSON());
    return route.fulfill({ json: {} });
  });
  await page.goto(service.origin);
  await page.locator('#demo-banner:not([hidden])').waitFor();
  await page.locator('#query').fill('Walden');
  await click('#search-submit');
  await page.locator('.book-card').first().waitFor();
  await nav('booklist');
  await click('[data-source="text"]');
  await text.fill('Pride and Prejudice');
  await chooseMatch();
  await text.fill('Walden');
  await checkStale();
  await chooseMatch();
  await page.locator('#booklist-file').setInputFiles({
    name: 'other.txt', mimeType: 'text/plain', buffer: Buffer.from('The Time Machine'),
  });
  await page.waitForFunction(() => document.querySelector('#booklist-text').value === 'The Time Machine');
  await checkStale();
  await click('.brand');
  await page.locator('#view-search:visible').waitFor();
  assert.equal(await text.inputValue(), 'The Time Machine');
  assert.equal(await page.locator('#query').inputValue(), 'Walden');
  assert.ok(await page.locator('.book-card').count() > 0);
  const item = { id: 'demo-item', title: 'Demo', filename: 'demo.epub', format: 'EPUB', availability: 'available' };
  await page.route('**/api/library?*', route => route.fulfill({ json: { items: [item], total: 1, pages: 1, page: 1 } }));
  for (const name of ['convert', 'booklist', 'settings']) {
    await nav('library');
    if (!await page.locator('#library-book-dialog[open]').count()) await click('.library-cover-open');
    assert.equal(await page.locator('#library-book-dialog[open]:not(:modal)').count(), 1);
    await click('#app-menu');
    await page.getByRole('menuitem', { name, exact: true }).click();
    if (name !== 'convert') await page.locator('#view-' + name + ':visible').waitFor();
  }
  assert.deepEqual(await page.evaluate(() => window.pickers), ['convert', 'booklist']);
  assert.equal(await text.inputValue(), 'New draft');

  const requests = [];
  await page.route('**/api/ai', route => route.fulfill({ json: { available: true, configured: false } }));
  await page.route('**/api/ai/*', route => {
    if (route.request().method() === 'GET') return route.fallback();
    requests.push([new URL(route.request().url()).pathname, route.request().postDataJSON()]);
    return route.fulfill({ json: { ok: true } });
  });
  await nav('ai');
  await click('[data-ai-settings="api"]');
  await page.locator('#ai-api-base-url').fill('https://first.example/v1');
  await page.locator('#ai-api-key').fill('fixture-only');
  await page.locator('#ai-api-base-url').fill('https://other.example/v1');
  assert.equal(await page.locator('#ai-api-key').inputValue(), '');
  await page.locator('#ai-api-model-name').fill('draft-model');
  await click('#ai-api-test');
  await page.locator('#ai-api-notice').filter({ hasText: '尚未保存' }).waitFor();
  assert.equal(requests.length, 1);
  assert.equal(requests[0][0], '/api/ai/test');
  assert.equal(requests[0][1].draft.model, 'draft-model');

  const base = await (await page.request.get(service.origin + '/api/state')).json();
  const book = { ...item, url: 'https://demo.example/book/10/abc' };
  const list = { id: 'sample', title: 'Sample', url: 'https://demo.example/booklist/1/abc', books: [book],
    pages: 1, running: false, complete: true };
  const batch = { ...list, state: 'active', total: 1, running: 1, finished: 0, queued: 0, failed: 0, completed: 0, cancelled: 0, percent: 0 };
  const queue = { ...base.queue, paused: false, busy: true, batches: [batch], summary: batch,
    jobs: [{ id: 'job', book, sources: [list], status: 'running', message: 'Demo' }] };
  await page.route('**/api/state', route => route.fulfill({ json: { ...base, websiteBooklist: list, queue } }));
  await page.reload();
  await page.locator('#demo-banner:not([hidden])').waitFor();
  await nav('booklist');
  await page.locator('#download-website-all:enabled').waitFor();
  await page.locator('#website-booklist-url').fill('https://demo.example/booklist/2/new');
  assert.ok(await page.locator('#download-website-all').isDisabled());
  assert.ok(await page.locator('#download-website-selected').isDisabled());
  await nav('queue');
  await page.locator('#select-all-batches').check();
  const prompts = [];
  page.on('dialog', async dialog => {
    prompts.push(dialog.message());
    if (prompts.length === 1) await dialog.dismiss();
    else await dialog.accept();
  });
  await click('#delete-selected-batches');
  assert.equal(commands.length, 0);
  assert.match(prompts[0], /1 本未完成/);
  await click('[data-batch-action="batch-delete"]');
  await page.locator('#toast').filter({ hasText: '已移除' }).waitFor();
  assert.deepEqual(commands, [{ action: 'batch-cancel-delete', ids: ['sample'] }]);
  assert.deepEqual(errors, []);
  console.log('PASS: stale booklists, logo, menus, AI draft and active batch removal');
} finally {
  await browser?.close();
  await service?.close();
  await rm(root, { recursive: true, force: true });
}
