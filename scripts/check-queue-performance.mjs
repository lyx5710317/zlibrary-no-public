import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { platform, release } from 'node:os';
import { chromium } from 'playwright-core';
import { resolveBrowser } from '../src/browser-config.js';
import { summarizeBatches, summarizeJobs } from '../src/booklist.js';

const assets = new Map(await Promise.all([
  ['/', 'index.html', 'text/html'], ['/app.js', 'app.js', 'text/javascript'], ['/library.js', 'library.js', 'text/javascript'],
  ['/style.css', 'style.css', 'text/css'], ['/favicon.svg', 'favicon.svg', 'image/svg+xml'],
  ['/brand-logo.png', 'brand-logo.png', 'image/png'],
].map(async ([route, file, type]) => [route, {
  type, content: await readFile(new URL(`../public/${file}`, import.meta.url)),
}])));
const source = { id: 'performance-booklist', title: '书单性能演示', state: 'active' };

function makeJobs(size) {
  return Array.from({ length: size }, (_, index) => ({
    id: `performance-${index}`, sources: [source],
    book: { id: `book-${index + 1}`, title: `书籍 ${index + 1}`, author: '演示作者', format: 'EPUB', url: `https://example.test/book/${index + 1}` },
    status: index === 0 ? 'running' : ['completed', 'queued', 'failed', 'cancelled'][index % 4],
    message: index === 0 ? '正在传输文件' : '演示任务',
  }));
}

function measurePercentile(samples) {
  return Math.round(samples.sort((a, b) => a - b)[Math.ceil(samples.length * 0.95) - 1] * 10) / 10;
}

async function measure(browser, size) {
  const jobs = makeJobs(size);
  const queue = { jobs, summary: summarizeJobs(jobs), batches: summarizeBatches(jobs), paused: false, busy: true, concurrency: 2 };
  const fixture = {
    demo: true, directory: '演示目录',
    settings: { site: 'https://example.test', browser: 'chrome', downloadConcurrency: 2 },
    websiteBooklist: { id: source.id, title: source.title, books: [jobs[0].book], complete: true, pages: 1 },
    queue,
  };
  const clients = new Map();
  let eventsSent = 0;
  let highWaterEventBytes = 0;
  let transfer = 0;
  const send = (res, event, data) => {
    const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    res.write(payload);
    return Buffer.byteLength(payload);
  };
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname === '/api/state') {
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(fixture));
    } else if (url.pathname === '/api/library/known') {
      res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"books":[]}');
    } else if (url.pathname === '/api/events') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write('retry: 100\n\n');
      send(res, 'queue', queue);
      clients.set(res, url.searchParams.get('progress') === 'delta');
      res.on('close', () => clients.delete(res));
    } else if (assets.has(url.pathname)) {
      const { type, content } = assets.get(url.pathname);
      res.writeHead(200, { 'Content-Type': `${type}; charset=utf-8` }).end(content);
    } else res.writeHead(404).end();
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const frame = setInterval(() => {
    const job = jobs[0];
    transfer = (transfer + 3) % 100;
    job.progress = { receivedBytes: transfer * 1024, totalBytes: 100 * 1024, percent: transfer, transferStarted: true };
    for (const [res, delta] of clients) {
      const bytes = delta ? send(res, 'queue-progress', [{ id: job.id, message: job.message, progress: job.progress }]) : send(res, 'queue', queue);
      highWaterEventBytes = Math.max(highWaterEventBytes, bytes);
      eventsSent++;
    }
  }, 150);
  const page = await browser.newPage({ viewport: { width: 1360, height: 900 } });
  let pageError;
  page.on('pageerror', error => { pageError = error; });
  try {
    await page.goto(`http://127.0.0.1:${server.address().port}/`);
    await page.locator('.nav[data-view="queue"]').click();
    const booklist = page.locator('[data-batch-details="performance-booklist"]');
    await booklist.locator('summary').click();
    await booklist.locator('.batch-book-row').first().waitFor();
    const metrics = await page.evaluate(async () => {
      const paint = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const sample = async work => {
        const samples = [];
        for (let index = 0; index < 30; index++) {
          const start = performance.now();
          work(index);
          await paint();
          samples.push(performance.now() - start);
        }
        return samples;
      };
      const selection = await sample(() => document.querySelector('#select-all-batches').click());
      const filter = document.querySelector('#queue-status-filter');
      const filtering = filter ? await sample(index => {
        filter.value = index % 2 ? 'all' : 'failed';
        filter.dispatchEvent(new Event('change', { bubbles: true }));
      }) : null;
      return { selection, filtering, renderedRows: document.querySelectorAll('.batch-book-row').length };
    });
    if (metrics.filtering) {
      const checkbox = booklist.locator('[data-batch-select]');
      await checkbox.check();
      await checkbox.focus();
      const progress = booklist.locator('[data-queue-job="performance-0"] .queue-transfer');
      const websiteProgress = page.locator('#website-booklist-books [data-queue-job="performance-0"] .file-progress span');
      const previousProgress = await progress.textContent();
      const previousWebsiteProgress = await websiteProgress.textContent();
      await progress.filter({ hasNotText: previousProgress }).waitFor();
      await websiteProgress.filter({ hasNotText: previousWebsiteProgress }).waitFor({ state: 'attached' });
      assert.equal(await checkbox.evaluate(input => input === document.activeElement && input.checked), true);
      await booklist.getByRole('button', { name: '下一页' }).click();
      assert.equal(await booklist.locator('.batch-book-row h3').first().textContent(), '书籍 101');
      assert.equal(await checkbox.isChecked(), true);
      await booklist.getByRole('button', { name: '上一页' }).click();
      jobs[3].message = '重新连接后状态已更新';
      jobs[2] = { ...jobs[2], id: 'reconnected-job', book: { ...jobs[2].book, title: '重连后新增的书籍' } };
      for (const res of clients.keys()) res.end();
      await booklist.getByText('重连后新增的书籍').waitFor();
      await booklist.getByText('重新连接后状态已更新', { exact: false }).waitFor();
      assert.equal(await booklist.locator('[data-queue-job="performance-2"]').count(), 0);
      assert.equal(await checkbox.isChecked(), true);
    }
    assert.ok(eventsSent > 0, 'no transfer updates reached the fixture');
    assert.ifError(pageError);
    return {
      tasks: size, selectionP95Ms: measurePercentile(metrics.selection),
      filteringP95Ms: metrics.filtering && measurePercentile(metrics.filtering),
      renderedRows: metrics.renderedRows, maxProgressEventBytes: highWaterEventBytes,
    };
  } finally {
    clearInterval(frame);
    await page.close();
    const stopped = new Promise(resolve => server.close(resolve));
    server.closeAllConnections();
    await stopped;
  }
}

const { executablePath, name } = await resolveBrowser('auto');
const browser = await chromium.launch({ executablePath, headless: true });
try {
  const results = [];
  for (const size of [1000, 5000]) results.push(await measure(browser, size));
  console.log(JSON.stringify({ os: `${platform()} ${release()}`, arch: process.arch, browser: name, version: browser.version(), results }, null, 2));
} finally {
  await browser.close();
}
