import http from 'node:http';
import { isIPv4 } from 'node:net';
import { networkInterfaces } from 'node:os';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { constants } from 'node:fs';
import { open, readFile } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import { once } from 'node:events';
import path from 'node:path';
import { atomicJson } from './utils.js';
import { fileRoute, mimeTypes, opdsCatalog } from './opds-catalog.js';

const login = 'reader';
const local = '127.0.0.1';
const privateIP = value => isIPv4(value) && /^(10\.|172\.(1[6-9]|2\d|3[01])\.|192\.168\.)/.test(value);
const number = ip => ip.split('.').reduce((sum, part) => sum * 256 + Number(part), 0);

export function opdsInterfaces(interfaces = networkInterfaces()) {
  const addresses = [];
  for (const [name, entries] of Object.entries(interfaces)) {
    for (const { address, internal, netmask } of entries || []) {
      if (!internal && privateIP(address) && isIPv4(netmask) && netmask !== '0.0.0.0') {
        addresses.push({ name, address, netmask });
      }
    }
  }
  return addresses.sort((a, b) => Number(/virtual|vmware|vethernet|docker/i.test(a.name)) -
    Number(/virtual|vmware|vethernet|docker/i.test(b.name))).concat({ name: '仅本机', address: local, netmask: '255.255.255.255' });
}

export function allowedReader(binding, peer) {
  if (binding.address === local) return peer === local;
  return privateIP(peer) && !((number(binding.address) ^ number(peer)) & number(binding.netmask));
}

function auth(password) {
  return Buffer.from('Basic ' + Buffer.from(login + ':' + password).toString('base64'));
}

function reply(res, status, body = '', type = 'text/plain', headers = {}) {
  res.writeHead(status, { 'Content-Type': type, 'Content-Length': Buffer.byteLength(body), ...headers });
  res.end(body);
}

function interval(header, size) {
  if (!header) return [0, size - 1];
  const parts = /^bytes=(\d*)-(\d*)$/.exec(header);
  if (!parts || !(parts[1] || parts[2])) return null;
  const start = parts[1] ? Number(parts[1]) : Math.max(0, size - Number(parts[2]));
  const end = parts[1] && parts[2] ? Math.min(Number(parts[2]), size - 1) : size - 1;
  return start <= end && start < size ? [start, end] : null;
}

async function download(req, res, url, library, id) {
  const book = await library.resolve(id);
  if (!book || !mimeTypes[book.format] || fileRoute(book, id) !== url.pathname) return reply(res, 404);
  const file = await open(book.file, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size !== book.bytes || stat.ctimeMs !== book.ctime || stat.mtimeMs !== book.mtime) {
      return reply(res, 409);
    }
    const tag = '"' + id + '-' + stat.size + '-' + stat.mtimeMs + '-' + stat.ctimeMs + '"';
    const range = (!req.headers['if-range'] || req.headers['if-range'] === tag) && req.headers.range;
    const bounds = interval(range, stat.size);
    if (!bounds) return reply(res, 416, '', 'text/plain', { 'Content-Range': 'bytes */' + stat.size });
    const [start, end] = bounds;
    const name = encodeURIComponent(book.filename.toWellFormed()).replace(/['()*]/g, c => '%' + c.charCodeAt(0).toString(16));
    res.writeHead(range ? 206 : 200, {
      'Content-Type': mimeTypes[book.format], 'Content-Length': end - start + 1,
      'Content-Disposition': "attachment; filename*=UTF-8''" + name,
      'Accept-Ranges': 'bytes', ETag: tag,
      ...(range && { 'Content-Range': 'bytes ' + start + '-' + end + '/' + stat.size }),
    });
    if (req.method === 'HEAD') return res.end();
    await pipeline(file.createReadStream({ start, end, autoClose: false }), res);
  } finally { await file.close(); }
}

// The LAN listener has no renderer, local API, proxy, configuration or write routes.
function listener(library, state) {
  const catalog = opdsCatalog(library);
  const failures = new Map();
  let active = 0;
  return async function handle(req, res) {
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'");
    const peer = req.socket.remoteAddress;
    if (!allowedReader(state.binding, peer) || ![state.host, state.binding.address].includes(req.headers.host) ||
        (req.headers.origin && req.headers.origin !== state.origin) || req.headers['sec-fetch-site'] === 'cross-site') {
      return reply(res, 403);
    }
    if (!['GET', 'HEAD'].includes(req.method)) return reply(res, 405, '', 'text/plain', { Allow: 'GET, HEAD' });
    if (req.url.length > 4096 || !/^\/opds(?:[/?]|$)/.test(req.url) || /[\\#]/.test(req.url)) return reply(res, 404);
    const supplied = Buffer.from(req.headers.authorization || '');
    if (supplied.length !== state.auth.length || !timingSafeEqual(supplied, state.auth)) {
      const last = failures.get(peer);
      const record = last && Date.now() < last.until ? last : { count: 0, until: Date.now() + 30000 };
      if (failures.size >= 256) failures.delete(failures.keys().next().value);
      failures.set(peer, record);
      if (++record.count > 16) return reply(res, 429, '', 'text/plain', { 'Retry-After': '30' });
      return reply(res, 401, '', 'text/plain', { 'WWW-Authenticate': 'Basic realm="ZlibraryNo OPDS"' });
    }
    failures.delete(peer);
    if (active >= 16) return reply(res, 503, '', 'text/plain', { 'Retry-After': '2' });
    active++;
    const controller = new AbortController();
    res.once('close', () => controller.abort());
    try {
      const url = new URL(req.url, state.origin);
      const target = /^\/opds\/(file|cover)\/([0-9a-f-]{36})(?:\.jpg|\/[^/]+)$/.exec(url.pathname);
      if (target) {
        const [, kind, id] = target;
        if (kind === 'file') return await download(req, res, url, library, id);
        if (url.pathname !== '/opds/cover/' + id + '.jpg') return reply(res, 404);
        const cover = await library.cover(id, controller.signal);
        if (!cover?.image) return reply(res, 404);
        return reply(res, 200, cover.image, 'image/jpeg');
      }
      const feed = await catalog(url, controller.signal);
      if (!feed) return reply(res, 404);
      reply(res, 200, feed.text, feed.type + ';charset=utf-8');
    } catch (error) {
      if (res.headersSent || res.destroyed) res.destroy();
      else reply(res, error.code === 'ENOENT' ? 404 : 500);
    } finally { active--; }
  };
}

export function createOpds({ library, dataDir, credentials, addresses = opdsInterfaces }) {
  const file = path.join(dataDir, 'opds-access.json');
  let current, error = '', serial = Promise.resolve(), closed = false;
  let port = 8789;
  // Interface enumeration can fail briefly during sleep or a network change.
  function interfaces() {
    try { return addresses(); }
    catch { return []; }
  }
  const run = work => {
    const task = serial.then(work);
    serial = task.catch(() => {});
    return task;
  };

  async function password(reset) {
    if (credentials && !reset) {
      try {
        const sealed = JSON.parse(await readFile(file, 'utf8'));
        const value = await credentials.open(sealed.secret);
        if (!/^[A-Za-z0-9_-]{16}$/.test(value)) throw new Error();
        return value;
      } catch (e) {
        if (e.code !== 'ENOENT') throw new Error('无法读取 OPDS 专用密码，请重置密码后再开启。');
      }
    }
    const value = randomBytes(12).toString('base64url');
    if (!credentials) return value;
    try {
      await atomicJson(file, { secret: await credentials.seal(value) }, { mode: 0o600 });
      return value;
    } catch { throw new Error('无法安全保存 OPDS 密码，请检查系统凭据存储。'); }
  }

  async function stop() {
    if (!current) return;
    const { server, timer } = current;
    current = null;
    clearInterval(timer);
    const done = new Promise(resolve => server.close(resolve));
    server.closeAllConnections();
    await done;
  }

  async function start({ address, port: selectedPort }) {
    if (current) throw new Error('请先关闭当前共享。');
    const binding = interfaces().find(item => item.address === address);
    if (!binding) throw new Error('请选择本机当前可用的局域网地址。');
    if (!Number.isInteger(selectedPort) || selectedPort < 1024 || selectedPort > 65535) throw new Error('端口应为 1024 至 65535 之间的整数。');
    const host = address + ':' + selectedPort;
    const origin = 'http://' + host;
    const qr = (await import('qrcode-generator')).default(0, 'M');
    qr.addData(origin + '/opds');
    qr.make();
    const secret = await password(false);
    const state = { binding, host, origin, qr: qr.createDataURL(6), secret, auth: auth(secret) };
    const server = http.createServer({ maxHeaderSize: 8192, headersTimeout: 10000, requestTimeout: 20000 }, listener(library, state));
    server.maxConnections = 32;
    server.setTimeout(60000);
    try {
      server.listen({ host: address, port: selectedPort, exclusive: true });
      await once(server, 'listening');
    } catch (e) {
      server.close();
      throw new Error(e.code === 'EADDRINUSE' ? '端口已被占用，请换一个端口。' : '无法启动 OPDS，请核对地址和端口。');
    }
    const shutdown = () => run(async () => {
      if (current !== state) return;
      error = '共享网络已变化或不可用，OPDS 已关闭。';
      await stop();
    });
    server.on('error', shutdown);
    const timer = setInterval(() => {
      if (!interfaces().some(item => item.address === address && item.netmask === binding.netmask && item.name === binding.name)) void shutdown();
    }, 5000);
    timer.unref();
    current = Object.assign(state, { server, timer });
    port = selectedPort;
    error = '';
  }

  function snapshot() {
    const choices = interfaces().map(({ name, address }) => ({ name, address }));
    return { running: !!current, port, choices, error, username: login,
      ...(current && { address: current.binding.address, url: current.origin + '/opds', qr: current.qr }) };
  }

  return {
    control(action, options = {}) {
      return run(async () => {
        if (closed) throw new Error('程序正在退出。');
        if (action === 'start') await start(options);
        else if (action === 'stop') { await stop(); error = ''; }
        else if (action === 'reveal' && current) return current.secret;
        else if (action === 'reset') {
          const secret = await password(true);
          if (current) {
            current.secret = secret;
            current.auth = auth(secret);
            current.server.closeAllConnections();
          }
        } else if (action !== 'status') throw new Error('OPDS 未运行。');
        return snapshot();
      });
    },
    isRunning: () => !!current,
    close() { closed = true; return run(stop); },
  };
}
