import { spawn } from 'node:child_process';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { readFile, unlink } from 'node:fs/promises';
import path from 'node:path';
import { mcpToolCatalog, mcpTools } from './mcp-stdio.js';
import { defaultMcpPermissions, legacyMcpPermissions, parseMcpPermissions } from './mcp-tool-access.js';
import { createMcpLog, safeAgentName } from './mcp-log.js';
import { atomicJson } from './utils.js';

const recordedTools = new Set(mcpTools.map(({ name }) => name));
const taskStatuses = new Set(['queued', 'running', 'completed', 'failed', 'cancelled', 'interrupted', 'paused']);
const handoffStates = new Set(['sending', 'published', 'waiting', 'added', 'duplicate', 'review', 'failed']);
const activityLimit = 100;

function safeId(value) {
  return typeof value === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value) ? value : undefined;
}

function safeTitle(value) {
  if (typeof value !== 'string') return '';
  const title = value.replace(/[\p{Cc}\p{Cf}]/gu, ' ').replace(/\s+/g, ' ').trim();
  if (/^(?:\w+:\/\/|[a-z]:[\\/]|\\\\|\/)/i.test(title) || /[a-f0-9]{32,}/i.test(title)) return '';
  return title.slice(0, 160);
}

function activitySubject(tool, result) {
  const book = result?.book;
  const job = result?.job;
  const download = tool === 'get_download_job' || tool === 'enqueue_download';
  const downloadJobId = download && typeof job?.id === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(job.id) ? job.id : undefined;
  const taskId = !download && safeId(job?.id ?? book?.conversionJobId);
  const handoffId = safeId(result?.item?.id ?? result?.attempt?.handoffId);
  const handoffAttemptId = safeId(result?.attempt?.id);
  const handoffState = result?.item?.state ?? result?.attempt?.state;
  const libraryId = safeId(job?.sourceLibraryId ?? job?.libraryId ?? book?.id ?? result?.item?.libraryId ?? result?.attempt?.libraryId);
  const resultLibraryId = safeId(job?.resultLibraryId);
  const bookTitle = safeTitle(book?.title ?? job?.sourceTitle ?? job?.title ?? result?.item?.title);
  return {
    ...(taskId && { taskId }), ...(taskStatuses.has(job?.status) && { taskStatus: job.status }),
    ...(libraryId && { libraryId }), ...(resultLibraryId && { resultLibraryId }),
    ...(downloadJobId && { downloadJobId }), ...(handoffId && { handoffId }), ...(handoffAttemptId && { handoffAttemptId }),
    ...(handoffStates.has(handoffState) && { handoffState }), ...(bookTitle && { bookTitle }),
  };
}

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
            if (!Array.isArray(tools) || !tools.some(tool => tool.name === 'get_app_capabilities')) return failed();
            toolCount = tools.length;
            send('tools/call', { name: 'get_app_capabilities', arguments: {} }, 3);
          } else if (message.id === 3 && toolCount) {
            if (!Array.isArray(message.result?.structuredContent?.tools)) return failed();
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

export function createMcpConnection({ dataDir, demo, launcher, onActivityChange = () => {} }) {
  const preferences = path.join(dataDir, 'mcp-preferences.json');
  const registration = path.join(dataDir, 'mcp-connection.json');
  const available = !demo && Boolean(launcher);
  const probeKey = randomBytes(16).toString('hex');
  let origin;
  let token;
  let enabled = false;
  let permissions = defaultMcpPermissions;
  let lastAgentCall;
  let lastBridgeTest;
  let agentActivity = [];
  const activeCalls = new Map();
  const agentCounts = new Map();
  const sessions = new Map();
  const log = createMcpLog({ dataDir, tools: recordedTools, onChange: onActivityChange });
  let activityId = 0;
  let error;
  let writes = Promise.resolve();

  function configuration() {
    const { command, args, env } = launcher;
    return { command, args: [...args, '--registration', registration], ...(env && { env }) };
  }
  function activitySnapshot() {
    const ready = Boolean(token);
    const agents = new Map([...agentCounts].map(([name, agent]) => [name, { ...agent }]));
    for (const session of sessions.values()) {
      const { clientName } = session;
      const agent = agents.get(clientName) ?? { clientName, active: 0, total: 0 };
      agent.connected = true;
      agent.sessionCalls = (agent.sessionCalls || 0) + session.calls;
      agent.connectedAt ??= session.at;
      agents.set(clientName, agent);
    }
    return {
      available, enabled, ready, ...(error && { error }),
      activeCalls: ready ? [...activeCalls.values()].reverse().map(entry => ({ ...entry })) : [],
      agentActivity: ready ? agentActivity.map(entry => ({ ...entry })) : [],
      agents: ready ? [...agents.values()].reverse() : [],
    };
  }
  function snapshot() {
    const ready = Boolean(token);
    return {
      available, enabled, ready, permissions: { ...permissions }, ...(error && { error }),
      toolCatalog: mcpToolCatalog(permissions, available && enabled && ready),
      ...(lastAgentCall && { lastAgentCall: { ...lastAgentCall } }), ...(lastBridgeTest && { lastBridgeTest: { ...lastBridgeTest } }),
      ...(ready && agentActivity.length && { agentActivity: agentActivity.map(entry => ({ ...entry })) }),
      ...(ready && { configuration: { mcpServers: { zlibrary: configuration() } } }),
    };
  }
  function resetActivity() {
    log.interrupt();
    lastAgentCall = lastBridgeTest = undefined;
    agentActivity = [];
    activeCalls.clear();
    agentCounts.clear();
  }
  function clearActivity() {
    lastAgentCall = undefined;
    agentActivity.length = 0;
    onActivityChange();
    return activitySnapshot();
  }
  function change(work) {
    const task = writes.then(work);
    writes = task.catch(() => {});
    return task;
  }
  async function register(secret = randomBytes(32).toString('hex')) {
    await atomicJson(registration, { version: 1, origin, token: secret, permissions, sessions: true }, { mode: 0o600 });
    token = secret;
  }
  function disconnectAll() {
    for (const session of sessions.values()) session.end();
  }
  async function unregister() {
    token = undefined;
    disconnectAll();
    await unlink(registration).catch(error => { if (error.code !== 'ENOENT') throw error; });
  }
  async function start(serviceOrigin) {
    if (!available) return;
    origin = serviceOrigin;
    await change(async () => {
      await log.start();
      try {
        const saved = await readFile(preferences, 'utf8').then(JSON.parse).catch(error => {
          if (error.code === 'ENOENT') return {};
          throw error;
        });
        enabled = saved.enabled === true;
        const savedPermissions = saved.permissions === undefined ? enabled ? legacyMcpPermissions : defaultMcpPermissions
          : parseMcpPermissions(saved.permissions);
        if (!savedPermissions) throw new Error();
        permissions = savedPermissions;
        if (enabled) await register();
        else await unregister();
      } catch {
        await unregister().catch(() => {});
        error = '无法读取或启用 MCP 配置，可保存新的连接设置。';
      }
    });
  }
  function save(input) {
    if (!available || !origin) throw new Error('当前模式无法启用本地 MCP。');
    if (typeof input?.enabled !== 'boolean') throw new Error('请选择是否启用本地 MCP。');
    const requested = input.permissions === undefined ? undefined : parseMcpPermissions(input.permissions);
    if (requested === null) throw new Error('MCP 权限设置无效。');
    return change(async () => {
      try {
        const next = input.enabled;
        const nextPermissions = requested ?? permissions;
        const wasReady = Boolean(token);
        const changed = next !== enabled || Object.keys(permissions).some(key => permissions[key] !== nextPermissions[key]);
        if (!next) await unregister();
        await atomicJson(preferences, { enabled: next, permissions: nextPermissions });
        enabled = next;
        permissions = nextPermissions;
        if (next && (!token || changed)) {
          const previousToken = token;
          token = undefined;
          try { await register(previousToken); }
          catch (failure) {
            await unregister().catch(() => {});
            throw failure;
          }
        }
        if (changed) resetActivity();
        error = undefined;
        if (changed || wasReady !== Boolean(token)) onActivityChange();
        return snapshot();
      } catch {
        if (!token) resetActivity();
        error = '无法保存 MCP 配置，请检查应用数据目录。';
        onActivityChange();
        throw new Error(error);
      }
    });
  }
  function authorized(header) {
    if (!token || typeof header !== 'string' || !/^Bearer [a-f0-9]{64}$/.test(header)) return false;
    return timingSafeEqual(Buffer.from(token), Buffer.from(header.slice(7)));
  }
  function close() {
    if (!available) return Promise.resolve();
    return change(async () => {
      await unregister().catch(() => {});
      await log.close();
    });
  }
  // An authenticated, open loopback socket represents one living stdio bridge.
  // A successful tool call alone never implies that its client is still present.
  function connect(input, response) {
    const id = safeId(input?.sessionId);
    if (token && id && input?.close === true) {
      sessions.get(id)?.end();
      response.writeHead(204).end();
      return true;
    }
    if (!token || !id || sessions.has(id) || sessions.size >= 64 || response.destroyed) return false;
    const clientName = safeAgentName(input.name);
    const at = new Date().toISOString();
    function end(lost = false) {
      if (!sessions.delete(id)) return;
      log.append({ event: lost ? 'connection_lost' : 'disconnected', clientName });
      if (!response.destroyed) response.end();
      onActivityChange();
    }
    sessions.set(id, { at, clientName, calls: 0, end });
    response.once('close', () => end(true));
    response.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Cache-Control': 'no-store' });
    response.flushHeaders();
    log.append({ event: 'connected', clientName, at });
    onActivityChange();
    return true;
  }
  function touchAgent(clientName, at) {
    const agent = agentCounts.get(clientName) ?? { ...(clientName && { clientName }), active: 0, total: 0, succeeded: 0, failed: 0, denied: 0 };
    agent.lastAt = at;
    agentCounts.delete(clientName);
    agentCounts.set(clientName, agent);
    return agent;
  }
  function observeCall(input) {
    if (!token || !input?.client || typeof input.client !== 'object' || Array.isArray(input.client)
        || input.client.probe === probeKey || !recordedTools.has(input.name)) return;
    const { name: tool } = input;
    const clientName = safeAgentName(input.client.name);
    const session = sessions.get(input.client.sessionId);
    const query = ['search_library', 'search_source_books', 'list_download_jobs', 'list_conversion_jobs'].includes(tool)
      ? input.arguments?.query : undefined;
    const started = performance.now();
    const id = ++activityId;
    const startedAt = new Date().toISOString();
    const entries = agentActivity;
    let finished = false;
    const current = () => !finished && token && agentActivity === entries;
    const callAt = at => ({ at, tool, ...(clientName && { clientName }) });
    return {
      start() {
        if (!current() || activeCalls.has(id)) return false;
        const at = new Date().toISOString();
        activeCalls.set(id, { id, ...callAt(at) });
        log.begin(id, { ...callAt(at), subject: query });
        touchAgent(clientName, at).active++;
        onActivityChange();
        return true;
      },
      finish(outcome, result, code) {
        if (!current()) return false;
        finished = true;
        const at = new Date().toISOString();
        const call = callAt(at);
        const agent = touchAgent(clientName, at);
        const wasActive = activeCalls.delete(id);
        if (wasActive) agent.active--;
        if (session && session.clientName === clientName) session.calls++;
        agent.total++;
        agent[outcome]++;
        if (outcome === 'succeeded') lastAgentCall = call;
        const completed = { ...call, outcome, durationMs: Math.round(performance.now() - started), ...activitySubject(tool, result) };
        log.finish(id, { ...completed, code, startedAt, total: result?.total, subject: completed.bookTitle ?? query }, wasActive);
        entries.unshift({ id, ...completed });
        if (entries.length > activityLimit) entries.pop();
        if (agentCounts.size > activityLimit) {
          for (const [key, candidate] of agentCounts) {
            if (candidate !== agent && !candidate.active) agentCounts.delete(key);
            if (agentCounts.size <= activityLimit) break;
          }
        }
        onActivityChange();
        return true;
      },
    };
  }
  async function test(signal) {
    if (!token) throw new Error('请先启用本地 MCP。');
    const { command, args, env } = configuration();
    const current = token;
    const entries = agentActivity;
    try {
      const result = await probe(command, args, { ...env, ZLIBRARY_MCP_TEST_KEY: probeKey }, signal);
      if (current === token && entries === agentActivity) lastBridgeTest = { at: new Date().toISOString(), ...result };
      return result;
    } catch (error) {
      if (current === token && entries === agentActivity) lastBridgeTest = { at: new Date().toISOString(), ok: false };
      throw error;
    }
  }
  return { start, snapshot, activitySnapshot, clearActivity, save, authorized, observeCall, connect, close, test,
    logs: log.query, downloads: log.downloads, disconnectAll,
    configureLog(input) {
      if (!available || !origin) throw new Error('调用日志仅在桌面版提供。');
      return change(async () => {
        const result = await log.configure(input);
        if (input.clear) clearActivity();
        return result;
      });
    },
    get permissions() { return { ...permissions }; } };
}
