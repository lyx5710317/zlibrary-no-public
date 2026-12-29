import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, rmdir, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable, Writable } from 'node:stream';
import { setTimeout } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { callMcpTool, mcpToolFailure } from '../src/mcp-tools.js';
import { createMcpConnection } from '../src/mcp-connection.js';
import { mcpTools, runMcpStdio } from '../src/mcp-stdio.js';
import { defaultMcpPermissions, legacyMcpPermissions } from '../src/mcp-tool-access.js';
import { startLibrary } from '../src/server.js';

const catalogEntries = catalog => catalog.groups.flatMap(group => group.tools);
const previewTool = catalog => catalogEntries(catalog).find(tool => tool.name === 'get_conversion_job');

test('MCP has explicit opt-in and routes a typed library job through an authenticated stdio bridge', async t => {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'zlib-mcp-integration-'));
  const registration = path.join(dataDir, 'mcp-connection.json');
  let service;
  t.after(async () => {
    await service?.close();
    await rm(dataDir, { recursive: true, force: true, maxRetries: 5 });
  });
  const source = path.join(dataDir, '桥接测试.txt');
  const libraryId = randomUUID();
  await writeFile(source, '离线内容。');
  await writeFile(path.join(dataDir, 'local-library.json'), JSON.stringify({ version: 1, entries: [{
    id: libraryId, title: '桥接测试', file: source, filename: path.basename(source), format: 'TXT',
    author: '', year: '', language: 'zh', jobs: [], editions: [], completedAt: '',
  }] }));
  service = await startLibrary({
    dataDir, defaultDirectory: path.join(dataDir, 'downloads'), mcpLauncher: {
      command: process.execPath, args: [fileURLToPath(new URL('../src/mcp-stdio.js', import.meta.url))],
    },
  });
  const get = endpoint => fetch(service.origin + endpoint);
  const post = (endpoint, data, headers = {}) => fetch(service.origin + endpoint, {
    method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(data),
  });
  const settings = '/api/mcp/settings';
  const bridge = '/api/mcp/call';
  const local = { 'x-local-client': '1' };
  const search = { name: 'search_library', arguments: { query: '桥接' } };
  const { toolCatalog: disabledCatalog, ...disabled } = await (await get('/api/mcp')).json();
  assert.deepEqual(disabled, {
    available: true, enabled: false, ready: false, permissions: defaultMcpPermissions,
  });
  assert.equal(disabledCatalog.availableCount, 0);
  assert.equal(disabledCatalog.totalCount, 22);
  assert.deepEqual(disabledCatalog.groups.map(group => [group.id, group.tools.length]), [
    ['library', 3], ['conversion', 11], ['download', 5], ['handoff', 3],
  ]);
  assert.ok(catalogEntries(disabledCatalog).every(tool => tool.status === 'disabled' && /\p{Script=Han}/u.test(tool.description)));
  assert.equal(previewTool(disabledCatalog).options[0].status, 'disabled');
  await assert.rejects(readFile(registration), { code: 'ENOENT' });
  assert.equal((await post(bridge, search)).status, 403);
  assert.equal((await post(settings, { enabled: true })).status, 403);
  const { configuration } = await (await post(settings, { enabled: true }, local)).json();
  const descriptor = JSON.parse(await readFile(registration, 'utf8'));
  assert.equal(configuration.mcpServers.zlibrary.args.at(-1), registration);
  assert.ok(!JSON.stringify(configuration).includes(descriptor.token));
  assert.deepEqual(await (await post('/api/mcp/test', {}, local)).json(), { ok: true, toolCount: 10 });
  let snapshot = await (await get('/api/mcp')).json();
  assert.equal(snapshot.lastBridgeTest.ok, true);
  assert.equal(snapshot.lastAgentCall, undefined);
  const auth = { authorization: 'Bearer ' + descriptor.token };
  const books = await (await post(bridge, search, auth)).json();
  assert.equal(books.items[0].id, libraryId);
  assert.ok(!JSON.stringify(books).includes(source));
  assert.equal((await (await get('/api/mcp')).json()).lastAgentCall, undefined);
  const submitted = { name: 'submit_conversion', arguments: { libraryId, format: 'EPUB' } };
  const denied = await post(bridge, submitted, auth);
  assert.equal(denied.status, 403);
  assert.deepEqual(await denied.json(), { code: 'PERMISSION_DENIED' });
  for (const [name, args] of [['search_source_books', { query: '桥接' }], ['enqueue_download', { candidateId: randomUUID() }],
    ['send_to_calibreno', { libraryId }]]) {
    const result = await post(bridge, { name, arguments: args }, auth);
    assert.equal(result.status, 403);
    assert.deepEqual(await result.json(), { code: 'PERMISSION_DENIED' });
  }
  assert.deepEqual((await (await post(bridge, { name: 'list_download_jobs' }, auth)).json()).jobs, []);
  assert.deepEqual((await (await post(bridge, { name: 'list_calibreno_handoffs' }, auth)).json()).items, []);
  const capabilities = await (await post(bridge, { name: 'get_app_capabilities' }, auth)).json();
  assert.deepEqual(capabilities.conversion.formats.TXT, ['EPUB', 'FB2']);
  assert.ok(!capabilities.conversion.formats.EPUB.includes('PDF'));
  assert.ok(!capabilities.conversion.formats.EPUB.includes('AZW3'));
  assert.equal(capabilities.conversion.formats.AZW3, undefined);
  const responses = [];
  const rpcRequests = [
    { id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', clientInfo: { name: '本机 Agent', version: '1' } } },
    { id: 2, method: 'tools/list', params: {} }, { id: 3, method: 'tools/call', params: search },
  ].map(request => JSON.stringify({ jsonrpc: '2.0', ...request }) + '\n');
  await runMcpStdio({ registrationPath: registration, input: Readable.from(rpcRequests),
    output: new Writable({ write(chunk, _encoding, done) { responses.push(JSON.parse(chunk.toString())); done(); } }) });
  const discovered = responses.find(reply => reply.id === 2).result.tools;
  assert.deepEqual(discovered.map(tool => tool.name), ['get_app_capabilities', 'search_library', 'get_library_book', 'get_conversion_job', 'list_conversion_jobs',
    'get_pdf_workspace', 'list_download_jobs', 'get_download_job', 'list_calibreno_handoffs', 'get_calibreno_handoff']);
  assert.equal(discovered.find(tool => tool.name === 'get_library_book').annotations.readOnlyHint, true);
  assert.ok(!Object.hasOwn(discovered.find(tool => tool.name === 'get_conversion_job').inputSchema.properties, 'previewText'));
  snapshot = await (await get('/api/mcp')).json();
  const catalog = snapshot.toolCatalog;
  assert.equal(catalog.availableCount, 10);
  assert.equal(catalog.totalCount, 22);
  assert.deepEqual(catalogEntries(catalog).filter(tool => tool.status === 'available').map(tool => tool.name).sort(),
    discovered.map(tool => tool.name).sort());
  assert.equal(catalogEntries(catalog).find(tool => tool.name === 'enqueue_download').status, 'permission');
  assert.deepEqual(previewTool(catalog).options, [{ name: 'previewText', label: '读取试转文字', status: 'permission' }]);
  assert.equal(snapshot.lastAgentCall.clientName, '本机 Agent');
  assert.equal(snapshot.lastAgentCall.tool, 'search_library');
  const detail = id => post(bridge, { name: 'get_library_book', arguments: { libraryId: id } }, auth);
  const { book: original, lineage: originalLineage } = await (await detail(libraryId)).json();
  assert.deepEqual(original, { id: libraryId, title: '桥接测试', format: 'TXT', availability: 'available',
    author: '', year: '', language: 'zh', converted: false });
  assert.equal(originalLineage.original.id, original.id);
  assert.equal(originalLineage.parent, null);
  assert.deepEqual(originalLineage.derived, []);
  const missingBook = await detail(randomUUID());
  assert.equal(missingBook.status, 404);
  assert.deepEqual(await missingBook.json(), { code: 'BOOK_NOT_FOUND' });
  assert.equal((await post(settings, { enabled: true, permissions: { ...defaultMcpPermissions, conversionWrite: true } }, local)).status, 200);
  assert.equal((await post(bridge, { name: 'submit_conversion', arguments: { libraryId, format: 'EPUB', ai: true } }, auth)).status, 400);
  const { job } = await (await post(bridge, submitted, auth)).json();
  const request = { name: 'get_conversion_job', arguments: { id: job.id } };
  let result;
  for (let tries = 0; tries < 120; tries++) {
    result = (await (await post(bridge, request, auth)).json()).job;
    if (!['queued', 'running'].includes(result.status)) break;
    await setTimeout(20);
  }
  assert.equal(result.status, 'completed', result.error);
  const noRenderer = await post(bridge, { name: 'submit_conversion', arguments: { libraryId: result.resultLibraryId, format: 'PDF' } }, auth);
  assert.equal(noRenderer.status, 409);
  assert.deepEqual(await noRenderer.json(), { code: 'CONVERTER_UNAVAILABLE' });
  const noWriter = await post(bridge, { name: 'submit_conversion', arguments: { libraryId: result.resultLibraryId, format: 'AZW3' } }, auth);
  assert.equal(noWriter.status, 409);
  assert.deepEqual(await noWriter.json(), { code: 'CONVERTER_UNAVAILABLE' });
  assert.equal((await (await get('/api/conversions')).json()).jobs[0].resultLibraryId, result.resultLibraryId);
  const previewDenied = await post(bridge, { name: 'get_conversion_job', arguments: { id: job.id, previewText: true } }, auth);
  assert.equal(previewDenied.status, 403);
  assert.deepEqual(await previewDenied.json(), { code: 'PERMISSION_DENIED' });
  const history = await (await post(bridge, { name: 'list_conversion_jobs', arguments: { query: '桥接', libraryId, status: 'completed' } }, auth)).json();
  assert.equal(history.total, 1);
  assert.equal(history.jobs[0].id, job.id);
  assert.deepEqual(history.jobs[0].result, { libraryId: result.resultLibraryId, title: '桥接测试', format: 'EPUB', location: '我的书库' });
  assert.ok(!JSON.stringify(history).includes(dataDir));
  const converted = await (await detail(result.resultLibraryId)).json();
  const sourceRef = { id: libraryId, title: '桥接测试', format: 'TXT', availability: 'available' };
  const resultRef = { id: result.resultLibraryId, title: '桥接测试', format: 'EPUB', availability: 'available', conversionJobId: job.id };
  assert.deepEqual(converted, {
    book: { ...resultRef, author: '', year: '', language: 'zh', converted: true },
    lineage: { original: sourceRef, parent: sourceRef, derived: [], page: 1, pages: 1, total: 0 },
  });
  assert.deepEqual((await (await detail(libraryId)).json()).lineage.derived, [resultRef]);
  await post(settings, { enabled: true, permissions: { ...defaultMcpPermissions, libraryRead: false } }, local);
  const deniedDetail = await detail(libraryId);
  assert.equal(deniedDetail.status, 403);
  assert.deepEqual(await deniedDetail.json(), { code: 'PERMISSION_DENIED' });
  await post(settings, { enabled: false }, local);
  assert.equal((await post(bridge, search, auth)).status, 403);
  await assert.rejects(readFile(registration), { code: 'ENOENT' });
});

test('previously enabled MCP settings keep their original access and new permission selections persist', async t => {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'zlib-mcp-permissions-'));
  t.after(() => rm(dataDir, { recursive: true, force: true, maxRetries: 5 }));
  const launcher = { command: process.execPath, args: [] };
  const preferenceFile = path.join(dataDir, 'mcp-preferences.json');
  await writeFile(preferenceFile, JSON.stringify({ enabled: true }));
  const first = createMcpConnection({ dataDir, launcher });
  const origin = 'http://127.0.0.1:8090';
  await first.start(origin);
  assert.deepEqual(first.snapshot().permissions, legacyMcpPermissions);
  assert.deepEqual((await first.save({ enabled: true, permissions: defaultMcpPermissions })).permissions, defaultMcpPermissions);
  await first.close();
  const restarted = createMcpConnection({ dataDir, launcher });
  await restarted.start(origin);
  assert.equal(restarted.snapshot().ready, true);
  assert.deepEqual(restarted.snapshot().permissions, defaultMcpPermissions);
  const withPreview = await restarted.save({ enabled: true, permissions: { ...defaultMcpPermissions, previewText: true } });
  assert.equal(withPreview.toolCatalog.availableCount, 10);
  assert.equal(previewTool(withPreview.toolCatalog).options[0].status, 'available');
  const withoutTasks = await restarted.save({ enabled: true, permissions: { ...withPreview.permissions, taskRead: false } });
  assert.equal(withoutTasks.toolCatalog.availableCount, 7);
  assert.equal(previewTool(withoutTasks.toolCatalog).status, 'permission');
  assert.equal(previewTool(withoutTasks.toolCatalog).options[0].status, 'permission');
  const full = Object.fromEntries(Object.keys(defaultMcpPermissions).map(key => [key, true]));
  const { toolCatalog: allTools } = await restarted.save({ enabled: true, permissions: full });
  assert.equal(allTools.availableCount, 22);
  assert.equal(allTools.totalCount, 22);
  assert.ok(catalogEntries(allTools).every(tool => tool.status === 'available'));
  assert.deepEqual(catalogEntries(allTools).map(tool => tool.name).sort(), mcpTools.map(tool => tool.name).sort());
  assert.equal(previewTool(allTools).options[0].status, 'available');
  const { toolCatalog: disabledTools } = await restarted.save({ enabled: false });
  assert.equal(disabledTools.availableCount, 0);
  assert.ok(catalogEntries(disabledTools).every(tool => tool.status === 'disabled'));
  assert.equal(previewTool(disabledTools).options[0].status, 'disabled');
  await restarted.close();
  const demo = createMcpConnection({ dataDir, launcher, demo: true });
  await demo.start(origin);
  assert.equal(demo.snapshot().available, false);
  assert.deepEqual(demo.snapshot().toolCatalog, disabledTools);
  await demo.close();
  const older = { libraryRead: true, taskRead: false, previewText: false, conversionWrite: true };
  await writeFile(preferenceFile, JSON.stringify({ enabled: true, permissions: older }));
  const migrated = createMcpConnection({ dataDir, launcher });
  await migrated.start(origin);
  assert.deepEqual(migrated.snapshot().permissions, { ...defaultMcpPermissions, ...older, downloadRead: false, handoffRead: false });
  await migrated.close();
});

test('MCP suspends authorization when updated permissions cannot be registered', async t => {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'zlib-mcp-registration-failure-'));
  const registration = path.join(dataDir, 'mcp-connection.json');
  const connection = createMcpConnection({ dataDir, launcher: { command: process.execPath, args: [] } });
  t.after(async () => {
    await connection.close();
    await rm(dataDir, { recursive: true, force: true, maxRetries: 5 });
  });
  await connection.start('http://127.0.0.1:8090');
  await connection.save({ enabled: true });
  const { token } = JSON.parse(await readFile(registration, 'utf8'));
  const bearer = 'Bearer ' + token;
  assert.equal(connection.authorized(bearer), true);
  await unlink(registration);
  await mkdir(registration);
  const permissions = { ...defaultMcpPermissions, libraryRead: false };
  await assert.rejects(connection.save({ enabled: true, permissions }), /无法保存 MCP 配置/);
  assert.equal(connection.snapshot().ready, false);
  assert.equal(connection.authorized(bearer), false);
  assert.equal(connection.snapshot().toolCatalog.availableCount, 0);
  await rmdir(registration);
  assert.equal((await connection.save({ enabled: true, permissions })).ready, true);
  assert.equal(connection.authorized(bearer), false);
  assert.deepEqual(JSON.parse(await readFile(registration, 'utf8')).permissions, permissions);
});

test('An unreadable MCP preference file does not leave a previous desktop registration discoverable', async t => {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'zlib-mcp-preferences-failure-'));
  const registration = path.join(dataDir, 'mcp-connection.json');
  const connection = createMcpConnection({ dataDir, launcher: { command: process.execPath, args: [] } });
  t.after(async () => {
    await connection.close();
    await rm(dataDir, { recursive: true, force: true, maxRetries: 5 });
  });
  await writeFile(path.join(dataDir, 'mcp-preferences.json'), '{ broken JSON');
  await writeFile(registration, '{}');
  await connection.start('http://127.0.0.1:8090');
  assert.equal(connection.snapshot().ready, false);
  assert.match(connection.snapshot().error, /无法读取或启用 MCP 配置/);
  await assert.rejects(readFile(registration), { code: 'ENOENT' });
});

test('MCP keeps PDF page maintenance jobs within the desktop workflow', async () => {
  const id = randomUUID();
  const conversions = {
    job: async () => ({ id, format: 'PDF_PAGES', status: 'running' }),
    cancel: () => assert.fail('A desktop PDF batch was passed to MCP cancellation'),
  };
  for (const name of ['get_conversion_job', 'cancel_conversion']) {
    await assert.rejects(callMcpTool({ name, arguments: { id } }, { conversions }), /找不到书库转换任务/u);
  }
});

test('MCP returns a safe actionable error for failed jobs and excludes backend diagnostics', async () => {
  const id = randomUUID();
  const conversions = { job: async () => ({ id, sourceLibraryId: randomUUID(), format: 'EPUB', status: 'failed', error: 'internal location and credentials' }) };
  const { job } = await callMcpTool({ name: 'get_conversion_job', arguments: { id } }, { conversions });
  assert.equal(job.errorCode, 'JOB_FAILED');
  assert.match(job.error, /桌面版/u);
  assert.ok(!JSON.stringify(job).includes('credentials'));
  assert.deepEqual(mcpToolFailure(new Error('转换队列已满，请稍后再试。')), { status: 409, code: 'QUEUE_FULL' });
});
