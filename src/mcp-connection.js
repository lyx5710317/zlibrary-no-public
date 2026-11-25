import { spawn } from 'node:child_process';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { readFile, unlink } from 'node:fs/promises';
import path from 'node:path';
import { atomicJson } from './utils.js';

function probe(command, args, env, signal) {
  signal?.throwIfAborted();
  const child = spawn(command, args, {
    env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true,
  });
  return new Promise((resolve, reject) => {
    let buffer = '';
    let toolCount;
    let finished = false;
    const timeout = setTimeout(() => finish(new Error('本地 MCP 连接测试超时。')), 15_000);
    const abort = () => finish(signal.reason);
    signal?.addEventListener('abort', abort, { once: true });
    function finish(error, result) {
      if (finished) return;
      finished = true;
      clearTimeout(timeout);
      signal?.removeEventListener('abort', abort);
      child.stdin.destroy();
      child.kill();
      if (error) reject(error);
      else resolve(result);
    }
    function send(method, params, id) {
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params, id }) + '\n');
    }
    const failed = () => finish(new Error('无法启动或连接本地 MCP 桥接。'));
    child.once('error', failed);
    child.once('close', failed);
    child.stdin.on('error', failed);
    child.stdout.setEncoding('utf8').on('data', chunk => {
      if (finished) return;
      buffer += chunk;
      if (buffer.length > 256 * 1024) return failed();
      try {
        for (let end; !finished && (end = buffer.indexOf('\n')) >= 0;) {
          const message = JSON.parse(buffer.slice(0, end));
          buffer = buffer.slice(end + 1);
          if (message.jsonrpc !== '2.0' || message.error || message.result?.isError) return failed();
          if (message.id === 1) {
            if (!message.result?.capabilities?.tools) return failed();
            send('notifications/initialized');
            send('tools/list', {}, 2);
          } else if (message.id === 2) {
            const tools = message.result?.tools;
            if (!Array.isArray(tools) || !tools.some(tool => tool.name === 'search_library')) return failed();
            toolCount = tools.length;
            send('tools/call', { name: 'search_library', arguments: { page: 1 } }, 3);
          } else if (message.id === 3 && toolCount) {
            const books = message.result?.structuredContent;
            if (!Array.isArray(books?.items)) return failed();
            finish(null, { ok: true, toolCount });
          }
        }
      } catch { failed(); }
    });
    send('initialize', {
      protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'ZlibraryNo connection test', version: '1' },
    }, 1);
  });
}

export function createMcpConnection({ dataDir, demo, launcher }) {
  const preferences = path.join(dataDir, 'mcp-preferences.json');
  const registration = path.join(dataDir, 'mcp-connection.json');
  const available = !demo && Boolean(launcher);
  let origin;
  let token;
  let enabled = false;
  let error;
  let writes = Promise.resolve();

  function configuration() {
    const { command, args, env } = launcher;
    return { command, args: [...args, '--registration', registration], ...(env && { env }) };
  }
  function snapshot() {
    const ready = Boolean(token);
    return {
      available, enabled, ready, ...(error && { error }),
      ...(ready && { configuration: { mcpServers: { zlibrary: configuration() } } }),
    };
  }
  function change(work) {
    const task = writes.then(work);
    writes = task.catch(() => {});
    return task;
  }
  async function register() {
    const secret = randomBytes(32).toString('hex');
    await atomicJson(registration, { version: 1, origin, token: secret }, { mode: 0o600 });
    token = secret;
  }
  async function unregister() {
    token = undefined;
    await unlink(registration).catch(error => { if (error.code !== 'ENOENT') throw error; });
  }
  async function start(serviceOrigin) {
    if (!available) return;
    origin = serviceOrigin;
    await change(async () => {
      try {
        const saved = await readFile(preferences, 'utf8').then(JSON.parse).catch(error => {
          if (error.code === 'ENOENT') return {};
          throw error;
        });
        enabled = saved.enabled === true;
        if (enabled) await register();
        else await unregister();
      } catch { error = '无法读取或启用 MCP 配置，可保存新的连接设置。'; }
    });
  }
  function save(input) {
    if (!available || !origin) throw new Error('当前模式无法启用本地 MCP。');
    if (typeof input?.enabled !== 'boolean') throw new Error('请选择是否启用本地 MCP。');
    return change(async () => {
      try {
        const next = input.enabled;
        if (!next) await unregister();
        await atomicJson(preferences, { enabled: next });
        enabled = next;
        if (next && !token) await register();
        error = undefined;
        return snapshot();
      } catch {
        error = '无法保存 MCP 配置，请检查应用数据目录。';
        throw new Error(error);
      }
    });
  }
  function authorized(header) {
    if (!token || typeof header !== 'string' || !/^Bearer [a-f0-9]{64}$/.test(header)) return false;
    return timingSafeEqual(Buffer.from(token), Buffer.from(header.slice(7)));
  }
  function close() {
    return available ? change(() => unregister().catch(() => {})) : Promise.resolve();
  }
  function test(signal) {
    if (!token) throw new Error('请先启用本地 MCP。');
    const { command, args, env } = configuration();
    return probe(command, args, env, signal);
  }
  return { start, snapshot, save, authorized, close, test };
}
