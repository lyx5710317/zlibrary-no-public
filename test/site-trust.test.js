import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { startLibrary } from '../src/server.js';
import { LibraryProvider } from '../src/provider.js';
import { createSiteTrust, defaultSite } from '../src/site-trust.js';
import { siteTrustFixture } from './fixtures/site-trust.js';

async function dataDirectory(t) {
  const root = await realpath(tmpdir());
  const directory = await mkdtemp(path.join(root, 'zlib-site-trust-'));
  t.after(async () => {
    assert.equal(path.dirname(await realpath(directory)), root);
    await rm(directory, { recursive: true, force: true, maxRetries: 5 });
  });
  return directory;
}

test('checks exact HTTPS origins offline and replaces the registry only after signature, expiry and version checks', async t => {
  const site = 'https://catalog.example';
  const next = 'https://next-catalog.example';
  const unsigned = 'https://unknown-catalog.example';
  const fixture = siteTrustFixture(site);
  const dataDir = await dataDirectory(t);
  let served = fixture.bootstrap, calls = 0;
  const options = { ...fixture, dataDir, fetchRegistry: async (url, options) => {
    calls++;
    assert.equal(url, 'https://raw.githubusercontent.com/lyx5710317/zlibraryno-sites/main/sites.json');
    assert.equal(options.redirect, 'error');
    return new Response(served);
  } };
  const trust = await createSiteTrust(options);
  assert.equal(trust.requireVerified('HTTPS://CATALOG.EXAMPLE/'), site);
  assert.equal(trust.inspect('https://catalog.example.other.example').status, 'suspicious');
  assert.equal(trust.inspect('https://books.catalog.example').status, 'unknown');
  for (const value of ['http://catalog.example', 'https://catalog.example@other.example', 'https://catalog.example./', 'https://catalog.example/?login=1']) {
    assert.equal(trust.inspect(value).status, 'invalid');
  }
  assert.equal(trust.inspect('https://cаtalog.example').status, 'suspicious');
  assert.equal(calls, 0);
  assert.deepEqual(trust.inspect(unsigned).alternatives, [site]);
  assert.equal(trust.inspect(site).version, 1);

  served = fixture.registry({ version: 2, entries: [[site, 'revoked'], [next, 'verified']] });
  await Promise.all([trust.refresh(), trust.refresh()]);
  assert.equal(calls, 1);
  assert.equal(trust.inspect(site).status, 'revoked');
  assert.equal(trust.inspect(next).status, 'verified');
  const reopened = await createSiteTrust(options);
  assert.equal(reopened.inspect(site).status, 'revoked');
  assert.equal(reopened.inspect(next).status, 'verified');

  served = fixture.registry({ version: 3, entries: [[next, 'verified']] }).replace(next, unsigned);
  await assert.rejects(trust.refresh(), /签名无效/);
  assert.equal(trust.inspect(unsigned).status, 'unknown');
  served = fixture.registry({ version: 3, expiresAt: '2026-12-11' });
  await assert.rejects(trust.refresh(), /名单已过期/);
  served = fixture.bootstrap;
  await assert.rejects(trust.refresh(), /版本已回退/);
  assert.equal(trust.inspect(site).status, 'revoked');
  const expired = await createSiteTrust({ ...options, now: () => Date.parse('2027-03-01') });
  assert.equal(expired.inspect(next).status, 'expired');
  assert.deepEqual(expired.inspect(next).alternatives, []);
  assert.throws(() => expired.requireVerified(next), /更新名单/);
});

test('connection checks contact only signed origins, omit credentials and stop on redirects', async t => {
  const site = 'https://catalog.example';
  let calls = 0;
  const trust = await createSiteTrust({ ...siteTrustFixture(site), dataDir: await dataDirectory(t),
    fetchSite: async (url, options) => {
      calls++;
      assert.equal(url, site);
      assert.equal(options.credentials, 'omit');
      assert.equal(options.method, 'HEAD');
      assert.equal(options.redirect, 'manual');
      if (calls === 1) return Response.redirect('https://other.example/');
      if (calls === 2) return new Response(null, { status: 200 });
      if (calls === 3) return Response.redirect(site + '/home');
      throw Object.assign(new Error(), { code: 'CERT_HAS_EXPIRED' });
    } });
  await assert.rejects(trust.probe('https://other.example'), { code: 'SITE_NOT_VERIFIED' });
  assert.equal(calls, 0);
  for (const [message, ok] of [[/异常跳转/, false], [/正常/, true], [/站内跳转/, true], [/证书/, false]]) {
    const result = await trust.probe(site);
    assert.match(result.network, message);
    assert.equal(result.networkOk, ok);
  }
});

test('mirror detection keeps only the signed target root, checks it anonymously and stops after one hop', async t => {
  const from = 'https://a.example.org', target = 'https://b.example.org';
  const fixture = siteTrustFixture(from);
  const entries = [[from, 'verified'], [target, 'verified'], ['https://off.example', 'paused'], ['https://gone.example', 'revoked']];
  const calls = [];
  let location = '//B.example.org:443/login?token=secret#private', loop = false, update = false, failed = false;
  const trust = await createSiteTrust({ ...fixture, dataDir: await dataDirectory(t), bootstrap: fixture.registry({ entries }),
    fetchRegistry: async () => new Response(fixture.registry({ version: 2, entries })),
    fetchSite: async (url, options) => {
      calls.push([url, options.method, options.credentials, options.redirect]);
      if (url === from) return new Response(null, { status: 302, headers: { location } });
      if (failed) throw Object.assign(new Error('secret'), { code: 'CERT_HAS_EXPIRED' });
      if (update) await trust.refresh();
      return loop ? Response.redirect(from) : new Response(null, { status: 503 });
    } });
  const result = await trust.probe(from);
  assert.deepEqual(calls, [from, target].map(url => [url, 'HEAD', 'omit', 'manual']));
  assert.deepEqual(result.mirror, { from, target, version: 1 });
  assert.equal(result.redirectOrigin, target);
  assert.equal(result.networkOk, false);
  assert.equal(result.targetOk, false);
  assert.match(result.network, /503/);
  assert.doesNotMatch(JSON.stringify(result), /secret|private/);
  assert.equal(trust.mirror(from + '/', target), undefined);
  assert.equal(trust.mirror(from, from), undefined);
  assert.equal(trust.mirror('https://unknown.example', target), undefined);
  const withUserInfo = new URL(target);
  withUserInfo.username = 'test';
  withUserInfo.password = 'fixture';
  for (location of ['http://b.example.org', target + ':444', withUserInfo.href,
    '//@b.example.org', '///b.example.org', 'https:///b.example.org', target + '\\path', 'https://%62.example.org',
    'https://off.example', 'https://gone.example', target + '.evil.example', 'https://unknown.example/?secret']) {
    calls.length = 0;
    const denied = await trust.probe(from);
    assert.equal(calls.length, 1, location);
    assert.equal(denied.mirror, undefined);
    assert.equal(denied.networkOk, false);
    assert.doesNotMatch(JSON.stringify(denied), /secret/);
  }
  location = target;
  failed = true;
  const tls = await trust.probe(from);
  assert.equal(tls.mirror, undefined);
  assert.match(tls.network, /证书/);
  assert.doesNotMatch(JSON.stringify(tls), /secret/);
  failed = false;
  loop = true;
  calls.length = 0;
  assert.equal((await trust.probe(from)).mirror, undefined);
  assert.equal(calls.length, 2);
  loop = false;
  update = true;
  assert.equal((await trust.probe(from)).mirror, undefined);
  assert.equal(trust.mirror(from, target, 1), undefined);
});

test('switching requires current signed origins and binds the old profile to the original site across restarts', async t => {
  const dataDir = await dataDirectory(t);
  const from = 'https://a.example.org', target = 'https://b.example.org';
  const fixture = siteTrustFixture(from);
  const entries = [[from, 'verified'], [target, 'verified']];
  const start = () => startLibrary({ dataDir, defaultDirectory: path.join(dataDir, 'books'),
    siteTrustOptions: { ...fixture, bootstrap: fixture.registry({ entries }) } });
  let service = await start();
  const post = mirror => fetch(service.origin + '/api/settings', {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-local-client': '1' },
    body: JSON.stringify({ site: target, mirror }),
  });
  try {
    const offer = { from, active: from, version: 1 };
    for (const invalid of [{ version: 2 }, { version: null }, { from: target }, { active: target }, { from: 'https://unknown.example' }]) {
      assert.equal((await post({ ...offer, ...invalid })).status, 400);
    }
    assert.equal((await post(offer)).status, 200);
    await service.close();
    service = await start();
    const { settings } = await fetch(service.origin + '/api/state').then(r => r.json());
    assert.equal(settings.site, target);
    assert.equal(settings.browserProfileSite, from);
    const provider = new LibraryProvider({ dataDir, getSettings: () => settings });
    const newProfile = provider.profileDirectory('browser-profile');
    settings.site = from;
    assert.equal(provider.profileDirectory('browser-profile'), path.join(dataDir, 'browser-profile'));
    assert.notEqual(newProfile, provider.profileDirectory('browser-profile'));
    assert.equal((await post(offer)).status, 400);
  } finally { await service.close(); }
});

test('opted-in startup checks revocation before restoring the saved session', async t => {
  const dataDir = await dataDirectory(t);
  const fixture = siteTrustFixture(defaultSite);
  let calls = 0;
  const fetchRegistry = async () => {
    calls++;
    return new Response(fixture.registry({ version: 2, entries: [[defaultSite, 'revoked']] }));
  };
  const restore = t.mock.method(LibraryProvider.prototype, 'restoreSession', async () => {});
  await writeFile(path.join(dataDir, 'settings.json'), JSON.stringify({
    site: defaultSite, restoreSessionOnStart: true, autoUpdateSites: true,
  }));
  const service = await startLibrary({ dataDir, port: 0, defaultDirectory: path.join(dataDir, 'books'),
    siteTrustOptions: { ...fixture, fetchRegistry } });
  try {
    const state = await fetch(service.origin + '/api/state').then(r => r.json());
    assert.equal(state.siteTrust.status, 'revoked');
    assert.equal(calls, 1);
    assert.equal(restore.mock.callCount(), 0);
  } finally { await service.close(); }
});

test('an unverified saved URL cannot restore or open a browser and a rejected change keeps the current site', async t => {
  const dataDir = await dataDirectory(t);
  const unverified = 'https://unknown-catalog.example';
  const next = 'https://next-catalog.example';
  const fixture = siteTrustFixture(defaultSite);
  await writeFile(path.join(dataDir, 'settings.json'), JSON.stringify({ site: unverified, restoreSessionOnStart: true }));
  const restore = t.mock.method(LibraryProvider.prototype, 'restoreSession', async () => {});
  const login = t.mock.method(LibraryProvider.prototype, 'login', async () => ({ message: 'fixture login' }));
  let offline = true;
  const fetchRegistry = async () => {
    if (offline) throw new Error('offline fixture');
    return new Response(fixture.registry({ version: 2, entries: [[defaultSite, 'revoked'], [next, 'verified']] }));
  };
  const service = await startLibrary({ dataDir, defaultDirectory: path.join(dataDir, 'books'), siteTrustOptions: { ...fixture, fetchRegistry } });
  const post = (route, body = {}) => fetch(`${service.origin}/api/${route}`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-local-client': '1' }, body: JSON.stringify(body),
  });
  const state = () => fetch(`${service.origin}/api/state`).then(response => response.json());
  try {
    assert.equal(restore.mock.callCount(), 0);
    assert.equal((await state()).siteTrust.status, 'unknown');
    assert.equal((await post('login')).status, 400);
    assert.equal(login.mock.callCount(), 0);
    assert.equal((await post('search', { query: 'fixture' })).status, 400);
    assert.equal((await post('site/check', { site: defaultSite }).then(response => response.json())).status, 'verified');
    assert.equal((await post('settings', { site: defaultSite })).status, 200);
    assert.equal((await post('settings', { site: unverified })).status, 400);
    assert.equal((await state()).settings.site, defaultSite);
    assert.equal((await post('login')).status, 200);
    assert.equal(login.mock.callCount(), 1);
    assert.equal((await post('site/refresh', { site: next })).status, 503);
    assert.equal((await state()).siteTrust.status, 'verified');
    offline = false;
    const updated = await post('site/refresh', { site: next }).then(response => response.json());
    assert.equal(updated.active.status, 'revoked');
    assert.equal(updated.result.status, 'verified');
    assert.equal((await post('login')).status, 400);
    assert.equal((await post('settings', { site: next })).status, 200);
    assert.equal((await state()).settings.site, next);
  } finally { await service.close(); }
});
