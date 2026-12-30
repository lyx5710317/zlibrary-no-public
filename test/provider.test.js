import test from 'node:test';
import { EventEmitter } from 'node:events';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { LibraryProvider } from '../src/provider.js';

function provider() {
  return new LibraryProvider({
    getSettings: () => ({ browserMode: 'background', site: 'https://library.example' }),
    dataDir: '.',
    demo: false,
  });
}

test('Chrome fallback transfers are serialized', async () => {
  const library = provider();
  let active = 0;
  let peak = 0;
  const order = [];
  const transfer = id => library.runBrowserTransfer(async () => {
    active++;
    peak = Math.max(peak, active);
    order.push(`start-${id}`);
    await new Promise(resolve => setTimeout(resolve, 15));
    order.push(`end-${id}`);
    active--;
    return id;
  });

  assert.deepEqual(await Promise.all([transfer(1), transfer(2), transfer(3)]), [1, 2, 3]);
  assert.equal(peak, 1);
  assert.deepEqual(order, ['start-1', 'end-1', 'start-2', 'end-2', 'start-3', 'end-3']);
});

test('a failed Chrome fallback does not block the next transfer', async () => {
  const library = provider();
  await assert.rejects(library.runBrowserTransfer(async () => { throw new Error('first failed'); }), /first failed/);
  assert.equal(await library.runBrowserTransfer(async () => 'second completed'), 'second completed');
});

test('a background tab uses its own Chromium target even when another transfer opens first', async () => {
  const library = provider();
  const anchor = { id: 'anchor', isClosed: () => false };
  const otherDownload = { id: 'other-download' };
  const wanted = { id: 'operation-page' };
  let hiddenId;
  const calls = [];
  const context = {
    pages: () => [anchor],
    async newCDPSession(page) {
      return { async send(method) {
        calls.push([page.id, method]);
        if (method === 'Target.createTarget') return { targetId: wanted.id };
        if (method === 'Target.getTargetInfo') return { targetInfo: { targetId: page.id } };
        throw new Error('Unexpected browser command');
      }, async detach() {} };
    },
    async waitForEvent(event, { predicate }) {
      assert.equal(event, 'page');
      return await predicate(otherDownload) ? otherDownload : await predicate(wanted) ? wanted : null;
    },
  };
  library.hideWindowWithSession = async (_session, id) => { hiddenId = id; };
  assert.equal(await library.operationPage(context), wanted);
  assert.equal(hiddenId, wanted.id);
  assert.deepEqual(calls, [[anchor.id, 'Target.createTarget'], [otherDownload.id, 'Target.getTargetInfo'], [wanted.id, 'Target.getTargetInfo']]);
  hiddenId = undefined;
  library.visible = true;
  assert.equal(await library.operationPage(context), wanted);
  assert.equal(hiddenId, undefined);
});

test('concurrent verification errors keep one recovery tab and do not hide an open login window', async () => {
  const library = provider();
  let closed = false;
  const first = { isClosed: () => closed };
  const second = { isClosed: () => false };
  const verification = Object.assign(new Error('网站要求验证'), { needsUser: true });
  library.visible = true;
  library.hideWindow = async () => { assert.fail('Must preserve the visible login window'); };
  assert.equal(await library.holdForUser(first, verification), true);
  assert.equal(await library.holdForUser(second, verification), false);
  assert.equal(library.recoveryPage, first);
  assert.equal(library.sessionMessage, verification.message);
  closed = true;
  assert.equal(await library.holdForUser(second, verification), true);
  assert.equal(library.recoveryPage, second);
});

test('terminal browser shutdown closes a late launch and refuses new work', async () => {
  const library = provider();
  const pending = Promise.withResolvers();
  let closed = 0;
  library.launching = pending.promise;
  const stopped = library.close({ shutdown: true });
  await assert.rejects(library.browser(), /正在关闭/u);
  pending.resolve({ async close() { closed++; } });
  await stopped;
  assert.equal(closed, 1);
  await assert.rejects(library.operationPage({}), /正在关闭/u);
  await assert.rejects(library.browser(), /正在关闭/u);
});

test('cancellation while creating the operation tab closes it before navigating', async () => {
  const library = provider();
  const directory = await mkdtemp(path.join(os.tmpdir(), 'zlib-provider-cancel-'));
  library.browser = async () => ({});
  try {
    const book = { title: 'Demo', format: 'PDF', url: 'https://library.example/book/1/demo' };
    for (const action of [
      signal => library.download(book, directory, signal, () => {}),
      signal => library.importBooklist('https://library.example/booklist/1/demo', { signal, onProgress() {} }),
      signal => library.bookDetails(book.url, { signal }),
      signal => library.search('Demo', {}, 1, { signal }),
    ]) {
      const controller = new AbortController();
      let closed = false, navigated = false;
      library.operationPage = async () => {
        controller.abort(new Error('已取消'));
        return {
          isClosed: () => closed,
          async close() { closed = true; },
          async goto() { navigated = true; throw new Error('Unexpected navigation'); },
        };
      };
      await assert.rejects(action(controller.signal), /已取消|已停止读取书单/);
      assert.equal(closed, true);
      assert.equal(navigated, false);
    }
    assert.equal(library.active, 0);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('a search page link must belong to the current site, query and filters', async () => {
  const library = provider();
  library.browser = async () => { assert.fail('Invalid search links must not open the browser'); };
  for (const pageUrl of [
    'https://other.example/s/Fixture?page=2',
    'https://user@library.example/s/Fixture?page=2',
    'https://library.example/s/Other?page=2',
    'https://library.example/s/Fixture/extra?page=2',
    'https://library.example/s/Fixture?page=2&extensions[]=pdf',
  ]) {
    await assert.rejects(library.search('Fixture', { format: 'EPUB' }, 2, { pageUrl }), /分页链接无效/);
  }
});

test('a search landing on another site is closed before inspecting the page', async () => {
  const library = provider();
  let closed = false;
  library.browser = async () => ({});
  library.operationPage = async () => Object.assign(new EventEmitter(), {
    url: () => 'https://other.example/s/Fixture?page=1',
    async goto() {},
    isClosed: () => closed,
    async close() { closed = true; },
  });
  library.checkPage = async () => { assert.fail('Do not inspect a search redirect on a different site'); };
  await assert.rejects(library.search('Fixture', {}), /搜索页面跳转到了其他站点/);
  assert.equal(closed, true);
  assert.equal(library.active, 0);
});

test('a repeated search requests a new document after denial but preserves manual verification', async () => {
  const library = provider();
  let title = 'Access Denied', visits = 0;
  const url = 'https://library.example/s/Fixture?page=1';
  const page = Object.assign(new EventEmitter(), {
    url: () => url, isClosed: () => false, title: async () => title,
    locator: () => ({ innerText: async () => '', evaluate: async () => ({ title, url, httpStatus: 403 }) }),
    goto: async target => {
      assert.equal(target, url);
      visits++;
      return { status: () => 403 };
    },
  });
  library.browser = async () => ({});
  library.operationPage = async () => page;
  await assert.rejects(library.search('Fixture', {}), { code: 'SITE_ACCESS_DENIED' });
  assert.equal(visits, 1);
  await assert.rejects(library.search('Fixture', {}), { code: 'SITE_ACCESS_DENIED' });
  assert.equal(visits, 2);
  title = 'Just a moment';
  await assert.rejects(library.search('Fixture', {}), { code: 'SITE_VERIFICATION_REQUIRED' });
  assert.equal(visits, 2);
  assert.equal(library.recoveryPage, page);
});

test('search denial leaves the signed-in page and a later verification available independently', async () => {
  const library = provider();
  const site = library.getSettings().site;
  const visits = [];
  function tab(title, status, signedIn = false) {
    let url = site, closed = false;
    return Object.assign(new EventEmitter(), {
      url: () => url, isClosed: () => closed, close: async () => { closed = true; },
      title: async () => title, bringToFront: async () => {},
      locator: () => ({ innerText: async () => '', evaluate: async () => ({ title, url, httpStatus: status, signOut: signedIn }) }),
      async goto(target) { visits.push(target); url = target; return { status: () => status }; },
    });
  }
  library.headless = true;
  const home = library.loginPage = tab('Library', 200, true);
  const blocked = tab('正在打开 library.example | DiamWall', 403);
  const challenge = tab('Just a moment', 403);
  library.context = { pages: () => [blocked, home, challenge] };
  const next = [blocked, challenge];
  library.operationPage = async () => next.shift();
  let id;
  await assert.rejects(library.search('Fixture', {}), error => {
    id = error.noticeId;
    return error.code === 'SITE_ACCESS_DENIED';
  });
  assert.equal(await library.diagnoseSession(), 'logged-in');
  assert.equal(library.sessionStatus().searchAccess, 'denied');
  assert.equal((await library.login()).status, 'logged-in');
  assert.equal(library.loginPage, home);
  assert.ok(id);
  assert.equal(await library.showSearchNotice('stale'), false);
  assert.equal(await library.showSearchNotice(id), true);
  assert.equal(visits.length, 1);
  await assert.rejects(library.search('verify', {}), { code: 'SITE_VERIFICATION_REQUIRED' });
  assert.equal(library.recoveryPage, challenge);
  assert.equal(challenge.isClosed(), false);
  assert.equal((await library.login()).status, 'verification');
  assert.equal(library.loginPage, home);
  assert.equal(visits.length, 2);
  assert.equal(blocked.isClosed(), false);
  blocked.url = () => 'https://other.example/';
  assert.equal(await library.showSearchNotice(id), false);
});

test('retrying an in-place 401 does not discard the unfinished login form', async () => {
  const library = provider();
  let visits = 0, closed = false;
  const url = 'https://library.example/s/Fixture?page=1';
  const page = Object.assign(new EventEmitter(), {
    url: () => url, isClosed: () => closed, close: async () => { closed = true; },
    title: async () => 'Welcome',
    locator: () => ({ innerText: async () => '', evaluate: async () => ({ url, httpStatus: 401, loginForm: true }) }),
    async goto() { visits++; return { status: () => 401 }; },
    async evaluate() { assert.fail('Do not parse a login form as a result page'); },
  });
  library.browser = async () => ({});
  library.operationPage = async () => page;
  for (let i = 0; i < 2; i++) await assert.rejects(library.search('Fixture', {}), { code: 'LOGIN_REQUIRED' });
  assert.equal(visits, 1);
  assert.equal(closed, false);
  assert.equal(library.recoveryPage, page);
});

test('booklist rejects a redirect to another host even when the pathname agrees', async () => {
  const library = provider();
  let closed = false;
  library.browser = async () => ({});
  library.checkPage = async () => {};
  library.operationPage = async () => ({
    url: () => 'https://other.example/booklist/1/demo',
    async goto() { return { ok: () => true }; },
    isClosed: () => closed,
    async close() { closed = true; },
  });
  await assert.rejects(library.importBooklist('https://library.example/booklist/1/demo', {
    signal: new AbortController().signal,
    onProgress() {},
  }), /书单页面发生跳转/);
  assert.equal(closed, true);
  assert.equal(library.active, 0);
});

test('search details read only the requested book and close redirected pages', async () => {
  const library = provider();
  library.browser = async () => ({});
  for (const [url, error] of [
    ['https://other.example/book/1/example', /跳转到了其他站点/],
    ['https://library.example/book/2/example', /发生跳转/],
    ['https://library.example/login', /检查网站登录/],
  ]) {
    let closed = false;
    library.operationPage = async () => ({
      url: () => url,
      async goto() { return { status: () => 200, ok: () => true }; },
      locator: () => ({ innerText: async () => 'Example' }),
      title: async () => 'Example',
      async evaluate() { assert.fail('Must not read redirected details'); },
      on() {},
      off() {},
      isClosed: () => closed,
      async close() { closed = true; },
    });
    await assert.rejects(library.bookDetails('https://library.example/book/1/example'), error);
    assert.equal(closed, true);
    assert.equal(library.active, 0);
  }
});
