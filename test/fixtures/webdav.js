import { createServer } from 'node:http';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { startLibrary } from '../../src/server.js';

export async function webdavFixture() {
  const temp = await realpath(tmpdir());
  const root = await mkdtemp(path.join(temp, 'zlib-webdav-'));
  const requests = [], services = [], secrets = new Map();
  const credentials = {
    async seal(value) { const key = randomUUID(); secrets.set(key, value); return key; },
    async open(key) { return secrets.get(key); },
  };
  const prefix = '/dav/我的书/';
  const files = new Map([['', null], ['子目录/', null]]);
  const faults = {};
  const etag = bytes => (faults.weak ? 'W/' : '') + '"' + createHash('sha256').update(bytes).digest('hex') + '"';
  function entry(key, content) {
    const href = (prefix + key).split('/').map(encodeURIComponent).join('/');
    const privileges = content === null && faults.privileges ? '<D:current-user-privilege-set>' +
      faults.privileges.map(name => '<D:privilege><D:' + name + '/></D:privilege>').join('') + '</D:current-user-privilege-set>' : '';
    const props = content === null ? '<D:resourcetype><D:collection/></D:resourcetype>' + privileges +
      (faults.quota === undefined ? '' : '<D:quota-available-bytes>' + faults.quota + '</D:quota-available-bytes>') :
      '<D:resourcetype/><D:getcontentlength>' + content.length + '</D:getcontentlength><D:getetag>' + etag(content) + '</D:getetag>';
    return '<D:response><D:href>' + href + '</D:href><D:propstat><D:prop>' + props +
      '</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>';
  }
  const server = createServer(async (req, res) => {
    const url = decodeURIComponent(req.url);
    const key = url.slice(prefix.length);
    const { method, headers } = req;
    requests.push({ method, key, depth: headers.depth, overwrite: headers.overwrite, create: headers['if-none-match'],
      range: headers.range, match: headers['if-match'] });
    const send = (status, content) => { res.writeHead(status); res.end(content); };
    if (headers.authorization !== 'Basic ' + Buffer.from('reader:test-application-password').toString('base64')) return send(401);
    if (faults.redirect) { res.setHeader('Location', '/other'); return send(302); }
    if (!url.startsWith(prefix)) return send(404);
    if (method === 'MKCOL') {
      if (faults.noMkcol) return send(403);
      if (files.has(key)) return send(405);
      if (!key.endsWith('/') || !files.has(key.replace(/[^/]+\/$/, ''))) return send(409);
      files.set(key, null);
      return send(201);
    }
    if (method === 'PUT') {
      if (files.has(key)) return send(412);
      const chunks = [];
      try { for await (const chunk of req) chunks.push(chunk); }
      catch { return; }
      const received = Buffer.concat(chunks);
      if (faults.corrupt) received[0] ^= 1;
      files.set(key, received);
      return send(201);
    }
    if (!files.has(key)) return send(404);
    const value = files.get(key);
    if (method === 'PROPFIND') {
      if (faults.rejectAclProperty) {
        let body = '';
        for await (const part of req) body += part;
        if (body.includes('current-user-privilege-set')) return send(403);
      }
      let children = '';
      if (headers.depth === '1') {
        for (const [name, content] of files) {
          if (name !== key && name.startsWith(key) && !name.slice(key.length).replace(/\/$/, '').includes('/')) children += entry(name, content);
        }
      }
      return send(207, faults.xml || '<D:multistatus xmlns:D="DAV:">' + entry(key, value) + children + (faults.extra || '') + '</D:multistatus>');
    }
    if (method === 'GET' && value) {
      if (headers['if-match'] && headers['if-match'] !== etag(value)) return send(412);
      if (headers.range && !faults.ignoreRange) {
        const offset = Number(headers.range.slice(6, -1));
        if (offset >= value.length) return send(416);
        const start = faults.badRange ? offset - 1 : offset;
        res.setHeader('Content-Range', 'bytes ' + start + '-' + (value.length - 1) + '/' + value.length);
        res.setHeader('Content-Length', value.length - start);
        return send(206, value.subarray(start));
      }
      res.setHeader('Content-Length', value.length);
      if (faults.stall) { res.write(value.subarray(0, faults.prefix ?? 1)); return; }
      if (faults.drop) { res.write(value.subarray(0, 1)); setTimeout(() => res.destroy(), 10); return; }
      return send(200, value);
    }
    if (method === 'MOVE') {
      if (headers['if-match'] && headers['if-match'] !== etag(value)) return send(412);
      if (faults.forbidden) return send(403);
      const target = decodeURIComponent(new URL(headers.destination).pathname).slice(prefix.length);
      if (!files.has(target.slice(0, target.lastIndexOf('/') + 1))) return send(409);
      if (faults.race) { files.set(target, faults.race); delete faults.race; }
      if (files.has(target)) return send(412);
      files.set(target, value);
      files.delete(key);
      return send(201);
    }
    if (method === 'DELETE' && key.endsWith('.part')) {
      if (faults.noCleanup) return send(503);
      if (headers['if-match'] && headers['if-match'] !== etag(value)) return send(412);
      files.delete(key);
      return send(204);
    }
    send(405);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const config = { server: 'http://127.0.0.1:' + server.address().port + '/dav/', folder: '/我的书', username: 'reader', password: 'test-application-password' };
  async function start(name, { isWifi, allowExports = false } = {}) {
    const dataDir = path.join(root, name, 'data');
    const defaultDirectory = path.join(root, name, 'books');
    const service = await startLibrary({ dataDir, defaultDirectory, webdavCredentials: credentials, webdavWifi: isWifi, allowExports });
    services.push(service);
    async function api(route = 'webdav', data) {
      const response = await fetch(service.origin + '/api/' + route, data ? {
        method: 'POST', headers: { 'x-local-client': '1', 'Content-Type': 'application/json' }, body: JSON.stringify(data),
      } : {});
      const result = await response.json();
      if (!response.ok) throw new Error(result.error);
      return result;
    }
    return { service, dataDir, defaultDirectory, api };
  }
  async function close() {
    await Promise.all(services.map(s => s.close()));
    server.closeAllConnections();
    server.close();
    if (path.dirname(await realpath(root)) === temp && path.basename(root).startsWith('zlib-webdav-')) {
      await rm(root, { recursive: true, force: true, maxRetries: 3 });
    }
  }
  return { start, files, faults, config, requests, close };
}
