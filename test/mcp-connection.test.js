import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { startLibrary } from '../src/server.js';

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
  assert.deepEqual(await (await get('/api/mcp')).json(), { available: true, enabled: false, ready: false });
  await assert.rejects(readFile(registration), { code: 'ENOENT' });
  assert.equal((await post(bridge, search)).status, 403);
  assert.equal((await post(settings, { enabled: true })).status, 403);
  const { configuration } = await (await post(settings, { enabled: true }, local)).json();
  const descriptor = JSON.parse(await readFile(registration, 'utf8'));
  assert.equal(configuration.mcpServers.zlibrary.args.at(-1), registration);
  assert.ok(!JSON.stringify(configuration).includes(descriptor.token));
  assert.deepEqual(await (await post('/api/mcp/test', {}, local)).json(), { ok: true, toolCount: 5 });
  const auth = { authorization: 'Bearer ' + descriptor.token };
  const books = await (await post(bridge, search, auth)).json();
  assert.equal(books.items[0].id, libraryId);
  assert.ok(!JSON.stringify(books).includes(source));
  assert.equal((await post(bridge, { name: 'submit_conversion', arguments: { libraryId, format: 'EPUB', ai: true } }, auth)).status, 400);
  const { job } = await (await post(bridge, { name: 'submit_conversion', arguments: { libraryId, format: 'EPUB' } }, auth)).json();
  const request = { name: 'get_conversion_job', arguments: { id: job.id } };
  let result;
  for (let tries = 0; tries < 120; tries++) {
    result = (await (await post(bridge, request, auth)).json()).job;
    if (!['queued', 'running'].includes(result.status)) break;
    await setTimeout(20);
  }
  assert.equal(result.status, 'completed', result.error);
  assert.equal((await (await get('/api/conversions')).json()).jobs[0].resultLibraryId, result.resultLibraryId);
  await post(settings, { enabled: false }, local);
  assert.equal((await post(bridge, search, auth)).status, 403);
  await assert.rejects(readFile(registration), { code: 'ENOENT' });
});
