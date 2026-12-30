import { rendererAssets } from '../src/renderer-assets.js';
import { englishPage } from '../public/i18n.js';
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile, mkdir } from 'node:fs/promises';
import { summarizeJobs, summarizeBatches } from '../src/booklist.js';

// All API requests are intercepted. This server serves only local UI assets:
// no production port, queue files, website account or downloaded files are used.
const server = createServer(async (req, res) => {
  const asset = rendererAssets[new URL(req.url, 'http://localhost').pathname];
  if (!asset) { res.writeHead(404); res.end(); return; }
  try { res.writeHead(200, { 'Content-Type': asset[1] }); res.end(await readFile(new URL('../public/' + asset[0], import.meta.url))); }
  catch { res.writeHead(500); res.end(); }
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const origin = 'http://127.0.0.1:' + server.address().port;
let browser;
try {
  browser = await chromium.launch({ channel: 'chrome', headless: true });
  const page = await browser.newPage({ viewport: { width: 1360, height: 1000 } });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const book = id => ({ id, title: id === 'a1' ? '书单中的第一本书' : '设计与阅读 ' + id, author: '示例作者', year: '2025', format: 'EPUB', size: '2 MB', url: 'https://example.test/book/' + id });
  const jobs = [
    { id: 'a1', book: book('a1'), status: 'queued', message: '书单已暂停', sources: [{ id: 'a', title: 'How-To · Home', state: 'active' }] },
    { id: 'a2', book: book('a2'), status: 'queued', message: '等待下载', sources: [{ id: 'a', title: 'How-To · Home', state: 'active' }] },
    { id: 'b1', book: book('b1'), status: 'queued', message: '书单已暂停', sources: [{ id: 'b', title: 'Graphic Design · AI Art', state: 'paused' }] },
    { id: 'single', book: book('single'), status: 'queued', message: '等待下载', sources: [] },
  ];
  let cancelCalls = 0;
  const cleared = [];
  const cancellation = Promise.withResolvers();
  const oldReceipt = { id: 'old-receipt', title: '可定位的送书记录', filename: '定位样书.epub', format: 'EPUB', state: 'added' };
  let published = false;
  const fixture = {
    demo: true, directory: 'D:\\示例书库',
    settings: { site: 'https://example.test/', browser: 'chrome', browserMode: 'background', downloadDirectory: 'D:\\示例书库', downloadConcurrency: 3 },
    browserSession: { open: true, browser: 'Chrome', message: '示例会话：已登录验证' },
    matching: null,
    websiteBooklist: { id: 'a', title: 'How-To · Home', url: 'https://example.test/booklist/1/test/list.html', books: jobs.slice(0, 2).map(job => job.book), running: false, complete: true, pages: 1 },
    queue: { paused: true, concurrency: 3, jobs, error: null, busy: false },
  };
  const update = () => {
    fixture.queue.summary = summarizeJobs(jobs);
    fixture.queue.batches = summarizeBatches(jobs);
    fixture.queue.busy = jobs.some(job => job.status === 'running');
  };
  const startEligible = () => {
    if (fixture.queue.paused) return;
    const next = jobs.find(job => job.status === 'queued' && !job.paused && (!job.sources.length || job.sources.some(source => source.state === 'active')));
    if (next) { next.status = 'running'; next.message = '正在传输文件…'; }
  };
  update();
  await page.route('**/api/**', async route => {
    const pathname = new URL(route.request().url()).pathname;
    if (pathname === '/api/state') return route.fulfill({ json: fixture });
    if (pathname === '/api/events') return route.fulfill({ contentType: 'text/event-stream', body: ': fixture\n\n' });
    if (pathname === '/api/search/layout') return route.fulfill({ json: { layout: 'grid' } });
    if (pathname === '/api/search/shelf') return route.fulfill({ json: { later: [], history: [] } });
    if (pathname === '/api/library/layout') return route.fulfill({ json: { layout: 'cover' } });
    if (pathname === '/api/transfers') return route.fulfill({ json: { demo: true, credentials: 'environment', targets: [], history: [] } });
    if (pathname === '/api/mcp/activity') return route.fulfill({ json: { available: false, enabled: false, ready: false, activeCalls: [], agentActivity: [], agents: [] } });
    if (pathname === '/api/calibreno-handoff') {
      const { searchParams } = new URL(route.request().url());
      const attempt = searchParams.get('focusAttemptId') === 'tracked-attempt';
      const found = searchParams.get('focusId') === oldReceipt.id || (attempt && published);
      const latest = { id: 'latest-receipt', filename: '最近发送.epub', state: 'waiting' };
      return route.fulfill({ json: {
        available: true, configured: true, directory: 'D:\示例待整理',
        items: found ? [latest, oldReceipt] : [latest],
        focus: found ? { id: oldReceipt.id } : attempt ? { state: 'sending' } : {},
      } });
    }
    if (pathname === '/api/queue/action') {
      const { action, id } = route.request().postDataJSON();
      if (action === 'pause') {
        fixture.queue.paused = true;
        if (fixture.queue.autoPause) fixture.queue.autoPause.manual = true;
        jobs.filter(job => job.status === 'running').forEach(job => job.status = 'queued');
      } else if (action === 'resume') {
        fixture.queue.paused = false; fixture.queue.autoPause = null; fixture.queue.error = null; startEligible();
      } else if (action === 'clear-selected') {
        const { ids } = route.request().postDataJSON();
        cleared.push(ids);
        for (const id of ids) {
          const index = jobs.findIndex(job => job.id === id);
          assert.ok(index >= 0 && !jobs[index].sources?.length);
          jobs.splice(index, 1);
        }
      } else if (action === 'job-pause' || action === 'job-resume') {
        const job = jobs.find(item => item.id === id);
        assert.ok(job);
        if (action === 'job-pause') {
          job.paused = true;
          job.status = 'queued';
          job.message = job.progress?.resumable === false ? '已暂停，继续时将重新下载' : '本书已暂停，等待继续';
          if (job.progress?.resumable === false) job.progress = null;
          else if (job.progress?.resumable) job.progress.saved = true;
        } else {
          assert.ok(job.paused);
          delete job.paused;
          startEligible();
        }
      } else if (action === 'cancel') {
        cancelCalls++;
        await cancellation.promise;
        const cancelled = jobs.find(job => job.id === id);
        cancelled.status = 'cancelled'; cancelled.message = '已取消';
      } else if (action === 'retry') {
        const retried = jobs.find(job => job.id === id && job.status === 'failed');
        assert.ok(retried);
        retried.status = 'queued'; retried.message = '等待重试'; startEligible();
      } else if (action === 'batch-pause' || action === 'batch-resume') {
        for (const job of jobs) for (const source of job.sources) if (source.id === id) {
          source.state = action === 'batch-pause' ? 'paused' : 'active';
          if (action === 'batch-pause' && job.status === 'running') job.status = 'queued';
        }
        if (action === 'batch-resume') startEligible();
      } else throw new Error('Unexpected fixture action: ' + action);
      update(); return route.fulfill({ json: { ok: true } });
    }
    if (pathname === '/api/quota-recovery') {
      const input = route.request().postDataJSON();
      Object.assign(fixture.settings, input);
      fixture.queue.quotaRecovery = { enabled: input.quotaAutoResume, intervalMinutes: input.quotaCheckMinutes, message: '等待定时检查', nextCheckAt: '2026-10-15T04:00:00.000Z' };
      return route.fulfill({ json: { settings: fixture.settings } });
    }
    if (pathname === '/api/quota/check') return route.fulfill({ json: { available: false, quota: { used: 999, limit: 999 }, message: '每日下载额度仍已用完，继续等待' } });
    if (pathname === '/api/library/known') return route.fulfill({ json: { books: [] } });
    if (pathname === '/api/booklist/completion/read') {
      const { id } = route.request().postDataJSON();
      fixture.queue.completions.records.find(record => record.id === id).unread = false;
      return route.fulfill({ json: fixture.queue.completions });
    }
    if (pathname === '/api/booklist/completion/settings') {
      fixture.queue.completions.systemEnabled = route.request().postDataJSON().enabled;
      return route.fulfill({ json: fixture.queue.completions });
    }
    if (pathname === '/api/quota-recovery/wait') {
      fixture.settings.quotaAutoResume = true;
      fixture.queue.autoPause = { kind: 'quota', message: '每日下载额度已满', quota: { used: 999, limit: 999 } };
      fixture.queue.error = fixture.queue.autoPause.message;
      return route.fulfill({ json: { settings: fixture.settings, queue: fixture.queue } });
    }
    throw new Error('Unexpected API call: ' + pathname);
  });
  const list = id => page.locator('[data-batch-details="' + id + '"]');
  const action = (id, name) => page.locator('[data-batch-id="' + id + '"][data-batch-action="' + name + '"]');
  const waitTitle = title => page.waitForFunction(title => document.querySelector('#queue-control-title').textContent === title, title);
  const waitBatch = (id, state) => page.waitForFunction(({ id, state }) => {
    const el = document.querySelector('[data-batch-details="' + id + '"] .status-pill');
    return el?.textContent === state;
  }, { id, state });

  await page.goto(origin);
  await page.locator('.nav[data-view="queue"]').click();
  await waitTitle('总队列已暂停');
  assert.equal(await page.locator('#resume-queue').isEnabled(), true);
  assert.equal(await page.locator('#pause-queue').isVisible(), false);
  assert.match(await page.locator('#queue-control-description').innerText(), /登录验证不会自动开始/);
  assert.equal(await list('a').locator('summary .status-pill').innerText(), '随总队列暂停');
  assert.equal(await list('b').locator('summary .status-pill').innerText(), '本书单已暂停');
  assert.equal(await action('b', 'batch-resume').innerText(), '解除本书单暂停');
  const panel = await page.locator('#queue-control-panel').boundingBox();
  const stats = await page.locator('#queue-stats').boundingBox();
  assert.ok(panel.y + panel.height <= stats.y, 'Master control must precede the statistics and booklist records');
  await mkdir('test-results', { recursive: true });
  await page.screenshot({ path: 'test-results/queue-controls-desktop.png', fullPage: false });
  // Booklist import page links directly to the master control.
  await page.locator('.nav[data-view="booklist"]').click();
  assert.equal(await page.locator('#website-download-gate').isVisible(), true);
  assert.match(await page.locator('.website-book-row').first().innerText(), /总队列已暂停/);
  await page.locator('#pause-website-downloads').click();
  await page.waitForFunction(() => !document.querySelector('#resume-website-downloads').hidden);
  assert.equal(await page.locator('#resume-website-downloads').innerText(), '解除本书单暂停');
  await page.locator('#resume-website-downloads').click();
  await page.waitForFunction(() => document.querySelector('#resume-website-downloads').hidden);
  assert.equal(fixture.queue.paused, true, 'Import-page local resume must also preserve global pause');
  assert.match(await page.locator('#toast').innerText(), /总队列仍暂停/);
  await page.locator('#go-download-controls').click();
  assert.equal(await page.locator('#view-queue').isVisible(), true);
  assert.ok((await page.locator('#queue-control-panel').boundingBox()).y < 150);

  // Local resume never secretly opens the global queue.
  await action('b', 'batch-resume').click();
  await waitBatch('b', '随总队列暂停');
  assert.equal(fixture.queue.paused, true);
  assert.equal(jobs[2].sources[0].state, 'active');
  assert.match(await page.locator('#toast').innerText(), /总队列仍暂停/);
  await action('b', 'batch-pause').click();
  await waitBatch('b', '本书单已暂停');
  // Global resume must preserve the other booklist's individual pause.
  await page.locator('#resume-queue').click();
  await page.waitForFunction(() => document.querySelector('#queue-control-title').textContent.startsWith('正在下载'));
  assert.equal(fixture.queue.paused, false);
  assert.equal(jobs[2].sources[0].state, 'paused');
  assert.equal(await action('b', 'batch-resume').innerText(), '继续本书单');
  assert.equal(await page.locator('#pause-queue').isVisible(), true);
  await page.locator('.nav[data-view="booklist"]').click();
  assert.equal(await page.locator('#website-download-gate').isVisible(), false);
  await page.locator('.nav[data-view="queue"]').click();

  // Real progress is shared by the overview and the expanded list. A temporary
  // change in total size must not leave a percentage or an ETA behind.
  const currentBook = page.locator('#queue-attention [data-queue-job="a1"]');
  const historyBook = list('a').locator('[data-queue-job="a1"]');
  const secondTransfer = page.locator('#queue-list [data-queue-job="single"]');
  const MiB = 1024 ** 2;
  jobs[0].progress = { receivedBytes: 32 * MiB, totalBytes: 128 * MiB, percent: 25, speed: 4 * MiB, transfer: 'internal', resumable: true };
  jobs[3].status = 'running';
  jobs[3].message = '正在传输文件…';
  jobs[3].progress = { receivedBytes: 12 * MiB, totalBytes: 0, percent: null, speed: 2 * MiB, transfer: 'browser', resumable: false };
  const transferMessage = jobs[0].message;
  jobs[0].message = '网络连接中断，已保留下载进度。 5 秒后自动重试（1/2）…';
  await page.route(origin + '/', async route => {
    const html = await readFile(new URL('../public/index.html', import.meta.url), 'utf-8');
    await route.fulfill({ contentType: 'text/html; charset=utf-8', body: englishPage(html) });
  }, { times: 1 });
  update(); await page.reload();
  await page.locator('.nav[data-view="queue"]').click();
  assert.match(await currentBook.locator('.queue-transfer p').innerText(), /Download progress saved\. Retrying in 5 s \(1\/2\)…/);
  assert.match(await currentBook.locator('.file-progress').innerText(), /In-app download.*25%.*24 s/s);
  assert.match(await secondTransfer.locator('.file-progress').innerText(), /Browser transfer.*Size unknown/s);
  assert.match(await page.locator('#queue-speed').innerText(), /Total speed.*6.00 MB\/s/);
  assert.equal(await currentBook.locator('[data-action="job-pause"]').innerText(), 'Pause book');
  jobs[0].message = transferMessage;
  await page.reload();
  await page.locator('.nav[data-view="queue"]').click();
  await list('a').locator('summary').click();
  await historyBook.locator('.file-progress[data-transfer="internal"]').waitFor({ timeout: 5000 });
  assert.equal(await currentBook.locator('.file-progress progress').getAttribute('value'), '25');
  assert.equal(await page.locator('#queue-progress progress').evaluate(meter => meter.value % 1), 0.25);
  const details = await currentBook.locator('.file-progress').innerText();
  assert.match(details, /内置下载/);
  assert.match(details, /32.00 MB.*128.00 MB.*25%/s);
  assert.match(details, /4.00 MB\/s.*24 秒/s);
  assert.equal(details, await historyBook.locator('.file-progress').innerText());
  assert.match(await page.locator('#queue-speed').innerText(), /6.00 MB\/s/);
  assert.equal(await secondTransfer.locator('.file-progress progress').getAttribute('value'), null);
  assert.match(await secondTransfer.locator('.file-progress').innerText(), /浏览器传输.*12.00 MB.*总大小未知.*2.00 MB\/s/s);
  assert.doesNotMatch(await secondTransfer.locator('.file-progress').innerText(), /%|约剩/);
  await page.screenshot({ path: 'test-results/queue-transfer-progress.png' });
  await page.setViewportSize({ width: 320, height: 780 });
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'Transfer controls fit a narrow screen');
  await currentBook.scrollIntoViewIfNeeded();
  await page.screenshot({ path: 'test-results/queue-transfer-mobile.png' });
  await page.setViewportSize({ width: 1360, height: 1000 });
  jobs[0].progress.totalBytes = 0;
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await currentBook.locator('progress:not([value])').waitFor();
  assert.doesNotMatch(await historyBook.locator('.file-progress').innerText(), /%|约剩/);
  jobs[0].progress.totalBytes = 128 * MiB;
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await currentBook.locator('progress[value="25"]').waitFor();
  await historyBook.locator('[data-action="job-pause"]').focus();
  await page.keyboard.press('Enter');
  await currentBook.locator('[data-action="job-resume"]:enabled').waitFor();
  assert.equal(await historyBook.locator('[data-action="job-resume"]').evaluate(node => node === document.activeElement), true);
  assert.equal(jobs[0].paused, true);
  assert.equal(jobs[3].status, 'running');
  assert.match(await historyBook.locator('.status-pill').innerText(), /已暂停/);
  assert.equal(await currentBook.locator('.file-progress progress').getAttribute('value'), '25');
  assert.doesNotMatch(await currentBook.locator('.file-progress').innerText(), /MB\/s|约剩/);
  assert.match(await currentBook.locator('.file-progress[data-retained]').innerText(), /已保留进度/);
  assert.match(await page.locator('#queue-speed').innerText(), /2.00 MB\/s/);
  await page.locator('#queue-status-filter').selectOption('paused');
  assert.equal(await list('a').locator('[data-queue-job]').count(), 1);
  assert.equal(await secondTransfer.count(), 0);
  await page.locator('#queue-status-filter').selectOption('all');
  await currentBook.locator('[data-action="job-resume"]').click();
  await historyBook.locator('[data-action="job-pause"]:enabled').waitFor();
  assert.equal(jobs[0].status, 'running');
  await secondTransfer.locator('[data-action="job-pause"]').click();
  await secondTransfer.locator('[data-action="job-resume"]:enabled').waitFor();
  assert.equal(jobs[3].paused, true);
  assert.match(await secondTransfer.innerText(), /继续时将重新下载/);
  assert.equal(await secondTransfer.locator('.file-progress').count(), 0);
  await page.locator('#pause-queue').click();
  await waitTitle('总队列已暂停');
  await page.locator('#resume-queue').click();
  await page.waitForFunction(() => document.querySelector('#queue-control-title').textContent.startsWith('正在下载'));
  assert.equal(jobs[3].paused, true, 'A global resume respects the hold on a single book');
  await page.locator('#pause-queue').click();
  await waitTitle('总队列已暂停');
  await secondTransfer.locator('[data-action="job-resume"]').click();
  await page.waitForFunction(() => !document.querySelector('#queue-list [data-action="job-resume"]'));
  assert.equal(fixture.queue.paused, true, 'A single book cannot resume a manually paused queue');
  assert.equal(jobs[3].status, 'queued');
  jobs[0].progress = jobs[3].progress = null;
  await page.locator('#resume-queue').click();
  await page.waitForFunction(() => document.querySelector('#queue-control-title').textContent.startsWith('正在下载'));

  // Explicit explanation when every remaining booklist is individually paused.
  await page.locator('#pause-queue').click();
  await waitTitle('总队列已暂停');
  await action('a', 'batch-pause').click();
  await waitBatch('a', '本书单已暂停');
  jobs[3].status = 'completed'; update(); // No standalone pending job in this state.
  await page.locator('#resume-queue').click();
  await waitTitle('待下载书单均已暂停');
  await action('a', 'batch-resume').click();
  await page.waitForFunction(() => document.querySelector('#queue-control-title').textContent.startsWith('正在下载'));
  assert.equal(jobs[0].sources[0].state, 'active');
  assert.equal(jobs[2].sources[0].state, 'paused');

  await page.locator('#pause-queue').click();
  await waitTitle('总队列已暂停');
  await page.setViewportSize({ width: 390, height: 844 });
  await page.locator('#queue-control-panel').scrollIntoViewIfNeeded();
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'Mobile layout must not overflow');
  const mobileButton = await page.locator('#resume-queue').boundingBox();
  assert.ok(mobileButton.width > 200 && mobileButton.x >= 0 && mobileButton.x + mobileButton.width <= 390);
  await page.locator('#toast').evaluate(el => el.hidden = true);
  await page.screenshot({ path: 'test-results/queue-controls-mobile.png', fullPage: false });
  await page.locator('.nav[data-view="booklist"]').click();
  await page.locator('#website-download-gate').scrollIntoViewIfNeeded();
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await page.screenshot({ path: 'test-results/queue-controls-booklist-mobile.png' });
  await page.setViewportSize({ width: 1360, height: 1000 });
  fixture.queue.autoPause = { kind: 'quota', message: '网站明确提示下载额度已用完，已自动暂停新的下载。额度恢复后请手动继续。' };
  fixture.queue.error = fixture.queue.autoPause.message;
  fixture.queue.paused = true;
  jobs[1].status = 'running'; jobs[1].progress = { receivedBytes: 5, totalBytes: 42, percent: 12 };
  update(); await page.reload();
  await page.locator('.nav[data-view="queue"]').click();
  await waitTitle('额度已满，下载已暂停');
  const more = page.locator('#queue-control-more');
  await more.click();
  await page.getByRole('menuitem', { name: '暂停剩余传输' }).waitFor();
  await page.keyboard.press('Escape');
  assert.equal(await more.evaluate(button => button === document.activeElement), true);
  assert.match(await page.locator('#queue-control-description').innerText(), /继续保存/);
  assert.equal(await page.locator('#queue-attention progress').getAttribute('value'), '12');
  const batchButton = action('a', 'batch-pause');
  await batchButton.focus();
  const previousBatchButton = await batchButton.elementHandle();
  jobs[1].progress = { receivedBytes: 21, totalBytes: 42, percent: 50 };
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await page.waitForFunction(() => document.querySelector('#queue-attention progress')?.value === 50);
  assert.equal(await previousBatchButton.evaluate(button => button === document.activeElement), true,
    'Refreshing download progress must preserve focus on unaffected queue controls');
  await page.locator('#check-queue-quota').click();
  await page.locator('#queue-quota-result').waitFor();
  assert.match(await page.locator('#queue-quota-result').innerText(), /每日限额 999/);
  assert.equal(fixture.queue.paused, true);
  await page.screenshot({ path: 'test-results/queue-controls-quota.png' });
  page.once('dialog', dialog => dialog.dismiss());
  await more.click();
  await page.getByRole('menuitem', { name: '继续全部下载' }).click();
  assert.equal(fixture.queue.paused, true, 'Dismissed quota confirmation must not resume');
  page.once('dialog', dialog => dialog.accept());
  await more.click();
  await page.getByRole('menuitem', { name: '继续全部下载' }).click();
  await page.waitForFunction(() => document.querySelector('#queue-control-title').textContent.startsWith('正在下载'));
  assert.equal(fixture.queue.autoPause, null);
  fixture.queue.autoPause = { kind: 'quota', message: '每日下载额度已满' };
  fixture.queue.paused = true;
  jobs.forEach(job => { job.status = 'queued'; job.progress = null; });
  update(); await page.reload();
  await page.locator('.nav[data-view="settings"]').click();
  await page.locator('[data-settings="download-settings-title"]').click();
  await page.locator('#quota-recovery-options summary').click();
  await page.locator('#quota-auto-resume').selectOption('on');
  await page.locator('#quota-check-minutes').fill('15');
  await page.locator('#quota-recovery-form button[type="submit"]').click();
  await page.waitForFunction(() => document.querySelector('#quota-recovery-status').textContent.includes('下次检查'));
  assert.equal(fixture.settings.quotaAutoResume, true); assert.equal(fixture.settings.quotaCheckMinutes, 15);
  await page.locator('#quota-check-now').click();
  await page.waitForFunction(() => document.querySelector('#quota-check-result').textContent.includes('每日限额 999'));
  assert.equal(fixture.queue.paused, true, 'Read-only quota check never resumes');
  await page.screenshot({ path: 'test-results/quota-recovery-settings.png', fullPage: true });
  await page.locator('.nav[data-view="queue"]').click();
  assert.match(await page.locator('#queue-control-description').innerText(), /下次检查/);
  assert.equal(await page.locator('#pause-queue').isVisible(), false);
  assert.equal(await page.locator('#resume-queue').isVisible(), false);
  assert.match(await page.locator('#queue-control-description').innerText(), /自动继续/);
  await page.screenshot({ path: 'test-results/quota-recovery-queue.png' });
  await more.click();
  await page.getByRole('menuitem', { name: '本次不自动恢复' }).click();
  await page.locator('#queue-control-description').filter({ hasText: /不会自动恢复/ }).waitFor();
  const beforeWait = JSON.stringify(jobs);
  await page.locator('.nav[data-view="settings"]').click();
  page.once('dialog', dialog => dialog.accept());
  await page.locator('#quota-wait-current').click();
  await page.waitForFunction(() => document.querySelector('#toast').textContent.includes('当前队列已等待额度恢复'));
  await page.locator('.nav[data-view="queue"]').click();
  await waitTitle('额度已满，下载已暂停');
  assert.equal(JSON.stringify(jobs), beforeWait, 'Arming quota wait must not attempt or change any book');
  assert.equal(fixture.queue.paused, true); assert.equal(fixture.queue.autoPause.manual, undefined);
  fixture.queue.autoPause = null;
  fixture.queue.error = null;
  jobs.forEach(job => job.status = 'completed'); update();
  fixture.queue.paused = true;
  await page.reload();
  await page.locator('.nav[data-view="queue"]').click();
  await waitTitle('总队列已暂停');
  assert.equal(await page.locator('#resume-queue').isEnabled(), false);
  assert.match(await page.locator('#queue-control-description').innerText(), /暂无待下载/);

  const source = { id: 'completed-booklist', title: '科学探索', state: 'active' };
  jobs.push(
    { id: 'new-book', status: 'completed', book: book('new-book'), sources: [source] },
    { id: 'failed-book', status: 'failed', message: '连接超时', book: book('failed-book'), sources: [source] },
    { id: 'existing-book', status: 'completed', reused: true, book: book('existing-book'), sources: [source] },
    { id: 'cancelled-book', status: 'cancelled', book: book('cancelled-book'), sources: [source] },
  );
  fixture.queue.completions = {
    systemEnabled: true, records: [{
      id: 'completion-test-record', batchId: source.id, title: source.title, finishedAt: '2026-10-16T12:35:00.000Z',
      total: 4, completed: 1, failed: 1, existing: 1, cancelled: 1, unread: true,
    }],
  };
  update();
  await page.addInitScript(() => {
    window.desktopLibrary = { onShowCompletion: callback => window.showTestCompletion = callback };
  });
  await page.reload();
  await page.getByRole('button', { name: '书单提醒，1 条未读' }).click();
  const popover = page.locator('#completion-notices');
  assert.equal(await popover.isVisible(), true);
  const system = popover.getByRole('checkbox', { name: '系统通知' });
  await system.uncheck();
  await page.waitForFunction(() => !document.querySelector('#completion-system-enabled').disabled);
  assert.equal(fixture.queue.completions.systemEnabled, false);
  assert.deepEqual(await popover.locator('dd').allTextContents(), ['2', '1', '1', '1']);
  await popover.getByRole('button', { name: '查看 1 个失败项' }).click();
  await page.waitForFunction(() => document.querySelector('#completion-unread').hidden);
  assert.equal(await popover.isVisible(), false);
  assert.equal(await page.locator('#view-queue').isVisible(), true);
  const reviewed = list(source.id);
  assert.equal(await reviewed.locator('.batch-book-row').count(), 1);
  assert.match(await reviewed.locator('.batch-book-row').innerText(), /连接超时/);
  assert.deepEqual(await page.locator('#queue-recent dd').allTextContents(), ['2', '1', '1', '1']);
  assert.match(await reviewed.locator('summary').innerText(), /已处理 4 \/ 4 · 成功 2 · 已取消 1/);
  assert.equal(await page.locator('#queue-progress progress').evaluate(node => node.value === node.max), true);
  await page.screenshot({ path: 'test-results/queue-completion-review.png' });
  await reviewed.getByRole('button', { name: '重试', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('[data-batch-details="completed-booklist"]').textContent.includes('没有符合当前条件的任务'));
  await reviewed.getByRole('button', { name: '查看全部任务' }).click();
  assert.equal(await reviewed.locator('.batch-book-row').count(), 4);
  assert.equal(await reviewed.locator('[data-queue-job="failed-book"] .status-pill').innerText(), '随总队列暂停');
  await reviewed.locator('summary').click();
  await reviewed.locator('.batch-book-row').first().waitFor({ state: 'detached' });
  assert.equal(await reviewed.locator('.batch-book-row').count(), 0);
  await reviewed.locator('summary').click();
  await reviewed.locator('.batch-book-row').first().waitFor({ state: 'visible' });
  assert.equal(await reviewed.locator('.batch-book-row').count(), 4);
  await page.locator('.nav[data-view="search"]').click();
  await page.evaluate(() => window.showTestCompletion('completion-test-record'));
  assert.equal(await page.locator('#view-queue').isVisible(), true);
  assert.equal(await reviewed.locator('.batch-book-row').count(), 4);
  await page.setViewportSize({ width: 320, height: 780 });
  await page.locator('#completion-notices-button').click();
  assert.equal(await popover.isVisible(), true);
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await page.keyboard.press('Escape');
  assert.equal(await popover.isVisible(), false);
  assert.equal(await page.locator('#completion-notices-button').evaluate(button => document.activeElement === button), true);

  // A single download appears in both the overview and the history list.
  jobs.find(job => job.id === 'single').status = 'queued';
  update();
  await page.reload();
  await page.locator('.nav[data-view="queue"]').click();
  const cancelSelector = '[data-action="cancel"][data-id="single"]';
  const cancelOverview = page.locator(`#queue-attention ${cancelSelector}`);
  const cancelHistory = page.locator(`#queue-list ${cancelSelector}`);
  await cancelOverview.click();
  assert.equal(await cancelHistory.isDisabled(), true);
  const oldButton = await cancelHistory.elementHandle();
  await page.locator('#queue-status-filter').selectOption('queued');
  assert.equal(await oldButton.evaluate(button => button.isConnected), false);
  assert.equal(await cancelHistory.isDisabled(), true);
  await cancelHistory.evaluate(button => button.click());
  await page.waitForFunction(selector => document.querySelectorAll(selector).length === 2 &&
    [...document.querySelectorAll(selector)].every(button => button.disabled), cancelSelector);
  assert.equal(cancelCalls, 1);
  cancellation.resolve();
  await cancelHistory.waitFor({ state: 'detached' });

  const focusBatch = { id: 'focus-batch', title: '定位用书单', state: 'active' };
  for (let index = 0; index < 101; index++) {
    jobs.push({ id: `single-${index}`, book: book(`single-${index}`), status: 'completed' });
    jobs.push({ id: `focus-batch-${index}`, book: book(`focus-batch-${index}`), status: 'completed', sources: [focusBatch] });
  }
  update();
  await page.reload();
  await page.locator('#demo-banner:not([hidden])').waitFor();
  const locate = (target, detail) => page.evaluate(({ target, detail }) => {
    document.dispatchEvent(new CustomEvent(`zlib:locate-${target}`, { detail }));
  }, { target, detail });
  await locate('download', { id: 'single' });
  assert.equal(await page.locator('#queue-list [data-queue-job="single"]').evaluate(row => row === document.activeElement), true);
  assert.match(await page.locator('#queue-list .queue-pagination').innerText(), /第 2 \/ 2 页/);
  await page.locator('#queue-status-filter').selectOption('failed');
  await locate('download', { id: 'focus-batch-100' });
  assert.equal(await page.locator('#queue-status-filter').inputValue(), 'all');
  const focusedBatch = page.locator('[data-batch-details="focus-batch"]');
  assert.equal(await focusedBatch.evaluate(element => element.open), true);
  assert.equal(await focusedBatch.locator('[data-queue-job="focus-batch-100"]').evaluate(row => row === document.activeElement), true);
  assert.match(await focusedBatch.locator('.queue-pagination').innerText(), /第 2 \/ 2 页/);
  await locate('download', { id: 'removed-job' });
  await page.getByText('找不到这条下载记录。', { exact: true }).waitFor();

  const handoff = page.locator('#calibreno-handoff-dialog');
  await locate('calibreno-handoff', { attemptId: 'tracked-attempt' });
  await handoff.getByText('正在发送，稍后可刷新查看结果。', { exact: true }).waitFor();
  published = true;
  await page.locator('#calibreno-handoff-refresh').click();
  const receipt = handoff.locator(`[data-calibreno-handoff="${oldReceipt.id}"]`);
  await receipt.waitFor();
  assert.equal(await receipt.evaluate(row => row === document.activeElement), true);
  await locate('calibreno-handoff', { id: 'removed-receipt' });
  await handoff.getByText('找不到这条 CalibreNo 发送记录。', { exact: true }).waitFor();
  assert.equal(await handoff.locator('[data-calibreno-handoff="latest-receipt"]').isVisible(), true);
  await locate('calibreno-handoff', { id: oldReceipt.id });
  await receipt.waitFor();
  assert.equal(await receipt.evaluate(row => row === document.activeElement), true);

  jobs.push(...['failed', 'cancelled', 'completed', 'failed'].map((status, index) =>
    ({ id: 'history-' + index, status, book: book('history-' + index), sources: [] })));
  update();
  await page.reload();
  await page.locator('.nav[data-view="queue"]').click();
  await page.locator('#queue-status-filter').selectOption('failed');
  await page.getByRole('button', { name: '清除本页失败记录 · 2' }).click();
  await page.locator('#queue-list').getByText('没有符合当前条件的任务').waitFor();
  assert.deepEqual(cleared, [['history-3', 'history-0']]);
  assert.deepEqual(jobs.filter(job => job.id.startsWith('history-')).map(job => job.status), ['cancelled', 'completed']);
  await page.locator('#queue-clear-more').click();
  page.once('dialog', dialog => dialog.dismiss());
  await page.getByRole('menuitem', { name: /清除全部已结束的单本记录/ }).click();
  assert.equal(cleared.length, 1);
  await page.locator('#queue-status-filter').selectOption('completed');
  await page.getByRole('button', { name: '清除本页已完成记录 · 100' }).click();
  await page.locator('#queue-list [data-queue-job="single-0"]').waitFor();
  assert.equal(cleared[1].length, 100);
  assert.ok(jobs.some(job => job.id === 'history-1'));
  assert.deepEqual(errors, []);
  console.log('PASS: queue controls, progress, quota, layout, completion notices, retry, cancellation guards, and precise download and CalibreNo history navigation. Isolated fixtures only.');
} finally {
  if (browser) await browser.close();
  await new Promise(resolve => server.close(resolve));
}
