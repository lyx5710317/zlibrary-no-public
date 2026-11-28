import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { summarizeJobs } from '../src/booklist.js';
import { startLibrary } from '../src/server.js';

const tempRoot = await realpath(tmpdir());
const profile = await mkdtemp(path.join(tempRoot, 'zlib-calibreno-ui-'));
let browser, service;
try {
  service = await startLibrary({ demo: true, dataDir: profile, defaultDirectory: path.join(profile, 'books') });
  browser = await chromium.launch({ channel: 'chrome', headless: true });
  const page = await browser.newPage({ viewport: { width: 960, height: 640 } });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const firstDirectory = path.join(profile, '待整理');
  const secondDirectory = path.join(profile, '另一个文件夹');
  let directory = null;
  let nextDirectory = null;
  await page.exposeFunction('chooseHandoffFixture', () => {
    if (!nextDirectory) return null;
    directory = nextDirectory;
    nextDirectory = null;
    return { directory };
  });
  await page.addInitScript(() => {
    window.handoffCalls = [];
    window.desktopLibrary = {
      chooseCalibreNoInbox: async () => { window.handoffCalls.push(['choose']); return window.chooseHandoffFixture(); },
      openCalibreNoInbox: async (...ids) => { window.handoffCalls.push(['folder', ...ids]); return true; },
      receiveWithCalibreNo: async () => { window.handoffCalls.push(['receive']); return true; },
      openCalibreNoBook: async (library, book) => { window.handoffCalls.push(['book', library, book]); return true; },
    };
  });
  const book = { id: 'source-library', title: '待整理的示例書', format: 'EPUB', filename: '示例書.epub',
    author: '示例作者', availability: 'available' };
  const download = { id: 'download-job', book, status: 'completed', filename: book.filename, message: '已完成' };
  const remaining = { id: 'in-progress', book: { ...book, title: '尚未下载完毕' }, status: 'queued', message: '排队中' };
  const items = [book, { ...book, id: 'missing', title: '找不到的书', availability: 'missing' }];
  let records = [];
  let available = true;
  let submissions = 0;
  let finishFirstSend;
  const firstSend = new Promise(resolve => { finishFirstSend = resolve; });
  await page.route('**/api/state', async route => {
    const original = await route.fetch();
    const body = await original.json();
    const jobs = [download, remaining];
    return route.fulfill({ json: { ...body, demo: false,
      queue: { ...body.queue, jobs, summary: summarizeJobs(jobs) } } });
  });
  await page.route('**/api/library?*', route => route.fulfill({ json: { page: 1, pages: 1, total: items.length, items } }));
  await page.route('**/api/calibreno-handoff*', route => route.fulfill({ json: {
    available, configured: Boolean(directory), directory,
    formats: available ? ['EPUB', 'PDF'] : [], items: records,
  } }));
  await page.route('**/api/calibreno-handoff/send', async route => {
    submissions++;
    assert.equal(route.request().headers()['x-local-client'], '1');
    assert.deepEqual(route.request().postDataJSON(), submissions === 2 ? { jobId: download.id } : { libraryId: book.id });
    assert.ok(directory);
    if (submissions === 1) await firstSend;
    const record = { id: directory === firstDirectory ? 'first-handoff' : 'second-handoff',
      libraryId: book.id, title: book.title, format: 'EPUB',
      filename: book.filename, state: 'waiting', directory };
    records = [record, ...records.filter(item => item.id !== record.id)];
    return route.fulfill({ json: { item: record } });
  });

  await page.goto(service.origin);
  await page.locator('.nav[data-view="library"]').click();
  await page.locator('#calibreno-handoff-history').waitFor();
  await page.locator('[data-library-id="missing"] .book-menu-trigger').click();
  assert.equal(await page.getByRole('menuitem', { name: '送到 CalibreNo' }).count(), 0);
  await page.keyboard.press('Escape');
  const dialog = page.locator('#calibreno-handoff-dialog');
  const libraryStatus = page.locator('#view-library [data-calibreno-send-status]');
  const sendFromLibrary = async () => {
    await page.locator('[data-library-id="source-library"] .book-menu-trigger').click();
    await page.getByRole('menuitem', { name: '送到 CalibreNo' }).click();
  };
  await sendFromLibrary();
  await libraryStatus.getByText('已取消发送', { exact: false }).waitFor();
  assert.equal(await dialog.isVisible(), false);
  assert.equal(submissions, 0);
  nextDirectory = firstDirectory;
  try {
    await sendFromLibrary();
    await libraryStatus.getByText('正在发送…', { exact: false }).waitFor();
    assert.equal(await dialog.isVisible(), false);
  } finally {
    finishFirstSend();
  }
  await libraryStatus.getByText('示例書.epub · 待入库', { exact: true }).waitFor();
  await page.locator('#calibreno-handoff-history').click();
  await dialog.getByRole('heading', { name: 'CalibreNo 发送记录' }).waitFor();
  await dialog.locator('#calibreno-handoff-directory').getByText(firstDirectory, { exact: true }).waitFor();
  await dialog.getByText('示例書.epub · 待入库', { exact: true }).waitFor();
  assert.equal(submissions, 1);
  await dialog.locator('#calibreno-handoff-receive').click();
  await dialog.locator('#calibreno-handoff-open-inbox').click();
  assert.deepEqual(await page.evaluate(() => window.handoffCalls), [['choose'], ['choose'], ['receive'], ['folder']]);
  assert.equal(await dialog.locator('[data-calibreno-open-book]').count(), 0);
  nextDirectory = secondDirectory;
  await dialog.getByRole('button', { name: '更换文件夹', exact: true }).click();
  await dialog.locator('#calibreno-handoff-directory').getByText(secondDirectory, { exact: true }).waitFor();
  assert.equal(submissions, 1);
  assert.equal(await dialog.locator('#calibreno-handoff-receive').isVisible(), false);
  const historicalRow = dialog.locator('[data-calibreno-handoff="first-handoff"]');
  assert.equal(await historicalRow.getByText(firstDirectory, { exact: true }).count(), 1);
  await historicalRow.getByRole('button', { name: '打开文件夹', exact: true }).click();
  assert.deepEqual(await page.evaluate(() => window.handoffCalls.at(-1)), ['folder', 'first-handoff']);
  records[0] = { ...records[0], state: 'added', targetLibraryId: 'library-id', targetBookId: 25 };
  await dialog.locator('#calibreno-handoff-refresh').click();
  await historicalRow.locator('[data-calibreno-open-book]').click();
  assert.deepEqual(await page.evaluate(() => window.handoffCalls.at(-1)), ['book', 'library-id', 25]);
  await dialog.getByRole('button', { name: '关闭' }).click();
  await libraryStatus.getByText('示例書.epub · 已入库', { exact: true }).waitFor();

  await page.locator('.nav[data-view="queue"]').click();
  await page.setViewportSize({ width: 550, height: 720 });
  const completed = page.locator('[data-calibreno-job="download-job"]');
  await completed.waitFor();
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  assert.equal(await page.locator('[data-calibreno-job="in-progress"]').count(), 0);
  await Promise.all([page.waitForResponse(response => response.url().endsWith('/api/calibreno-handoff/send')), completed.click()]);
  assert.equal(submissions, 2);
  assert.equal(await dialog.isVisible(), false);
  assert.equal(await page.evaluate(() => window.handoffCalls.filter(([action]) => action === 'choose').length), 3);
  await page.locator('#calibreno-download-history').click();
  await dialog.getByText('已入库', { exact: false }).waitFor();
  await dialog.getByRole('button', { name: '关闭' }).click();

  await page.setViewportSize({ width: 960, height: 640 });
  await page.locator('.nav[data-view="library"]').click();
  await page.locator('#calibreno-handoff-history').click();
  await dialog.getByText('已入库', { exact: false }).waitFor();
  assert.equal(await dialog.locator('#calibreno-handoff-directory').textContent(), secondDirectory);
  await dialog.getByRole('button', { name: '关闭' }).click();
  records[0] = { ...records[0], state: 'failed', retryable: true };
  await page.locator('#calibreno-handoff-history').click();
  await dialog.getByText('发送失败', { exact: false }).waitFor();
  await dialog.getByRole('button', { name: '重试发送' }).click();
  await dialog.getByText('待入库', { exact: false }).first().waitFor();
  assert.equal(submissions, 3);
  await dialog.getByRole('button', { name: '关闭' }).click();
  available = false;
  await page.reload();
  await page.locator('.nav[data-view="library"]').click();
  await page.locator('[data-library-id="source-library"] .book-menu-trigger').click();
  assert.equal(await page.locator('#calibreno-handoff-history').isVisible(), false);
  assert.equal(await page.getByRole('menuitem', { name: '送到 CalibreNo' }).count(), 0);
  assert.deepEqual(errors, []);
  console.log('PASS: CalibreNo one-click library and downloads, first-use selection and cancellation, send status, folder change, receipts and retry.');
} finally {
  await browser?.close();
  await service?.close('calibreno-ui-check');
  const resolved = await realpath(profile);
  assert.equal(path.dirname(resolved).toLowerCase(), tempRoot.toLowerCase());
  await rm(resolved, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
}
