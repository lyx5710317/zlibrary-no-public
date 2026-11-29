import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { createLocalModel } from '../src/local-model.js';

const simulatedLlama = `
import http from 'node:http';
const args = process.argv.slice(2);
const alias = args[args.indexOf('--alias') + 1];
const port = Number(args[args.indexOf('--port') + 1]);
const server = http.createServer((req, res) => {
  if (req.headers.authorization !== 'Bearer ' + process.env.LLAMA_API_KEY) {
    return res.writeHead(401).end();
  }
  res.setHeader('Content-Type', 'application/json');
  if (req.url === '/v1/models') return res.end(JSON.stringify({data:[{id:alias}]}));
  if (req.url !== '/v1/chat/completions') return res.writeHead(404).end();
  let body = '';
  req.on('data', chunk => { body += chunk; });
  req.on('end', () => {
    const parsed = JSON.parse(body);
    if (parsed.messages[0].content === 'delay') return;
    const result = { joins: [], schema: parsed.response_format?.json_schema?.schema };
    return res.end(JSON.stringify({choices:[{message:{content: JSON.stringify(result)}}]}));
  });
});
server.listen(port, '127.0.0.1');
`;

async function fixture(t) {
  const base = await mkdtemp(path.join(tmpdir(), 'zlibrary-model-test-'));
  const dataDir = path.join(base, 'data');
  const runtimePath = path.join(base, process.platform === 'win32' ? 'llama-server.exe' : 'llama-server');
  const simulation = path.join(base, 'fixture.mjs');
  await mkdir(dataDir);
  await writeFile(runtimePath, 'llama runtime marker');
  await writeFile(simulation, simulatedLlama);
  const starts = [];
  const processes = [];
  const options = {
    dataDir, runtimePath,
    startProcess(runtime, args, opts) {
      assert.equal(runtime, runtimePath);
      starts.push({ args, opts });
      const child = spawn(process.execPath, [simulation, ...args], opts);
      processes.push(child);
      return child;
    },
  };
  const services = [];
  function service(overrides = {}) {
    const instance = createLocalModel({ ...options, ...overrides });
    services.push(instance);
    return instance;
  }
  t.after(async () => {
    await Promise.all(services.map(item => item.close()));
    await rm(base, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  });
  function source(name) {
    return path.join(base, name + '.gguf');
  }
  const model = Buffer.alloc(128);
  model.write('GGUF');
  model.writeUInt32LE(3, 4);
  model.writeBigUInt64LE(1n, 8);
  model.writeBigUInt64LE(1n, 16);
  return { service, model, source, dataDir, starts, processes };
}

test('managed model imports GGUF atomically, preserves source, and reloads its manifest', async t => {
  const { service, model, source, dataDir } = await fixture(t);
  const file = source('中文模型');
  const malformed = source('invalid');
  const truncated = source('truncated');
  await writeFile(file, model);
  await writeFile(malformed, 'not a GGUF');
  await writeFile(truncated, model.subarray(0, 48));
  const app = service();
  assert.deepEqual(await app.snapshot(), {
    available: true, configured: false, model: '', bytes: 0, busy: false, running: false,
  });
  const installed = await app.install(file);
  assert.equal(installed.model, '中文模型');
  assert.equal(installed.busy, false);
  assert.equal(installed.bytes, model.length);
  const profile = await app.profile();
  await assert.rejects(app.install(malformed), /GGUF/);
  await assert.rejects(app.install(truncated), /GGUF/);
  assert.deepEqual(await app.profile(), profile);
  assert.deepEqual(await service().profile(), profile);
  const registry = await readFile(path.join(dataDir, 'local-model', 'model.json'), 'utf8');
  assert.ok(!registry.includes(file));
  const disabled = service({ runtimePath: undefined });
  assert.equal((await disabled.snapshot()).configured, false);
  assert.equal((await disabled.snapshot()).model, '中文模型');
  await disabled.remove();
  assert.deepEqual(await readFile(file), model);
  assert.deepEqual(await readdir(path.join(dataDir, 'local-model')), ['model.json']);
});

test('portable model generation uses one authenticated offline process and respects the JSON schema', async t => {
  const { service, model, source, processes, starts } = await fixture(t);
  const file = source('layout-model');
  await writeFile(file, model);
  const app = service();
  await app.install(file);
  assert.deepEqual(await app.test(), { ok: true });
  const profile = await app.profile();
  const formatter = await app.formatter(profile.id);
  const schema = { type: 'object', properties: { joins: { type: 'array' } } };
  const answer = await formatter.complete({ messages: [{ role: 'user', content: '合并原来的断行。' }], schema });
  assert.deepEqual(JSON.parse(answer).schema, schema);
  assert.equal(starts.length, 1);
  assert.ok(starts[0].args.includes('--offline'));
  assert.ok(starts[0].args.includes('127.0.0.1'));
  assert.ok(starts[0].opts.env.LLAMA_API_KEY);
  await app.remove();
  assert.equal(processes[0].exitCode !== null || processes[0].signalCode !== null, true);
  await assert.rejects(formatter.complete({ messages: [{ role: 'user', content: 'old' }] }), /已变更/);
});

test('cancellation stops managed inference and leaves the imported file available', async t => {
  const { service, model, source, processes } = await fixture(t);
  const file = source('abort-test');
  await writeFile(file, model);
  const app = service();
  const cancelled = AbortSignal.abort();
  await assert.rejects(app.install(file, { signal: cancelled }), { name: 'AbortError' });
  assert.equal(await app.profile(), null);
  await app.install(file);
  await app.test();
  const profile = await app.profile();
  const formatter = await app.formatter(profile.id);
  const signal = AbortSignal.timeout(200);
  await assert.rejects(formatter.complete({ messages: [{ role: 'user', content: 'delay' }], signal }), { name: 'TimeoutError' });
  await app.close();
  assert.equal(processes[0].exitCode !== null || processes[0].signalCode !== null, true);
  assert.deepEqual(await readFile(file), model);
});

test('reading the model profile stays responsive while the runtime is stopping', async t => {
  const { service, model, source, processes } = await fixture(t);
  const file = source('committed-model');
  await writeFile(file, model);
  const app = service();
  await app.install(file);
  await app.test();
  const profile = await app.profile();
  const formatter = await app.formatter(profile.id);
  const child = processes[0];
  const kill = child.kill.bind(child);
  const stopping = new Promise(resolve => { child.kill = resolve; });
  const removal = app.remove();
  try {
    await stopping;
    assert.deepEqual(await Promise.race([
      app.profile(),
      setTimeout(1000, undefined, { ref: false }).then(() => assert.fail('reading the profile waited for the pending write')),
    ]), profile);
    await assert.rejects(formatter.complete({
      messages: [{ role: 'user', content: 'pending' }], signal: AbortSignal.timeout(50),
    }), { name: 'TimeoutError' });
  } finally {
    kill();
    await removal;
  }
  assert.equal(await app.profile(), null);
});
