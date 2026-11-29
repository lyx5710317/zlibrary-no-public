import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { constants, createWriteStream } from 'node:fs';
import { lstat, mkdir, open, readFile, readdir, rename, statfs, unlink } from 'node:fs/promises';
import http from 'node:http';
import { createServer } from 'node:net';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { setTimeout as wait } from 'node:timers/promises';
import { atomicJson, safeFilename } from './utils.js';

const loopback = '127.0.0.1';
const modelId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const maxMessageBytes = 256 * 1024;
const ggufHeaderBytes = 24;
// Minimum encoded metadata and tensor records, excluding variable-length names and dimensions.
const minGgufMetadataBytes = 13n;
const minGgufTensorInfoBytes = 24n;
const loadTimeout = 120_000;
const idleTimeout = 60_000;
const jsonSchema = {
  type: 'object',
  properties: { joins: { type: 'array', items: { type: 'integer' }, maxItems: 0 } },
  required: ['joins'],
  additionalProperties: false,
};

function validModel(record) {
  return record && typeof record.id === 'string' && modelId.test(record.id)
    && typeof record.model === 'string' && record.model.length > 0 && record.model.length <= 200
    && Number.isSafeInteger(record.bytes) && record.bytes > ggufHeaderBytes;
}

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

async function checkGguf(handle, file) {
  const info = await handle.stat();
  const header = Buffer.alloc(ggufHeaderBytes);
  const { bytesRead } = await handle.read(header, 0, header.length, 0);
  const tensors = header.readBigUInt64LE(8), metadata = header.readBigUInt64LE(16);
  const minBytes = BigInt(header.length) + tensors * minGgufTensorInfoBytes + metadata * minGgufMetadataBytes;
  if (!info.isFile() || !Number.isSafeInteger(info.size) || info.size <= header.length || bytesRead !== header.length
      || header.toString('ascii', 0, 4) !== 'GGUF' || ![2, 3].includes(header.readUInt32LE(4))
      || tensors === 0n || metadata === 0n || BigInt(info.size) <= minBytes) {
    throw new Error('请选择完整的 GGUF v2 或 v3 模型文件。');
  }
  return {
    record: { id: randomUUID(), model: safeFilename(path.basename(file, path.extname(file))), bytes: info.size },
    info,
  };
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

export function createLocalModel({ dataDir, demo, runtimePath, startProcess = spawn }) {
  const directory = path.join(dataDir, 'local-model');
  const registry = path.join(directory, 'model.json');
  const appSignal = new AbortController();
  let writes = Promise.resolve();
  let modelState;
  let worker;
  let stopped = Promise.resolve();
  let pending = 0;
  let copying;
  let closeTask;
  const modelPath = id => path.join(directory, id + '.gguf');

  async function available() {
    if (!demo && typeof runtimePath === 'string' && path.isAbsolute(runtimePath)
        && /^llama-server(?:\.exe)?$/i.test(path.basename(runtimePath))) {
      const info = await lstat(runtimePath).catch(() => null);
      return Boolean(info?.isFile() && info.size);
    }
    return false;
  }

  async function readModel() {
    if (demo) return null;
    if (modelState === undefined) {
      try {
        const folder = await lstat(directory);
        const file = await lstat(registry);
        if (!folder.isDirectory() || !file.isFile() || file.size > 4096) throw new Error();
        const state = JSON.parse(await readFile(registry, 'utf8'));
        if (state?.version !== 1 || (state.model !== null && !validModel(state.model))) throw new Error();
        if (modelState === undefined) modelState = state.model;
      } catch (error) {
        if (error.code !== 'ENOENT') throw new Error('无法读取应用内模型配置。');
        if (modelState === undefined) modelState = null;
      }
    }
    if (!modelState) return null;
    const record = modelState;
    const info = await lstat(modelPath(record.id)).catch(() => null);
    return info?.isFile() && info.size === record.bytes ? record : null;
  }

  async function snapshot() {
    const supported = await available();
    const installed = await readModel();
    return {
      available: supported, configured: Boolean(supported && installed), model: installed?.model || '', bytes: installed?.bytes || 0,
      busy: pending > 0, running: Boolean(worker?.loaded && !worker.controller.signal.aborted),
      ...(copying && { progress: { copied: copying.stream.bytesRead, total: copying.bytes } }),
    };
  }

  async function profile() {
    const record = await available() ? await readModel() : null;
    return record ? { id: record.id, model: record.model } : null;
  }

  function stopRuntime(instance = worker) {
    if (!instance) return stopped;
    if (instance === worker) worker = undefined;
    if (!instance.stop) {
      clearTimeout(instance.idle);
      instance.controller.abort();
      instance.process?.kill();
      instance.stop = instance.ready.catch(() => {}).then(() => instance.exited);
      stopped = instance.stop;
    }
    return instance.stop;
  }

  async function prune(keep) {
    const files = await readdir(directory, { withFileTypes: true });
    for (const file of files) {
      const ext = path.extname(file.name);
      const id = path.basename(file.name, ext);
      if (file.isFile() && ['.gguf', '.part'].includes(ext) && modelId.test(id) && id !== keep) {
        await unlink(path.join(directory, file.name)).catch(() => {});
      }
    }
  }

  function save(work, signal) {
    const combined = signal ? AbortSignal.any([signal, appSignal.signal]) : appSignal.signal;
    const operation = writes.then(async () => {
      combined.throwIfAborted();
      if (demo) throw new Error('演示模式无法管理本地模型。');
      pending++;
      try {
        await mkdir(directory, { recursive: true });
        if (!(await lstat(directory)).isDirectory()) throw new Error('本地模型目录不可用。');
        await work(combined);
      } finally {
        pending--;
      }
      return snapshot();
    });
    writes = operation.catch(() => {});
    return operation;
  }

  function install(file, { signal } = {}) {
    if (typeof file !== 'string' || !path.isAbsolute(file) || path.extname(file).toLowerCase() !== '.gguf') {
      throw new Error('请选择本地 GGUF 模型文件。');
    }
    return save(async combined => {
      if (!await available()) throw new Error('此版本未提供本地模型运行组件。');
      let handle;
      let temp;
      let committed;
      try {
        if (!(await lstat(file)).isFile()) throw new Error('请选择可读的本地 GGUF 模型文件。');
        handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0));
        const { record, info } = await checkGguf(handle, file);
        const filesystem = await statfs(directory, { bigint: true });
        if (filesystem.bavail * filesystem.bsize < BigInt(record.bytes)) throw new Error('磁盘空间不足，无法复制模型。');
        temp = path.join(directory, record.id + '.part');
        const stream = handle.createReadStream({ start: 0, end: record.bytes, autoClose: false });
        copying = { stream, bytes: record.bytes };
        await pipeline(stream, createWriteStream(temp, { flags: 'wx' }), { signal: combined });
        combined.throwIfAborted();
        const current = await handle.stat();
        if ((await lstat(temp)).size !== record.bytes || current.size !== record.bytes
            || info.mtimeMs !== current.mtimeMs || info.ctimeMs !== current.ctimeMs) {
          throw new Error('模型文件在复制期间发生变化。');
        }
        committed = modelPath(record.id);
        await rename(temp, committed);
        await atomicJson(registry, { version: 1, model: record });
        modelState = record;
      } catch (error) {
        if (committed) await unlink(committed).catch(() => {});
        combined.throwIfAborted();
        if (error.code) throw new Error('无法导入 GGUF 模型，请检查文件与磁盘权限。');
        throw error;
      } finally {
        copying = undefined;
        await handle?.close().catch(() => {});
        if (temp) await unlink(temp).catch(() => {});
      }
      await stopRuntime();
      await prune(modelState.id).catch(() => {});
    }, signal);
  }

  function remove() {
    return save(async () => {
      await stopRuntime();
      await atomicJson(registry, { version: 1, model: null });
      modelState = null;
      await prune().catch(() => {});
    });
  }

  function launch(record) {
    const key = randomBytes(32).toString('hex');
    const alias = 'zlibrary-' + randomBytes(16).toString('hex');
    const controller = new AbortController();
    const active = { id: record.id, key, alias, controller, requests: 0, loaded: false };
    active.ready = (async () => {
      await stopped;
      controller.signal.throwIfAborted();
      active.port = await reservePort();
      controller.signal.throwIfAborted();
      const child = startProcess(runtimePath, [
        '--model', modelPath(record.id), '--alias', alias, '--host', loopback, '--port', String(active.port),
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
          if (status?.status === 200 && Array.isArray(models) && models.some(item => item?.id === alias)) {
            active.loaded = true;
            return;
          }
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

  async function formatter(id) {
    const record = await profile();
    if (record?.id !== id || !record) throw new Error('已安装的本地模型已变更，请重新选择。');
    return {
      model: record.model,
      async complete({ messages, signal, maxTokens = 1024, schema }) {
        const requested = signal ? AbortSignal.any([signal, appSignal.signal]) : appSignal.signal;
        requested.throwIfAborted();
        if (!Array.isArray(messages) || messages.length === 0 || messages.length > 32
            || !messages.every(message => ['system', 'user', 'assistant'].includes(message?.role) && typeof message.content === 'string')
            || !Number.isInteger(maxTokens) || maxTokens < 1 || maxTokens > 4096) throw new Error('本地模型请求无效。');
        await waitFor(writes, requested);
        if ((await profile())?.id !== id) throw new Error('已安装的本地模型已变更，请重新选择。');
        requested.throwIfAborted();
        if (!worker || worker.id !== id || worker.controller.signal.aborted) worker = launch(record);
        const active = worker;
        active.requests++;
        clearTimeout(active.idle);
        const combined = AbortSignal.any([requested, active.controller.signal, AbortSignal.timeout(loadTimeout)]);
        try {
          await waitFor(active.ready, combined);
          const body = JSON.stringify({
            model: active.alias, messages: messages.map(({ role, content }) => ({ role, content })),
            max_tokens: maxTokens, stream: false, temperature: 0, reasoning_effort: 'none',
            chat_template_kwargs: { enable_thinking: false },
            ...(schema && { response_format: { type: 'json_schema', json_schema: { name: 'result', strict: true, schema } } }),
          });
          if (Buffer.byteLength(body) > maxMessageBytes) throw new Error('提交给本机模型的文本过长。');
          const response = await requestJson(active.port, '/v1/chat/completions', { key: active.key, body, signal: combined });
          const answer = response.data?.choices?.[0]?.message?.content;
          if (response.status !== 200 || typeof answer !== 'string' || !answer.trim()) throw new Error();
          return answer;
        } catch {
          if (requested.aborted) throw requested.reason;
          throw new Error('本地模型未能生成结果，请检查模型或重试。');
        } finally {
          active.requests--;
          if (active === worker && active.requests === 0) {
            if (combined.aborted) void stopRuntime(active);
            else {
              active.idle = setTimeout(() => { void stopRuntime(active); }, idleTimeout);
              active.idle.unref();
            }
          }
        }
      },
    };
  }

  async function test({ signal } = {}) {
    const requested = signal ? AbortSignal.any([signal, appSignal.signal]) : appSignal.signal;
    await waitFor(writes, requested);
    const record = await profile();
    if (!record) throw new Error('请先导入应用内 GGUF 模型。');
    const local = await formatter(record.id);
    const response = await local.complete({
      messages: [{ role: 'user', content: '请返回 {"joins":[]}。' }], signal: requested, maxTokens: 64, schema: jsonSchema,
    });
    try {
      const value = JSON.parse(response);
      if (Array.isArray(value?.joins) && value.joins.length === 0) return { ok: true };
    } catch {
      // A model without structured generation support cannot format PDF pages.
    }
    throw new Error('模型运行成功，但未返回所需的分段格式。');
  }

  function close() {
    appSignal.abort();
    closeTask ??= Promise.all([stopRuntime(), writes]);
    return closeTask;
  }

  return { snapshot, install, remove, test, profile, formatter, close };
}
