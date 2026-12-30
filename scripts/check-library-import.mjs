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
const waitCount = n => page.waitForFunction(n => document.querySelector('#local-library-count').textContent.trim() === n + ' 本', n);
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
  await mkdir(path.join(folder, '随笔 2.sdr'));
  await writeFile(path.join(folder, '随笔 2.sdr', 'metadata.txt.lua'), 'return {["percent_finished"]=0.63}');
  await click('#library-import');
  await click('[data-import-kind="koreader"]');
  await report('读取 1 本的阅读记录');
  await waitCount(34);
  const koDir = path.join(root, 'KOReader');
  await mkdir(koDir);
  const exportFile = path.join(root, '笔记.json');
  await writeFile(exportFile, JSON.stringify({ entries: [{ text: '正文摘录', note: '导入的笔记', page: 22 }] }));
  const noteFile = path.join(root, '阅读记录.md');
  await app.evaluate(({ dialog }, { dir, exportFile, noteFile }) => {
    dialog.showSaveDialog = async () => ({ canceled: false, filePath: noteFile });
    const original = dialog.showOpenDialog, confirm = dialog.showMessageBox;
    dialog.showOpenDialog = async (win, opts) => {
      if (opts.title.includes('KOReader 书籍目录')) {
        globalThis.koPicks = (globalThis.koPicks || 0) + 1;
        return { canceled: globalThis.koPicks === 1, filePaths: [dir] };
      }
      if (opts.title.includes('KOReader 记录')) return { canceled: false, filePaths: [exportFile] };
      return original(win, opts);
    };
    dialog.showMessageBox = async (win, opts) => opts.message.startsWith('合并到')
      ? { response: 1 } : confirm(win, opts);
  }, { dir: koDir, exportFile, noteFile });
  const history = () => page.evaluate(async () => (await (await fetch('/api/transfers')).json()).history);
  await page.locator('#local-library-results [data-library-id]').first().click({ button: 'right' });
  assert.equal(await page.getByRole('menuitem', { name: '发送到 KOReader' }).count(), 0);
  await page.getByRole('menuitem', { name: '发送到…' }).click();
  await page.locator('#transfer-target input[value="koreader"]').check();
  assert.equal(await page.locator('#transfer-target input').count(), 4);
  assert.equal(await page.locator('#transfer-alternatives').isVisible(), false);
  await click('#transfer-send');
  await page.locator('#transfer-result').filter({ hasText: '已取消' }).waitFor();
  assert.equal((await history()).length, 0);
  await click('#transfer-close');
  await click('#library-select');
  await selectPair();
  await batch('transfer');
  await page.waitForSelector('#transfer-send:enabled');
  assert.equal(await page.locator('#transfer-target input').count(), 1);
  await click('#transfer-send');
  await checked(0);
  assert.equal((await readdir(koDir)).length, 2);
  await selectPair();
  await batch('transfer');
  await page.locator('#transfer-ko-path').filter({ hasText: 'KOReader' }).waitFor();
  await click('#transfer-send');
  await report('跳过重复 2 本');
  await checked(0);
  assert.equal((await readdir(koDir)).length, 2);
  assert.deepEqual((await history()).map(r => r.status), ['skipped', 'skipped', 'sent', 'sent']);
  assert.equal(await app.evaluate(() => globalThis.koPicks), 2);
  await click('#library-select');
  await page.locator('#local-library-results .library-cover-open').first().click();
  await click('#library-book-dialog [data-transfer-library]');
  await page.locator('#transfer-target input[value="koreader"]').check();
  assert.equal(await page.isVisible('#transfer-ko-choose'), true);
  assert.ok(await page.locator('#transfer-dialog').evaluate(el => el.scrollWidth <= el.clientWidth + 1));
  if (process.env.LIBRARY_PREVIEW) await page.locator('#transfer-dialog').screenshot({ path: path.join(temp, 'ko-transfer.png') });
  await click('#transfer-send');
  await page.locator('#transfer-result').filter({ hasText: '已有相同文件' }).waitFor();
  assert.equal((await history())[0].target, 'koreader');
  await click('#transfer-close');
  await page.locator('#library-book-dialog').getByRole('button', { name: '关闭' }).click();
  await click('.nav[data-view="settings"]');
  await click('[data-settings="transfer-settings-title"]');
  await page.locator('summary').filter({ hasText: '最近传书记录' }).click();
  await page.locator('#transfer-history li').first().filter({ hasText: /KOReader.*已存在/ }).waitFor();
  assert.equal(await page.locator('#transfer-history .transfer-confirm').count(), 0);
  await click('.nav[data-view="library"]');
  await page.locator('#local-library-results [data-library-id]').first().click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'KOReader 阅读记录' }).click();
  await page.locator('#ko-summary').filter({ hasText: '条记录' }).waitFor();
  await click('#ko-import');
  await page.locator('#ko-notes').getByText(/导入的笔记/).waitFor();
  await click('#ko-import');
  await page.waitForSelector('#ko-import:enabled');
  assert.equal(await page.locator('#ko-notes').getByText(/导入的笔记/).count(), 1);
  await click('#ko-export');
  await page.locator('#ko-feedback').filter({ hasText: '已导出 Markdown' }).waitFor();
  const md = await readFile(noteFile, 'utf8');
  assert.ok(md.includes('笔记 · 导入的笔记'));
  assert.ok(md.includes('> 正文摘录'));
  await click('#ko-export');
  await page.locator('#ko-feedback').filter({ hasText: '同名文件' }).waitFor();
  assert.equal(await readFile(noteFile, 'utf8'), md);
  // KOReader writes the sidecar when the reader closes a book, sometimes long after transfer.
  const sent = await readdir(koDir);
  for (const filename of sent) {
    const dir = path.join(koDir, path.parse(filename).name + '.sdr');
    await mkdir(dir);
    await writeFile(path.join(dir, 'metadata.txt.lua'),
      'return {["percent_finished"]=0.47,["annotations"]={{["drawer"]="lighten",["text"]="发送后新增的划线"}}}');
  }
  await click('#ko-refresh');
  await page.locator('#ko-notes').getByText(/发送后新增的划线/).waitFor();
  assert.match(await page.textContent('#ko-summary'), /47%/);
  await click('#ko-refresh');
  await page.waitForSelector('#ko-refresh:enabled');
  assert.equal(await page.locator('#ko-notes').getByText(/发送后新增的划线/).count(), 1);
  for (const filename of sent) {
    const file = path.join(koDir, filename);
    const bytes = await readFile(file);
    bytes[0] ^= 1;
    await writeFile(file, bytes);
    await writeFile(path.join(koDir, path.parse(filename).name + '.sdr', 'metadata.txt.lua'),
      'return {["percent_finished"]=0.89}');
  }
  await click('#ko-refresh');
  await page.locator('#ko-feedback').filter({ hasText: '无法核对原书' }).waitFor();
  assert.doesNotMatch(await page.textContent('#ko-summary'), /89%/);
  assert.match(await page.textContent('#ko-notes'), /发送后新增的划线/);
  assert.match(await page.textContent('#ko-notes'), /导入的笔记/);
  await click('#ko-records form button');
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
  await click('.settings-navigation [data-conversion-tab="export"]');
  await click('#conversion-open-corpus');
  await page.waitForSelector('#conversion-corpus-form:visible');
  const previousSize = page.viewportSize();
  await page.setViewportSize({ width: 700, height: 720 });
  const assertCorpusActions = () => page.evaluate(() => {
    const rect = id => document.getElementById('conversion-corpus-' + id).getBoundingClientRect();
    return Math.abs(rect('query').top - rect('search').top) < 2 &&
      ['count', 'submit', 'directory'].every(id => rect(id).height > 0 && rect(id).top >= 0 && rect(id).bottom <= innerHeight);
  });
  assert.ok(await assertCorpusActions(), 'narrow corpus search and actions at page start');
  await page.locator('#conversion-corpus-sources').evaluate(list => { list.scrollTop = list.scrollHeight; });
  assert.ok(await assertCorpusActions(), 'narrow corpus actions after browsing candidates');
  if (previousSize) await page.setViewportSize(previousSize);
  await click('[data-conversion-tab="jobs"]');
  await page.waitForSelector('#conversion-jobs:visible');
  await click('.nav[data-view="settings"]');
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
  await batch('convert');
  await page.waitForSelector('#library-target:visible');
  const choices = await page.locator('#library-target option').allTextContents();
  assert.ok(choices.includes('EPUB') && choices.includes('FB2') && !choices.includes('TXT'));
  await click('#library-action-back');
  await batch('export');
  await click('#library-action-go');
  await report('已提交导出 2 本');
  await page.waitForSelector('#view-conversion:not([hidden])');
  await waitForJobs('conversions', jobs => jobs.length === 4 && jobs.every(job => job.status === 'completed'));
  await click('.nav[data-view="library"]');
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
  await click('#library-select');
  const recordsMenu = async () => {
    await page.locator('#local-library-results [data-library-id]').first().click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'KOReader 阅读记录' }).click();
    await page.waitForSelector('#ko-read:enabled');
  };
  await recordsMenu();
  for (const percent of [14, 27, 39, 52]) {
    await writeFile(exportFile, JSON.stringify({ percent_finished: percent / 100,
      entries: [{ text: '正文摘录', note: '导入的笔记', page: 22 }] }));
    await click('#ko-import');
    await page.waitForSelector('#ko-import:enabled');
  }
  assert.equal(await page.locator('#ko-notes .ko-comment').filter({ hasText: '导入的笔记' }).count(), 1);
  await click('#ko-summary summary');
  assert.match(await page.textContent('#ko-summary'), /14% \/ 27% \/ 39% \/ 52%/);
  await click('#ko-read');
  await page.locator('#ko-feedback').filter({ hasText: '未上传' }).waitFor();
  assert.equal([...webdav.files.keys()].some(name => name.includes('/koreader/')), false);
  await page.check('#ko-auto');
  await page.locator('#ko-feedback').filter({ hasText: '已双向合并' }).waitFor();
  await click('#ko-records form button');
  await recordsMenu();
  await page.locator('#ko-feedback').filter({ hasText: '已一致' }).waitFor();
  assert.equal(await page.isChecked('#ko-auto'), true);
  await page.selectOption('#ko-percent', '27');
  await page.evaluate(() => {
    const original = window.confirm;
    window.confirm = text => {
      window.confirm = original;
      return text.startsWith('将网盘续读位置设为 27%');
    };
  });
  await click('#ko-publish');
  await page.locator('#ko-current').filter({ hasText: '27%' }).waitFor();
  assert.equal(await page.isDisabled('#ko-publish'), true);
  await page.selectOption('#ko-percent', '39');
  assert.equal(await page.isEnabled('#ko-publish'), true);
  await click('#ko-read');
  await page.locator('#ko-feedback').filter({ hasText: '未上传' }).waitFor();
  assert.equal(await page.inputValue('#ko-percent'), '39');
  assert.equal(await page.locator('#ko-records').evaluate(el => el.scrollWidth <= el.clientWidth + 1), true);
  await page.uncheck('#ko-auto');
  await page.locator('#ko-feedback').filter({ hasText: '已关闭' }).waitFor();
  await click('#ko-records form button');
  await click('#library-select');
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
  assert.equal((await readdir(folder)).filter(name => name.endsWith('.txt')).length, 35);
  assert.equal(await readFile(path.join(folder, '随笔 2.sdr', 'metadata.txt.lua'), 'utf8'), 'return {["percent_finished"]=0.63}');
  assert.equal(await readFile(original, 'utf8'), '书名：原件\n作者：乙\n一份关联的文件');
  await page.locator('#local-library-search input[type="search"]').fill('原件');
  await page.locator('#local-library-search input[type="search"]').press('Enter');
  await waitCount(1);
  await page.locator('.library-cover-open').first().click();
  await page.locator('#library-book-dialog .library-more > summary').click();
  await click('#library-book-dialog [data-library-action="remove"]');
  assert.equal(await page.isVisible('#library-trash-wrap'), false);
  await click('#library-action-go');
  await waitCount(0);
  assert.ok((await readFile(original, 'utf8')).includes('一份关联的文件'));
  assert.deepEqual(errors, []);
  console.log('Desktop import, KOReader records and batch transfer, filters, selection, export, handoff, WebDAV, restart and automatic import without restoring removals passed.');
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
