import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { setTimeout } from 'node:timers/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { LibraryProvider } from '../src/provider.js';
import { startLibrary } from '../src/server.js';
import { defaultSite } from '../src/site-trust.js';
import { siteTrustFixture } from './fixtures/site-trust.js';

test('overlapping login buttons share one open and can retry after a browser failure', async t => {
  const provider = new LibraryProvider({ demo: true });
  const opening = Promise.withResolvers();
  const stub = t.mock.method(provider, 'openLogin', () => opening.promise);
  const one = provider.login();
  assert.equal(provider.login(), one);
  assert.equal(stub.mock.callCount(), 1);
  opening.reject(new Error('browser failed'));
  await assert.rejects(one, /browser failed/);
  stub.mock.restore();
  assert.ok((await provider.login()).message);
});

async function fixture(t) {
  const root = await mkdtemp(path.join(tmpdir(), 'zlib-library-service-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  return {
    demo: true, dataDir: path.join(root, 'data'), defaultDirectory: path.join(root, 'books'),
  };
}

function postResponse(service, route, value = {}) {
  return fetch(service.origin + '/api/' + route, {
    method: 'POST', headers: { 'x-local-client': '1', 'content-type': 'application/json' },
    body: JSON.stringify(value), signal: AbortSignal.timeout(5000),
  });
}

async function post(service, route, value = {}) {
  const response = await postResponse(service, route, value);
  assert.equal(response.status, 200);
  return response.json();
}

async function sessionStatus(service) {
  const response = await fetch(service.origin + '/api/browser/session', { signal: AbortSignal.timeout(5000) });
  assert.equal(response.status, 200);
  assert.match(response.headers.get('cache-control'), /no-store/);
  return response.json();
}

test('search details read the current site without changing the download queue', async t => {
  const service = await startLibrary(await fixture(t));
  try {
    const { books } = await post(service, 'search', { query: 'Pride' });
    const book = books.find(item => item.title === 'Pride and Prejudice');
    assert.deepEqual(await post(service, 'search/book-details', { url: book.url }), { details: { authors: ['Jane Austen'] } });
    const invalid = await postResponse(service, 'search/book-details', { url: 'https://foreign.example/book/1/demo' });
    assert.equal(invalid.status, 400);
    assert.match((await invalid.json()).error, /只能处理当前站点/);
    const { queue } = await (await fetch(service.origin + '/api/state', { signal: AbortSignal.timeout(5000) })).json();
    assert.deepEqual(queue.jobs, []);
  } finally { await service.close(); }
});

test('a search refusal can only reveal its own notice, without a login, new search or page details', async t => {
  const site = 'https://library.example';
  let reveals = 0;
  const page = {
    url: () => site + '/s/private', isClosed: () => false,
    locator: () => ({ evaluate: async () => ({ url: page.url(), title: 'Access Denied', text: 'DW-TEST-A123-B123-C123' }) }),
    bringToFront: async () => { reveals++; },
  };
  const search = t.mock.method(LibraryProvider.prototype, 'search', async function () {
    this.context = { pages: () => [page], close: async () => {} };
    this.headless = true;
    const error = Object.assign(new Error(), { code: 'SITE_ACCESS_DENIED', needsUser: true });
    this.holdSearchNotice(page, error);
    throw error;
  });
  const login = t.mock.method(LibraryProvider.prototype, 'login', async () => assert.fail('Unexpected login'));
  const service = await startLibrary({ ...await fixture(t), demo: false, siteTrustOptions: siteTrustFixture(site) });
  try {
    const response = await postResponse(service, 'search', { query: 'private' });
    assert.equal(response.status, 400);
    const data = await response.json();
    assert.equal(data.code, 'SITE_ACCESS_DENIED');
    assert.ok(data.noticeId);
    assert.doesNotMatch(JSON.stringify(data), /private|library\.example|DW-TEST/);
    assert.equal((await fetch(service.origin + '/api/browser/search-notice', { method: 'POST' })).status, 403);
    assert.deepEqual(await post(service, 'browser/search-notice', { noticeId: 'stale' }), { shown: false });
    assert.deepEqual(await post(service, 'browser/search-notice', { noticeId: data.noticeId }), { shown: true });
    assert.equal(reveals, 1);
    assert.equal(login.mock.callCount(), 0);
    assert.equal(search.mock.callCount(), 1);
  } finally { await service.close(); }
});

test('account status checks only an open dedicated session and returns no page details', async t => {
  const site = defaultSite;
  let provider;
  let navigated = false;
  let launchedBrowser = false;
  let readCount = 0;
  let closed = false;
  let snapshot = { url: site, title: 'Books', text: 'Example account details', loginForm: false, signOut: false };
  const page = {
    isClosed: () => false,
    url: () => site,
    goto: async () => { navigated = true; },
    locator: () => ({
      async evaluate() {
        readCount++;
        if (closed) {
          provider.context = null;
          throw new Error('Browser closed during check');
        }
        return snapshot;
      },
    }),
  };
  t.mock.method(LibraryProvider.prototype, 'browser', async () => { launchedBrowser = true; });
  t.mock.method(LibraryProvider.prototype, 'login', async function () {
    provider = this;
    this.context = { pages: () => [page], async close() {} };
    return {};
  });
  const service = await startLibrary({ ...await fixture(t), demo: false, siteTrustOptions: siteTrustFixture(site) });
  try {
    assert.deepEqual(await sessionStatus(service), { status: 'not-open' });
    await post(service, 'settings', { site });
    await post(service, 'login');
    assert.deepEqual(await sessionStatus(service), { status: 'unconfirmed' });
    snapshot = { ...snapshot, signOut: true };
    assert.deepEqual(await sessionStatus(service), { status: 'logged-in' });
    snapshot = { ...snapshot, url: site + '/login', signOut: false };
    assert.deepEqual(await sessionStatus(service), { status: 'login-required' });
    snapshot = { ...snapshot, url: site, text: 'Checking your browser' };
    assert.deepEqual(await sessionStatus(service), { status: 'verification' });
    provider.active++;
    assert.deepEqual(await sessionStatus(service), { status: 'busy' });
    assert.equal(readCount, 4);
    provider.active--;
    closed = true;
    assert.deepEqual(await sessionStatus(service), { status: 'not-open' });
    assert.equal(launchedBrowser, false);
    assert.equal(navigated, false);
  } finally {
    await service.close();
  }
});

test('site changes exclude overlapping searches and quota-setting writes', async t => {
  const options = await fixture(t);
  const providerClosing = Promise.withResolvers();
  const allowSettingsCommit = Promise.withResolvers();
  const closeProvider = LibraryProvider.prototype.close;
  t.mock.method(LibraryProvider.prototype, 'close', async function (...args) {
    providerClosing.resolve();
    await allowSettingsCommit.promise;
    return closeProvider.apply(this, args);
  });
  const service = await startLibrary(options);
  const pending = postResponse(service, 'settings', { site: 'https://example.test' });
  try {
    await Promise.race([providerClosing.promise, pending.then(response => {
      throw new Error('Settings finished before reaching the provider: ' + response.status);
    })]);
    for (const [route, input] of [
      ['search', { query: 'Pride' }],
      ['search/book-details', { url: 'https://example.test/book/1/demo' }],
      ['quota-recovery', { quotaAutoResume: true }],
    ]) {
      const response = await postResponse(service, route, input);
      assert.equal(response.status, 409);
      assert.match((await response.json()).error, /正在保存站点设置/);
    }
  } finally {
    allowSettingsCommit.resolve();
    try {
      assert.equal((await pending).status, 200);
      const response = await post(service, 'search', { query: 'Pride' });
      assert.ok(response.books.every(book => new URL(book.url).origin === 'https://example.test'));
    } finally {
      await service.close();
    }
  }
});

async function openQueueEvents(service, search = '') {
  const response = await fetch(service.origin + '/api/events' + search, { signal: AbortSignal.timeout(8000) });
  assert.equal(response.status, 200);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  return async function next() {
    while (!buffer.includes('\n\n')) {
      const chunk = await reader.read();
      assert.equal(chunk.done, false, 'service stopped before the expected queue event');
      buffer += decoder.decode(chunk.value, { stream: true });
    }
    const boundary = buffer.indexOf('\n\n');
    const [event, payload] = buffer.slice(0, boundary).split('\n');
    buffer = buffer.slice(boundary + 2);
    return { type: event.slice(7), data: JSON.parse(payload.slice(6)) };
  };
}

test('embedded demo service sends progress to opt-in clients and a full queue on reconnect', async t => {
  const options = await fixture(t);
  const downloadStarted = Promise.withResolvers();
  t.mock.method(LibraryProvider.prototype, 'download', (_book, _directory, signal, onProgress) => {
    downloadStarted.resolve(onProgress);
    return new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('Interrupted test download')), { once: true }));
  });
  const service = await startLibrary(options);
  try {
    assert.deepEqual(await sessionStatus(service), { status: 'demo' });
    const events = await openQueueEvents(service, '?progress=delta');
    const legacyEvents = await openQueueEvents(service);
    assert.deepEqual((await events()).data.jobs, []);
    assert.deepEqual((await legacyEvents()).data.jobs, []);
    const result = await post(service, 'search', { query: 'Pride' });
    await post(service, 'queue/add', { books: result.books });
    // Slow journal writes can span the SSE coalescing window. Both streams
    // may publish a queued snapshot before the running snapshot.
    async function nextRunning(next) {
      let snapshot = await next();
      assert.equal(snapshot.type, 'queue');
      if (snapshot.data.jobs[0].status === 'queued') {
        const id = snapshot.data.jobs[0].id;
        snapshot = await next();
        assert.equal(snapshot.type, 'queue');
        assert.equal(snapshot.data.jobs[0].id, id);
      }
      assert.equal(snapshot.data.jobs[0].status, 'running');
      return snapshot;
    }
    const running = await nextRunning(events);
    assert.equal((await nextRunning(legacyEvents)).data.jobs[0].id, running.data.jobs[0].id);
    assert.equal(service.isWorking(), true);
    const reportProgress = await downloadStarted.promise;
    reportProgress({ message: 'fixture transfer', receivedBytes: 100, totalBytes: 200, percent: 50 });
    const progress = await events();
    assert.equal(progress.type, 'queue-progress');
    assert.deepEqual(progress.data, [{
      id: running.data.jobs[0].id, message: 'fixture transfer',
      progress: { receivedBytes: 100, totalBytes: 200, percent: 50 },
    }]);
    const legacy = await legacyEvents();
    assert.equal(legacy.type, 'queue');
    assert.equal(legacy.data.jobs[0].progress.percent, 50);
    const reconnected = await openQueueEvents(service, '?progress=delta');
    assert.equal((await reconnected()).data.jobs[0].progress.percent, 50);
    const close = service.close('test');
    assert.equal(service.close('duplicate'), close);
    await close;
  } finally {
    await service.close();
  }

  const reopened = await startLibrary(options);
  try {
    const response = await fetch(reopened.origin + '/api/state');
    const { queue } = await response.json();
    assert.equal(queue.paused, true);
    assert.equal(queue.jobs[0].status, 'queued');
  } finally {
    await reopened.close();
  }
});

test('renderer shutdown completes without exiting the embedded host', async t => {
  const options = await fixture(t);
  const { promise, resolve, reject } = Promise.withResolvers();
  const service = await startLibrary({ ...options, onShutdown: error => error ? reject(error) : resolve() });
  try {
    const result = await post(service, 'shutdown');
    assert.match(result.message, /任务记录会保留/);
    await promise;
    await assert.rejects(fetch(service.origin + '/api/health'));
  } finally {
    await service.close();
  }
});

test('a finished booklist survives restart and exact local versions are counted as reused', async t => {
  const options = await fixture(t);
  const alias = path.join(path.dirname(options.defaultDirectory), 'books-alias');
  await mkdir(options.defaultDirectory);
  await symlink(options.defaultDirectory, alias, process.platform === 'win32' ? 'junction' : 'dir');
  options.defaultDirectory = alias;
  let service = await startLibrary(options);
  const state = async () => (await fetch(service.origin + '/api/state')).json();
  const withRecord = async id => {
    for (let index = 0; index < 80; index++) {
      const record = (await state()).queue.completions.records.find(item => item.batchId === id);
      if (record) return record;
      await setTimeout(30);
    }
    throw new Error('没有收到书单完成记录');
  };
  const submitBooklist = async name => {
    const site = (await state()).settings.site;
    const { id } = await post(service, 'booklist/import', { url: `${site}/booklist/1/demo/${name}.html` });
    for (let index = 0; index < 50; index++) {
      const booklist = (await state()).websiteBooklist;
      if (booklist.id === id && !booklist.running) {
        const book = booklist.books[0];
        return { id, book, submission: await post(service, 'booklist/download', { booklistId: id, ids: [book.id] }) };
      }
      await setTimeout(25);
    }
    throw new Error('没有读到演示书单');
  };
  try {
    const first = await submitBooklist('source');
    assert.equal(first.submission.added, 1);
    const original = await withRecord(first.id);
    assert.equal(original.completed, 1);
    assert.equal(original.unread, true);
    const second = await submitBooklist('reuse');
    assert.equal(second.submission.reused, 1);
    assert.equal((await withRecord(second.id)).existing, 1);
    assert.equal((await state()).queue.jobs.length, 1);
    const response = await post(service, 'library/known', { books: [first.book] });
    assert.deepEqual(response.books, [{ url: first.book.url, format: first.book.format }]);
    await post(service, 'booklist/completion/read', { id: original.id });
    await service.close();
    service = await startLibrary(options);

    assert.equal((await withRecord(first.id)).unread, false);
    assert.equal((await state()).queue.completions.records.length, 2);
    const list = async () => (await fetch(service.origin + '/api/library')).json();
    const [entry] = (await list()).items;
    assert.equal(entry.title, first.book.title);
    const oldFile = (await service.resolveLibraryFile(entry.id)).file;
    const moved = path.join(options.defaultDirectory, 'moved.demo.txt');
    await rename(oldFile, moved);
    assert.equal((await list()).items[0].availability, 'missing');
    assert.equal(await service.relinkLibraryFile(entry.id, moved), true);
    assert.equal((await list()).items[0].availability, 'available');
    assert.match(await (await fetch(service.origin + '/api/library/files/' + entry.id)).text(), /演示下载占位文件/);
  } finally {
    await service.close();
  }
});

test('first launch with an unavailable Downloads folder still permits selecting a working folder', async t => {
  const options = await fixture(t);
  await writeFile(options.defaultDirectory, 'unrelated');
  const service = await startLibrary(options);
  try {
    const checks = (await post(service, 'diagnostics')).checks;
    assert.equal(checks.find(entry => entry.id === 'directory').status, 'issue');
    const alternate = options.defaultDirectory + '-other';
    assert.equal((await post(service, 'settings', { downloadDirectory: alternate })).settings.downloadDirectory, alternate);
    assert.equal(service.directory, alternate);
  } finally { await service.close(); }
});
