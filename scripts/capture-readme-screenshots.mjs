import { rendererAssets } from '../src/renderer-assets.js';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { readFile, mkdir } from 'node:fs/promises';
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { readmeScreenshotState } from './readme-screenshot-data.mjs';
import { jupiterAsset } from '../src/jupiter-model.js';
import { mcpToolCatalog } from '../src/mcp-stdio.js';
import { defaultMcpPermissions } from '../src/mcp-tool-access.js';

// No production state is read, including saved files or running local services.
// Review the generated images before copying them into the published documentation.
const snapshot = readmeScreenshotState();
const knownBookIds = new Set(snapshot.queue.jobs.filter(job => job.status === 'completed').map(job => job.book.id));
const library = snapshot.queue.jobs.filter(job => knownBookIds.has(job.book.id)).map(({ book }) => ({
  ...book, filename: `${book.title}.${book.format.toLowerCase()}`, available: true, editions: [],
}));
const loginShot = { view: 'search', filename: 'readme-open-login-browser.png' };
const accountShot = { view: 'settings', filename: 'readme-account-site.png', category: '[data-settings="site-settings-title"]' };
const settingsShot = { view: 'settings', filename: 'readme-settings.png', category: '[data-settings="download-settings-title"]' };
const webdavShot = { view: 'settings', filename: 'readme-webdav.png', category: '[data-settings="sync-title"]', ready: '#webdav-server:enabled' };
const transferShot = { view: 'settings', filename: 'readme-transfer-settings.png', category: '[data-settings="transfer-settings-title"]', ready: '#transfer-settings-status:not([hidden])', height: 960 };
const featureShots = [
  { view: 'booklist', filename: 'readme-booklist.png' },
  { view: 'queue', filename: 'readme-download-manager.png' },
  { view: 'library', filename: 'readme-library.png', ready: '#local-library-results .library-grid-card', height: 600 },
  accountShot,
  settingsShot,
  webdavShot,
  transferShot,
  { view: 'ai', filename: 'readme-local-model.png', category: '[data-ai-settings="model"]', ready: '#jupiter-model-download:enabled' },
  { view: 'ai', filename: 'readme-mcp.png', category: '[data-ai-settings="mcp"]', ready: '#mcp-tool-groups table' },
];
let shots = [loginShot, ...featureShots];
if (process.argv.includes('--session-only')) shots = [loginShot];
if (process.argv.includes('--settings-only')) shots = [accountShot, settingsShot, webdavShot, transferShot];
const server = createServer(async (req, res) => {
  const asset = rendererAssets[new URL(req.url, 'http://localhost').pathname];
  if (req.method !== 'GET' || !asset) { res.writeHead(404); res.end(); return; }
  try {
    res.writeHead(200, { 'Content-Type': asset[1] });
    res.end(await readFile(new URL('../public/' + asset[0], import.meta.url)));
  } catch { res.writeHead(500); res.end(); }
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const previewOrigin = 'http://127.0.0.1:' + server.address().port;
let browser, mutationAttempts = 0, externalRequests = 0;
try {
  browser = await chromium.launch({ channel: 'chrome', headless: true });
  const page = await browser.newPage({ viewport: { width: 1280, height: 840 }, deviceScaleFactor: 1 });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/*', async route => {
    const request = route.request(), url = new URL(request.url());
    if (url.origin !== previewOrigin) { externalRequests++; return route.abort(); }
    if (request.method() === 'POST' && url.pathname === '/api/library/known') {
      return route.fulfill({ json: { books: request.postDataJSON().books.filter(book => knownBookIds.has(book.id)) } });
    }
    if (request.method() === 'POST' && url.pathname === '/api/search') {
      return route.fulfill({ json: { books: snapshot.queue.jobs.map(job => job.book), page: 1, hasNext: false } });
    }
    if (request.method() !== 'GET') { mutationAttempts++; return route.abort(); }
    if (url.pathname === '/api/state') return route.fulfill({ json: snapshot });
    if (url.pathname === '/api/events') return route.fulfill({ contentType: 'text/event-stream', body: ': fictional screenshot\n\n' });
    if (url.pathname === '/api/search/layout') return route.fulfill({ json: { layout: 'grid' } });
    if (url.pathname === '/api/search/shelf') return route.fulfill({ json: { later: [], history: [] } });
    if (url.pathname === '/api/library/layout') return route.fulfill({ json: { layout: 'grid' } });
    if (url.pathname === '/api/library') return route.fulfill({ json: { items: library, page: 1, pages: 1, total: library.length } });
    if (url.pathname === '/api/ai/preference') return route.fulfill({ json: { source: 'rules', available: true, sources: {} } });
    if (url.pathname === '/api/jupiter/model') return route.fulfill({ json: {
      available: true, state: 'available', bytes: jupiterAsset.bytes, version: jupiterAsset.version,
    } });
    if (url.pathname === '/api/mcp') return route.fulfill({ json: {
      available: true, enabled: true, ready: true, permissions: defaultMcpPermissions,
      toolCatalog: mcpToolCatalog(defaultMcpPermissions, true),
    } });
    if (url.pathname === '/api/mcp/activity') return route.fulfill({ json: {
      available: true, enabled: true, ready: true, activeCalls: [], agentActivity: [], agents: [],
    } });
    if (url.pathname === '/api/webdav') return route.fulfill({ json: {
      available: true, jobs: [], settings: { server: 'https://demo.example/dav', username: 'demo', folder: '/书库', managed: true },
      policy: { enabled: false, mode: 'both', originals: true, bookInfo: true, cover: true, wifiOnly: true },
    } });
    if (url.pathname === '/api/transfers') return route.fulfill({ json: {
      demo: true, credentials: 'system', history: [], targets: [{ id: 'kindle' }, { id: 'boox' }],
    } });
    if (url.pathname.startsWith('/api/')) throw new Error(`Unexpected screenshot API request: ${url.pathname}`);
    return route.continue();
  });
  await page.goto(previewOrigin);
  await page.locator('#demo-banner').waitFor();
  const output = new URL('../out/readme-fixtures/', import.meta.url);
  await mkdir(output, { recursive: true });
  for (const { view, filename, category, ready, height = 840 } of shots) {
    await page.setViewportSize({ width: 1280, height });
    if (view !== 'search') await page.locator('.nav[data-view="' + view + '"]').click();
    if (category) await page.locator(category).click();
    if (view === 'search') {
      await page.locator('#query').fill('示例书籍');
      await page.locator('#search-submit').click();
      await page.locator('.book-card').first().waitFor();
    }
    if (ready) await page.locator(ready).first().waitFor();
    if (category === transferShot.category) {
      await page.locator('#transfer-settings .transfer-panel > summary').evaluateAll(summaries => {
        for (const summary of summaries) summary.parentElement.open = true;
      });
    }
    await page.evaluate(() => scrollTo(0, 0));
    await page.evaluate(() => document.fonts.ready);
    if (category === settingsShot.category) {
      await page.locator('#view-settings').evaluate(section => {
        for (const selector of ['#site-url', '#download-directory-input']) {
          const input = section.querySelector(selector);
          input.value = '（已隐藏）';
          input.placeholder = '';
        }
        section.querySelector('#download-directory').textContent = '（已隐藏）';
      });
    }
    const visibleText = await page.locator('body').innerText();
    const visibleInputs = await page.locator('input:visible').evaluateAll(inputs => inputs.map(input => input.value).join('\n'));
    assert.doesNotMatch(visibleText + '\n' + visibleInputs, /(?:gh[pousr]_[a-z\d]{30,}|github_pat_[a-z\d_]{50,}|Bearer\s+[a-z\d._-]{20,}|[?&](?:token|signature|x-amz-signature)=[^\s]+|[a-z]:[\\/]+Users[\\/]+)/i, 'Visible credentials or personal machine paths must not be published');
    assert.equal(await page.locator('#connection-error').isVisible(), false);
    assert.equal(await page.locator('#demo-banner').isVisible(), true);
    if (view === 'booklist' || view === 'queue') assert.match(visibleText, /示例书单/);
    assert.doesNotMatch(visibleInputs, /https?:\/\/(?!demo\.example(?:\/|$))/i);
    if (category === accountShot.category) {
      assert.equal(await page.locator('#site-url').inputValue(), snapshot.settings.site);
      assert.equal(await page.locator('#settings-login').isVisible(), true);
      assert.equal(await page.locator('#settings-form button[type="submit"]').isVisible(), true);
    }
    if (category === settingsShot.category) {
      assert.equal(await page.locator('#site-url').inputValue(), '（已隐藏）');
      assert.equal(await page.locator('#download-directory-input').inputValue(), '（已隐藏）');
      assert.doesNotMatch(visibleText + '\n' + visibleInputs, /https?:\/\/|[a-z]:[\\/]|downloads\/demo/i);
    }
    await page.screenshot({ path: fileURLToPath(new URL(filename, output)), fullPage: false });
  }
  assert.equal(mutationAttempts, 0);
  assert.equal(externalRequests, 0);
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ result: 'PASS', output: fileURLToPath(output), files: shots.map(shot => shot.filename), source: 'fixed fictional data', productionStateReads: 0, mutationAttempts, externalRequests, realDownloads: 0 }));
} finally { if (browser) await browser.close(); await new Promise(resolve => server.close(resolve)); }
