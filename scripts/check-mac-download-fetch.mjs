import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { _electron as electron } from 'playwright-core';

// Run the real Electron main process with an ephemeral profile and only
// loopback endpoints. The second port is a separate download origin.
const root = await mkdtemp(path.join(tmpdir(), 'zlib-mac-fetch-'));
const events = [];
const file = createServer(serve), site = createServer(serve);
let application, origin, other;
function serve(req, res) {
  const route = req.url.split('?')[0];
  const event = { route, ...req.headers };
  events.push(event);
  res.on('close', () => { event.aborted = !res.writableFinished; });
  res.setHeader('Set-Cookie', 'isolated=server; Path=/');
  if (route === '/redirect') {
    res.writeHead(302, { location: other + '/file' });
    return res.end();
  }
  if (route === '/missing') { res.writeHead(403); return res.end('denied'); }
  if (route === '/empty') { res.writeHead(204); return res.end(); }
  if (route === '/file') {
    res.writeHead(206, { 'Content-Range': 'bytes 1-5/6', 'Content-Length': 5, etag: '"abc"' });
    return res.end('hello');
  }
  const chunk = Buffer.alloc(65536, 0x65);
  res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': 1024 * chunk.length });
  if (route === '/large') {
    event.sent = 0;
    function send() {
      while (!res.destroyed && event.sent < 1024) {
        event.sent++;
        if (!res.write(chunk)) return res.once('drain', send);
      }
      res.end();
    }
    return send();
  }
  res.write(chunk);
  if (route === '/dropped') setTimeout(() => res.destroy(), 75);
}

try {
  for (const server of [file, site]) {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
  }
  origin = 'http://127.0.0.1:' + site.address().port;
  other = 'http://127.0.0.1:' + file.address().port;
  const entry = path.join(root, 'app.cjs');
  await writeFile(entry, `
    const { app } = require('electron');
    app.setPath('userData', ${JSON.stringify(root)});
    globalThis.adapters = Promise.all([
      import(${JSON.stringify(new URL('../desktop/mac-download-fetch.js', import.meta.url).href)}),
      import(${JSON.stringify(new URL('../src/book-transfer.js', import.meta.url).href)}),
    ]);
  `);
  application = await electron.launch({
    args: ['--disable-background-networking', '--disable-component-update', '--no-proxy-server',
      '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', '--user-data-dir=' + root, entry],
    env: { ...process.env, HOME: root, TMPDIR: root },
  });
  const redirect = await application.evaluate(async (_, origin) => {
    const [{ macDownloadFetch }] = await globalThis.adapters;
    const response = await macDownloadFetch(origin + '/redirect', {
      redirect: 'manual', headers: { cookie: 'fixture=x', referer: origin + '/book' }, signal: AbortSignal.timeout(5000),
    });
    return [response instanceof Response, response.status, response.headers.get('location'), response.body === null];
  }, origin);
  assert.deepEqual(redirect, [true, 302, other + '/file', true]);
  assert.equal(events.length, 1);
  assert.equal(events[0].cookie, 'fixture=x');
  assert.equal(events[0].referer, origin + '/book');

  const result = await application.evaluate(async ({ session }, origin) => {
    const [{ macDownloadFetch }, { bookFetch }] = await globalThis.adapters;
    const context = { cookies: async () => [{ name: 'fixture', value: 'x' }] };
    const fetchBook = bookFetch({ site: origin, referer: origin + '/book', context, fetchImpl: macDownloadFetch });
    const headers = new Headers({ range: 'bytes=1-', 'if-range': '"abc"', 'accept-encoding': 'identity' });
    const response = await fetchBook(origin + '/redirect', { headers, signal: AbortSignal.timeout(5000) });
    const empty = await macDownloadFetch(origin + '/empty');
    const denied = await macDownloadFetch(origin + '/missing');
    return [response.status, response.headers.get('content-range'), response.headers.get('etag'),
      response.headers.has('set-cookie'), await response.text(), empty.status, empty.body === null,
      denied.status, await denied.text(), (await session.fromPartition('memory-book-downloads').cookies.get({})).length];
  }, origin);
  assert.deepEqual(result, [206, 'bytes 1-5/6', '"abc"', false, 'hello', 204, true, 403, 'denied', 0]);
  assert.equal(events[1].cookie, 'fixture=x');
  assert.equal(events[2].route, '/file');
  assert.equal(events[2].cookie, undefined);
  assert.equal(events[2].referer, origin + '/');
  assert.equal(events[2].range, 'bytes=1-');
  assert.equal(events[2]['if-range'], '"abc"');
  assert.equal(events[2]['accept-encoding'], 'identity');

  const failures = await application.evaluate(async (_, origin) => {
    const [{ macDownloadFetch }] = await globalThis.adapters;
    const results = [];
    for (const action of ['before', 'abort', 'cancel', 'dropped']) {
      const control = new AbortController();
      if (action === 'before') control.abort();
      try {
        const response = await macDownloadFetch(origin + '/' + action + '?secret=fixture', {
          signal: AbortSignal.any([control.signal, AbortSignal.timeout(5000)]),
        });
        const reader = response.body.getReader();
        const first = await reader.read();
        if (!first.value?.length) throw new Error('missing streaming data');
        if (action === 'cancel') { await reader.cancel(); results.push('cancel'); continue; }
        if (action === 'abort') control.abort();
        while (!(await reader.read()).done) {}
      } catch (error) {
        if (/fixture|secret|127\.0\.0\.1/.test(error.message)) throw new Error('URL exposed');
        results.push(error.name === 'AbortError' ? error.name : error.code);
      }
    }
    return results;
  }, origin);
  assert.deepEqual(failures, ['AbortError', 'AbortError', 'cancel', 'ECONNRESET']);
  assert.equal(events.some(r => r.route === '/before'), false);
  for (const route of ['/abort', '/cancel']) assert.equal(events.find(r => r.route === route).aborted, true, route);

  await application.evaluate(async (_, origin) => {
    const [{ macDownloadFetch }] = await globalThis.adapters;
    const response = await macDownloadFetch(origin + '/large', { signal: AbortSignal.timeout(15000) });
    globalThis.reader = response.body.getReader();
    await new Promise(resolve => setTimeout(resolve, 250));
  }, origin);
  assert.ok(events.at(-1).sent < 1024, 'body accumulated while consumer paused');
  const size = await application.evaluate(async () => {
    let bytes = 0;
    for (;;) {
      const { done, value } = await globalThis.reader.read();
      if (done) return bytes;
      bytes += value.byteLength;
    }
  });
  assert.equal(size, 64 * 1024 * 1024);
  console.log('PASS Electron GET, manual redirects, scoped headers, streaming, cancellation and disconnect');
} finally {
  await application?.close();
  for (const server of [file, site]) { server.closeAllConnections(); server.close(); }
  await rm(root, { recursive: true, force: true });
}
