import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { bookFetch, fileDestination, interceptBookFile } from '../src/book-transfer.js';
import { checkBrowserFile, downloadHttp, isDownloadNetworkError } from '../src/http-download.js';
import { isRetryableDownloadError } from '../src/queue.js';

const site = 'https://books.example';
const referer = site + '/book/1?ticket=secret';
const context = { cookies: async () => [{ name: 'account', value: 'fixture' }] };
const url = site + '/dl/1';
const redirect = location => new Response(null, { status: 302, headers: { location } });
const request = () => ({ signal: new AbortController().signal, headers: { cookie: 'user=unsolicited', authorization: 'unsolicited', range: 'bytes=1-', 'if-range': '"book"' } });

test('untrusted redirects cannot inherit account headers or query parameters even when returning to the site', async () => {
  const hops = [];
  const fetchFile = bookFetch({ site, referer, context, fetchImpl: async (address, options) => {
    hops.push({ address, ...options });
    if (hops.length === 1) return redirect('https://cdn.example/file');
    if (hops.length === 2) return redirect(site + '/file/1');
    return new Response('ok');
  } });
  assert.equal(await (await fetchFile(url, request())).text(), 'ok');
  assert.equal(hops.length, 3);
  for (const [index, { headers, redirect }] of hops.entries()) {
    assert.equal(redirect, 'manual');
    assert.equal(headers.get('authorization'), null);
    assert.equal(headers.get('cookie'), index ? null : 'account=fixture');
    assert.equal(headers.get('referer'), index ? site + '/' : referer);
    assert.equal(headers.get('range'), 'bytes=1-');
    assert.equal(headers.get('if-range'), '"book"');
  }
  for (const host of ['http://cdn.example/', 'https://me@cdn.example/', 'file:///tmp/a', 'https://127.0.0.1/', 'https://a.local/', 'https://[::1]/']) {
    assert.throws(() => fileDestination(host, site), /无效或不安全/);
  }
});

test('cancellation does not wait for a stalled read of the dedicated browser session', async () => {
  const controller = new AbortController();
  const fetchFile = bookFetch({ site, referer, context: { cookies: () => new Promise(() => {}) }, fetchImpl: assert.fail });
  const response = fetchFile(url, { signal: controller.signal });
  controller.abort();
  await assert.rejects(response, { name: 'AbortError' });
});

test('a dropped redirected connection cannot trigger automatic browser fallback or a second click', async () => {
  const { signal } = request();
  const frame = {}, requests = [];
  const handoff = interceptBookFile({ site, referer, context, signal, page: { mainFrame: () => frame },
    transfer: options => downloadHttp({ ...options, destination: path.join(tmpdir(), 'unreachable.pdf') }),
    onProgress() {}, fetchImpl: async address => {
      requests.push(address);
      if (address === url) return redirect('https://files.example/1');
      throw Object.assign(Error('lost'), { code: 'ECONNRESET' });
    } });
  handoff.arm();
  await handoff.handler({ abort: async () => {}, request: () => ({ url: () => url, method: () => 'GET',
    frame: () => frame, isNavigationRequest: () => true }) });
  const { error } = await handoff.result;
  assert.match(error.message, /避免重复/);
  assert.equal(isDownloadNetworkError(error), false);
  assert.equal(isRetryableDownloadError(error), false);
  assert.equal(isRetryableDownloadError(handoff.startFailure({ code: 'DOWNLOAD_START_TIMEOUT' })), false);
  assert.deepEqual(requests, [url, 'https://files.example/1']);
  await handoff.close();
});

test('an accepted last download can continue even if the transition page now shows a full counter', async () => {
  const body = '<html>10/10 每日限额<script>location.href="/file/1"</script></html>';
  let page;
  const fetchFile = bookFetch({ site, referer, context, onPage: value => { page = value; },
    fetchImpl: async () => new Response(body, { headers: { 'content-type': 'text/html', 'set-cookie': 'user=unexpected' } }) });
  await assert.rejects(fetchFile(url, request()), { code: 'DOWNLOAD_PAGE' });
  assert.equal(page.body.toString(), body);
  assert.equal(page.headers['set-cookie'], undefined);
});

test('a denial, challenge or quota message is never published as a book or retried as a transient gateway error', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'zlib-content-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const destination = path.join(directory, 'book.pdf');
  for (const [text, code] of [
    ['<html><title>Access denied</title></html>', 'SITE_ACCESS_DENIED'],
    ['<html>Verify you are human</html>', 'SITE_VERIFICATION_REQUIRED'],
    ['今日下载额度已用完', 'DOWNLOAD_QUOTA_EXHAUSTED'],
    ['<html><input type="password"></html>', 'LOGIN_REQUIRED'],
  ]) {
    for (const [status, type] of [[503, 'text/html'], [200, 'application/octet-stream']]) {
      await assert.rejects(downloadHttp({ url, destination, fetchImpl: async () => new Response(text, {
        status, headers: { 'content-type': type },
      }) }), error => error.code === code && (code === 'DOWNLOAD_QUOTA_EXHAUSTED' || !isRetryableDownloadError(error)));
    }
    assert.deepEqual(await readdir(directory), []);
    await writeFile(destination, text);
    await assert.rejects(checkBrowserFile(destination, Buffer.byteLength(text)), { code });
    await rm(destination);
  }
});
