import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { isIP } from 'node:net';
import path from 'node:path';
import { atomicJson } from './utils.js';

const empty = Object.freeze({ baseUrl: '', model: '' });
const completionPath = '/chat/completions';
const maxResponseBytes = 256 * 1024;
const timeoutMs = 60_000;
const localTestTimeoutMs = 120_000;
const idPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const badSettings = 'AI 配置无法读取，请检查数据目录中的 ai-settings.json。';
const pdfSources = new Set(['rules', 'api', 'model']);

function modelName(value) {
  if (typeof value !== 'string' || value.length > 200 || /[\u0000-\u001f\u007f]/u.test(value)) {
    throw new Error('请输入有效的模型名称。');
  }
  return value.trim();
}

function apiKey(value) {
  if (typeof value !== 'string' || value.length > 4096 || !/^[!-~]*$/u.test(value.trim())) {
    throw new Error('API Key 格式无效。');
  }
  return value.trim();
}

function normalizeBaseUrl(value) {
  const error = '请输入 HTTPS API 地址，或使用 127.0.0.1、[::1] 连接本机 HTTP 服务。';
  if (typeof value !== 'string' || value.length > 2048) throw new Error(error);
  const input = value.trim();
  if (!input) return '';
  const authority = /^https?:\/\/(\[[0-9a-f:.]+\]|[^/:]+)(?::\d+)?(?:\/|$)/i.exec(input);
  if (!authority || authority[1].includes('@') || /[\s\\?#]/u.test(input) || !URL.canParse(input)) throw new Error(error);
  const url = new URL(input);
  if (url.protocol === 'http:') {
    const host = authority[1];
    const isIPv4Loopback = isIP(host) === 4 && host.startsWith('127.') && host === url.hostname;
    const isIPv6Loopback = host.startsWith('[') && isIP(host.slice(1, -1)) === 6 && url.hostname === '[::1]';
    if (!isIPv4Loopback && !isIPv6Loopback) throw new Error(error);
  }
  let pathname = url.pathname.replace(/\/+$/u, '');
  if (pathname.endsWith(completionPath)) pathname = pathname.slice(0, -completionPath.length).replace(/\/+$/u, '');
  const normalized = url.origin + pathname;
  if (normalized.length > 2048) throw new Error(error);
  return normalized;
}

function present(data, available) {
  const { baseUrl, model, sealedKey } = data;
  return { available, configured: Boolean(available && baseUrl && model), baseUrl, model, hasApiKey: Boolean(sealedKey) };
}

function apiLocation(baseUrl) {
  const { hostname } = new URL(baseUrl);
  return hostname === 'localhost' || hostname === '[::1]' || (isIP(hostname) === 4 && hostname.startsWith('127.'))
    ? 'local' : 'remote';
}

function httpError(status) {
  if (status === 401 || status === 403) return new Error('AI 服务拒绝访问，请检查 API Key 和模型权限。');
  if (status === 404) return new Error('AI 接口或模型未找到，请检查 API 地址和模型名称。');
  if (status === 429) return new Error('AI 服务请求过多或额度不足，请稍后重试。');
  return new Error(`AI 服务返回错误（${status}）。`);
}

function cancelBody(body) {
  void body?.cancel().catch(() => {});
}

async function readCompletion(response, signal) {
  if (!response.body || Number(response.headers.get('content-length')) > maxResponseBytes) {
    cancelBody(response.body);
    throw new Error();
  }
  const reader = response.body.getReader();
  try {
    const decoder = new TextDecoder('utf8', { fatal: true });
    let data = '';
    let bytes = 0;
    for (;;) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxResponseBytes) throw new Error();
      data += decoder.decode(value, { stream: true });
    }
    signal.throwIfAborted();
    const content = JSON.parse(data + decoder.decode())?.choices?.[0]?.message?.content;
    if (typeof content !== 'string' || !content.trim()) throw new Error();
    return content;
  } catch (error) {
    cancelBody(reader);
    throw error;
  } finally {
    reader.releaseLock();
  }
}

function buildFormatter(data, key, fetchImpl, requestTimeoutMs = timeoutMs) {
  const { baseUrl, model } = data;
  const endpoint = new URL(baseUrl + completionPath);
  return {
    model,
    async complete({ messages, signal, maxTokens = 1024 }) {
      signal?.throwIfAborted();
      const budget = endpoint.hostname === 'api.openai.com' ? 'max_completion_tokens' : 'max_tokens';
      if (!Array.isArray(messages) || !messages.length || messages.length > 32
          || !messages.every(message => ['system', 'user', 'assistant'].includes(message?.role) && typeof message.content === 'string')
          || !Number.isInteger(maxTokens) || maxTokens < 1 || maxTokens > 16384) throw new Error('AI 请求内容或输出长度无效。');
      const body = JSON.stringify({
        model, messages: messages.map(({ role, content }) => ({ role, content })), stream: false, [budget]: maxTokens,
      });
      if (Buffer.byteLength(body) > maxResponseBytes) throw new Error('提交给 AI 的文本过长，请减少试转页或拆分文件。');
      const timeout = AbortSignal.timeout(requestTimeoutMs);
      const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
      let response;
      try {
        response = await fetchImpl(endpoint.href, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            accept: 'application/json',
            ...(key && { authorization: `Bearer ${key}` }),
          },
          body,
          signal: requestSignal,
          redirect: 'error',
        });
      } catch {
        signal?.throwIfAborted();
        if (timeout.aborted) throw new Error('AI 服务响应超时，请稍后重试。');
        throw new Error('无法连接 AI 服务，请检查 API 地址和网络。');
      }
      if (!response.ok) {
        cancelBody(response.body);
        throw httpError(response.status);
      }
      try { return await readCompletion(response, requestSignal); }
      catch {
        signal?.throwIfAborted();
        if (timeout.aborted) throw new Error('AI 服务响应超时，请稍后重试。');
        throw new Error('AI 服务返回的内容为空、超长或格式不正确。');
      }
    },
  };
}

export function createAiSettings({ dataDir, demo, credentials, fetchImpl = fetch }) {
  const file = path.join(dataDir, 'ai-settings.json');
  const preferenceFile = path.join(dataDir, 'pdf-ai-preference.json');
  const available = !demo && typeof credentials?.seal === 'function' && typeof credentials?.open === 'function';
  let cache;
  let writes = Promise.resolve();
  let preference;
  let preferenceWrites = Promise.resolve();

  async function read() {
    if (!available) return empty;
    if (cache) return cache;
    try {
      const saved = JSON.parse(await readFile(file, 'utf8'));
      if (saved?.version !== 1 || typeof saved.id !== 'string' || !idPattern.test(saved.id)
          || saved.baseUrl !== normalizeBaseUrl(saved.baseUrl) || saved.model !== modelName(saved.model)
          || Boolean(saved.baseUrl) !== Boolean(saved.model)
          || (saved.sealedKey !== undefined && (!saved.baseUrl || typeof saved.sealedKey !== 'string'
            || !saved.sealedKey || saved.sealedKey.length > 16384))) throw new Error();
      cache ??= saved;
    } catch (error) {
      if (error.code !== 'ENOENT') throw new Error(badSettings);
      cache ??= empty;
    }
    return cache;
  }

  function requireAvailable() {
    if (!available) throw new Error('请在桌面版的真实模式中配置 AI 服务。');
  }

  async function snapshot() {
    await writes;
    return present(await read(), available);
  }

  function resolveSettings(input, current) {
    if (input === null || typeof input !== 'object' || Array.isArray(input)) throw new Error('AI 配置无效。');
    const baseUrl = input.baseUrl === undefined ? current.baseUrl : normalizeBaseUrl(input.baseUrl);
    const model = input.model === undefined ? current.model : modelName(input.model);
    const key = input.apiKey === undefined ? '' : apiKey(input.apiKey);
    const clear = input.clearApiKey === true;
    if ((input.clearApiKey !== undefined && typeof input.clearApiKey !== 'boolean') || (clear && key)) {
      throw new Error('请选择清除现有 API Key 或保存新的 API Key。');
    }
    if (Boolean(baseUrl) !== Boolean(model) || (key && !baseUrl)) throw new Error('请同时填写 API 地址和模型名称。');
    const sealedKey = !clear && current.baseUrl === baseUrl ? current.sealedKey : undefined;
    return { baseUrl, model, key, sealedKey };
  }

  async function storedKey(data) {
    let key = '';
    if (data.sealedKey) {
      try {
        key = apiKey(await credentials.open(data.sealedKey));
        if (!key) throw new Error();
      } catch {
        throw new Error('无法读取已保存的 API Key，请在「AI配置」中重新填写。');
      }
    }
    return key;
  }

  async function save(input = {}) {
    requireAvailable();
    const task = writes.then(async () => {
      const current = await read();
      const { baseUrl, model, key, sealedKey: retained } = resolveSettings(input, current);
      let sealedKey = retained;
      if (key) {
        try {
          sealedKey = await credentials.seal(key);
          if (typeof sealedKey !== 'string' || !sealedKey || sealedKey.length > 16384) throw new Error();
        } catch {
          throw new Error('无法加密保存 API Key，请检查系统凭证存储。');
        }
      }
      if (current.baseUrl === baseUrl && current.model === model && current.sealedKey === sealedKey) {
        return present(current, available);
      }
      const saved = { version: 1, id: randomUUID(), baseUrl, model, ...(sealedKey && { sealedKey }) };
      try { await atomicJson(file, saved); }
      catch { throw new Error('无法保存 AI 配置，请检查数据目录权限。'); }
      cache = saved;
      return present(saved, available);
    });
    writes = task.catch(() => {});
    return task;
  }

  async function profile() {
    await writes;
    const data = await read();
    return data.baseUrl && data.model ? { id: data.id, model: data.model, location: apiLocation(data.baseUrl) } : null;
  }

  function withPreference(work) {
    const task = preferenceWrites.then(work);
    preferenceWrites = task.catch(() => {});
    return task;
  }

  async function getPreference() {
    if (demo) return 'rules';
    return withPreference(async () => {
      if (preference) return preference;
      try {
        const saved = JSON.parse(await readFile(preferenceFile, 'utf8'));
        if (saved?.version === 1) {
          if (pdfSources.has(saved.source)) return preference = saved.source;
          if (saved.source === 'local') await atomicJson(preferenceFile, { version: 1, source: 'rules' }).catch(() => {});
        }
      } catch (error) {
        if (error.code && error.code !== 'ENOENT') throw new Error('无法读取已保存的 PDF 默认处理方式。');
      }
      return preference = 'rules';
    });
  }

  async function savePreference(input) {
    if (demo) throw new Error('请在真实模式中设置 PDF 默认处理方式。');
    if (!pdfSources.has(input?.source)) throw new Error('请选择有效的 PDF 默认处理方式。');
    const { source } = input;
    await withPreference(async () => {
      try { await atomicJson(preferenceFile, { version: 1, source }); }
      catch { throw new Error('无法保存 PDF 默认处理方式，请检查数据目录权限。'); }
      preference = source;
    });
  }

  async function savedFormatter(expectedId) {
    requireAvailable();
    await writes;
    const data = await read();
    if (!data.baseUrl || !data.model) throw new Error('请先在「AI配置」中配置 API 地址和模型。');
    if (expectedId !== undefined && expectedId !== data.id) throw new Error('AI 配置已变化，请使用新配置重新试转。');
    return buildFormatter(data, await storedKey(data), fetchImpl);
  }

  async function formatter(profileId) {
    if (typeof profileId !== 'string' || !idPattern.test(profileId)) throw new Error('请重新选择 AI 配置。');
    return savedFormatter(profileId);
  }

  async function test({ signal, draft } = {}) {
    requireAvailable();
    signal?.throwIfAborted();
    await writes;
    const data = resolveSettings(draft === undefined ? {} : draft, await read());
    if (!data.baseUrl || !data.model) throw new Error('请填写 API 地址和模型名称。');
    // Local models may cold-start and spend the first tokens on reasoning before replying.
    const localTest = apiLocation(data.baseUrl) === 'local';
    const service = buildFormatter(data, data.key || await storedKey(data), fetchImpl, localTest ? localTestTimeoutMs : timeoutMs);
    await service.complete({
      messages: [{ role: 'user', content: '连接测试。请回复 OK。' }], signal, maxTokens: localTest ? 512 : 64,
    });
    return { ok: true };
  }

  return { snapshot, save, test, profile, formatter, getPreference, savePreference };
}
