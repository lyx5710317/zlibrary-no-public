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
      chooseBooklistText: async () => {
        window.pickers.push('booklist');
        if (window.menuFails) throw new Error('File unavailable');
        return window.menuText === undefined ? 'New draft' : window.menuText;
      },
      chooseExportDirectory: async () => null,
      revealLibraryFile: async () => false,
      chooseConversionFile: async () => { window.pickers.push('convert'); return null; },
    };
  });
  const click = selector => page.locator(selector).first().click();
  const nav = view => click('.nav[data-view="' + view + '"]');
  const compose = (selector, key) => page.locator(selector).evaluate((input, key) => {
    input.focus();
    const event = new KeyboardEvent('keydown', { key, isComposing: true, cancelable: true, bubbles: true });
    return input.dispatchEvent(event) && document.activeElement === input;
  }, key);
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
  const importChoice = value => click('#booklist-import-dialog [value="' + value + '"]');
  const selectBooklist = contents => page.locator('#booklist-file').setInputFiles({
    name: 'other.txt', mimeType: 'text/plain', buffer: Buffer.from(contents),
  });
  const assertDraft = async expected => {
    assert.equal(await text.inputValue(), expected);
    assert.equal(await page.locator('[data-match-id]:checked').count(), 1);
  };
  await selectBooklist('');
  await page.getByText('书单内容为空', { exact: true }).waitFor();
  await assertDraft('Walden');
  await selectBooklist('"unclosed');
  await page.getByText('CSV 引号未闭合', { exact: true }).waitFor();
  await assertDraft('Walden');
  await selectBooklist('The Time Machine');
  await importChoice('cancel');
  await assertDraft('Walden');
  await selectBooklist('Pride and Prejudice');
  await importChoice('append');
  await page.waitForFunction(() => document.querySelector('#booklist-text').value.includes('Pride and Prejudice'));
  await assertDraft('Walden\nPride and Prejudice');
  await click('#match-list');
  await page.locator('#download-matches:enabled').waitFor();
  await assertDraft('Walden\nPride and Prejudice');
  const started = Promise.withResolvers(), release = Promise.withResolvers();
  await page.route('**/api/booklist/match-download', async route => {
    started.resolve(route.request().postDataJSON());
    await release.promise;
    await route.fulfill({ json: { added: 1, skipped: 0 } });
  }, { times: 1 });
  await click('#download-matches');
  assert.equal((await started.promise).books.length, 1);
  const next = page.locator('[data-match-id]:not(:checked)').first();
  const newChoice = await next.getAttribute('data-match-id');
  await next.check();
  await nav('library');
  release.resolve();
  await page.locator('#text-ready:not([hidden])').waitFor({ state: 'attached' });
  assert.equal(await page.locator('#view-library').isVisible(), true);
  await nav('booklist');
  assert.equal(await page.locator('[data-match-id]:checked').getAttribute('data-match-id'), newChoice);
  await next.check();
  await page.route('**/api/booklist/match-download', async route => {
    const { books } = route.request().postDataJSON();
    assert.equal(books.length, 2);
    await route.fulfill({ json: { added: 1, skipped: 1, failedUrls: [books[0].url] } });
  }, { times: 1 });
  await click('#download-matches');
  await page.locator('#text-ready-text').filter({ hasText: '未加入，保留勾选 1 本' }).waitFor();
  assert.equal(await page.locator('[data-match-id]:checked').getAttribute('data-match-id'), newChoice);
  await page.locator('#booklist-file').setInputFiles({
    name: 'other.txt', mimeType: 'text/plain', buffer: Buffer.from('The Time Machine'),
  });
  await importChoice('replace');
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
    if (name === 'booklist') await importChoice('replace');
  }
  assert.deepEqual(await page.evaluate(() => window.pickers), ['convert', 'booklist']);
  assert.equal(await text.inputValue(), 'New draft');
  // Right-click a cached book just before the returning shelf finishes refreshing.
  const finishShelf = Promise.withResolvers();
  await page.route('**/api/library?*', async route => {
    await finishShelf.promise;
    await route.fallback();
  }, { times: 1 });
  await nav('library');
  await page.locator('#local-library-results[aria-busy=true]').waitFor();
  await page.locator('#local-library-results [data-library-id]').first().click({ button: 'right' });
  const details = page.getByRole('menuitem', { name: '查看详情' });
  await details.waitFor();
  finishShelf.resolve();
  await page.locator('#local-library-results:not([aria-busy])').waitFor();
  assert.ok(await details.isVisible(), 'Unchanged shelf refresh must not dismiss the menu');
  // Chromium can deliver the scroll event from positioning the book after the right-click.
  await page.evaluate(() => document.dispatchEvent(new Event('scroll')));
  assert.ok(await details.isVisible(), 'A delayed scroll notification must not dismiss the menu');
  await details.click();
  await page.locator('#library-book-dialog[open]').waitFor();
  await nav('booklist');
  await text.fill('Walden');
  await chooseMatch();
  await page.evaluate(async () => {
    window.menuText = null;
    await window.menuCommand('booklist');
    window.menuText = ' ';
    await window.menuCommand('booklist');
    window.menuFails = true;
    await window.menuCommand('booklist');
    window.menuFails = false;
  });
  await assertDraft('Walden');
  await page.evaluate(() => { window.menuText = 'The Time Machine'; void window.menuCommand('booklist'); });
  await page.locator('#booklist-import-dialog').waitFor();
  await page.keyboard.press('Escape');
  await assertDraft('Walden');
  await page.evaluate(() => { void window.menuCommand('booklist'); });
  await importChoice('append');
  await page.waitForFunction(() => document.querySelector('#booklist-text').value.includes('The Time Machine'));
  await assertDraft('Walden\nThe Time Machine');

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
  await page.locator('#download-website-selected:enabled').waitFor();
  // A rejected language write keeps this isolated page open when there is no draft.
  await page.route('**/api/language', route => route.fulfill({ status: 409, json: { error: 'fixture' } }));
  const checkLanguage = async expected => {
    await nav('settings');
    await click('[data-settings="appearance-title"]');
    const prompts = [];
    const cancel = async dialog => { prompts.push(dialog.message()); await dialog.dismiss(); };
    page.on('dialog', cancel);
    await click('#language-options [lang="en"]');
    await page.locator('#language-options [value="zh-CN"]:checked:enabled').waitFor({ state: 'attached' });
    page.off('dialog', cancel);
    assert.equal(prompts.length, expected ? 1 : 0);
    if (expected) assert.match(prompts[0], /切换语言/);
  };
  await checkLanguage(false);
  await page.route('**/api/conversions*', route => route.fulfill({ json: {
    jobs: [], available: true, exportAvailable: true, targets: { EPUB: ['TXT'] },
  } }));
  await nav('conversion');
  await click('#conversion-choose-library');
  await click('#conversion-books .conversion-choice');
  await checkLanguage(true);
  await nav('conversion');
  assert.equal(await page.locator('#conversion-book').textContent(), 'Demo');
  await click('#convert-change');
  await checkLanguage(false);
  await nav('conversion');
  await click('.settings-navigation [data-conversion-tab="export"]');
  await click('#conversion-open-corpus');
  const corpusBook = page.locator('#conversion-corpus-sources input').first();
  assert.ok(await compose('#conversion-corpus-query', 'Enter'), 'IME should handle candidate confirmation');
  await corpusBook.check();
  await checkLanguage(true);
  await nav('conversion');
  await corpusBook.waitFor();
  assert.ok(await corpusBook.isChecked());
  await corpusBook.uncheck();
  await checkLanguage(false);
  await nav('booklist');
  await page.locator('#website-booklist-select-all').uncheck();
  await checkLanguage(true);
  await nav('booklist');
  await page.locator('#website-booklist-select-all').check();
  await click('[data-source="text"]');
  assert.equal(await text.inputValue(), '');
  const restored = page.locator('#match-results [data-match-id]').first();
  await restored.check();
  await checkLanguage(true);
  await nav('booklist');
  await restored.uncheck();
  await checkLanguage(false);
  await click('[data-settings="site-settings-title"]');
  assert.ok(await compose('#site-url', 'ArrowDown'), 'IME should handle candidate navigation');
  assert.ok(await page.locator('#site-menu').isHidden());
  await click('[data-settings="download-settings-title"]');
  const directory = page.locator('#download-directory-input');
  const savedDirectory = await directory.inputValue();
  const concurrency = page.locator('#download-concurrency');
  const delayedSave = Promise.withResolvers(), finishSave = Promise.withResolvers();
  await page.route('**/api/settings', async route => {
    const sent = route.request().postDataJSON();
    delayedSave.resolve(sent);
    await finishSave.promise;
    await route.fulfill({ json: { settings: { ...base.settings, ...sent } } });
  }, { times: 1 });
  await concurrency.selectOption('1');
  const saveDownload = '#download-settings-form button[type="submit"]';
  await click(saveDownload);
  assert.equal((await delayedSave.promise).downloadConcurrency, 1);
  await concurrency.selectOption('3');
  await directory.fill(savedDirectory + '-newer');
  finishSave.resolve();
  await page.locator(saveDownload + ':enabled').waitFor();
  assert.equal(await directory.inputValue(), savedDirectory + '-newer');
  assert.equal(await concurrency.inputValue(), '3');
  await checkLanguage(true);
  await click('[data-settings="download-settings-title"]');
  await concurrency.selectOption('1');
  await directory.fill(savedDirectory);
  await checkLanguage(false);
  for (const wait of [false, true]) {
    await click('[data-settings="download-settings-title"]');
    if (!wait) await click('#quota-recovery-options summary');
    const minutes = page.locator('#quota-check-minutes');
    const started = Promise.withResolvers(), release = Promise.withResolvers();
    await page.route('**/api/quota-recovery' + (wait ? '/wait' : ''), async route => {
      started.resolve(route.request().postDataJSON());
      await release.promise;
      await route.fulfill({ json: { settings: { quotaAutoResume: wait, quotaCheckMinutes: 15 } } });
    }, { times: 1 });
    await minutes.fill('15');
    if (wait) page.once('dialog', dialog => dialog.accept());
    const button = wait ? '#quota-wait-current' : '#quota-recovery-form button[type="submit"]';
    await click(button);
    assert.equal((await started.promise).quotaCheckMinutes, 15);
    await minutes.fill('30');
    release.resolve();
    await page.locator(button + ':enabled').waitFor();
    assert.equal(await minutes.inputValue(), '30');
    await checkLanguage(true);
    await click('[data-settings="download-settings-title"]');
    await minutes.fill('15');
    await checkLanguage(false);
  }
  await nav('booklist');
  await click('[data-source="website"]');
  await page.locator('#website-booklist-url').fill('https://demo.example/booklist/2/new');
  assert.equal(await page.locator('#download-website-all').count(), 0);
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

  // Returning from another page must bind recent tasks to the new conversion view.
  const completed = { id: 'completed', sourceTitle: 'Completed', sourceFormat: 'EPUB',
    format: 'TXT', status: 'completed', resultLibraryId: 'moved' };
  const failed = { id: 'failed', sourceTitle: 'Retry me', sourceFormat: 'EPUB',
    format: 'TXT', status: 'failed', sourceLibraryId: 'retry-book' };
  await page.route('**/api/conversions*', route => route.fulfill({ json: {
    jobs: [completed, failed], available: true, exportAvailable: true, targets: { EPUB: ['TXT'] },
  } }));
  await nav('conversion');
  await click('[data-conversion-tab="jobs"]');
  await page.locator('[data-conversion-job="failed"]').waitFor();
  await nav('library');
  await nav('conversion');
  await page.getByRole('button', { name: '重新转换', exact: true }).click();
  assert.equal(await page.locator('#conversion-book').textContent(), failed.sourceTitle);
  await click('[data-conversion-tab="jobs"]');
  await page.getByRole('button', { name: '查看位置', exact: true }).click();
  await page.locator('#conversion-notice').filter({ hasText: '无法找到转换文件' }).waitFor({ timeout: 3000 });
  assert.deepEqual(errors, []);
  console.log('PASS: stale booklists, logo, menus, AI draft, active batch removal, IME and conversion task actions');
} finally {
  await browser?.close();
  await service?.close();
  await rm(root, { recursive: true, force: true });
}
