// Exercise the installed transport and queue against a loopback-only book.
// Run with Node on macOS, optionally passing Contents/MacOS/Z-Library.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { _electron as electron } from 'playwright-core';
import { defaultSite } from '../src/site-trust.js';

const executablePath = process.argv[2] && path.resolve(process.argv[2]);
const profile = await mkdtemp(path.join(await realpath(tmpdir()), 'zlib-mac-recovery-'));
const books = path.join(profile, 'books');
const payload = Buffer.alloc(24 * 1024 * 1024);
for (let i = 0; i < payload.length; i += 4) payload.writeUInt32LE(i, i);
payload.write('%PDF-1.7\n');
const hash = data => createHash('sha256').update(data).digest('hex');
let app, page, origin, links = 0;
const transfers = [];
const server = createServer((request, response) => {
  if (request.url === '/book/local') {
    response.writeHead(200, { 'content-type': 'text/html', 'set-cookie': 'local=ok; Path=/; HttpOnly' });
    return response.end(`<a target="_blank" download class="addDownloadedBook" href="/dl/test?v=${++links}">PDF</a>`);
  }
  if (!request.url.startsWith('/dl/test?') || request.headers.cookie !== 'local=ok') {
    response.writeHead(403);
    return response.end();
  }
  const start = Number(request.headers.range?.match(/^bytes=(\d+)-$/)?.[1] || 0);
  const attempt = transfers.push({ start, validator: request.headers['if-range'], link: request.url });
  response.writeHead(start ? 206 : 200, {
    'content-type': 'application/pdf', 'content-disposition': 'attachment; filename="local.pdf"',
    'content-length': payload.length - start, etag: '"edition-1"',
    ...(start && { 'content-range': `bytes ${start}-${payload.length - 1}/${payload.length}` }),
  });
  let pos = start;
  const timer = setInterval(() => {
    if (response.writableNeedDrain) return;
    if (attempt === 2 && pos >= start + 1024 * 1024) return response.destroy();
    const chunk = payload.subarray(pos, pos + 65536);
    response.write(chunk);
    pos += chunk.length;
    if (pos === payload.length) { clearInterval(timer); response.end(); }
  }, 18);
  response.once('close', () => clearInterval(timer));
});

async function api(route, data) {
  const url = new URL('/api/' + route, page.url()).href;
  const response = data === undefined ? await page.request.get(url) :
    await page.request.post(url, { data, headers: { 'X-Local-Client': '1' } });
  assert.ok(response.ok(), await response.text());
  return response.json();
}

async function launch() {
  app = await electron.launch({
    executablePath,
    args: [...(executablePath ? [] : [fileURLToPath(new URL('../', import.meta.url))]), '--user-data-dir=' + profile,
      '--disable-background-networking', '--use-mock-keychain', '--proxy-server=http://127.0.0.1:1'],
    env: Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(NODE_USE_ENV_PROXY|(HTTP|HTTPS|ALL)_PROXY)$/i.test(key))),
  });
  page = await app.firstWindow({ timeout: 30000 });
  await page.locator('.nav[data-view="queue"]').click();
  const state = await api('state');
  assert.equal(state.demo, false);
  assert.equal(state.directory, books);
  assert.equal(state.downloadNetwork.source, 'macos');
  // Keep the real app's queue, browser navigation guard, native networking,
  // checkpoint storage and file publication. Substitute only the test origin.
  await app.evaluate(({ app }, origin) => {
    const fromApp = process.getBuiltinModule('node:module').createRequire(app.getAppPath() + '/package.json');
    const { LibraryProvider } = fromApp('./src/provider.js');
    const browser = LibraryProvider.prototype.browser;
    const transferBook = LibraryProvider.prototype.transferBook;
    LibraryProvider.prototype.browser = function (...args) {
      this.headless = true;
      return browser.apply(this, args);
    };
    LibraryProvider.prototype.transferBook = function (book, ...args) {
      if (new URL(book.url).pathname !== '/book/local') throw Error('Unexpected book');
      this.getSettings = () => ({ site: origin, browser: 'chrome', downloadConcurrency: 1 });
      this.siteTrust = { requireVerified(value) {
        if (value !== origin) throw Error('Unexpected fixture origin');
        return origin;
      } };
      return transferBook.call(this, { ...book, url: origin + '/book/local' }, ...args);
    };
  }, origin);
}

async function stop() {
  for (let i = 0; i < 100 && (await api('state')).queue.busy; i++) await delay(100);
  await app.close();
  app = page = undefined;
}

try {
  await mkdir(path.join(profile, 'live'));
  await mkdir(books);
  await writeFile(path.join(profile, 'live/settings.json'), JSON.stringify({
    site: defaultSite, browser: 'chrome', browserMode: 'background', downloadDirectory: books, downloadConcurrency: 1,
    restoreSessionOnStart: false, autoUpdateSites: false,
  }));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  origin = 'http://127.0.0.1:' + server.address().port;
  await launch();
  await api('queue/add', { books: [{ title: 'Local recovery', format: 'PDF', url: defaultSite + '/book/local' }] });
  await page.waitForFunction(() => document.querySelector('.file-progress[data-transfer="internal"] .file-rate') &&
    document.querySelector('#queue-progress progress')?.value > 0.05 && document.querySelector('#queue-speed strong')?.textContent.includes('/s'));
  await page.locator('[data-action=job-pause]').first().click();
  await page.locator('.file-progress[data-retained]').first().waitFor();
  const [paused] = (await api('state')).queue.jobs;
  assert.ok(paused.paused && paused.progress.saved && paused.progress.receivedBytes > 0);
  await stop();

  await launch();
  await page.locator('.file-progress[data-retained]').first().waitFor();
  const [restored] = (await api('state')).queue.jobs;
  assert.equal(restored.id, paused.id);
  assert.equal(restored.progress.receivedBytes, paused.progress.receivedBytes);
  assert.equal(transfers.length, 1);
  await page.locator('[data-action=job-resume]').first().click();
  if ((await api('state')).queue.paused) await page.locator('#resume-queue').click();
  await page.locator('#queue-list .status-completed').waitFor({ timeout: 70000 });
  const [done] = (await api('state')).queue.jobs;
  assert.equal(transfers.length, 3);
  assert.equal(new Set(transfers.map(item => item.link)).size, 3);
  assert.equal(transfers[1].start, restored.progress.receivedBytes);
  assert.ok(transfers[2].start > transfers[1].start, 'Auto-retry must reuse the data received after restart');
  assert.ok(transfers.slice(1).every(item => item.validator === '"edition-1"'));
  assert.deepEqual(await readdir(books), [done.filename]);
  assert.equal(hash(await readFile(path.join(books, done.filename))), hash(payload));
  console.log('PASS Mac pause, restart, dropped connection, automatic resume, SHA-256, cleanup', transfers.map(item => item.start));
  await stop();
} finally {
  if (app) await api('shutdown', {}).catch(() => {});
  await app?.close().catch(() => {});
  server.closeAllConnections();
  server.close();
  await rm(profile, { recursive: true, force: true, maxRetries: 5 });
}
