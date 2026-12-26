import { randomUUID } from 'node:crypto';
import { lstat, readFile } from 'node:fs/promises';
import path from 'node:path';
import { mcpClientName, mcpErrorMessages } from './mcp-tool-access.js';
import { atomicJson } from './utils.js';

const limit = 5000;
const day = 86_400_000;
const pageSize = 25;
const outcomes = new Set(['running', 'succeeded', 'failed', 'denied', 'interrupted']);
const events = new Set(['connected', 'disconnected', 'connection_lost', 'download_completed', 'download_failed', 'download_cancelled']);
const states = new Set(['queued', 'running', 'completed', 'failed', 'cancelled', 'interrupted', 'paused']);
const handoffs = new Set(['sending', 'published', 'waiting', 'added', 'duplicate', 'review', 'failed']);
const uuid = value => typeof value === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value);
const time = value => typeof value === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value) && Number.isFinite(Date.parse(value));
const clientLabels = new Map([
  ['codex-mcp-client', 'Codex'], ['codex_cli_rs', 'Codex'],
  ['qodercli', 'Qoder'], ['qoderclicn', 'Qoder'], ['mcp-test-client', '客户端连接测试'],
]);

export function safeAgentName(value) {
  const name = mcpClientName(value);
  if (!name || !/^[\p{L}\p{M}\p{N} ._()+-]+$/u.test(name) || /[a-f0-9]{32,}|^bearer\b|^sk-/i.test(name)) return;
  return clientLabels.get(name.toLowerCase()) ?? name;
}

function safeSubject(value) {
  if (typeof value !== 'string') return;
  const text = value.replace(/[\p{Cc}\p{Cf}]/gu, ' ').replace(/\s+/g, ' ').trim();
  if (!text || /[\\/@=]|[a-f0-9]{32,}|bearer\b|sk-|password|token|cookie|api[_ -]?key/i.test(text)) return;
  return text.slice(0, 160);
}

// Project both incoming and restored records onto an explicit set of local fields.
// Never persist MCP envelopes, full results, free-form errors or connection identifiers.
function project(source, tools, subjects) {
  if (!source || !uuid(source.id) || !time(source.at)) return;
  const row = { id: source.id, at: source.at, clientName: safeAgentName(source.clientName) };
  if (events.has(source.event)) row.event = source.event;
  else {
    if (!tools.has(source.tool) || !outcomes.has(source.outcome)) return;
    row.tool = source.tool;
    row.outcome = source.outcome;
    if (time(source.startedAt)) row.startedAt = source.startedAt;
    if (Number.isSafeInteger(source.durationMs) && source.durationMs >= 0) row.durationMs = source.durationMs;
    if (Number.isSafeInteger(source.total) && source.total >= 0) row.total = source.total;
    if (typeof source.code === 'string' && Object.hasOwn(mcpErrorMessages, source.code)) row.code = source.code;
    if (states.has(source.taskStatus)) row.taskStatus = source.taskStatus;
    if (source.downloadTracked === true) row.downloadTracked = true;
    if (handoffs.has(source.handoffState)) row.handoffState = source.handoffState;
  }
  for (const key of ['taskId', 'downloadJobId', 'handoffId', 'handoffAttemptId']) {
    if (uuid(source[key])) row[key] = source[key];
  }
  if (subjects) row.subject = safeSubject(source.subject);
  return row;
}

export function createMcpLog({ dataDir, tools, onChange }) {
  const file = path.join(dataDir, 'mcp-log.json');
  const pendingDownloads = new Map();
  const running = new Map();
  // A result may arrive after the user clears history or changes the recording preference.
  const subjectAllowed = new WeakSet();
  let rows = [];
  let enabled = true, subjects = false, warning, timer, expiry, dirty = false;
  let writing = Promise.resolve();

  function prune() {
    const cutoff = Date.now() - 30 * day;
    const oldLength = rows.length;
    rows = rows.filter(row => Date.parse(row.at) >= cutoff).slice(0, limit);
    if (oldLength !== rows.length) {
      const retained = new Set(rows);
      for (const [id, row] of pendingDownloads) if (!retained.has(row)) pendingDownloads.delete(id);
      schedule();
    }
  }

  function schedule() {
    dirty = true;
    timer ??= setTimeout(() => void flush(), 1000).unref();
  }

  function flush() {
    clearTimeout(timer);
    timer = undefined;
    writing = writing.then(async () => {
      if (!dirty) return;
      dirty = false;
      const previous = warning;
      try {
        const entries = [...running.values(), ...rows].slice(0, limit);
        await atomicJson(file, { version: 1, enabled, subjects, entries }, { mode: 0o600 });
        warning = undefined;
      } catch {
        dirty = true;
        warning = '日志保存失败，请检查本地数据目录。';
      }
      if (warning !== previous) onChange();
    });
    return writing;
  }

  async function start() {
    try {
      const info = await lstat(file);
      if (!info.isFile() || info.size > 12 * 1024 * 1024) throw new Error();
      const saved = JSON.parse(await readFile(file, 'utf8'));
      if (saved.version !== 1 || !Array.isArray(saved.entries)) throw new Error();
      enabled = saved.enabled === true;
      subjects = saved.subjects === true;
      for (const source of saved.entries.slice(0, limit)) {
        const row = project(source, tools, subjects);
        if (!row) continue;
        if (row.outcome === 'running') { row.outcome = 'interrupted'; schedule(); }
        rows.push(row);
        if (enabled && row.tool === 'enqueue_download' && row.downloadJobId && row.downloadTracked
            && !pendingDownloads.has(row.downloadJobId)) pendingDownloads.set(row.downloadJobId, row);
      }
      prune();
    } catch (error) {
      if (error.code !== 'ENOENT') {
        enabled = false;
        warning = '无法读取历史日志，已暂停记录。';
      }
    }
    expiry = setInterval(prune, 3600_000).unref();
  }

  function append(source) {
    if (!enabled) return;
    const row = project({ id: randomUUID(), at: new Date().toISOString(), ...source }, tools, subjects);
    if (!row) return;
    rows.unshift(row);
    if (rows.length > limit) {
      const removed = rows.pop();
      if (pendingDownloads.get(removed.downloadJobId) === removed) pendingDownloads.delete(removed.downloadJobId);
    }
    if (row.tool === 'enqueue_download' && row.downloadJobId && ['queued', 'running', 'paused'].includes(row.taskStatus)) {
      const previous = pendingDownloads.get(row.downloadJobId);
      if (previous) delete previous.downloadTracked;
      row.downloadTracked = true;
      pendingDownloads.set(row.downloadJobId, row);
    }
    schedule();
  }

  function begin(id, entry) {
    if (!enabled) return;
    const row = project({ ...entry, id: randomUUID(), outcome: 'running' }, tools, subjects);
    if (!row) return;
    if (subjects) subjectAllowed.add(row);
    running.set(id, row);
    schedule();
  }
  function finish(id, entry, started) {
    const row = running.get(id);
    running.delete(id);
    if (started && !row) return;
    append({ ...entry, ...(row && { id: row.id, startedAt: row.at,
      subject: subjectAllowed.has(row) ? entry.subject : undefined }) });
  }
  function interrupt() {
    for (const row of running.values()) append({ ...row, outcome: 'interrupted' });
    running.clear();
  }
  function downloads(jobs) {
    if (!enabled || !pendingDownloads.size) return;
    let changed = false;
    for (const job of jobs) {
      const row = pendingDownloads.get(job.id);
      if (!row || !['completed', 'failed', 'cancelled'].includes(job.status)) continue;
      pendingDownloads.delete(job.id);
      delete row.downloadTracked;
      append({ event: 'download_' + job.status, downloadJobId: job.id, clientName: row.clientName });
      changed = true;
    }
    if (changed) onChange();
  }
  async function configure({ enabled: record, subjects: include, clear } = {}) {
    if (clear === true) {
      rows = [];
      pendingDownloads.clear();
    } else {
      if (typeof record !== 'boolean' || typeof include !== 'boolean') throw new Error('日志设置无效。');
      enabled = record;
      subjects = include;
      if (!enabled) {
        running.clear();
        for (const row of pendingDownloads.values()) delete row.downloadTracked;
        pendingDownloads.clear();
      }
      if (!subjects) for (const row of rows) delete row.subject;
    }
    if (clear === true || !subjects) {
      for (const row of running.values()) {
        delete row.subject;
        subjectAllowed.delete(row);
      }
    }
    dirty = true;
    await flush();
    onChange();
    if (warning) throw new Error(warning);
    return { enabled, subjects };
  }

  function query(filter = {}, exporting = false) {
    prune();
    const entries = [...running.values()].reverse().concat(rows);
    const clients = new Set();
    const today = new Date().setHours(0, 0, 0, 0);
    const week = new Date(today);
    const since = filter.days === 1 ? today : filter.days === 7 ? week.setDate(week.getDate() - 6) : 0;
    const counts = { succeeded: 0, failed: 0, denied: 0, running: 0, interrupted: 0 };
    const filtered = entries.filter(row => {
      const name = row.clientName || '未识别客户端';
      clients.add(name);
      const at = Date.parse(row.at);
      const operation = row.event ? (row.event.startsWith('download_') ? 'downloads' : 'connections') : row.tool;
      if (at >= today && row.outcome) counts[row.outcome]++;
      return at >= since && (!filter.client || filter.client === name)
        && (!filter.outcome || filter.outcome === row.outcome)
        && (!filter.tool || filter.tool === operation);
    });
    if (exporting) return filtered.map(({ at, clientName, event, tool, outcome, durationMs, code, total }) =>
      JSON.stringify({ at, clientName, event, tool, outcome, durationMs, code, total })).join('\n') + '\n';
    const pages = Math.max(1, Math.ceil(filtered.length / pageSize));
    const page = Math.min(pages, Math.max(1, Number.isSafeInteger(filter.page) ? filter.page : 1));
    return { enabled, subjects, warning, counts, page, pages, total: filtered.length, clients: [...clients].sort(),
      entries: filtered.slice((page - 1) * pageSize, page * pageSize).map(row => ({ ...row, reason: mcpErrorMessages[row.code] })) };
  }
  async function close() {
    clearInterval(expiry);
    interrupt();
    await flush();
  }
  return { start, begin, finish, interrupt, append, configure, downloads, query, close };
}
