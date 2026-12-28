// Opt in explicitly. This test binds one private adapter, uses a mock desktop,
// and trusts a temporary root only within the test's HTTPS requests.
import assert from 'node:assert/strict';
import { X509Certificate } from 'node:crypto';
import { request } from 'node:https';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { phoneTls } from './pwa-phone.mjs';
import { startPwa } from './pwa-login.mjs';
import { defaultSite } from '../src/site-trust.js';
import { iphonePackage } from './iphone.mjs';
import { sampleDesktop } from '../test/pwa-book-fixture.js';
import { readEpubForExport } from '../src/read-epub-export.js';

const home = await mkdtemp(path.join(tmpdir(), 'pwa-phone-'));
let service, mock;
try {
  const lan = await phoneTls(process.env.PWA_ADDRESS, home);
  const repeat = await phoneTls(lan.address, home);
  assert.ok(repeat.root.equals(lan.root) && repeat.cert === lan.cert);
  assert.deepEqual(await readdir(home), [lan.address + '.private']);
  mock = await sampleDesktop();
  const catalog = { site: null };
  service = await startPwa({ port: 0, lan, bridge: mock.bridge, getSite: async () => catalog });
  const { origin } = service;
  const { mobile } = await (await fetch(origin + '/site.json')).json();
  const ca = Buffer.from(await (await fetch(origin + '/desk/phone.cer')).arrayBuffer());
  assert.deepEqual(ca, lan.root);
  assert.equal(new X509Certificate(ca).fingerprint256, mobile.trust.fingerprint);
  assert.ok(mobile.qr.startsWith('data:image/'));
  const desk = async route => (await fetch(origin + '/desk/' + route, {
    method: 'POST', headers: { Origin: origin, 'X-ZlibraryNo': 'pwa' },
  })).json();
  const phone = (route, method = 'GET', headers = {}, input, trusted = new X509Certificate(ca).toString()) => new Promise((resolve, reject) => {
    const body = input ? JSON.stringify(input) : '';
    const req = request(mobile.url + route, {
      method, ca: trusted, agent: false, timeout: 6000,
      headers: { Origin: mobile.url, 'X-ZlibraryNo': 'pwa', ...headers,
        ...(input && { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }) },
    }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => {
        const bytes = Buffer.concat(chunks);
        resolve({ status: res.statusCode, bytes, json: () => JSON.parse(bytes) });
      });
    });
    req.on('timeout', () => req.destroy(new Error('Timed out')));
    req.on('error', reject);
    req.end(body);
  });
  await assert.rejects(phone('/', 'GET', {}, null, []), /certificate|issuer|verify/i);
  assert.deepEqual((await phone('/site.json')).json(), { site: null, role: 'phone' });
  assert.deepEqual((await phone('/catalog.json')).json(), { site: null, role: 'phone' });
  const packagePath = '/ZlibraryNo-iPhone.zip';
  assert.equal((await phone(packagePath)).status, 404);
  catalog.site = defaultSite;
  catalog.expiresAt = '2099-01-01';
  assert.equal((await fetch(origin + '/desk/iphone-code.png')).status, 200);
  assert.equal((await phone('/desk/iphone-code.png')).status, 404);
  assert.equal((await phone('/out/iphone/preview.html')).status, 404);
  const bundle = await iphonePackage();
  assert.deepEqual((await phone(packagePath)).bytes, bundle.archive);
  catalog.expiresAt = '2000-01-01';
  assert.equal((await phone(packagePath)).status, 404);
  catalog.expiresAt = '2099-01-01';
  assert.equal((await phone('/manifest.json')).json().start_url, './send.html');
  for (const route of ['/send.html', '/send.js', '/send.css', '/delivery.js']) {
    assert.equal((await phone(route)).status, 200);
  }
  assert.equal((await phone('/desk/phone.cer')).status, 404);
  for (const route of ['issue-book', 'visits', 'close-lan', 'stop-pwa']) {
    assert.equal((await phone('/desk/' + route, 'POST')).status, 404);
  }
  assert.equal((await phone('/phone/browser', 'POST', { Origin: 'https://example.org' })).status, 403);
  const sample = (await phone('/sample.epub')).bytes;
  const meta = (await phone('/sample.json')).json();
  assert.equal(sample.length, meta.bytes);
  assert.equal((await readEpubForExport(sample)).sections.length, 2);
  for (const event of ['browser', 'standalone', 'sample']) {
    assert.equal((await phone('/phone/' + event, 'POST')).status, 200);
  }
  assert.deepEqual(Object.keys(await desk('visits')), ['browser', 'standalone', 'sample']);
  assert.equal((await phone('/check', 'POST')).status, 401);
  const { code } = await desk('issue-book');
  const { token } = (await phone('/pair', 'POST', { 'X-Pair-Code': code })).json();
  const call = (route, input) => phone(route, 'POST', { Authorization: 'Bearer ' + token }, input);
  assert.equal((await call('/search', { query: 'sample' })).status, 200);
  assert.equal((await call('/details', { index: 0 })).status, 200);
  assert.equal((await call('/download', { index: 0 })).status, 200);
  assert.equal((await call('/download', { index: 0 })).status, 403);
  assert.deepEqual((await call('/receive')).bytes, mock.bytes);
  assert.equal((await call('/read')).json().chapters.length, 2);
  await desk('revoke');
  assert.equal((await call('/receive')).status, 401);
  const next = await desk('issue');
  assert.deepEqual(await desk('close-lan'), { closed: true });
  await assert.rejects(phone('/'), { code: 'ECONNREFUSED' });
  assert.equal((await (await fetch(origin + '/site.json')).json()).mobile, undefined);
  assert.equal((await fetch(origin + '/desk/phone.cer')).status, 404);
  assert.equal((await fetch(origin + '/desk/iphone-code.png')).status, 404);
  assert.equal((await fetch(origin + '/pair', { method: 'POST',
    headers: { Origin: origin, 'X-ZlibraryNo': 'pwa', 'X-Pair-Code': next.code } })).status, 410);
  console.log('LAN HTTPS passed: pinned root, reuse, private routes, sample, pairing, EPUB, revoke.');
} finally {
  await service?.close();
  mock?.close();
  if (path.dirname(home) === path.resolve(tmpdir()) && /^pwa-phone-[\w-]{6}$/.test(path.basename(home))) {
    await rm(home, { recursive: true, force: true, maxRetries: 4 });
  }
}
