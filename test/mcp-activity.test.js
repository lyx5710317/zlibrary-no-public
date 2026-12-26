import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { PassThrough } from 'node:stream';
import { runMcpStdio } from '../src/mcp-stdio.js';
import { createMcpConnection } from '../src/mcp-connection.js';
import { defaultMcpPermissions } from '../src/mcp-tool-access.js';
import { callMcpTool } from '../src/mcp-tools.js';
import { startLibrary } from '../src/server.js';

async function fixture() {
  const parent = await realpath(tmpdir());
  const dataDir = await mkdtemp(path.join(parent, 'zlib-mcp-activity-'));
  async function removeFixture() {
    const resolved = await realpath(dataDir);
    assert.equal(path.dirname(resolved), parent);
    await rm(resolved, { recursive: true, force: true, maxRetries: 5 });
  }
  return { dataDir, removeFixture };
}

const launcher = { command: process.execPath, args: [fileURLToPath(new URL('../src/mcp-stdio.js', import.meta.url))] };

test('Live stdio sessions are distinct from recent calls, reconnect after disabling, and ignore probes', async t => {
  const { dataDir, removeFixture } = await fixture();
  const service = await startLibrary({ dataDir, defaultDirectory: path.join(dataDir, 'downloads'), mcpLauncher: launcher });
  const bridges = [];
  t.after(async () => {
    for (const { input, done } of bridges) { input.end(); await done; }
    await service.close();
    await removeFixture();
  });
  const post = (endpoint, data, local = true) => fetch(service.origin + '/api/mcp/' + endpoint, {
    method: 'POST', headers: { 'content-type': 'application/json', ...(local && { 'x-local-client': '1' }) }, body: JSON.stringify(data),
  });
  const log = async () => (await post('log', {})).json();
  const activity = async () => (await fetch(service.origin + '/api/mcp/activity')).json();
  async function online(count) {
    for (let n = 0; n < 120; n++) {
      const live = (await activity()).agents.filter(agent => agent.connected);
      if (live.length === count) return live;
      await setTimeout(40);
    }
    assert.fail('Unexpected live session count');
  }
  function bridge(name) {
    const input = new PassThrough(), output = new PassThrough();
    const done = runMcpStdio({ registrationPath: path.join(dataDir, 'mcp-connection.json'), input, output });
    const send = (id, method, params) => input.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    bridges.push({ input, done });
    send(1, 'initialize', { protocolVersion: '2025-11-25', clientInfo: { name, version: '1' } });
    return { input, send, done };
  }
  assert.equal((await post('session', { sessionId: randomUUID() })).status, 403);
  assert.equal((await post('log', {}, false)).status, 403);
  assert.equal((await post('log/settings', { clear: true }, false)).status, 403);
  await post('settings', { enabled: true });
  assert.equal((await post('test', {})).status, 200);
  assert.equal((await log()).total, 0);
  const first = bridge('Codex'), second = bridge('Qoder');
  assert.deepEqual((await online(2)).map(a => a.clientName).sort(), ['Codex', 'Qoder']);
  assert.equal((await activity()).activeCalls.length, 0);
  first.send(2, 'tools/call', { name: 'search_library', arguments: { query: '不可记录的搜索内容' } });
  for (let n = 0; n < 100 && !(await activity()).agentActivity.length; n++) await setTimeout(20);
  assert.equal((await online(2)).find(agent => agent.clientName === 'Codex').sessionCalls, 1);
  first.input.end();
  await first.done;
  assert.equal((await online(1))[0].clientName, 'Qoder');
  assert.equal((await activity()).agentActivity[0].clientName, 'Codex');
  await post('settings', { enabled: false });
  await online(0);
  await post('settings', { enabled: true });
  assert.equal((await online(1))[0].clientName, 'Qoder');
  second.input.end();
  await second.done;
  await online(0);
  const history = await log();
  assert.equal(history.entries.filter(e => e.event === 'connected').length, 3);
  assert.equal(history.entries.filter(e => e.event === 'disconnected').length, 3);
  assert.equal(history.counts.succeeded, 1);
  assert.ok(!JSON.stringify(history).includes('不可记录的搜索内容'));
});

test('MCP logs persist, filter, redact exports, and keep download completion separate from acceptance', async t => {
  const { dataDir, removeFixture } = await fixture();
  let connection;
  t.after(async () => { await connection.close(); await removeFixture(); });
  const open = async () => {
    connection = createMcpConnection({ dataDir, launcher });
    await connection.start('http://127.0.0.1:8090');
  };
  await open();
  await connection.save({ enabled: true });
  const observe = (name, query) => connection.observeCall({ name, client: { name: 'Agent A' }, arguments: { query } });
  const jobId = randomUUID();
  const search = observe('search_library', '默认隐藏');
  search.start();
  assert.equal(connection.logs({ outcome: 'running' }).total, 1);
  search.finish('succeeded', { total: 5, preview: '正文' });
  observe('enqueue_download').finish('succeeded', { job: { id: jobId, title: '书名', status: 'queued' } });
  observe('submit_conversion').finish('denied', null, 'PERMISSION_DENIED');
  await connection.configureLog({ enabled: true, subjects: true });
  observe('search_library', '本地可见').finish('succeeded');
  observe('search_library', 'https://secret.test').finish('failed', null, 'untrusted message');
  const pending = observe('get_library_book');
  pending.start();
  await connection.close();
  const disk = await readFile(path.join(dataDir, 'mcp-log.json'), 'utf8');
  for (const secret of ['默认隐藏', '正文', '书名', 'secret.test', 'untrusted message']) assert.ok(!disk.includes(secret));
  assert.ok(disk.includes('本地可见'));
  await open();
  assert.equal(connection.logs({ outcome: 'interrupted' }).total, 1);
  const jobs = [{ id: jobId, status: 'completed' }];
  connection.downloads(jobs);
  connection.downloads(jobs);
  assert.equal(connection.logs({ tool: 'downloads' }).total, 1);
  assert.equal(connection.logs({ tool: 'downloads' }).entries[0].event, 'download_completed');
  assert.equal(connection.logs({ tool: 'enqueue_download' }).entries[0].taskStatus, 'queued');
  assert.equal(connection.logs({ tool: 'search_library', outcome: 'succeeded', client: 'Agent A' }).total, 2);
  assert.match(connection.logs({ outcome: 'denied' }).entries[0].reason, /授权/);
  const exported = connection.logs({}, true);
  assert.ok(!exported.includes('本地可见') && !exported.includes(jobId));
  assert.equal(exported.trim().split('\n').map(line => JSON.parse(line)).length, 7);
  await connection.configureLog({ enabled: false, subjects: false });
  observe('search_library', '暂停后').finish('succeeded');
  assert.equal(connection.logs().total, 7);
  await connection.close();
  await open();
  assert.equal(connection.logs().enabled, false);
  assert.ok(!JSON.stringify(connection.logs()).includes('本地可见'));
  await connection.configureLog({ enabled: true, subjects: false });
  const active = observe('get_app_capabilities');
  active.start();
  await connection.configureLog({ clear: true });
  assert.equal(connection.logs().total, 1);
  active.finish('succeeded');
  assert.equal(connection.logs().entries[0].outcome, 'succeeded');
  await connection.configureLog({ clear: true });
  await connection.close();
  await open();
  assert.equal(connection.logs().total, 0);
});

test('MCP subject consent is not retroactive, including calls still running when history is cleared', async t => {
  const { dataDir, removeFixture } = await fixture();
  const connection = createMcpConnection({ dataDir, launcher });
  t.after(async () => { await connection.close(); await removeFixture(); });
  await connection.start('http://127.0.0.1:8090');
  await connection.save({ enabled: true });
  const search = query => {
    const call = connection.observeCall({ name: 'search_library', client: { name: 'Codex' }, arguments: { query } });
    call.start();
    return call;
  };
  const before = search('开启之前');
  await connection.configureLog({ enabled: true, subjects: true });
  before.finish('succeeded');
  assert.equal(connection.logs().entries[0].subject, undefined);
  const interrupted = search('关闭期间');
  await connection.configureLog({ enabled: true, subjects: false });
  await connection.configureLog({ enabled: true, subjects: true });
  interrupted.finish('succeeded');
  assert.equal(connection.logs().entries[0].subject, undefined);
  const pending = search('清空之前');
  await connection.configureLog({ clear: true });
  assert.equal(connection.logs().entries[0].subject, undefined);
  pending.finish('succeeded');
  search('新搜索').finish('succeeded');
  assert.deepEqual(connection.logs().entries.map(item => item.subject), ['新搜索', undefined]);
  await connection.configureLog({ enabled: true, subjects: true });
  assert.doesNotMatch(await readFile(path.join(dataDir, 'mcp-log.json'), 'utf8'), /清空之前/);
});

test('MCP log retention caps entries at 5000 and prunes stale records across restarts', async t => {
  const { dataDir, removeFixture } = await fixture();
  const file = path.join(dataDir, 'mcp-log.json');
  await writeFile(file, JSON.stringify({ version: 1, enabled: true, entries: [
    { id: randomUUID(), event: 'connected', at: new Date(Date.now() - 31 * 86400000).toISOString() },
  ] }));
  const connection = createMcpConnection({ dataDir, launcher });
  t.after(async () => { await connection.close(); await removeFixture(); });
  await connection.start('http://127.0.0.1:8090');
  assert.equal(connection.logs().total, 0);
  await connection.save({ enabled: true });
  for (let i = 0; i < 5002; i++) {
    connection.observeCall({ name: 'get_app_capabilities', client: { name: 'Agent' } }).finish('succeeded', { total: i });
  }
  const end = connection.logs({ page: 999 });
  assert.equal(end.total, 5000);
  assert.equal(end.page, 200);
  assert.equal(end.entries.length, 25);
  assert.equal(end.entries.at(-1).total, 2);
});

test('MCP activity marks successful, failed and denied calls and exposes only sanitized local references', async t => {
  const { dataDir, removeFixture } = await fixture();
  let service;
  t.after(async () => {
    await service?.close();
    await removeFixture();
  });
  const libraryId = randomUUID();
  const source = path.join(dataDir, '离线样书.txt');
  await writeFile(source, '供本机转换验收的正文。');
  await writeFile(path.join(dataDir, 'local-library.json'), JSON.stringify({ version: 1, entries: [{
    id: libraryId, title: '离线样书', author: '', year: '', language: 'zh', format: 'TXT', file: source,
    filename: path.basename(source), jobs: [], editions: [], completedAt: '',
  }] }));
  service = await startLibrary({ dataDir, defaultDirectory: path.join(dataDir, 'downloads'), mcpLauncher: launcher });
  const post = (endpoint, data, headers) => fetch(service.origin + endpoint, {
    method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(data),
  });
  const local = { 'x-local-client': '1' };
  const snapshot = async () => (await fetch(service.origin + '/api/mcp')).json();
  const activity = async () => (await fetch(service.origin + '/api/mcp/activity')).json();
  const readToken = async () => JSON.parse(await readFile(path.join(dataDir, 'mcp-connection.json'), 'utf8')).token;
  const call = (name, args, client, token) => post('/api/mcp/call', { name, arguments: args, client }, { authorization: `Bearer ${token}` });
  const client = { name: '本机\0 Agent' };

  assert.equal((await post('/api/mcp/settings', { enabled: true }, local)).status, 200);
  let token = await readToken();
  assert.equal((await post('/api/mcp/test', {}, local)).status, 200);
  assert.equal((await snapshot()).agentActivity, undefined, 'Desktop self-test does not count as external activity');
  assert.deepEqual(await activity(), { available: true, enabled: true, ready: true, activeCalls: [], agentActivity: [], agents: [] });
  assert.equal((await call('get_app_capabilities', {}, client, '0'.repeat(64))).status, 403);
  assert.equal((await call('get_app_capabilities', {}, undefined, token)).status, 200);
  assert.equal((await snapshot()).agentActivity, undefined);

  const eventStream = await fetch(service.origin + '/api/events', { signal: AbortSignal.timeout(5000) });
  assert.equal(eventStream.status, 200);
  assert.equal((await call('search_library', { query: source }, client, token)).status, 200);
  let event = '';
  for await (const chunk of eventStream.body) {
    event += Buffer.from(chunk).toString('utf8');
    if ([...event.matchAll(/event: mcp-activity\ndata: \{\}\n\n/g)].length === 2) break;
  }
  assert.equal([...event.matchAll(/event: mcp-activity\ndata: \{\}\n\n/g)].length, 2, 'SSE announces tool start and completion');
  assert.ok(!event.includes('本机 Agent'));

  const missing = randomUUID();
  assert.equal((await call('get_conversion_job', { id: missing }, { name: `Bearer ${token}` }, token)).status, 404);
  assert.equal((await call('submit_conversion', { libraryId, format: 'EPUB' }, client, token)).status, 403);
  const first = await snapshot();
  assert.equal(first.lastAgentCall.tool, 'search_library');
  assert.deepEqual(first.agentActivity.map(({ tool, outcome, clientName }) => ({ tool, outcome, clientName })), [
    { tool: 'submit_conversion', outcome: 'denied', clientName: '本机 Agent' },
    { tool: 'get_conversion_job', outcome: 'failed', clientName: undefined },
    { tool: 'search_library', outcome: 'succeeded', clientName: '本机 Agent' },
  ]);
  assert.ok(first.agentActivity.every(row => Number.isInteger(row.durationMs) && row.durationMs >= 0));
  const serialized = JSON.stringify(first.agentActivity);
  for (const value of [source, token, missing, libraryId]) assert.ok(!serialized.includes(value));
  const summary = await activity();
  assert.deepEqual(summary.activeCalls, []);
  assert.deepEqual(summary.agents.map(({ lastAt, ...agent }) => agent), [
    { clientName: '本机 Agent', active: 0, total: 2, succeeded: 1, failed: 0, denied: 1 },
    { active: 0, total: 1, succeeded: 0, failed: 1, denied: 0 },
  ]);
  assert.equal((await post('/api/mcp/activity/clear', {})).status, 403);
  assert.equal((await post('/api/mcp/activity/clear', {}, local)).status, 200);
  assert.deepEqual(await activity(), { ...summary, agentActivity: [] });

  assert.equal((await post('/api/mcp/settings', { enabled: true, permissions: { ...defaultMcpPermissions, conversionWrite: true } }, local)).status, 200);
  token = await readToken();
  const submitted = await call('submit_conversion', { libraryId, format: 'EPUB' }, client, token);
  assert.equal(submitted.status, 200);
  const { job } = await submitted.json();
  let completed;
  for (let tries = 0; tries < 100; tries++) {
    completed = (await (await call('get_conversion_job', { id: job.id }, undefined, token)).json()).job;
    if (!['queued', 'running'].includes(completed.status)) break;
    await setTimeout(20);
  }
  assert.equal(completed.status, 'completed');
  assert.equal((await call('get_conversion_job', { id: job.id }, client, token)).status, 200);
  const { agentActivity: [recent] } = await snapshot();
  assert.equal(recent.taskId, job.id);
  assert.equal(recent.taskStatus, 'completed');
  assert.equal(recent.bookTitle, '离线样书');
  assert.equal(recent.libraryId, libraryId);
  assert.equal(recent.resultLibraryId, completed.resultLibraryId);
  assert.equal((await (await fetch(service.origin + `/api/conversions?job=${recent.taskId}`)).json()).jobs[0].id, job.id);
  assert.equal((await post('/api/mcp/settings', { enabled: false }, local)).status, 200);
  assert.equal((await snapshot()).agentActivity, undefined);
  assert.deepEqual(await activity(), { available: true, enabled: false, ready: false, activeCalls: [], agentActivity: [], agents: [] });
});

test('MCP activity is bounded and ignores completions from a prior permission session', async t => {
  const { dataDir, removeFixture } = await fixture();
  const connection = createMcpConnection({ dataDir, launcher });
  t.after(async () => {
    await connection.close();
    await removeFixture();
  });
  await connection.start('http://127.0.0.1:8090');
  await connection.save({ enabled: true });
  const input = { name: 'get_app_capabilities', client: { name: 'test-client' } };
  for (let i = 0; i < 105; i++) assert.equal(connection.observeCall(input).finish('succeeded'), true);
  const { agentActivity } = connection.snapshot();
  assert.equal(agentActivity.length, 100);
  assert.equal(agentActivity[0].id, 105);
  assert.equal(agentActivity.at(-1).id, 6);
  const pending = connection.observeCall(input);
  assert.equal(pending.start(), true);
  await connection.save({ enabled: true, permissions: { ...defaultMcpPermissions, libraryRead: false } });
  assert.equal(pending.finish('succeeded'), false);
  assert.equal(connection.snapshot().agentActivity, undefined);
  assert.deepEqual(connection.activitySnapshot().activeCalls, []);
  const downloadId = randomUUID(), handoffId = randomUUID();
  connection.observeCall({ ...input, name: 'get_download_job' }).finish('succeeded', { job: { id: downloadId, status: 'completed', title: 'Valid book' } });
  connection.observeCall({ ...input, name: 'get_calibreno_handoff' }).finish('succeeded', { item: { id: handoffId, state: 'waiting', title: 'C:\\private\\file.epub' } });
  const [handoff, download] = connection.snapshot().agentActivity;
  assert.equal(download.downloadJobId, downloadId);
  assert.equal(download.taskId, undefined, 'A download should not link to the conversion queue');
  assert.equal(download.bookTitle, 'Valid book');
  assert.equal(handoff.handoffId, handoffId);
  assert.equal(handoff.handoffState, 'waiting');
  assert.equal(handoff.bookTitle, undefined);
});

test('Only validated, permitted MCP tools enter active state and clearing completed history preserves running calls', async t => {
  const { dataDir, removeFixture } = await fixture();
  const connection = createMcpConnection({ dataDir, launcher });
  t.after(async () => {
    await connection.close();
    await removeFixture();
  });
  await connection.start('http://127.0.0.1:8090');
  await connection.save({ enabled: true });
  const first = { name: 'get_app_capabilities', client: { name: 'Codex' } };
  const invalid = { ...first, arguments: { unknown: true } };
  const denied = { ...first, name: 'submit_conversion', arguments: { libraryId: randomUUID(), format: 'EPUB' } };
  for (const [input, code] of [[invalid, 'INVALID_ARGUMENTS'], [denied, 'PERMISSION_DENIED']]) {
    await assert.rejects(callMcpTool(input, { permissions: connection.permissions, onStart: () => assert.fail('Call was not permitted') }), { code });
  }
  const observation = connection.observeCall(first);
  const gate = Promise.withResolvers();
  const started = callMcpTool(first, { permissions: connection.permissions, onStart: observation.start,
    conversions: { availability: () => gate.promise } });
  const second = connection.observeCall({ ...first, client: { name: 'Qoder' } });
  assert.equal(second.start(), true);
  assert.equal(second.start(), false);
  assert.deepEqual(connection.activitySnapshot().activeCalls.map(call => call.clientName), ['Qoder', 'Codex']);
  assert.equal(second.finish('failed'), true);
  assert.equal(second.finish('failed'), false);
  const cleared = connection.clearActivity();
  assert.deepEqual(cleared.activeCalls.map(call => call.clientName), ['Codex']);
  assert.deepEqual(cleared.agentActivity, []);
  assert.equal(cleared.agents.find(agent => agent.clientName === 'Qoder').failed, 1);
  gate.resolve({});
  observation.finish('succeeded', await started);
  const completed = connection.activitySnapshot();
  assert.equal(completed.agentActivity.length, 1);
  assert.equal(completed.agentActivity[0].id, cleared.activeCalls[0].id);
  assert.deepEqual(completed.activeCalls, []);
  assert.equal(completed.agents.find(agent => agent.clientName === 'Codex').succeeded, 1);
});
