import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DOMParser } from '@xmldom/xmldom';
import { _electron as electron } from 'playwright-core';
import { writeEpub } from '../src/convert-ebook.js';

const root = await mkdtemp(path.join(await realpath(tmpdir()), 'zlib-opds-'));
const folder = path.join(root, 'library');
const source = path.join(folder, '书库通信测试.epub');
const data = path.join(root, 'live');
const output = path.join(root, 'KOReader.md');
const executablePath = process.argv[2] && path.resolve(process.argv[2]);
const address = process.env.OPDS_TEST_ADDRESS || '127.0.0.1';
const android = process.env.OPDS_TEST_ANDROID;
let application, page;
const errors = [];
async function launch() {
  const args = ['--user-data-dir=' + root, '--disable-background-networking'];
  // Keep test credentials out of the user's login keychain across ad hoc builds.
  if (process.platform === 'darwin') args.push('--use-mock-keychain');
  if (!executablePath) args.unshift(process.cwd());
  application = await electron.launch({ executablePath, args });
  page = await application.firstWindow();
  page.setDefaultTimeout(25000);
  page.on('pageerror', error => errors.push(error.message));
  await application.evaluate(({ dialog }, { folder, output }) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] });
    dialog.showSaveDialog = async () => ({ canceled: false, filePath: output });
  }, { folder, output });
  await page.waitForSelector('#library-import:not([hidden])', { state: 'attached' });
}
async function settings() {
  await page.click('.nav[data-view="settings"]');
  await page.click('[data-settings="sync-title"]');
  await page.click('#opds-method');
  await page.waitForSelector('#opds-toggle:enabled');
  await page.selectOption('#opds-address', address);
  await page.fill('#opds-port', '39879');
}
async function toggle(start) {
  await page.click('#opds-toggle');
  await page.waitForSelector('#opds-toggle:enabled');
  if (start !== await page.isVisible('#opds-connection')) throw new Error(await page.textContent('#opds-notice'));
}
function androidGet(url, password) {
  const config = 'user = "reader:' + password + '"\nurl = "' + url + '"\n';
  // Windows adb shell converts newlines. Encode the binary stream on the device before piping it back.
  const output = execFileSync(process.env.OPDS_TEST_ADB || 'adb', ['-s', android, 'shell', '-T',
    'set -o pipefail; curl -fsS --connect-timeout 6 --max-time 15 -K - | base64'], { input: config, timeout: 22000 });
  return Buffer.from(output.toString('ascii'), 'base64');
}

try {
  await mkdir(folder);
  await mkdir(data);
  await writeFile(path.join(data, 'settings.json'), JSON.stringify({ site: 'https://example.org', browser: 'chrome',
    downloadDirectory: path.join(root, 'downloads'), browserMode: 'background', autoUpdateSites: false }));
  await writeEpub(source, [{ text: '离线测试正文。' }], { title: '书库通信测试', author: '测试作者' });
  const sdr = path.join(folder, '书库通信测试.sdr');
  await mkdir(sdr);
  await writeFile(path.join(sdr, 'metadata.epub.lua'),
    'return {["percent_finished"]=0.24,["annotations"]={{["pageno"]=6,["text"]="来自阅读器",["note"]="测试批注"}}}');
  await launch();
  await page.click('.nav[data-view="library"]');
  await page.click('#library-import');
  await page.click('[data-import-kind="koreader"]');
  await page.locator('#library-report-text').filter({ hasText: '读取 1 本的阅读记录' }).waitFor();
  await page.locator('#local-library-results [data-library-id]').first().click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'KOReader 阅读记录' }).click();
  await page.locator('#ko-summary').filter({ hasText: '24%' }).waitFor();
  await page.click('#ko-export');
  await page.locator('#ko-feedback').filter({ hasText: '已导出 Markdown' }).waitFor();
  assert.match(await readFile(output, 'utf8'), /页 6[\s\S]*来自阅读器[\s\S]*测试批注/);
  await page.click('#ko-records form button');
  await settings();
  await toggle(true);
  const url = await page.textContent('#opds-url');
  assert.equal(url, 'http://' + address + ':39879/opds');
  assert.equal((await fetch(url)).status, 401);
  assert.ok(await page.locator('#opds-qr').evaluate(async img => { await img.decode(); return img.naturalWidth > 100; }));
  for (const width of [1280, 850]) {
    await page.setViewportSize({ width, height: 780 });
    assert.ok(await page.locator('#opds-panel').evaluate(el => el.scrollWidth <= el.clientWidth + 1));
  }
  if (process.env.OPDS_TEST_SCREENSHOT) await page.locator('#opds-panel').screenshot({ path: process.env.OPDS_TEST_SCREENSHOT });
  await page.click('#opds-reveal');
  await page.locator('#opds-reveal').filter({ hasText: '隐藏密码' }).waitFor();
  const pass = await page.textContent('#opds-password');
  assert.equal(pass.length, 16);
  const headers = { authorization: 'Basic ' + Buffer.from('reader:' + pass).toString('base64') };
  assert.equal((await fetch(url, { headers })).status, 200);
  const catalog = await fetch(url + '/books', { headers });
  const xml = new DOMParser().parseFromString(await catalog.text(), 'application/xml');
  const file = Array.from(xml.getElementsByTagName('link')).find(node =>
    node.getAttribute('rel') === 'http://opds-spec.org/acquisition');
  assert.ok(file);
  const bookURL = new URL(file.getAttribute('href'));
  assert.equal(bookURL.origin, new URL(url).origin);
  const downloaded = await fetch(bookURL, { headers, redirect: 'error' });
  assert.deepEqual(Buffer.from(await downloaded.arrayBuffer()), await readFile(source));
  console.log('PASS: KOReader folder import, Markdown export and OPDS book roundtrip.');
  if (android) {
    const query = url + '/books?q=' + encodeURIComponent('通信');
    const feed = new DOMParser().parseFromString(androidGet(query, pass).toString(), 'application/xml');
    const item = Array.from(feed.getElementsByTagName('link')).find(l => l.getAttribute('rel') === 'http://opds-spec.org/acquisition');
    assert.ok(item);
    const received = androidGet(item.getAttribute('href'), pass);
    assert.deepEqual(received, await readFile(source));
    console.log('PASS: Android fetched catalog and identical EPUB over LAN.');
  }
  await page.click('#webdav-method');
  await page.waitForFunction(() => document.getElementById('opds-password').textContent === '••••••••');
  await page.click('#opds-method');
  await page.waitForSelector('#opds-toggle:enabled');
  await toggle(false);
  await assert.rejects(fetch(url));
  await application.close();
  application = null;
  await launch();
  await settings();
  assert.ok(!await page.isVisible('#opds-connection'));
  await toggle(true);
  assert.equal((await fetch(url, { headers })).status, 200);
  await toggle(false);
  assert.deepEqual(errors, []);
  console.log('PASS: OPDS settings, QR code, credential storage, hide password, close and restart.');
} finally {
  if (page && !page.isClosed()) await page.evaluate(() => window.desktopLibrary.opds('stop')).catch(() => {});
  await application?.close();
  await rm(root, { recursive: true, force: true, maxRetries: 4 });
}
