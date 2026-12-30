import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { LibraryProvider } from '../src/provider.js';
import { startLibrary } from '../src/server.js';
import { siteTrustFixture } from './fixtures/site-trust.js';

const site = 'https://library.example';

async function tempDirectory(t) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'zlib-login-restore-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

function authenticPage() {
  return {
    url: () => site,
    isClosed: () => false,
    locator: () => ({ evaluate: async () => ({ url: site, title: 'Books', text: '', signOut: true }) }),
  };
}

async function landingFixture(t, inspect) {
  const dataDir = await tempDirectory(t);
  const executable = path.join(dataDir, 'test-browser.exe');
  const previous = process.env.BROWSER_PATH;
  await writeFile(executable, '', { mode: 0o700 });
  await mkdir(path.join(dataDir, 'browser-profile-custom'));
  process.env.BROWSER_PATH = executable;
  t.after(() => {
    if (previous === undefined) delete process.env.BROWSER_PATH;
    else process.env.BROWSER_PATH = previous;
  });
  const provider = new LibraryProvider({ getSettings: () => ({ site, browser: 'chrome' }), dataDir });
  const pages = [];
  const context = { pages: () => pages.filter(page => !page.isClosed()) };
  t.mock.method(provider, 'browser', async () => provider.context = context);
  t.mock.method(provider, 'operationPage', async () => {
    const page = authenticPage();
    let closed = false;
    page.isClosed = () => closed;
    page.close = async () => { closed = true; };
    page.goto = t.mock.fn(async () => ({ status: () => 503, ok: () => false }));
    page.locator = () => ({ evaluate: inspect });
    pages.push(page);
    return page;
  });
  return { provider, pages };
}

test('a replaced 503 document is checked again without replaying the navigation', async t => {
  let count = 0;
  const { provider, pages } = await landingFixture(t, async () => {
    if (++count === 1) return { url: site, httpStatus: 503, title: 'Just a moment' };
    if (count === 2) throw Object.assign(new Error('body not ready'), { name: 'TimeoutError' });
    return { url: site, httpStatus: 200, signOut: true };
  });
  await provider.restoreSession();
  assert.equal(await provider.diagnoseSession(), 'logged-in');
  assert.equal(provider.sessionProbePage, pages[0]);
  assert.equal(pages[0].goto.mock.callCount(), 1);
});

test('a persistent 503 does not authenticate, and a manual recheck can reuse the browser', async t => {
  let status = 503;
  const { provider, pages } = await landingFixture(t, async () => ({ url: site, httpStatus: status, signOut: true }));
  assert.equal(await provider.restoreSession(), 'unreachable');
  assert.equal(await provider.diagnoseSession(), 'unreachable');
  assert.equal(pages[0].isClosed(), true);
  status = 200;
  await provider.restoreSession();
  assert.equal(await provider.diagnoseSession(), 'logged-in');
  assert.equal(pages.length, 2);
  assert.ok(pages.every(page => page.goto.mock.callCount() === 1));
});

test('denied startup page is read passively and one manual login requests only the trusted homepage', async t => {
  let snapshot = { url: site, text: '即将前往 library.example 无法授权此次访问。', httpStatus: 200 };
  const { provider, pages } = await landingFixture(t, async () => snapshot);
  await provider.restoreSession();
  const [page] = pages;
  page.bringToFront = t.mock.fn(async () => {});
  assert.equal(await provider.diagnoseSession(), 'denied');
  assert.match((await provider.inspectSession()).message, /拒绝/);
  assert.equal(page.goto.mock.callCount(), 1);
  const [a, b] = await Promise.all([provider.login(), provider.login()]);
  assert.equal(a.status, 'denied');
  assert.deepEqual(a, b);
  assert.deepEqual(page.goto.mock.calls.map(c => c.arguments[0]), [site, site]);
  assert.equal(pages.length, 1);
  snapshot = { url: site, httpStatus: 403, title: 'Just a moment | DiamWall' };
  assert.equal((await provider.login()).status, 'verification');
  snapshot = { url: site, loginForm: true, httpStatus: 200 };
  assert.equal((await provider.login()).status, 'login-required');
  snapshot = { url: site, signOut: true, httpStatus: 200 };
  assert.equal((await provider.login()).status, 'logged-in');
  assert.equal(page.goto.mock.callCount(), 2, 'preserve verification, login forms and authenticated pages');
});

test('reconnecting from a denied search never replays its URL or reports a stale startup tab', async t => {
  const { provider } = await landingFixture(t, async () => ({ url: site, httpStatus: 403 }));
  await provider.restoreSession();
  let url = site + '/s/private?filter=private';
  const page = {
    ...authenticPage(), url: () => url, bringToFront: async () => {},
    locator: () => ({ evaluate: async () => ({ url, httpStatus: url === site ? 200 : 403, signOut: true }) }),
    goto: t.mock.fn(async target => { url = target; return { status: () => 200 }; }),
  };
  provider.recoveryPage = page;
  assert.equal((await provider.login()).status, 'logged-in');
  assert.deepEqual(page.goto.mock.calls.map(c => c.arguments[0]), [site]);
  assert.equal(provider.recoveryPage, null);
  assert.equal(await provider.diagnoseSession(), 'logged-in');
});

test('login never navigates a blank tab reserved by a concurrent search', async t => {
  const provider = new LibraryProvider({ getSettings: () => ({ site }), headless: true });
  const pending = { url: () => 'about:blank', isClosed: () => false };
  const login = { ...authenticPage(), goto: t.mock.fn(async () => {}), bringToFront: async () => {} };
  provider.context = { pages: () => [pending], newPage: async () => login };
  provider.visible = true;
  provider.active = 1;
  assert.equal((await provider.login()).status, 'logged-in');
  assert.equal(provider.loginPage, login);
  assert.equal(login.goto.mock.callCount(), 1);
});

test('a cancelled landing check never retains a page or retries a navigation', async t => {
  const controller = new AbortController();
  const { provider, pages } = await landingFixture(t, async () => {
    controller.abort();
    return { url: site, httpStatus: 503 };
  });
  await provider.restoreSession(controller.signal);
  assert.equal(provider.sessionProbePage, null);
  assert.equal(pages[0].isClosed(), true);
  assert.equal(pages[0].goto.mock.callCount(), 1);
  assert.equal(await provider.diagnoseSession(), 'no-page');
});

test('startup session verification reuses an existing dedicated profile in the background', async t => {
  const dataDir = await tempDirectory(t);
  const executable = path.join(dataDir, 'test-browser.exe');
  await writeFile(executable, '', { mode: 0o700 });
  const previous = process.env.BROWSER_PATH;
  process.env.BROWSER_PATH = executable;
  t.after(() => {
    if (previous === undefined) delete process.env.BROWSER_PATH;
    else process.env.BROWSER_PATH = previous;
  });
  const provider = new LibraryProvider({ getSettings: () => ({ site, browser: 'chrome', browserMode: 'visible' }), dataDir });
  const page = authenticPage();
  const visits = [];
  page.goto = async url => {
    visits.push(url);
    return { ok: () => true };
  };
  const context = { pages: () => [page] };
  const launch = t.mock.method(provider, 'browser', async (_interactive, _forceBackground) => {
    provider.context = context;
    return context;
  });
  const operation = t.mock.method(provider, 'operationPage', async () => page);

  await provider.restoreSession();
  assert.equal(launch.mock.callCount(), 0);

  await mkdir(path.join(dataDir, 'browser-profile-custom'));
  await provider.restoreSession();
  assert.deepEqual(launch.mock.calls[0].arguments, [false, true]);
  assert.deepEqual(operation.mock.calls[0].arguments, [context, true]);
  assert.deepEqual(visits, [site]);
  assert.equal(await provider.diagnoseSession(), 'logged-in');
});

test('startup verification skips fresh profiles and demo, then follows saved preferences', async t => {
  const directory = await tempDirectory(t);
  const options = { dataDir: path.join(directory, 'state'), defaultDirectory: path.join(directory, 'books'), siteTrustOptions: siteTrustFixture(site) };
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const restore = t.mock.method(LibraryProvider.prototype, 'restoreSession', async function (signal) {
    started.resolve(signal);
    await release.promise;
    this.context = { pages: () => [authenticPage()], close: async () => {} };
  });
  const first = await startLibrary(options);
  try {
    const state = await fetch(first.origin + '/api/state').then(response => response.json());
    assert.equal(state.settings.restoreSessionOnStart, true);
    assert.equal(restore.mock.callCount(), 0);
    const saved = await fetch(first.origin + '/api/settings', {
      method: 'POST', headers: { 'x-local-client': '1', 'content-type': 'application/json' },
      body: JSON.stringify({ site, restoreSessionOnStart: true }),
    });
    assert.equal(saved.status, 200);
    assert.equal((await saved.json()).settings.restoreSessionOnStart, true);
    assert.equal(restore.mock.callCount(), 0);
  } finally {
    await first.close();
  }

  const demo = await startLibrary({ ...options, demo: true });
  await demo.close();
  assert.equal(restore.mock.callCount(), 0);

  const restarted = await startLibrary(options);
  try {
    assert.equal(restore.mock.callCount(), 1);
    assert.equal((await started.promise).aborted, false);
    const status = () => fetch(restarted.origin + '/api/browser/session').then(response => response.json()).then(data => data.status);
    assert.equal(await status(), 'busy');
    release.resolve();
    let verified;
    for (let attempt = 0; attempt < 20; attempt++) {
      verified = await status();
      if (verified !== 'busy') break;
      await delay(10);
    }
    assert.equal(verified, 'logged-in');
    const state = await fetch(restarted.origin + '/api/state').then(response => response.json());
    assert.equal(state.queue.jobs.length, 0);
  } finally {
    release.resolve();
    await restarted.close();
  }
});

test('disabled automatic restoration stays offline until explicit account check', async t => {
  const directory = await tempDirectory(t);
  const dataDir = path.join(directory, 'state');
  await mkdir(path.join(dataDir, 'browser-profile-chrome'), { recursive: true });
  await writeFile(path.join(dataDir, 'settings.json'), JSON.stringify({ site, restoreSessionOnStart: false }));
  const restore = t.mock.method(LibraryProvider.prototype, 'restoreSession', async function () {
    this.context = { pages: () => [authenticPage()], close: async () => {} };
  });
  const service = await startLibrary({ dataDir, defaultDirectory: path.join(directory, 'books'), siteTrustOptions: siteTrustFixture(site) });
  try {
    const url = service.origin + '/api/browser/session';
    assert.equal((await (await fetch(url)).json()).status, 'not-open');
    assert.equal((await fetch(url, { method: 'POST' })).status, 403);
    assert.equal(restore.mock.callCount(), 0);
    const response = await fetch(url, { method: 'POST', headers: { 'x-local-client': '1', 'content-type': 'application/json' }, body: '{}' });
    assert.equal(response.status, 200, response.ok ? '' : await response.text());
    assert.equal((await response.json()).status, 'logged-in');
    assert.equal(restore.mock.callCount(), 1);
  } finally {
    await service.close();
  }
});

test('opening the login window interrupts a pending background check', async t => {
  const directory = await tempDirectory(t);
  const dataDir = path.join(directory, 'state');
  await mkdir(dataDir);
  await writeFile(path.join(dataDir, 'settings.json'), JSON.stringify({ site, restoreSessionOnStart: true }));
  const order = [];
  t.mock.method(LibraryProvider.prototype, 'restoreSession', async signal => {
    order.push('check');
    await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
    order.push('stop');
  });
  t.mock.method(LibraryProvider.prototype, 'login', async () => {
    order.push('login');
    return { message: 'login window' };
  });
  const service = await startLibrary({ dataDir, defaultDirectory: path.join(directory, 'books'), siteTrustOptions: siteTrustFixture(site) });
  try {
    const response = await fetch(service.origin + '/api/login', {
      method: 'POST', headers: { 'x-local-client': '1', 'content-type': 'application/json' },
      body: '{}', signal: AbortSignal.timeout(5000),
    });
    assert.equal(response.status, 200);
    assert.deepEqual(order, ['check', 'stop', 'login']);
  } finally {
    await service.close();
  }
});
