import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createManagedModelRuntime } from '../src/local-model.js';

const simulatedLlama = `
import http from 'node:http';
process.on('SIGTERM', () => {});
const args = process.argv.slice(2);
const alias = args[args.indexOf('--alias') + 1];
const port = Number(args[args.indexOf('--port') + 1]);
const server = http.createServer((req, res) => {
  if (req.headers.authorization !== 'Bearer ' + process.env.LLAMA_API_KEY) {
    return res.writeHead(401).end();
  }
  res.setHeader('Content-Type', 'application/json');
  if (req.url === '/v1/models') return res.end(JSON.stringify({data:[{id:alias}]}));
  if (!['/tokenize', '/completion'].includes(req.url)) return res.writeHead(404).end();
  let body = '';
  req.on('data', chunk => { body += chunk; });
  req.on('end', () => {
    const parsed = JSON.parse(body);
    if (req.url === '/tokenize') {
      if (parsed.add_special !== false || parsed.parse_special !== false) return res.writeHead(400).end();
      return res.end(JSON.stringify({ tokens: [...parsed.content].map(value => value.codePointAt(0)) }));
    }
    const ids = parsed.logit_bias.map(([id]) => id);
    if (parsed.n_predict !== 1 || parsed.n_probs !== ids.length || parsed.top_k !== ids.length || parsed.temperature !== 1
        || parsed.post_sampling_probs !== true || parsed.logit_bias.some(([, amount]) => amount !== 100)) return res.writeHead(400).end();
    const results = parsed.prompt.map((tokens, index) => {
      const text = String.fromCodePoint(...tokens);
      const top = ids.map((id, offset) => ({ id, prob: ((text.startsWith('odds') ? 4 : 2) + offset) / 10 })).reverse();
      if (text === 'missing') top[0].id = 9000;
      return { index, truncated: text === 'truncated', completion_probabilities: [{ top_probs: top }] };
    });
    return res.end(JSON.stringify(results.length === 1 ? results[0] : results.reverse()));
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
    runtimePath,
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
    const instance = createManagedModelRuntime({ ...options, ...overrides });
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

test('managed scoring uses one authenticated offline runtime and leaves legacy files intact', async t => {
  const { service, dataDir, model, source, starts, processes } = await fixture(t);
  const file = source('jupiter');
  const legacy = path.join(dataDir, 'local-model');
  await mkdir(legacy);
  const legacyFiles = new Map([['old.gguf', model], ['old.part', model.subarray(0, 48)],
    ['model.json', Buffer.from('{"version":1,"model":null}')]]);
  await Promise.all([writeFile(file, model), ...[...legacyFiles].map(([name, data]) => writeFile(path.join(legacy, name), data))]);
  const id = 'a'.repeat(64);
  const managed = service({ profile: async () => ({ file, id }) });
  assert.equal(await managed.available(), true);
  assert.deepEqual(await managed.scoreTokens(id, ['even values', 'odds values'], ['B', 'C']), [
    [Math.log(0.2), Math.log(0.3)], [Math.log(0.4), Math.log(0.5)],
  ]);
  assert.deepEqual(await managed.scoreTokens(id, ['one'], ['C', 'B']), [[Math.log(0.2), Math.log(0.3)]]);
  assert.equal(starts.length, 1);
  assert.equal(starts[0].args[starts[0].args.indexOf('--model') + 1], file);
  assert.ok(starts[0].args.includes('--offline'));
  assert.ok(starts[0].args.includes('127.0.0.1'));
  assert.ok(starts[0].opts.env.LLAMA_API_KEY);

  const stopped = managed.scoreTokens(id, ['unloading'], ['B', 'C']);
  const aborted = assert.rejects(stopped, { name: 'AbortError' });
  await managed.unload();
  await aborted;
  assert.ok(processes[0].exitCode !== null || processes[0].signalCode !== null);
  assert.deepEqual(await managed.scoreTokens(id, ['again'], ['B', 'C']), [[Math.log(0.2), Math.log(0.3)]]);
  assert.equal(starts.length, 2);
  await managed.close();
  assert.deepEqual((await readdir(legacy)).sort(), [...legacyFiles.keys()].sort());
  for (const [name, bytes] of legacyFiles) assert.deepEqual(await readFile(path.join(legacy, name)), bytes);
});

test('managed scoring rejects mismatched versions, incomplete scores and truncated prompts', async t => {
  const { service, model, source, starts } = await fixture(t);
  const file = source('jupiter');
  await writeFile(file, model);
  const id = 'b'.repeat(64);
  const managed = service({ profile: async () => ({ file, id }) });
  await assert.rejects(managed.scoreTokens('c'.repeat(64), ['old model'], ['B', 'C']), /版本已变更/);
  await assert.rejects(managed.scoreTokens(id, Array(17).fill('input'), ['B', 'C']), /无效/);
  await assert.rejects(managed.scoreTokens(id, ['duplicate'], ['B', 'B']), /无效/);
  assert.equal(starts.length, 0);
  await assert.rejects(managed.scoreTokens(id, ['missing'], ['B', 'C']), /评分/);
  await assert.rejects(managed.scoreTokens(id, ['truncated'], ['B', 'C']), /评分/);
  assert.equal(starts.length, 1);
});
