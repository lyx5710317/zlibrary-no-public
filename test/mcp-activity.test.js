import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { createMcpConnection } from '../src/mcp-connection.js';
import { defaultMcpPermissions } from '../src/mcp-tool-access.js';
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
  const readToken = async () => JSON.parse(await readFile(path.join(dataDir, 'mcp-connection.json'), 'utf8')).token;
  const call = (name, args, client, token) => post('/api/mcp/call', { name, arguments: args, client }, { authorization: `Bearer ${token}` });
  const client = { name: '本机\0 Agent' };

  assert.equal((await post('/api/mcp/settings', { enabled: true }, local)).status, 200);
  let token = await readToken();
  assert.equal((await post('/api/mcp/test', {}, local)).status, 200);
  assert.equal((await snapshot()).agentActivity, undefined, 'Desktop self-test does not count as external activity');
  assert.equal((await call('get_app_capabilities', {}, client, '0'.repeat(64))).status, 403);
  assert.equal((await call('get_app_capabilities', {}, undefined, token)).status, 200);
  assert.equal((await snapshot()).agentActivity, undefined);

  const eventStream = await fetch(service.origin + '/api/events', { signal: AbortSignal.timeout(5000) });
  assert.equal(eventStream.status, 200);
  assert.equal((await call('search_library', { query: source }, client, token)).status, 200);
  let event = '';
  for await (const chunk of eventStream.body) {
    event += Buffer.from(chunk).toString('utf8');
    if (event.includes('event: mcp-activity\ndata: {}\n\n')) break;
  }
  assert.match(event, /event: mcp-activity\ndata: \{\}\n\n/);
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
  assert.equal(recent.libraryId, libraryId);
  assert.equal(recent.resultLibraryId, completed.resultLibraryId);
  assert.equal((await (await fetch(service.origin + `/api/conversions?job=${recent.taskId}`)).json()).jobs[0].id, job.id);
  assert.equal((await post('/api/mcp/settings', { enabled: false }, local)).status, 200);
  assert.equal((await snapshot()).agentActivity, undefined);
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
  for (let i = 0; i < 105; i++) assert.equal(connection.beginCall(input)('succeeded'), true);
  const { agentActivity } = connection.snapshot();
  assert.equal(agentActivity.length, 100);
  assert.equal(agentActivity[0].id, 105);
  assert.equal(agentActivity.at(-1).id, 6);
  const pending = connection.beginCall(input);
  await connection.save({ enabled: true, permissions: { ...defaultMcpPermissions, libraryRead: false } });
  assert.equal(pending('succeeded'), false);
  assert.equal(connection.snapshot().agentActivity, undefined);
  const downloadId = randomUUID(), handoffId = randomUUID();
  connection.beginCall({ ...input, name: 'get_download_job' })('succeeded', { job: { id: downloadId, status: 'completed' } });
  connection.beginCall({ ...input, name: 'get_calibreno_handoff' })('succeeded', { item: { id: handoffId, state: 'waiting' } });
  const [handoff, download] = connection.snapshot().agentActivity;
  assert.equal(download.downloadJobId, downloadId);
  assert.equal(download.taskId, undefined, 'A download should not link to the conversion queue');
  assert.equal(handoff.handoffId, handoffId);
  assert.equal(handoff.handoffState, 'waiting');
});
