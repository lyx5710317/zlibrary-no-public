import assert from 'node:assert/strict';
import { mkdtemp, readdir, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { atDownloadStage, downloadFailureStage } from '../src/download-errors.js';
import { checkDirectoryWritable, checkEnvironment, probeSite } from '../src/environment-diagnostics.js';
import { LibraryProvider } from '../src/provider.js';

const site = 'https://library.example.test';
const directory = path.join(tmpdir(), 'library account');
const settings = { site, browser: 'chrome' };
const dependencies = {
  findBrowser: async () => ({ name: 'Chrome' }),
  checkSite: async () => 200,
  checkWritable: async () => {},
  filesystemStat: async () => ({ bavail: 262144n, bsize: 4096n }),
};

test('checks each component independently and exports only approved diagnostics', async () => {
  const privateError = 'account@example.test, Cookie=private, https://download.example.test/?ticket=private';
  const forbidden = (...errors) => { throw Object.assign(new Error(privateError), ...errors); };
  const { checks, report } = await checkEnvironment({
    settings, directory, version: '1.0.0',
    provider: { diagnoseSession: async () => 'login-required' },
    failureStages: ['search', 'starting', 'transferring', 'saving', 'saving', privateError],
  }, {
    findBrowser: async () => forbidden(),
    checkSite: async () => forbidden({ name: 'TimeoutError' }),
    checkWritable: async () => forbidden({ code: 'EROFS' }),
    filesystemStat: async () => ({ bavail: 4n, bsize: 4096n }),
  });
  assert.deepEqual(checks.map(({ code }) => code), [
    'BROWSER_NOT_FOUND', 'SITE_TIMEOUT', 'SESSION_LOGIN_REQUIRED', 'DIRECTORY_READ_ONLY', 'DISK_SPACE_LOW',
  ]);
  assert.ok(checks.every(({ status, action }) => status === 'issue' && action));
  assert.match(report, /ZlibraryNo 1\.0\.0/);
  assert.match(report, /搜索、下载启动、文件传输、文件保存/);
  assert.doesNotMatch(JSON.stringify({ checks, report }), /private|account|ticket|library\.example\.test/i);
});

test('demo and busy modes skip external checks', async () => {
  const unexpected = () => assert.fail('should not query a website or browser session');
  const provider = { active: 1, diagnoseSession: unexpected };
  const demo = await checkEnvironment({ settings, directory, demo: true, provider }, { ...dependencies, checkSite: unexpected });
  assert.deepEqual(demo.checks.slice(1, 3).map(({ status }) => status), ['skipped', 'skipped']);
  assert.equal(demo.checks[3].code, 'DIRECTORY_WRITABLE');
  const live = await checkEnvironment({ settings, directory, provider }, { ...dependencies, checkSite: unexpected });
  assert.deepEqual(live.checks.slice(1, 3).map(({ code }) => code), ['SITE_PROBE_BUSY', 'SESSION_BUSY']);
});

test('separates a reachable site from a denied login and only reports allowlisted browser data', async () => {
  let version = '141.0.1234.56';
  const provider = {
    browserName: 'Chrome', context: { browser: () => ({ version: () => version }) },
    diagnoseSession: async () => 'denied',
  };
  const run = () => checkEnvironment({ settings, directory, provider }, dependencies);
  const { checks, report } = await run();
  assert.match(report, /Chrome 141\.0\.1234\.56/);
  assert.match(report, /HEAD HTTP 200/);
  assert.match(report, /SESSION_ACCESS_DENIED/);
  assert.match(checks[2].action, /普通浏览器/);
  version = '141.0.0.1 Cookie=secret DW-TEST-1234-5678-ABCD';
  assert.doesNotMatch(JSON.stringify(await run()), /secret|DW-TEST|library\.example/);
});

test('network failure codes distinguish connection errors without exposing raw errors', async () => {
  for (const [code, expected] of [
    ['ECONNRESET', 'SITE_CONNECTION_RESET'], ['ENOTFOUND', 'SITE_DNS_FAILED'],
    ['CERT_HAS_EXPIRED', 'SITE_TLS_FAILED'], ['ETIMEDOUT', 'SITE_TIMEOUT'],
  ]) {
    const result = await checkEnvironment({ settings, directory, provider: { diagnoseSession: async () => 'rate-limited' } }, {
      ...dependencies, checkSite: async () => { throw new Error('private', { cause: { code } }); },
    });
    assert.equal(result.checks[1].code, expected);
    assert.equal(result.checks[2].code, 'SESSION_RATE_LIMITED');
    assert.doesNotMatch(JSON.stringify(result), /private/);
  }
});

test('network check only sends a credential-free HEAD to the saved origin and does not follow redirects', async () => {
  const status = await probeSite(site, {
    fetchImpl: async (url, request) => {
      assert.equal(url, site);
      assert.equal(request.method, 'HEAD');
      assert.equal(request.redirect, 'manual');
      assert.equal(request.credentials, 'omit');
      assert.ok(request.signal instanceof AbortSignal);
      assert.equal(request.headers, undefined);
      return { status: 302 };
    },
  });
  assert.equal(status, 302);
  await assert.rejects(probeSite(`${site}/book/1`, {
    fetchImpl: () => assert.fail('unexpected request'),
  }), /HTTPS/);
});

test('directory check uses a temporary file and does not create missing folders', async t => {
  const folder = await mkdtemp(path.join(tmpdir(), 'library-diagnostic-'));
  t.after(() => rmdir(folder));
  await checkDirectoryWritable(folder);
  assert.deepEqual(await readdir(folder), []);
  await assert.rejects(checkDirectoryWritable(path.join(folder, 'missing')), { code: 'ENOENT' });
  assert.deepEqual(await readdir(folder), []);
  const result = await checkEnvironment({ settings, directory: folder, demo: true }, dependencies);
  assert.equal(result.checks[4].code, 'DISK_SPACE_AVAILABLE');
});

test('session diagnosis only reads the open page and treats unclear pages conservatively', async () => {
  const provider = new LibraryProvider({ getSettings: () => settings });
  assert.equal(await provider.diagnoseSession(), 'not-open');
  let snapshot = { title: 'Books', text: '', url: site, loginForm: false, signOut: false };
  const page = {
    isClosed: () => false,
    url: () => site,
    locator: selector => {
      assert.equal(selector, 'body');
      return { evaluate: async () => snapshot };
    },
  };
  provider.context = { pages: () => [page] };
  assert.equal(await provider.diagnoseSession(), 'unconfirmed');
  snapshot = { ...snapshot, url: `${site}/login` };
  assert.equal(await provider.diagnoseSession(), 'login-required');
  snapshot = { ...snapshot, title: 'Just a moment', url: site };
  assert.equal(await provider.diagnoseSession(), 'verification');
  snapshot = { ...snapshot, title: 'Browse books', signOut: true };
  assert.equal(await provider.diagnoseSession(), 'logged-in');
  snapshot = { ...snapshot, url: 'https://other.example.test' };
  assert.equal(await provider.diagnoseSession(), 'no-page');
  provider.active = 1;
  assert.equal(await provider.diagnoseSession(), 'busy');
});

test('dl stage attribution preserves the original error and detects filesystem failures', () => {
  const transfer = Object.assign(new Error('connection closed'), { code: 'ECONNRESET', syscall: 'read' });
  assert.equal(atDownloadStage(transfer, 'transferring'), transfer);
  assert.equal(downloadFailureStage(atDownloadStage(transfer, 'starting')), 'transferring');
  const save = Object.assign(new Error('disk full'), { code: 'ENOSPC', syscall: 'write' });
  assert.equal(downloadFailureStage(atDownloadStage(save, 'transferring')), 'saving');
  assert.equal(save.code, 'ENOSPC');
  assert.equal(downloadFailureStage({ downloadStage: 'private-value' }), undefined);
});
