// Real Chrome for click/session handoff, loopback only for every network request.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { LibraryProvider } from '../src/provider.js';

const root = await mkdtemp(path.join(tmpdir(), 'zlib-internal-'));
const folder = path.join(root, '书库');
await mkdir(folder);
const requests = [], native = [];
let origin, nextLink = 0;
const sample = Buffer.alloc(1024 * 1024 * 3, 0x44);
sample.write('%PDF-1.7\n');
const file = createServer((req, res) => {
  requests.push({ url: req.url, range: req.headers.range, validator: req.headers['if-range'], cookie: req.headers.cookie, ref: req.headers.referer });
  const name = new URL(req.url, origin).pathname.split('/').at(-1);
  if (req.url.startsWith('/book/')) {
    const attrs = name === 'blank' ? 'target="_blank" rel="noopener" download' :
      name === 'popup' ? 'onclick="window.open(\'/dialog\');return false"' : '';
    res.setHeader('Set-Cookie', 'fixture=session; Path=/; HttpOnly; SameSite=Strict');
    res.setHeader('Content-Type', 'text/html');
    return res.end(`<a href="/dl/${name}?link=${++nextLink}" class="addDownloadedBook" ${attrs}>File</a>`);
  }
  if (req.url === '/dialog') {
    res.setHeader('Content-Type', 'text/html');
    return res.end('<script>setTimeout(()=>location.href="/file/popup",300)</script>');
  }
  if (req.url.startsWith('/dl/')) {
    if (req.headers.cookie !== 'fixture=session') { res.writeHead(401); return res.end(); }
    if (name === 'cross') {
      res.writeHead(302, { location: origin.replace('127.0.0.1', 'localhost') + '/file/cross' }); return res.end();
    }
    if (name === 'script') {
      res.setHeader('Content-Type', 'text/html');
      return res.end('<script>location.href="/dl/second"</script>');
    }
    if (name === 'quota') { res.writeHead(429, { 'content-type': 'text/plain' }); return res.end('Too many requests'); }
    if (name === 'deny') { res.writeHead(403); return res.end(); }
    if (name === 'page') { res.writeHead(200, { 'content-type': 'text/html' }); return res.end('<html><form><input type="password"></form></html>'); }
  }
  if (!req.url.startsWith('/dl/') && !req.url.startsWith('/file/')) { res.writeHead(404); return res.end(); }
  let offset = Number(req.headers.range?.match(/^bytes=(\d+)-$/)?.[1] || 0);
  res.writeHead(offset ? 206 : 200, {
    'content-type': 'application/pdf', 'content-disposition': 'attachment; filename="local.pdf"', etag: '"local-1"',
    'content-length': sample.length - offset, ...(offset && { 'content-range': `bytes ${offset}-${sample.length - 1}/${sample.length}` }),
  });
  const timer = setInterval(() => {
    res.write(sample.subarray(offset, offset + 65536)); offset += 65536;
    if (offset === sample.length) { clearInterval(timer); res.end(); }
  }, name === 'popup' ? 45 : 12);
  res.on('close', () => clearInterval(timer));
});
let provider;
try {
  await new Promise(resolve => file.listen(0, '127.0.0.1', resolve));
  origin = 'http://127.0.0.1:' + file.address().port;
  provider = new LibraryProvider({ getSettings: () => ({ site: origin, browser: 'chrome', downloadConcurrency: 3 }),
    dataDir: root, demo: false, headless: true });
  provider.downloadTimeouts = { startTimeoutMs: 15000, idleTimeoutMs: 10000, totalTimeoutMs: 30000 };
  const context = await provider.browser();
  context.on('page', page => page.on('download', item => native.push(item.url())));
  const download = async (name, controller = new AbortController(), progress = () => {}) =>
    provider.download({ title: 'Test ' + name, format: 'PDF', url: origin + '/book/' + name },
      folder, controller.signal, progress, 'job-' + name);
  const check = async name => {
    const updates = [];
    const result = await download(name, undefined, update => updates.push(update));
    assert.deepEqual(await readFile(path.join(folder, result.filename)), sample);
    const transfer = name === 'popup' ? 'browser' : 'internal';
    assert.ok(updates.some(u => u.transfer === transfer && u.receivedBytes > 0 && u.receivedBytes < sample.length), name + ' missing intermediate bytes');
    console.log('PASS', name, transfer, result.bytes);
  };
  await Promise.all(['same', 'blank', 'cross'].map(check));
  await check('script');
  assert.equal(requests.find(r => r.url === '/file/cross').cookie, undefined);
  assert.equal(requests.find(r => r.url === '/file/cross').ref, origin + '/');
  const controller = new AbortController();
  await assert.rejects(download('paused', controller, update => { if (update.receivedBytes > 262144) controller.abort(); }));
  const saved = await provider.readPartial(folder, 'job-paused');
  assert.ok(saved.receivedBytes > 0 && saved.receivedBytes < sample.length);
  await check('paused');
  const transfers = requests.filter(r => r.url.startsWith('/dl/paused'));
  assert.equal(transfers.length, 2);
  assert.notEqual(transfers[0].url, transfers[1].url);
  assert.equal(transfers[1].range, 'bytes=' + saved.receivedBytes + '-');
  assert.equal(transfers[1].validator, '"local-1"');
  for (const [name, pattern] of [['quota', /429/], ['deny', /403/], ['page', /登录/]]) {
    await assert.rejects(download(name), pattern);
    assert.equal(requests.filter(r => r.url.startsWith('/dl/' + name)).length, 1);
  }
  assert.equal(native.length, 0, 'Internal requests must not launch native Chrome downloads');
  console.log('PASS fresh link + Range, no duplicate requests, no cross-origin session, no native downloads');
  await check('popup');
  assert.equal(native.length, 1);
  assert.ok(!(await readdir(folder)).some(name => name.startsWith('.zlibrary-download-')));
} finally {
  await provider?.close();
  file.closeAllConnections();
  file.close();
  await rm(root, { recursive: true, force: true, maxRetries: 4 });
}
