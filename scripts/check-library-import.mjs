import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { _electron as electron } from 'playwright-core';
import { webdavFixture } from '../test/fixtures/webdav.js';

const temp = await realpath(tmpdir());
const root = await mkdtemp(path.join(temp, 'zlib-import-test-'));
const live = path.join(root, 'live'), books = path.join(root, 'books');
const folder = path.join(root, '导入'), outputs = path.join(root, '导出'), inbox = path.join(root, '待整理');
const original = path.join(root, '原件.txt');
const webdav = await webdavFixture();
const errors = [];
let app, page;
async function start() {
  app = await electron.launch({ args: [process.cwd(), '--user-data-dir=' + root, '--disable-background-networking'],
    env: { ...process.env, ZLIB_CALIBRENO_HANDOFF_DIR: inbox }, timeout: 25000 });
  page = await app.firstWindow();
  page.setDefaultTimeout(10000);
  page.on('pageerror', error => errors.push(error.message));
  await app.evaluate(({ dialog }, { folder, outputs, original }) => {
    dialog.showOpenDialog = async (_window, options) => ({
      canceled: false, filePaths: [options.title.includes('导出') ? outputs : options.properties.includes('openDirectory') ? folder : original],
    });
    dialog.showMessageBox = async (_window, options) => {
      if (options.message.includes('回收站')) globalThis.trashConfirmation = options.detail;
      return { response: 0 };
    };
  }, { folder, outputs, original });
  await page.click('.nav[data-view="library"]');
}
const click = selector => page.click(selector);
const batch = kind => click('[data-batch-book="' + kind + '"]');
const waitCount = n => page.waitForFunction(n => document.querySelector('#local-library-count').textContent.trim() === '· ' + n + ' 本', n);
const checked = n => page.waitForFunction(n => document.querySelector('#library-selected-count').textContent === '已选 ' + n + ' 本', n);
const report = message => page.waitForFunction(message => document.querySelector('#library-report-text').textContent.includes(message), message);
const filter = (field, value) => page.selectOption('[data-library-filter="' + field + '"]', value);
async function waitForJobs(route, ready) {
  for (let attempt = 0; attempt < 100; attempt++) {
    const { jobs } = await page.evaluate(async route => (await fetch('/api/' + route)).json(), route);
    if (ready(jobs)) return;
    await new Promise(resolve => setTimeout(resolve, 150));
  }
  assert.fail(route + ' jobs did not complete');
}
async function selectPair() {
  await page.locator('.library-choice input').nth(0).check();
  await page.locator('.library-choice input').nth(1).check();
  await checked(2);
}
async function snapshot(name) {
  const overflow = await page.evaluate(() => ['html', '#view-library', '#local-library-search', '#library-batch']
    .filter(selector => document.querySelector(selector).scrollWidth > document.querySelector(selector).clientWidth + 2));
  assert.deepEqual(overflow, []);
  if (process.env.LIBRARY_PREVIEW) {
    await mkdir('test-results', { recursive: true });
    await page.screenshot({ path: 'test-results/library-' + name + '.png' });
  }
}

try {
  for (const dir of [live, books, folder, outputs, inbox]) await mkdir(dir);
  await writeFile(path.join(live, 'settings.json'), JSON.stringify({ site: 'https://example.org', browser: 'chrome',
    browserMode: 'background', downloadConcurrency: 1, downloadDirectory: books }));
  for (let i = 1; i <= 34; i++) {
    const text = '书名：随笔集\n作者：甲\n语言：zh\n第 ' + i + ' 章\n正文';
    await writeFile(path.join(folder, '随笔 ' + i + '.txt'), text);
    if (i === 1) await writeFile(path.join(folder, '另一名称.txt'), text);
  }
  await writeFile(original, '书名：原件\n作者：乙\n一份关联的文件');
  await start();
  await click('#library-import');
  await click('[data-import-kind="folder"]');
  await page.waitForFunction(() => document.querySelector('#library-report-text').textContent.includes('新增 34 本 · 跳过重复 1 本'), null, { timeout: 45000 });
  await waitCount(34);
  assert.equal((await readdir(path.join(books, '本地导入'))).length, 34);
  await click('#library-import');
  await page.check('#library-import-dialog input[value="link"]');
  await click('[data-import-kind="files"]');
  await waitCount(35);
  await report('新增 1 本');
  await click('.nav[data-view="conversion"]');
  await click('#conversion-choose-library');
  await page.fill('#conversion-picker input', '原件');
  await click('#conversion-picker button:not([type])');
  await page.locator('.conversion-choice').filter({ hasText: '原件' }).click();
  await page.waitForSelector('#conversion-start:enabled');
  await click('[data-conversion-tab="export"]');
  await page.waitForSelector('#conversion-export-options:visible');
  await click('.nav[data-view="settings"]');
  await click('.nav[data-view="conversion"]');
  assert.equal(await page.textContent('#conversion-book'), '原件');
  assert.equal(await page.isVisible('#conversion-export-options'), true);
  for (let i = 0; i < 2; i++) {
    assert.equal(await page.isDisabled('#conversion-start'), true);
    await click('#conversion-export-directory');
    await click('#conversion-start');
    await page.waitForSelector('#conversion-jobs:visible');
    await waitForJobs('conversions', jobs => jobs.length === i + 1 && jobs.every(job => job.status === 'completed'));
    await click('[data-conversion-tab="export"]');
    assert.equal(await page.textContent('#conversion-export-destination'), '请选择保存目录');
  }
  await click('#conversion-open-corpus');
  await page.waitForSelector('#conversion-corpus-form:visible');
  await click('[data-conversion-tab="jobs"]');
  await page.waitForSelector('#conversion-jobs:visible');
  await click('#conversion-close');
  assert.equal(await page.isVisible('#view-settings'), true);
  await click('.nav[data-view="library"]');
  for (const layout of ['grid', 'list', 'cover']) {
    await click('[data-library-layout="' + layout + '"]');
    await page.locator('#local-library-results[data-display="' + layout + '"] [data-library-id]').first().click({ button: 'right' });
    await page.getByRole('menuitem', { name: '移出书库' }).click();
    assert.equal(await page.isChecked('#library-trash'), false);
    await click('#library-action-back');
  }
  await click('#library-filters-toggle');
  await filter('source', 'local');
  await filter('language', '中文');
  await waitCount(34);
  await page.locator('.library-cover-open').first().click();
  await page.locator('#library-book-dialog[open] .library-editions button').first().waitFor();
  await page.locator('.library-editions').getByText('查看全部版本…').click();
  await page.waitForFunction(() => document.querySelectorAll('.library-editions button').length === 33);
  await click('#library-book-dialog form button');
  await click('#library-select');
  await batch('page');
  await checked(32);
  await click('#local-library-next');
  await page.locator('#local-library-page').getByText('第 2 / 2 页').waitFor();
  await page.locator('.library-choice input').first().check();
  await checked(33);
  await click('[data-library-layout="grid"]');
  await page.waitForSelector('#local-library-results[data-display=grid]');
  assert.equal(await page.locator('.library-choice input:checked').count(), 1);
  await batch('all');
  await checked(34);
  await batch('clear');
  await click('[data-library-layout="list"]');
  await page.waitForSelector('#local-library-results[data-display=list]');
  await selectPair();
  await snapshot('light');
  await batch('export');
  await click('#library-action-go');
  await report('已提交导出 2 本');
  await page.waitForSelector('#view-conversion:not([hidden])');
  await waitForJobs('conversions', jobs => jobs.length === 4 && jobs.every(job => job.status === 'completed'));
  await click('#conversion-close');
  await page.waitForSelector('#conversion-dialog', { state: 'hidden' });
  const exports = await readdir(outputs, { recursive: true });
  for (const ext of ['.md', '.jsonl']) assert.equal(exports.filter(name => name.endsWith(ext)).length, 4, JSON.stringify(exports));
  await selectPair();
  await batch('calibreno');
  await report('已交给 CalibreNo 2 本');
  assert.equal((await readdir(inbox, { recursive: true })).filter(name => name.endsWith('.txt')).length, 2);

  await click('#library-import');
  await click('[data-import-kind="webdav"]');
  await page.waitForSelector('#webdav-server:enabled');
  for (const [key, value] of Object.entries(webdav.config)) await page.fill('#webdav-' + key, value);
  await click('#webdav-save');
  await page.waitForSelector('#webdav-browse:enabled');
  await click('[data-settings="appearance-title"]');
  await page.check('input[name="appearance-theme"][value="dark"]');
  await page.waitForSelector('html[data-theme=dark]');
  await click('.nav[data-view="library"]');
  await waitCount(34);
  await page.setViewportSize({ width: 760, height: 740 });
  await snapshot('dark');
  await selectPair();
  await batch('webdav');
  await report('已提交 WebDAV 上传 2 本');
  await waitForJobs('webdav', jobs => jobs.length === 2 && jobs.every(job => job.status === 'completed'));
  await filter('syncStatus', 'synced');
  await waitCount(2);
  await batch('all');
  await checked(2);
  await batch('remove');
  assert.equal(await page.isChecked('#library-trash'), false);
  await page.check('#library-trash');
  await click('#library-action-go');
  await page.waitForSelector('#library-select:enabled');
  assert.ok((await app.evaluate(() => globalThis.trashConfirmation))?.includes(books));
  await checked(2);
  await batch('remove');
  assert.equal(await page.isChecked('#library-trash'), false);
  await click('#library-action-go');
  await waitCount(0);
  await click('#library-reset');
  await waitCount(33);
  await click('#library-import');
  await click('[data-import-kind="webdav"]');
  await page.waitForSelector('#webdav-picker:visible');
  await click('#webdav-browse');
  await click('#webdav-options-toggle');
  await page.selectOption('#webdav-mode', 'download');
  await page.check('#webdav-auto');
  // Electron handles confirm() natively. Accept only this test profile's download-only prompt.
  await page.evaluate(() => {
    window.confirm = message => message.startsWith('启用仅下载的自动任务？');
  });
  await click('#webdav-options-save');
  await page.locator('#webdav-mode-summary').getByText(/^仅下载 · 自动同步开启$/).waitFor();
  await app.close();
  app = null;
  webdav.files.set('云端新增.txt', Buffer.from('只导入新增书籍，已移除的书不重新导入。'));
  await start();
  await waitCount(34);
  const synced = await page.evaluate(async () => (await fetch('/api/webdav')).json());
  assert.equal(synced.policy.enabled, true);
  assert.equal(synced.policy.mode, 'download');
  await waitForJobs('webdav', jobs => jobs
    .some(job => job.automatic && job.name === '云端新增.txt' && job.status === 'completed'));
  assert.deepEqual(await readdir(path.join(books, 'WebDAV')), ['云端新增.txt']);
  assert.equal((await readdir(path.join(books, '本地导入'))).length, 34);
  assert.equal((await readdir(folder)).length, 35);
  assert.equal(await readFile(original, 'utf8'), '书名：原件\n作者：乙\n一份关联的文件');
  await page.locator('#local-library-search input[type="search"]').fill('原件');
  await page.locator('#local-library-search input[type="search"]').press('Enter');
  await waitCount(1);
  await page.locator('.library-cover-open').first().click();
  await click('#library-book-dialog [data-library-action="remove"]');
  assert.equal(await page.isVisible('#library-trash-wrap'), false);
  await click('#library-action-go');
  await waitCount(0);
  assert.ok((await readFile(original, 'utf8')).includes('一份关联的文件'));
  assert.deepEqual(errors, []);
  console.log('Desktop import, filters, selection, export, handoff, WebDAV, restart and automatic import without restoring removals passed.');
} catch (error) {
  console.error(errors, await page?.evaluate(() => ['#local-library-count','#library-report','#local-library-notice','#webdav-status','dialog[open]']
    .map(selector => document.querySelector(selector)?.textContent.trim().slice(0, 180))).catch(() => []));
  throw error;
} finally {
  await app?.close();
  await webdav.close();
  const resolved = await realpath(root);
  assert.equal(path.dirname(resolved), temp);
  assert.match(path.basename(resolved), /^zlib-import-test-/);
  await rm(resolved, { recursive: true, force: true, maxRetries: 5 });
}
