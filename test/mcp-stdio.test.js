import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { Readable, Writable } from 'node:stream';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { runMcpStdio, validMcpArguments } from '../src/mcp-stdio.js';

const entry = fileURLToPath(new URL('../src/mcp-stdio.js', import.meta.url));
const deliveryReaders = ['list_download_jobs', 'get_download_job', 'list_calibreno_handoffs', 'get_calibreno_handoff'];
const tools = ['get_app_capabilities', 'search_library', 'get_library_book', 'preview_conversion', 'submit_conversion', 'get_conversion_job', 'list_conversion_jobs', 'cancel_conversion',
  'get_pdf_workspace', 'rerun_pdf_pages', 'rebuild_pdf_epub', ...deliveryReaders];
const readTools = ['get_app_capabilities', 'search_library', 'get_library_book', 'get_conversion_job', 'list_conversion_jobs', 'get_pdf_workspace', ...deliveryReaders];

test('acquisition tools accept only typed source, task and delivery references', () => {
  const id = randomUUID();
  assert.ok(validMcpArguments('search_source_books', { query: '样书', format: 'EPUB', page: 2 }));
  assert.equal(validMcpArguments('search_source_books', { query: '样书', page: 1001 }), false);
  assert.equal(validMcpArguments('search_source_books', { query: '样书', site: 'https://fixture.example' }), false);
  assert.ok(validMcpArguments('enqueue_download', { candidateId: id }));
  assert.equal(validMcpArguments('enqueue_download', { candidateId: id, url: 'https://fixture.example/book/1' }), false);
  assert.ok(validMcpArguments('get_download_job', { jobId: 'legacy-task' }));
  assert.ok(validMcpArguments('get_calibreno_handoff', { attemptId: id }));
  assert.equal(validMcpArguments('get_calibreno_handoff', { attemptId: id, handoffId: id }), false);
  assert.equal(validMcpArguments('send_to_calibreno', { libraryId: id, jobId: 'legacy-task' }), false);
  assert.equal(validMcpArguments('send_to_calibreno', { libraryId: id, directory: 'C:/example' }), false);
});

function request(id, method, params) {
  return JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n';
}

const modernVersion = '2026-07-28';

function modernRequest(id, method, params, protocolVersion = modernVersion) {
  return request(id, method, { ...params, _meta: {
    'io.modelcontextprotocol/protocolVersion': protocolVersion,
    'io.modelcontextprotocol/clientCapabilities': {},
  } });
}

async function harness(registrationPath, frames) {
  const messages = [];
  await runMcpStdio({
    registrationPath, input: Readable.from(frames),
    output: new Writable({ write(chunk, _encoding, done) {
      messages.push(JSON.parse(chunk.toString()));
      done();
    } }),
  });
  return messages;
}

test('MCP CLI discovers and forwards tools through the current desktop registration', { timeout: 12_000 }, async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'zlib-MCP 测试-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const registrationPath = path.join(dir, 'mcp.json');
  const tokens = [randomBytes(32).toString('hex'), randomBytes(32).toString('hex')];
  const libraryId = randomUUID(), jobId = randomUUID();
  const results = {
    search_library: { items: [{ title: '繁體と日本語。' }] },
    get_library_book: { book: { id: libraryId, title: '繁體と日本語。' }, lineage: { original: { id: libraryId }, derived: [] } },
  };
  const calls = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    calls.push({ method: req.method, url: req.url, authorization: req.headers.authorization, ...JSON.parse(Buffer.concat(chunks)) });
    const data = results[calls.at(-1).name] || { job: { id: jobId } };
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(data));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  const origin = 'http://127.0.0.1:' + server.address().port;
  const register = token => writeFile(registrationPath, JSON.stringify({ version: 1, origin, token }));
  await register(tokens[0]);
  const child = spawn(process.execPath, [entry, '--registration', registrationPath], { stdio: 'pipe', windowsHide: true });
  t.after(() => { if (child.exitCode === null) child.kill(); });
  const exit = once(child, 'exit');
  const replies = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk; });
  async function exchange(id, method, params) {
    child.stdin.write(request(id, method, params));
    const reply = JSON.parse((await replies.next()).value);
    assert.equal(reply.id, id);
    assert.equal(reply.jsonrpc, '2.0');
    return reply.result;
  }
  const clientInfo = { name: 'Agent 测试', version: '1' };
  const init = await exchange(1, 'initialize', { protocolVersion: '2025-11-25', clientInfo });
  assert.equal(init.protocolVersion, '2025-11-25');
  assert.equal(init.serverInfo.name, 'zlibrary-local-library');
  child.stdin.write(request(undefined, 'notifications/initialized'));
  assert.deepEqual(await exchange('ping', 'ping'), {});
  const discovered = await exchange(2, 'tools/list');
  assert.deepEqual(discovered.tools.map(tool => tool.name), tools);
  assert.equal(discovered.ttlMs, undefined);
  assert.equal(discovered.cacheScope, undefined);
  const cases = [
    ['search_library', { query: '繁體と日本語', format: 'PDF', page: 1 }],
    ['get_library_book', { libraryId, page: 1 }],
    ['preview_conversion', { libraryId, pages: '20-24', language: 'ja', layout: 'vertical-rtl' }],
    ['submit_conversion', { previewJobId: jobId }],
    ['get_conversion_job', { id: jobId, previewText: true }],
    ['cancel_conversion', { id: jobId }],
  ];
  for (const [index, [name, args]] of cases.entries()) {
    if (index === 1) await register(tokens[1]);
    const result = await exchange(index + 3, 'tools/call', { name, arguments: args });
    const data = results[name] || { job: { id: jobId } };
    assert.deepEqual(result.structuredContent, data);
    assert.deepEqual(JSON.parse(result.content[0].text), data);
    assert.deepEqual(calls[index], {
      method: 'POST', url: '/api/mcp/call',
      authorization: 'Bearer ' + tokens[index ? 1 : 0], name, arguments: args, client: { name: clientInfo.name },
    });
  }
  child.stdin.end();
  assert.deepEqual(await exit, [0, null]);
  assert.equal(stderr, '');
});

test('MCP rejects invalid frames and arguments while retaining legacy handshake compatibility', async () => {
  const replies = await harness(path.join(tmpdir(), 'nonexistent-mcp-registration.json'), [
    'not-json\n',
    'X'.repeat(70_000),
    '\r\n' + request(1, 'tools/list'),
    request(2, 'initialize', { protocolVersion: '2024-11-05' }),
    request(undefined, 'notifications/initialized'),
    request(3, 'tools/call', { name: 'search_library', arguments: { authToken: 'never forwarded' } }),
    request(4, 'tools/call', { name: 'submit_conversion', arguments: { libraryId: randomUUID(), format: 'EPUB', aiMode: 'api' } }),
    request(5, 'tools/call', { name: 'search_library' }),
    request(6, 'resources/list'),
  ]);
  assert.deepEqual(replies.slice(0, 3).map(reply => reply.error.code), [-32700, -32700, -32002]);
  assert.equal(replies[3].result.protocolVersion, '2024-11-05');
  assert.match(replies[4].result.content[0].text, /参数无效/);
  assert.match(replies[5].result.content[0].text, /参数无效/);
  assert.match(replies.find(reply => reply.id === 5).result.content[0].text, /无法连接 ZlibraryNo/);
  assert.equal(replies.find(reply => reply.id === 6).error.code, -32601);
  const [fallback] = await harness('', [request(1, 'initialize', { protocolVersion: '2099-12-12' })]);
  assert.equal(fallback.result.protocolVersion, '2025-11-25');
});

test('MCP supports direct modern requests and discovery with per-request validation', async () => {
  const [malformed, unsupported, list, missing, discover, ping, init, unknown, badArgs, pinned] = await harness('', [
    request(1, 'server/discover', { _meta: { 'io.modelcontextprotocol/protocolVersion': modernVersion } }),
    modernRequest(2, 'server/discover', {}, '2099-12-12'),
    modernRequest(3, 'tools/list'),
    request(4, 'tools/list'),
    modernRequest(5, 'server/discover'),
    modernRequest(6, 'ping'),
    modernRequest(7, 'initialize'),
    modernRequest(8, 'tools/call', { name: 'unknown' }),
    modernRequest(9, 'tools/call', { name: 'search_library', arguments: { authToken: 'never forwarded' } }),
    modernRequest(10, 'server/discover', {}, '2099-12-12'),
  ]);
  assert.equal(malformed.error.code, -32602);
  assert.deepEqual(unsupported.error, {
    code: -32022, message: 'Unsupported protocol version',
    data: { requested: '2099-12-12', supported: [modernVersion, '2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'] },
  });
  assert.deepEqual(pinned.error.data.supported, [modernVersion]);
  assert.deepEqual(list.result.tools.map(tool => tool.name), readTools);
  assert.equal(missing.error.code, -32602);
  assert.deepEqual(discover.result.supportedVersions, [modernVersion]);
  assert.deepEqual(discover.result.capabilities, { tools: {} });
  assert.equal(discover.result.serverInfo, undefined);
  assert.equal(ping.error.code, -32601);
  assert.equal(init.error.code, -32601);
  assert.equal(unknown.error.code, -32602);
  assert.equal(badArgs.result.isError, true);
  for (const { result } of [list, discover, badArgs]) {
    assert.equal(result.resultType, 'complete');
    assert.equal(result._meta['io.modelcontextprotocol/serverInfo'].name, 'zlibrary-local-library');
  }
  assert.equal(discover.result.cacheScope, 'public');
  assert.ok(discover.result.ttlMs > 0);
  assert.equal(list.result.ttlMs, 0);
  assert.equal(list.result.cacheScope, 'private');
});

for (const mode of ['modern', 'legacy']) test(`${mode} MCP forwards tool calls and suppresses replies for cancelled requests`, { timeout: 10_000 }, async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'zlib-mcp-modern-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const registrationPath = path.join(dir, 'mcp.json');
  const token = randomBytes(32).toString('hex');
  const calls = [];
  let markStarted;
  const started = new Promise(resolve => { markStarted = resolve; });
  let markClosed;
  const closed = new Promise(resolve => { markClosed = resolve; });
  const library = { items: [{ title: '繁體と日本語。' }] };
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const call = JSON.parse(Buffer.concat(chunks));
    calls.push({ authorization: req.headers.authorization, ...call });
    if (call.arguments.query === 'cancel') {
      res.once('close', markClosed);
      markStarted();
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(library));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  await writeFile(registrationPath, JSON.stringify({ version: 1, origin: 'http://127.0.0.1:' + server.address().port, token }));

  async function* input() {
    const frame = mode === 'modern' ? modernRequest : request;
    if (mode === 'legacy') yield request(0, 'initialize', { protocolVersion: '2025-11-25' });
    yield frame(1, 'tools/call', { name: 'search_library', arguments: { query: 'cancel' } });
    await started;
    yield request(undefined, 'notifications/cancelled', { requestId: 1 });
    yield frame(2, 'tools/call', { name: 'search_library', arguments: { query: '繁體と日本語' } });
  }

  const replies = await harness(registrationPath, input());
  await closed;
  assert.deepEqual(replies.map(reply => reply.id), mode === 'modern' ? [2] : [0, 2]);
  const response = replies.at(-1).result;
  assert.equal(response.resultType, mode === 'modern' ? 'complete' : undefined);
  assert.deepEqual(response.structuredContent, library);
  assert.deepEqual(JSON.parse(response.content[0].text), library);
  assert.deepEqual(calls, ['cancel', '繁體と日本語'].map(query => ({
    authorization: 'Bearer ' + token, name: 'search_library', arguments: { query }, client: {},
  })));
});

test('MCP rejects a foreign or redirected endpoint and limits desktop results without exposing errors', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'zlib-mcp-reject-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const registrationPath = path.join(dir, 'mcp.json');
  const token = randomBytes(32).toString('hex');
  let handled = 0, mode = 'redirect';
  const server = http.createServer((_req, res) => {
    handled++;
    if (mode === 'redirect') {
      res.writeHead(302, { Location: '/not-an-mcp-endpoint' });
      res.end();
    } else if (mode === 'body') {
      res.writeHead(200);
      res.end(JSON.stringify({ padded: 'x'.repeat(270_000) }));
    } else {
      res.writeHead(400);
      res.end(token);
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const port = server.address().port;
  const query = () => harness(registrationPath, [
    request(1, 'initialize', { protocolVersion: '2025-06-18' }),
    request(2, 'tools/call', { name: 'search_library' }),
  ]);
  await writeFile(registrationPath, JSON.stringify({ version: 1, origin: 'http://localhost:' + port, token }));
  assert.equal((await query())[1].result.isError, true);
  assert.equal(handled, 0);
  await writeFile(registrationPath, JSON.stringify({ version: 1, origin: 'http://127.0.0.1:' + port, token }));
  assert.equal((await query())[1].result.isError, true);
  assert.equal(handled, 1);
  mode = 'body';
  assert.match((await query())[1].result.content[0].text, /超过大小限制/);
  mode = 'error';
  assert.ok(!JSON.stringify(await query()).includes(token));
  assert.equal(validMcpArguments('submit_conversion', { previewJobId: randomUUID(), ocr: true }), false);
  assert.equal(validMcpArguments('submit_conversion', { previewJobId: randomUUID(), format: 'MOBI' }), true);
  assert.equal(validMcpArguments('submit_conversion', { previewJobId: randomUUID(), format: 'PDF' }), false);
});
