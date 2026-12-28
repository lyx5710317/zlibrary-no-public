import test from 'node:test';
import assert from 'node:assert/strict';
import { createBridge, desktopAction, locateDesktop } from '../scripts/pwa-bridge.mjs';
import { startPwa } from '../scripts/pwa-login.mjs';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { APP_ID, serviceProfile } from '../src/startup.js';

function fixture(act = async () => 'logged-in', search = async () => { throw new Error('Unexpected search'); }) {
  let time = 1234;
  const target = { port: 3210, pid: 10, profile: 'test' };
  const handle = createBridge({ locate: async () => ({ ...target }), act, search, now: () => time });
  const issue = async (allow = false) => (await handle(allow ? '/desk/issue-search' : '/desk/issue', true, {}))[1].code;
  const pair = code => handle('/pair', false, { 'x-pair-code': code });
  const connect = async (allow = false) => ({ authorization: 'Bearer ' + (await pair(await issue(allow)))[1].token });
  return { handle, issue, pair, connect, target, advance: ms => { time += ms; } };
}

test('pairing is single use and the phone can only check and disconnect', async () => {
  const { handle, issue, pair, advance } = fixture();
  const code = await issue();
  assert.match(code, /^\d{8}$/);
  const [, { token }] = await pair(code);
  assert.equal((await pair(code))[0], 410);
  const auth = { authorization: 'Bearer ' + token };
  for (const path of ['/desk/open', '/desk/check', '/desk/read', '/desk/issue', '/desk/issue-search', '/desk/revoke',
    '/api/state', '/api/login', '/api/search', '/api/queue/add', '/api/files/1', '/check?redirect=/api/state']) {
    assert.equal((await handle(path, false, auth))[0], 404);
  }
  assert.equal((await handle('/check', false, {}))[0], 401);
  assert.equal((await handle('/search', false, {}, { query: 'test' }))[0], 401);
  assert.equal((await handle('/search', false, auth, { query: 'test' }))[0], 403);
  assert.deepEqual(await handle('/check', false, auth), [200, { status: 'logged-in', checkedAt: 1234 }]);
  assert.equal((await handle('/check', false, auth))[0], 429);
  advance(2100);
  assert.equal((await handle('/disconnect', false, auth))[0], 200);
  assert.equal((await handle('/check', false, auth))[0], 401);
});

test('one approved, logged-in first page returns only eight bibliographic summaries', async () => {
  let state = 'verification';
  const queries = [];
  const { handle, connect } = fixture(async () => state, async (_, query) => {
    queries.push(query);
    return { source: 'website', page: 1, nextPageUrl: 'private', incomplete: true,
      books: Array(10).fill({ title: 'Test', author: 'Name', url: 'private', cover: 'private', id: 'private' }) };
  });
  const auth = await connect(true);
  const run = input => handle('/search', false, auth, input);
  for (const input of [null, {}, { query: 42 }, { query: ' ' }, { query: '..' }, { query: 'a'.repeat(101) },
    { query: 'https://example.org/' }, { query: 'ok', pageUrl: 'extra' }]) assert.equal((await run(input))[0], 400);
  assert.deepEqual(await run({ query: 'test' }), [409, { error: 'check-login', status: 'verification' }]);
  state = 'denied';
  assert.deepEqual(await run({ query: 'test' }), [409, { error: 'check-login', status: 'denied' }]);
  assert.equal(queries.length, 0);
  state = 'logged-in';
  const [code, result] = await run({ query: ' 傲慢与偏见 ' });
  assert.equal(code, 200);
  assert.equal(result.books.length, 8);
  assert.equal(result.pageCount, 10);
  assert.equal(result.incomplete, true);
  assert.ok(!JSON.stringify(result).includes('private'));
  assert.equal((await run({ query: 'again' }))[0], 403);
  assert.deepEqual(queries, ['傲慢与偏见']);
});

test('revoke interrupts a pending search, concurrent/replayed grants cannot dispatch', async () => {
  let enter, finish, request, calls = 0;
  const started = new Promise(resolve => { enter = resolve; });
  const { handle, connect } = fixture(undefined, (_, query, signal) => new Promise(resolve => {
    request = signal;
    calls++;
    finish = resolve;
    enter();
  }));
  const auth = await connect(true);
  const run = () => handle('/search', false, auth, { query: 'test' });
  const pending = run();
  await started;
  assert.equal((await run())[0], 403);
  await handle('/desk/revoke', true, {});
  assert.equal(request.aborted, true);
  finish({ source: 'website', page: 1, books: [{ title: 'private' }] });
  assert.deepEqual(await pending, [401, { error: 'disconnected' }]);
  assert.equal((await run())[0], 401);
  assert.equal(calls, 1);
});

test('demo, malformed upstream data and errors cannot be presented as live results or retried', async () => {
  for (const data of [{ source: 'demo', page: 1, books: [] }, { source: 'website', page: 2, books: [] },
    { error: 'private message' }, { source: 'website', page: 1, books: [{}] }]) {
    const { handle, connect } = fixture(undefined, async () => data);
    const auth = await connect(true);
    assert.deepEqual(await handle('/search', false, auth, { query: 'test' }), [502, { error: 'search-failed' }]);
    assert.equal((await handle('/search', false, auth, { query: 'test' }))[0], 403);
  }
});

test('expired or guessed invitations, reissue, expiry and desktop restarts invalidate access', async () => {
  const { handle, issue, pair, advance, connect, target } = fixture();
  const first = await issue();
  advance(120000);
  assert.equal((await pair(first))[0], 410);
  const next = await issue();
  for (let i = 0; i < 5; i++) assert.equal((await pair('00000000'))[0], 403);
  assert.equal((await pair(next))[0], 410);
  const previous = await connect();
  const active = await connect();
  assert.equal((await handle('/check', false, previous))[0], 401);
  advance(900000);
  assert.equal((await handle('/check', false, active))[0], 401);
  const current = await connect();
  target.pid++;
  assert.equal((await handle('/check', false, current))[0], 401);
  target.pid--;
  assert.equal((await handle('/check', false, current))[0], 401);
  assert.equal((await handle('/check', false, await connect()))[0], 200);
});

test('revocation takes effect even while the browser is checking', async () => {
  let finish, signal;
  const entered = new Promise(resolve => { signal = resolve; });
  const { handle, connect } = fixture(() => new Promise(resolve => { finish = resolve; signal(); }));
  const check = handle('/check', false, await connect());
  await entered;
  await handle('/desk/revoke', true, {});
  finish('logged-in');
  assert.equal((await check)[0], 401);
});

test('loopback only, no cross-origin API, no upstream proxy or blanket file serving', async t => {
  const app = await startPwa({ port: 0, bridge: fixture().handle });
  t.after(app.close);
  const post = headers => fetch(app.origin + '/desk/issue', { method: 'POST', headers });
  const headers = { Origin: app.origin, 'X-ZlibraryNo': 'pwa' };
  assert.equal((await post({})).status, 403);
  assert.equal((await post({ ...headers, Origin: 'https://example.org' })).status, 403);
  const offer = await post(headers);
  assert.equal(offer.status, 200);
  assert.equal(offer.headers.get('cache-control'), 'no-store');
  for (const route of ['/api/state', '/.data/live/settings.json', '/scripts/pwa-login.mjs', '/desk/open']) {
    assert.equal((await fetch(app.origin + route)).status, 404);
  }
  await assert.rejects(startPwa({ port: 0, lan: { address: '0.0.0.0' } }), /私有 IPv4/);
});

test('only the matching live process can supply an enumerated status', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'pwa-unit-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(path.join(dir, 'logs'));
  const health = { app: APP_ID, demo: true, profile: serviceProfile(dir), pid: 23 };
  let status = 'unexpected private field', endpoint;
  const server = createServer((req, res) => {
    endpoint = req.url;
    res.end(JSON.stringify(endpoint === '/api/health' ? health : { status, message: 'private' }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const port = server.address().port;
  await writeFile(path.join(dir, 'logs/runtime.jsonl'), JSON.stringify({ event: 'ready', pid: 23, port }));
  assert.equal(await locateDesktop([dir]), undefined);
  health.demo = false;
  const live = await locateDesktop([dir]);
  assert.equal(await desktopAction(live, 'check'), 'unconfirmed');
  assert.equal(endpoint, '/api/browser/session');
  status = 'login-required';
  assert.equal(await desktopAction(live, 'open'), status);
  assert.equal(endpoint, '/api/login');
  health.pid++;
  assert.equal(await locateDesktop([dir]), undefined);
});
