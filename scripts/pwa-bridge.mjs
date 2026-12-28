import { randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { APP_ID, readLocalJson, serviceProfile } from '../src/startup.js';
import { bookAction, bookRoutes, captureResults } from './pwa-books.mjs';

const desktopRoot = process.platform === 'win32' ? process.env.APPDATA
  : process.platform === 'darwin' ? path.join(homedir(), 'Library', 'Application Support')
    : process.env.XDG_CONFIG_HOME || path.join(homedir(), '.config');
const profiles = [
  ...(desktopRoot ? [path.join(desktopRoot, 'Z-Library Local Library', 'live')] : []),
  fileURLToPath(new URL('../.data/live', import.meta.url)),
];

const states = new Set(['logged-in', 'login-required', 'verification', 'busy', 'no-page',
  'not-open', 'unconfirmed', 'unreachable', 'rate-limited', 'denied']);

// Only consult the application's own ready record. Never open a browser profile or a cookie store.
async function readyRecord(dir) {
  for (const name of ['runtime.jsonl', 'runtime.jsonl.1']) {
    const lines = await readFile(path.join(dir, 'logs', name), 'utf8').catch(() => '');
    for (const line of lines.split('\n').reverse()) {
      if (!line.includes('"ready"')) continue;
      try {
        const { event, pid, port } = JSON.parse(line);
        if (event === 'ready' && Number.isInteger(pid) && Number.isInteger(port) && port > 0 && port <= 65535) {
          return { pid, port };
        }
      } catch { /* A partial log record isn't a usable endpoint. */ }
    }
  }
}

export async function locateDesktop(dirs = profiles) {
  for (const dir of dirs) {
    const record = await readyRecord(dir);
    if (!record) continue;
    const health = await readLocalJson(record.port, '/api/health');
    if (health?.app === APP_ID && health.demo === false && health.pid === record.pid &&
        health.profile === serviceProfile(dir)) return { ...record, profile: health.profile, dir };
  }
}

// Fixed actions only. Never relay an upstream response, URL, user field or request header.
export async function desktopAction(target, action) {
  const open = action === 'open';
  const read = action === 'read';
  const endpoint = open ? '/api/login' : '/api/browser/session';
  const response = await fetch('http://127.0.0.1:' + target.port + endpoint, {
    redirect: 'error', signal: AbortSignal.timeout(open ? 48000 : 23000),
    ...(read ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Local-Client': '1' }, body: '{}' }),
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error('Desktop unavailable');
  }
  const { status } = await response.json();
  return states.has(status) ? status : 'unconfirmed';
}

export async function desktopSearch(target, query, signal) {
  const response = await fetch('http://127.0.0.1:' + target.port + '/api/search', {
    method: 'POST', redirect: 'error', signal,
    headers: { 'Content-Type': 'application/json', 'X-Local-Client': '1' },
    body: JSON.stringify({ query, page: 1 }),
  });
  const data = await response.json();
  if (!response.ok) {
    const known = new Map([
      ['SITE_VERIFICATION_REQUIRED', 'verification'], ['LOGIN_REQUIRED', 'login-required'],
      ['SITE_RATE_LIMITED', 'rate-limited'], ['SITE_ACCESS_DENIED', 'denied'],
    ]);
    return { error: known.get(data?.code) || 'search-failed' };
  }
  return data;
}

function matches(value, expected) {
  if (!expected || typeof value !== 'string') return false;
  const bytes = Buffer.from(value);
  return bytes.length === expected.length && timingSafeEqual(bytes, Buffer.from(expected));
}

export function createBridge({ locate = locateDesktop, act = desktopAction, search = desktopSearch, now = Date.now } = {}) {
  let invitation, session, checking = false, lastCheck = -Infinity, generation = 0;
  const error = (status, code) => [status, { error: code }];
  const ok = data => [200, data];
  const grants = new Set(['/desk/issue', '/desk/issue-search', '/desk/issue-book']);
  const localOnly = new Set([...grants, '/desk/revoke', '/desk/read', '/desk/check', '/desk/open']);
  const mobile = new Set(['/pair', '/check', '/search', '/disconnect', ...bookRoutes]);
  const valid = paired => paired === session && paired.until > now();
  function forget() {
    session?.controller?.abort();
    invitation = session = undefined;
  }

  return async function handle(route, local, headers, input, signal) {
    if (!mobile.has(route) && !(local && localOnly.has(route))) return error(404, 'missing');
    if (route === '/desk/revoke') {
      generation++;
      forget();
      return ok({});
    }
    if (invitation && invitation.until <= now()) invitation = undefined;
    if (session && session.until <= now()) forget();
    if (route === '/pair') {
      if (!invitation) return error(410, 'expired');
      if (!matches(headers['x-pair-code'], invitation.code)) {
        if (--invitation.left <= 0) invitation = undefined;
        return error(403, 'invalid');
      }
      const token = randomBytes(32).toString('base64url');
      session = { target: invitation.target, token, until: now() + 15 * 60000, canSearch: invitation.canSearch,
        allowBook: invitation.allowBook, details: new Map() };
      lastCheck = -Infinity;
      invitation = undefined;
      return ok({ token, until: session.until, canSearch: session.canSearch, allowBook: session.allowBook });
    }
    // Even a local phone simulation must pass through the normal pairing checks.
    const paired = mobile.has(route) ? session : undefined;
    if (mobile.has(route) && (!paired ||
        !matches(headers.authorization, 'Bearer ' + paired.token))) return error(401, 'disconnected');
    if (route === '/disconnect') {
      forget();
      return ok({});
    }
    if (route === '/search') {
      if (!paired.canSearch) return error(403, 'no-search');
      if (typeof input?.query !== 'string' || Object.keys(input).length !== 1 ||
          !input.query.trim() || input.query.length > 100 || /^[.]{1,2}$/.test(input.query.trim()) ||
          /[\x00-\x1f\x7f/\\]/.test(input.query)) return error(400, 'bad-query');
    }
    if (checking) return error(409, 'busy');
    checking = true;
    try {
      const issued = generation;
      const target = await locate();
      if (!target) return error(503, 'offline');
      if (paired && (!valid(paired) || target.profile !== paired.target.profile ||
          target.port !== paired.target.port || target.pid !== paired.target.pid)) {
        // Retire this grant permanently. A later process can reuse a port or PID.
        if (paired === session) forget();
        return error(401, 'disconnected');
      }
      if (grants.has(route)) {
        if (issued !== generation) return error(410, 'expired');
        const code = String(randomInt(10000000, 100000000));
        forget();
        invitation = { code, target, until: now() + 120000, left: 5, canSearch: route !== '/desk/issue',
          allowBook: route === '/desk/issue-book' };
        return ok({ code, until: invitation.until, canSearch: invitation.canSearch, allowBook: invitation.allowBook });
      }
      if (bookRoutes.has(route)) {
        if (!paired.allowBook) return error(403, 'no-book');
        const controller = paired.controller = new AbortController();
        const timeout = AbortSignal.timeout(Math.max(0, Math.min(60000, paired.until - now())));
        const request = AbortSignal.any([controller.signal, timeout, ...(signal ? [signal] : [])]);
        try {
          const result = await bookAction(route, paired, input, request, act);
          if (!valid(paired)) return error(401, 'disconnected');
          request.throwIfAborted();
          return result;
        } catch {
          return valid(paired) ? error(502, 'book-failed') : error(401, 'disconnected');
        } finally { paired.controller = undefined; }
      }
      if (route === '/search') {
        const status = await act(target, 'read');
        if (!valid(paired)) return error(401, 'disconnected');
        if (status !== 'logged-in') return [409, { error: 'check-login', status: states.has(status) ? status : 'unconfirmed' }];
        if (signal?.aborted) return error(400, 'cancelled');
        const remaining = paired.until - now();
        if (remaining <= 0) return error(401, 'disconnected');
        // Consume before dispatch, including timeouts. Never retry on behalf of the phone.
        paired.canSearch = false;
        const controller = paired.controller = new AbortController();
        const timeout = AbortSignal.timeout(Math.min(65000, remaining));
        const request = AbortSignal.any([controller.signal, timeout, ...(signal ? [signal] : [])]);
        try {
          const data = await search(target, input.query.trim(), request);
          if (!valid(paired)) return error(401, 'disconnected');
          if (request.aborted) return error(504, 'search-failed');
          if (['verification', 'login-required', 'rate-limited', 'denied'].includes(data?.error)) {
            return error(409, data.error);
          }
          const results = captureResults(data, paired);
          return results ? ok(results) : error(502, 'search-failed');
        } catch {
          return valid(paired) ? error(502, 'search-failed') : error(401, 'disconnected');
        } finally { paired.controller = undefined; }
      }
      if (paired) {
        if (now() - lastCheck < 2000) return error(429, 'wait');
        lastCheck = now();
      }
      const action = route === '/desk/open' ? 'open' : route === '/desk/read' ? 'read' : 'check';
      const status = await act(target, action);
      if (paired && (paired !== session || paired.until <= now())) return error(401, 'disconnected');
      return ok({ status: states.has(status) ? status : 'unconfirmed', checkedAt: now() });
    } catch {
      return error(503, 'failed');
    } finally { checking = false; }
  };
}
