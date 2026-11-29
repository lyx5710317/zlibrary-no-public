import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { lstat } from 'node:fs/promises';
import http from 'node:http';
import { createServer } from 'node:net';
import path from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';

const loopback = '127.0.0.1';
const managedModelId = /^[a-f0-9]{64}$/u;
const maxMessageBytes = 256 * 1024;
const maxScorePrompts = 16;
const maxScorePromptBytes = 8 * 1024;
const maxScorePromptTokens = 4096;
const ggufHeaderBytes = 24;
const loadTimeout = 120_000;
const idleTimeout = 60_000;

function requestJson(port, route, { key, body, signal }) {
  return new Promise((resolve, reject) => {
    const request = http.request({
      hostname: loopback, port, path: route, family: 4, agent: false, signal,
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        authorization: `Bearer ${key}`,
        accept: 'application/json',
        ...(body !== undefined && { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) }),
      },
    }, response => {
      const chunks = [];
      let received = 0;
      response.on('data', chunk => {
        received += chunk.length;
        if (received > maxMessageBytes) response.destroy(new Error('本地模型响应过长。'));
        else chunks.push(chunk);
      });
      response.once('error', reject);
      response.once('end', () => {
        try {
          const status = response.statusCode;
          if (status !== 200) resolve({ status });
          else resolve({ status, data: JSON.parse(Buffer.concat(chunks).toString('utf8')) });
        } catch {
          reject(new Error('本地模型返回的内容无法读取。'));
        }
      });
    });
    request.once('error', reject);
    request.end(body);
  });
}

function reservePort() {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, loopback, () => {
      const { port } = server.address();
      server.close(error => error ? reject(error) : resolve(port));
    });
  });
}

function matchingLocalEnv() {
  return Object.fromEntries(Object.entries(process.env)
    .filter(([key]) => !/^(?:LLAMA_|GGML_|(?:HTTP|HTTPS|ALL|NO)_PROXY$)/i.test(key)));
}

function waitFor(operation, signal) {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    void operation.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

function scoreInputsValid(prompts, labels) {
  return Array.isArray(prompts) && prompts.length > 0 && prompts.length <= maxScorePrompts
    && Array.from(prompts).every(prompt => typeof prompt === 'string' && prompt.length > 0 && Buffer.byteLength(prompt) <= maxScorePromptBytes)
    && Array.isArray(labels) && labels.length >= 2 && labels.length <= maxScorePrompts && new Set(labels).size === labels.length
    && Array.from(labels).every(label => typeof label === 'string' && /^[A-Z0-9]$/u.test(label));
}

async function tokenize(active, content, signal) {
  const body = JSON.stringify({ content, add_special: false, parse_special: false });
  const { status, data } = await requestJson(active.port, '/tokenize', { key: active.key, body, signal });
  const tokens = data?.tokens;
  if (status !== 200 || !Array.isArray(tokens) || !tokens.length || tokens.length > maxScorePromptTokens
      || !Array.from(tokens).every(token => Number.isSafeInteger(token) && token >= 0)) throw new Error();
  return tokens;
}

async function scoreRuntimeTokens(active, prompts, labels, signal) {
  const labelIds = [];
  active.labelTokens ??= new Map();
  for (const label of labels) {
    if (!active.labelTokens.has(label)) {
      const tokens = await tokenize(active, label, signal);
      if (tokens.length !== 1) throw new Error();
      active.labelTokens.set(label, tokens[0]);
    }
    labelIds.push(active.labelTokens.get(label));
  }
  if (new Set(labelIds).size !== labels.length) throw new Error();
  const inputs = await Promise.all(prompts.map(prompt => tokenize(active, prompt, signal)));
  const body = JSON.stringify({
    prompt: inputs, n_predict: 1, n_probs: labels.length, stream: false, cache_prompt: false,
    // An equal bias puts the requested labels in the top K without changing their logit differences.
    // Reject the response if the runtime omits any label.
    logit_bias: labelIds.map(id => [id, 100]), top_k: labels.length, temperature: 1,
    samplers: ['top_k', 'temperature'], post_sampling_probs: true,
    response_fields: ['index', 'truncated', 'completion_probabilities'],
  });
  if (Buffer.byteLength(body) > maxMessageBytes) throw new Error();
  const { status, data } = await requestJson(active.port, '/completion', { key: active.key, body, signal });
  const results = Array.isArray(data) ? data : [data];
  if (status !== 200 || results.length !== inputs.length) throw new Error();
  const matrix = Array(inputs.length).fill(null);
  for (const result of results) {
    const index = result?.index;
    const scores = result?.completion_probabilities;
    const top = scores?.[0]?.top_probs;
    if (!Number.isInteger(index) || index < 0 || index >= inputs.length || matrix[index]
        || result.truncated !== false || !Array.isArray(scores) || scores.length !== 1
        || !Array.isArray(top) || top.length !== labelIds.length) throw new Error();
    const probabilities = new Map(top.map(item => [item?.id, item?.prob]));
    matrix[index] = labelIds.map(id => {
      const probability = probabilities.get(id);
      if (!Number.isFinite(probability) || probability <= 0 || probability > 1) throw new Error();
      return Math.log(probability);
    });
  }
  return matrix;
}

export function createManagedModelRuntime({ demo, runtimePath, profile, startProcess = spawn }) {
  const appSignal = new AbortController();
  let worker;
  let stopped = Promise.resolve();
  let closeTask;
  let scoring = Promise.resolve();
  let scoringSession = new AbortController();

  async function available() {
    if (!demo && typeof runtimePath === 'string' && path.isAbsolute(runtimePath)
        && /^llama-server(?:\.exe)?$/i.test(path.basename(runtimePath))) {
      const info = await lstat(runtimePath).catch(() => null);
      return Boolean(info?.isFile() && info.size);
    }
    return false;
  }

  function stopRuntime(instance = worker) {
    if (!instance) return stopped;
    if (instance === worker) worker = undefined;
    if (!instance.stop) {
      clearTimeout(instance.idle);
      instance.controller.abort();
      instance.process?.kill('SIGKILL');
      instance.stop = instance.ready.catch(() => {}).then(() => instance.exited);
      stopped = instance.stop;
    }
    return instance.stop;
  }

  function launch(id, file) {
    const key = randomBytes(32).toString('hex');
    const alias = 'zlibrary-' + randomBytes(16).toString('hex');
    const controller = new AbortController();
    const active = { id, file, key, controller };
    active.ready = (async () => {
      await stopped;
      controller.signal.throwIfAborted();
      active.port = await reservePort();
      controller.signal.throwIfAborted();
      const child = startProcess(runtimePath, [
        '--model', file, '--alias', alias, '--host', loopback, '--port', String(active.port),
        '--offline', '--no-webui', '--ctx-size', '8192', '--parallel', '1',
      ], {
        cwd: path.dirname(runtimePath), windowsHide: true, stdio: 'ignore',
        env: { ...matchingLocalEnv(), LLAMA_API_KEY: key },
      });
      active.process = child;
      active.exited = new Promise(resolve => {
        child.once('error', () => { controller.abort(); resolve(); });
        child.once('close', () => { controller.abort(); resolve(); });
      });
      const startup = AbortSignal.any([controller.signal, AbortSignal.timeout(loadTimeout)]);
      try {
        while (!startup.aborted) {
          const status = await requestJson(active.port, '/v1/models', { key, signal: startup }).catch(() => null);
          const models = status?.data?.data;
          if (status?.status === 200 && Array.isArray(models) && models.some(item => item?.id === alias)) return;
          await wait(250, undefined, { signal: startup });
        }
      } catch {
        // This runtime can exit before opening its port or reject an incompatible model.
      }
      throw new Error('无法加载本地模型，请检查 GGUF 兼容性、运行库与可用内存。');
    })();
    void active.ready.catch(() => { void stopRuntime(active); });
    return active;
  }

  async function scoreWithRuntime(id, file, requested, prompts, labels) {
    requested.throwIfAborted();
    if (worker && (worker.id !== id || worker.file !== file || worker.controller.signal.aborted)) void stopRuntime();
    if (!worker) worker = launch(id, file);
    const active = worker;
    clearTimeout(active.idle);
    const combined = AbortSignal.any([requested, active.controller.signal, AbortSignal.timeout(loadTimeout)]);
    try {
      await waitFor(active.ready, combined);
      return await scoreRuntimeTokens(active, prompts, labels, combined);
    } catch {
      if (requested.aborted) throw requested.reason;
      throw new Error('模型未能完成注释评分，请重试。');
    } finally {
      if (active === worker) {
        if (combined.aborted) void stopRuntime(active);
        else {
          active.idle = setTimeout(() => { void stopRuntime(active); }, idleTimeout);
          active.idle.unref();
        }
      }
    }
  }

  async function scoreTokens(id, prompts, labels, signal) {
    if (typeof id !== 'string' || !managedModelId.test(id) || !scoreInputsValid(prompts, labels)) throw new Error('注释评分请求无效。');
    const requested = AbortSignal.any([appSignal.signal, scoringSession.signal, AbortSignal.timeout(loadTimeout), ...(signal ? [signal] : [])]);
    requested.throwIfAborted();
    const input = prompts.slice(), candidates = labels.slice();
    const operation = scoring.then(async () => {
      requested.throwIfAborted();
      if (!await available()) throw new Error('此版本未提供本地模型运行组件。');
      const record = await waitFor(Promise.resolve().then(profile), requested);
      if (record?.id !== id || typeof record.file !== 'string' || !path.isAbsolute(record.file)
          || path.extname(record.file).toLowerCase() !== '.gguf') throw new Error('注释识别模型未启用或版本已变更。');
      const info = await lstat(record.file).catch(() => null);
      if (!info?.isFile() || info.size <= ggufHeaderBytes) throw new Error('模型文件不可用。');
      return scoreWithRuntime(id, record.file, requested, input, candidates);
    });
    scoring = operation.catch(() => {});
    return waitFor(operation, requested);
  }

  function unload() {
    scoringSession.abort();
    scoringSession = new AbortController();
    return stopRuntime();
  }

  function close() {
    appSignal.abort();
    closeTask ??= Promise.all([stopRuntime(), scoring]);
    return closeTask;
  }

  return { available, scoreTokens, unload, close };
}
