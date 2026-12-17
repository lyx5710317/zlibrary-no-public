import http from 'node:http';
import https from 'node:https';
import tls from 'node:tls';
import { isIPv4 } from 'node:net';
import { randomUUID } from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import { DOMParser } from '@xmldom/xmldom';

const properties = Buffer.from('<?xml version="1.0" encoding="utf-8"?>' +
  '<d:propfind xmlns:d="DAV:"><d:prop><d:resourcetype/><d:getcontentlength/><d:getetag/></d:prop></d:propfind>');
const directoryProperties = Buffer.from(properties.toString().replace('</d:prop>', '<d:quota-available-bytes/></d:prop>'));
const connectionProperties = Buffer.from(directoryProperties.toString().replace('</d:prop>', '<d:current-user-privilege-set/></d:prop>'));
const badSegment = /[\\/\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]|%(?:25|2e|2f|5c|00)/i;
const maxXml = 2 * 1024 * 1024;

export class SyncError extends Error {}

function localFingerprint(url, input) {
  if (input === undefined || input === '') return '';
  if (url.protocol !== 'https:' || !isIPv4(url.hostname) ||
      !/^(?:10\.|127\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(url.hostname)) {
    throw new SyncError('证书指纹只适用于局域网 IPv4 的 HTTPS 连接。');
  }
  const digest = typeof input === 'string' ? input.replace(/[:\s]/g, '').toUpperCase() : '';
  if (!/^[0-9A-F]{64}$/.test(digest)) throw new SyncError('请填写完整的 SHA-256 证书指纹。');
  return digest.match(/../g).join(':');
}

// The probe exchanges only TLS handshake data. No HTTP request, credentials or
// file bytes are sent until the user-supplied leaf fingerprint has been verified.
function pinnedCertificate(url, expected, signal) {
  return new Promise((resolve, reject) => {
    const socket = tls.connect({ host: url.hostname, port: Number(url.port || 443), signal,
      rejectUnauthorized: false });
    const mismatch = () => new SyncError('NAS 证书指纹不匹配，已停止连接。请在设备上核实证书。');
    socket.once('error', reject);
    socket.once('close', () => reject(new SyncError('无法读取 NAS 证书。')));
    socket.once('secureConnect', () => {
      const cert = socket.getPeerX509Certificate();
      socket.end();
      socket.setTimeout(1000, () => socket.destroy());
      socket.unref();
      if (cert?.fingerprint256 !== expected) return reject(mismatch());
      // Pin this leaf only, keep expiry and TLS verification on for every real request.
      resolve({ ca: cert.toString(), allowPartialTrustChain: true,
        checkServerIdentity: (host, peer) => host === url.hostname && peer.fingerprint256 === expected ? undefined : mismatch() });
    });
  });
}

function segment(name) {
  if (typeof name !== 'string' || !name || !name.isWellFormed() || name === '.' || name === '..'
      || badSegment.test(name) || Buffer.byteLength(name) > 255) throw new SyncError('WebDAV 路径无效或文件名过长。');
  return name;
}

export function remotePath(value) {
  if (typeof value !== 'string' || value.length > 2048 || value.startsWith('/') || value.endsWith('/')) {
    throw new SyncError('请使用远程书籍目录内的相对路径。');
  }
  return value === '' ? [] : value.split('/').map(segment);
}

function decodedPath(pathname) {
  try {
    return pathname.split('/').filter(Boolean).map(part => segment(decodeURIComponent(part)));
  } catch {
    throw new SyncError('WebDAV 地址包含无效路径。');
  }
}

export function webdavSettings(input) {
  const server = typeof input?.server === 'string' ? input.server.trim() : '';
  const username = typeof input?.username === 'string' ? input.username.trim() : '';
  let url;
  try { url = new URL(server); } catch { /* validated below */ }
  if (!url || !/^https?:\/\/[^/]/i.test(server) || url.username || url.password || server.length > 2048
      || /[\\?#\x00-\x1f]|\/(?:\.|%2e){1,2}(?:\/|$)/i.test(server)) {
    throw new SyncError('请填写完整的 WebDAV 服务器地址，去掉账号、查询参数和片段。');
  }
  if (url.protocol !== 'https:' && !['127.0.0.1', '[::1]'].includes(url.hostname)) {
    throw new SyncError('请使用 HTTPS 连接 WebDAV 服务器。');
  }
  decodedPath(url.pathname);
  if (!url.pathname.endsWith('/')) url.pathname += '/';
  if (!username || username.length > 256 || /[:\x00-\x1f]/.test(username)) throw new SyncError('请填写有效的 WebDAV 用户名。');
  if (typeof input.folder !== 'string' || !input.folder.trim()) throw new SyncError('请填写远程书籍目录，根目录请填 /。');
  const folder = input.folder.trim().replace(/^\/|\/$/g, '');
  remotePath(folder);
  if (input.managed !== undefined && typeof input.managed !== 'boolean') throw new SyncError('目录模式无效。');
  const fingerprint = localFingerprint(url, input.fingerprint);
  return { server: url.href, folder: '/' + folder, username, ...(input.managed && { managed: true }),
    ...(fingerprint && { fingerprint }) };
}

function statusError(code) {
  const messages = {
    401: '认证失败，请检查用户名和应用密码。', 403: '没有权限，请检查远程目录的读写权限。',
    404: '找不到远程文件或目录，请检查 WebDAV 地址和目录。', 405: '服务器不支持此 WebDAV 操作，请检查服务地址或写入权限。',
    409: '远程目录不存在或文件冲突。', 412: '远程文件发生变化，请刷新后重试。',
    413: '文件超过服务器的大小限制。', 423: '远程文件已锁定，请稍后重试。',
    429: '服务器正在限制访问频率，请稍后重试。', 507: 'WebDAV 空间不足。',
  };
  if (code >= 300 && code < 400) return new SyncError('服务器要求跳转。请直接填写最终的 WebDAV 地址。');
  return Object.assign(new SyncError(messages[code] || 'WebDAV 响应异常（HTTP ' + code + '）。'), { status: code });
}

function children(node, name) {
  const found = [];
  for (let el = node?.firstChild; el; el = el.nextSibling) {
    if (el.namespaceURI === 'DAV:' && el.localName === name) found.push(el);
  }
  return found;
}

function parseListing(xml, requested, directory) {
  const invalid = new SyncError('未收到有效的 WebDAV 目录信息，请检查服务地址。');
  if (/<!DOCTYPE|<!ENTITY/i.test(xml) || (xml.match(/</g) || []).length > 80000) throw invalid;
  let root;
  try {
    root = new DOMParser({ onError() { throw invalid; } }).parseFromString(xml, 'application/xml').documentElement;
  } catch { throw invalid; }
  if (root?.namespaceURI !== 'DAV:' || root.localName !== 'multistatus') throw invalid;
  const base = decodedPath(requested.pathname);
  const entries = new Map();
  let self;
  for (const response of children(root, 'response')) {
    const href = children(response, 'href')[0]?.textContent.trim();
    if (!href || /[\\?#]|(?:^|\/)(?:\.|%2e){1,2}(?:\/|$)/i.test(href)) continue;
    let parts;
    try {
      const target = new URL(href, requested);
      if (target.origin !== requested.origin || target.username || target.password) continue;
      parts = decodedPath(target.pathname);
    } catch { continue; }
    if (parts.length > base.length + 1 || base.some((part, index) => part !== parts[index])) continue;
    const fields = new Map();
    for (const block of children(response, 'propstat')) {
      if (!/^HTTP\/\S+\s+2\d\d\b/i.test(children(block, 'status')[0]?.textContent.trim() || '')) continue;
      const prop = children(block, 'prop')[0];
      for (const key of ['resourcetype', 'getcontentlength', 'getetag', 'quota-available-bytes', 'current-user-privilege-set']) {
        const field = children(prop, key)[0];
        if (field) fields.set(key, field);
      }
    }
    if (!fields.has('resourcetype')) continue;
    const size = fields.get('getcontentlength')?.textContent.trim();
    const etag = fields.get('getetag')?.textContent.trim();
    const item = {
      name: parts.at(-1) || '', directory: children(fields.get('resourcetype'), 'collection').length > 0,
      bytes: /^\d{1,15}$/.test(size) ? Number(size) : null,
      etag: /^"[\x21\x23-\x7e]{0,256}"$/.test(etag) ? etag : '',
      ...(etag && /^[\w.-]{1,256}$/.test(etag) && { tagHint: '"' + etag + '"' }),
    };
    if (parts.length === base.length) {
      self = item;
      const quota = fields.get('quota-available-bytes')?.textContent.trim();
      if (item.directory && /^\d+$/.test(quota) && Number.isSafeInteger(Number(quota))) self.availableBytes = Number(quota);
      const privileges = fields.get('current-user-privilege-set');
      if (item.directory && privileges) {
        self.canAdd = children(privileges, 'privilege').some(privilege =>
          ['bind', 'write', 'all'].some(name => children(privilege, name).length > 0));
      }
    }
    else entries.set(item.name, item);
  }
  if (!self || (directory && !self.directory)) throw invalid;
  return { self, items: [...entries.values()] };
}

// Construct every URL locally. Server-provided hrefs are only used to extract direct child names.
// With Content-Length a fast server can close the connection before the file stream
// has finished its asynchronous EOF read. Hold at most the final chunk until EOF
// so pipeline can finish the request without reporting a spurious premature close.
async function* uploadChunks(source, expected) {
  let total = 0, last;
  for await (const chunk of source) {
    if (!chunk.length) continue;
    total += chunk.length;
    if (total > expected) throw new SyncError('上传内容超过预期大小，未提交。');
    if (total === expected) last = chunk;
    else yield chunk;
  }
  if (!last) throw new SyncError('上传内容不完整，未提交。');
  yield last;
}

export function webdavClient(settings, password, signal, trackTemporary) {
  let pinned;
  const root = settings.server + remotePath(settings.folder.slice(1)).map(part => encodeURIComponent(part) + '/').join('');
  const auth = 'Basic ' + Buffer.from(settings.username + ':' + password).toString('base64');
  const urlFor = (relative, directory = false) => {
    const suffix = remotePath(relative).map(encodeURIComponent).join('/');
    return new URL(root + suffix + (directory && suffix ? '/' : ''));
  };

  async function request(method, url, { headers, body, accept, read, timeout, cleanup = false }) {
    const deadline = AbortSignal.timeout(timeout ?? 30_000);
    const abort = cleanup ? deadline : AbortSignal.any([signal, deadline]);
    const transport = url.protocol === 'https:' ? https : http;
    let req, res, sending;
    try {
      abort.throwIfAborted();
      if (settings.fingerprint && !pinned) pinned = await pinnedCertificate(url, localFingerprint(url, settings.fingerprint), abort);
      req = transport.request(url, {
        method, signal: abort, agent: false, ...pinned, rejectUnauthorized: true,
        headers: { Authorization: auth, 'Accept-Encoding': 'identity', ...headers },
      });
      const received = new Promise((resolve, reject) => {
        req.once('response', incoming => {
          res = incoming;
          if (!accept.includes(res.statusCode)) reject(statusError(res.statusCode));
          else resolve();
        });
        req.on('error', reject);
        req.setTimeout(30_000, () => req.destroy(new SyncError('WebDAV 连接超时，请稍后重试。')));
      });
      if (body && !Buffer.isBuffer(body)) sending = pipeline(body, req, { signal: abort });
      else req.end(body);
      await Promise.all([received, sending]);
      return read ? await read(res) : res.statusCode;
    } catch (error) {
      if (error instanceof SyncError || ['ENOSPC', 'EACCES', 'EROFS'].includes(error.code)) throw error;
      if (deadline.aborted) throw new SyncError('WebDAV 连接超时，请稍后重试。');
      if (/CERT|TLS|SSL|SELF_SIGNED/.test(error.code)) throw new SyncError('服务器证书验证失败，请检查地址和 HTTPS 证书。');
      throw new SyncError('WebDAV 连接失败或传输中断，请检查网络和服务器地址。');
    } finally {
      res?.destroy();
      req?.destroy();
      // An early HTTP rejection must stop the source stream before its file handle closes.
      await sending?.catch(() => {});
    }
  }

  async function inspect(relative, { directory = false, list = false, optional = false, permissions = false } = {}) {
    const url = urlFor(relative, directory);
    const body = directory ? (permissions ? connectionProperties : directoryProperties) : properties;
    const listing = await request('PROPFIND', url, {
      headers: { Depth: list ? '1' : '0', 'Content-Type': 'application/xml; charset=utf-8', 'Content-Length': body.length },
      body, accept: optional ? [207, 404] : [207],
      async read(res) {
        if (res.statusCode === 404) return null;
        const buffers = [];
        let bytes = 0;
        for await (const chunk of res) {
          bytes += chunk.length;
          if (bytes > maxXml) throw new SyncError('远程目录过大，请分到更小的子目录后重试。');
          buffers.push(chunk);
        }
        return parseListing(Buffer.concat(buffers).toString('utf8'), url, directory);
      },
    });
    // WsgiDAV may omit the quotes on DAV:getetag. Require independent confirmation
    // from the HTTP header before using it for If-Match, deduplication or Range.
    const item = listing?.self;
    if (item?.tagHint && !item.directory && item.bytes !== null) {
      await request('HEAD', url, {
        accept: [200, 403, 405, 501],
        read(res) {
          if (res.statusCode === 200 && res.headers.etag === item.tagHint &&
              res.headers['content-length'] === String(item.bytes)) item.etag = item.tagHint;
        },
      });
    }
    return listing;
  }

  function get(relative, info, read, offset = 0) {
    if (offset && (!info.etag || !Number.isSafeInteger(offset) || offset < 0 || offset >= info.bytes)) {
      throw new SyncError('断点信息无效，请重新下载。');
    }
    return request('GET', urlFor(relative), {
      headers: { ...(info.etag && { 'If-Match': info.etag }), ...(offset && { Range: 'bytes=' + offset + '-' }) },
      accept: offset ? [200, 206] : [200], timeout: 3_600_000,
      read(res) {
        if (/^(text\/html|application\/xhtml)/i.test(res.headers['content-type'])
            || (res.headers['content-encoding'] && res.headers['content-encoding'] !== 'identity')) {
          throw new SyncError('服务器未返回原始电子书文件，请检查 WebDAV 地址。');
        }
        const start = res.statusCode === 206 ? offset : 0;
        if (start && res.headers['content-range'] !== 'bytes ' + start + '-' + (info.bytes - 1) + '/' + info.bytes) {
          throw Object.assign(new SyncError('服务器返回了错误的续传范围。'), { invalidRange: true });
        }
        const length = Number(res.headers['content-length']);
        if ((info.bytes !== null && Number.isFinite(length) && length + start !== info.bytes)
            || (info.etag && res.headers.etag && res.headers.etag !== info.etag)) throw statusError(412);
        return read(res, info.bytes ?? (Number.isFinite(length) ? length : null), start);
      },
    });
  }

  async function releaseTemporary(name, etag, immediate = false) {
    if (!/^\.zlibraryno-[a-f0-9-]{36}\.part$/.test(name)
        || (!immediate && !/^"[\x21\x23-\x7e]{0,256}"$/.test(etag))) throw new SyncError('无法确认临时文件归属。');
    if (!immediate) {
      const info = await inspect(name, { optional: true });
      if (!info || info.self.directory || info.self.etag !== etag) return;
    }
    await request('DELETE', urlFor(name), {
      headers: etag ? { 'If-Match': etag } : {}, accept: [200, 202, 204, 404, 412], cleanup: immediate, timeout: 3000,
    });
  }

  async function upload(relative, body, bytes, verify) {
    const tempName = '.zlibraryno-' + randomUUID() + '.part';
    const temporary = urlFor(tempName);
    let created = false, etag = '';
    try {
      await request('PUT', temporary, {
        headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': bytes, 'If-None-Match': '*' },
        body: Buffer.isBuffer(body) ? body : uploadChunks(body, bytes),
        accept: [200, 201, 204], timeout: 3_600_000,
      });
      created = true;
      const { self } = await inspect(tempName);
      etag = self.etag;
      if (self.directory || (self.bytes !== null && self.bytes !== bytes)) throw new SyncError('服务器暂存文件大小不符，未提交。');
      if (etag) await trackTemporary?.(tempName, etag);
      await verify(tempName, self);
      const result = await request('MOVE', temporary, {
        headers: { Destination: urlFor(relative).href, Overwrite: 'F', ...(etag && { 'If-Match': etag }) },
        accept: [200, 201, 204, 412],
      });
      if (result === 412) return false;
      created = false;
      return { etag };
    } finally {
      if (created) {
        try { await releaseTemporary(tempName, etag, true); created = false; }
        catch { /* Keep the confirmed strong validator for the next manual transfer. */ }
      }
      if (!created && etag) await trackTemporary?.(tempName, null);
    }
  }

  const knownFolders = new Set();
  async function ensureFolder(relative) {
    let folder = '';
    for (const part of remotePath(relative)) {
      folder = folder ? folder + '/' + part : part;
      if (knownFolders.has(folder)) continue;
      if (!await inspect(folder, { directory: true, optional: true })) {
        const status = await request('MKCOL', urlFor(folder, true), { accept: [201, 405, 409] });
        // Another device may have created this collection between the two requests.
        if (status !== 201 && !await inspect(folder, { directory: true, optional: true })) throw statusError(status);
      }
      knownFolders.add(folder);
    }
  }
  return { inspect, get, upload, releaseTemporary, ensureFolder };
}

export function checkRemoteSpace(directory, bytes) {
  if (directory.availableBytes !== undefined && bytes > directory.availableBytes) throw new SyncError('WebDAV 空间不足，未上传文件。');
}

// Staging files always live at the configured root, including in managed mode.
export function bookSpace(client, settings = {}) {
  if (!settings.managed) return client;
  return {
    async inspect(relative, options) {
      if (relative) return client.inspect('Books/' + relative, options);
      const books = await client.inspect('Books', { ...options, optional: true });
      if (books) return books;
      const { self } = await client.inspect('', { directory: true, permissions: options?.permissions });
      return { self, items: [], missing: true };
    },
    get(relative, ...args) {
      return client.get(/^\.zlibraryno-[a-f0-9-]{36}\.part$/.test(relative) ? relative : 'Books/' + relative, ...args);
    },
    async upload(relative, ...args) {
      await client.ensureFolder('Books');
      return client.upload('Books/' + relative, ...args);
    },
  };
}
