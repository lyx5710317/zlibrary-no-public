import http from 'node:http';
import https from 'node:https';
import { X509Certificate } from 'node:crypto';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { once } from 'node:events';
import { PNG } from 'pngjs';
import qrcode from 'qrcode-generator';
import { opdsInterfaces, allowedReader } from '../src/opds.js';
import { createSiteTrust, defaultSite } from '../src/site-trust.js';
import { createBridge, locateDesktop } from './pwa-bridge.mjs';
import { bookRoutes } from './pwa-books.mjs';
import { phoneTls } from './pwa-phone.mjs';
import { sampleBook } from './pwa-sample.mjs';
import { iphonePackage } from './iphone.mjs';

const files = {
  'index.html': 'text/html; charset=utf-8', 'app.js': 'text/javascript; charset=utf-8',
  'style.css': 'text/css; charset=utf-8', 'manifest.json': 'application/manifest+json',
  'sw.js': 'text/javascript; charset=utf-8', 'pickup.js': 'text/javascript; charset=utf-8',
  'send.html': 'text/html; charset=utf-8', 'send.css': 'text/css; charset=utf-8',
  'send.js': 'text/javascript; charset=utf-8', 'delivery.js': 'text/javascript; charset=utf-8',
};
const root = new URL('../pwa/', import.meta.url);

// Neither QR contains an account, query or pairing grant.
function qrCode(value) {
  const qr = qrcode(0, 'M');
  qr.addData(value);
  qr.make();
  const scale = 8, edge = qr.getModuleCount(), width = (edge + 8) * scale;
  const image = new PNG({ width, height: width });
  image.data.fill(255);
  for (let row = 0; row < edge; row++) for (let col = 0; col < edge; col++) {
    if (!qr.isDark(row, col)) continue;
    for (let y = 0; y < scale; y++) for (let x = 0; x < scale; x++) {
      const offset = ((row + 4) * scale + y) * width + (col + 4) * scale + x;
      image.data.writeUInt32BE(0x000000ff, offset * 4);
    }
  }
  return PNG.sync.write(image);
}

async function assets() {
  const list = new Map();
  for (const [name, type] of Object.entries(files)) list.set('/' + name, [type, await readFile(new URL(name, root))]);
  const source = PNG.sync.read(await readFile(new URL('../desktop/app-icon.png', import.meta.url)));
  for (const size of [180, 192, 512]) {
    const icon = new PNG({ width: size, height: size });
    for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
      const offset = Math.floor(y * source.height / size) * source.width + Math.floor(x * source.width / size);
      icon.data.writeUInt32BE(source.data.readUInt32BE(4 * offset), 4 * (y * size + x));
    }
    list.set('/icon-' + size + '.png', ['image/png', PNG.sync.write(icon)]);
  }
  return list;
}

async function siteInfo() {
  const desktop = await locateDesktop();
  const trust = await createSiteTrust({ dataDir: desktop?.dir || fileURLToPath(new URL('../.data/live', import.meta.url)) });
  const { status, expiresAt } = trust.inspect(defaultSite);
  return { site: status === 'verified' ? defaultSite : null, expiresAt };
}

export async function exportStatic(destination) {
  const entries = await assets();
  const site = await siteInfo();
  if (!site.site) throw new Error('站点名单已过期或站点已撤销，无法生成静态版。');
  await mkdir(destination, { recursive: true });
  // Serve the transfer UI at the static root without a redirect racing SW activation.
  entries.set('/login.html', entries.get('/index.html'));
  entries.set('/index.html', entries.get('/send.html'));
  for (const [name, [, data]] of entries) await writeFile(new URL(name.slice(1), destination), data);
  await writeFile(new URL('site.json', destination), JSON.stringify({ ...site, role: 'static' }));
  await writeFile(new URL('catalog.json', destination), JSON.stringify({ ...site, role: 'static' }));
  await writeFile(new URL('sample.epub', destination), (await sampleBook()).file);
  await writeFile(new URL('safari-home.png', destination), qrCode(defaultSite + '/'));
}

function reply(res, status, data, type = 'application/json; charset=utf-8') {
  const body = Buffer.isBuffer(data) ? data : JSON.stringify(data);
  res.writeHead(status, { 'Content-Type': type, 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}

export async function startPwa({ port = 3766, lan, bridge = createBridge(), getSite = siteInfo } = {}) {
  const entries = await assets();
  const listeners = [];
  let mobile, phoneServer, sample, packagePromise;
  const packagePath = '/ZlibraryNo-iPhone.zip';
  const visits = {};
  function stop(server) {
    return new Promise(resolve => {
      server.close(resolve);
      server.closeAllConnections();
    });
  }
  async function close() {
    await Promise.all(listeners.splice(0).map(stop));
  }
  async function listen(binding, tls, hostname, requested) {
    const local = !tls;
    let origin;
    const handle = async (req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Referrer-Policy', 'no-referrer');
      res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
      res.setHeader('Content-Security-Policy', "default-src 'self'; connect-src 'self' " + defaultSite +
        "; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; object-src 'none'; form-action 'none'");
      if (!origin || !allowedReader(binding, req.socket.remoteAddress) ||
          req.headers.host !== new URL(origin).host || (req.headers.origin && req.headers.origin !== origin)) {
        return reply(res, 403, { error: 'forbidden' });
      }
      if (req.method === 'GET') {
        const name = req.url.split('?')[0];
        const entry = entries.get(name === '/' ? '/index.html' : name);
        if (entry) return reply(res, 200, entry[1], entry[0]);
        if (name === packagePath || (local && (name === '/safari-home.png' || name === '/desk/iphone-code.png'))) {
          const { site, expiresAt } = await getSite();
          if (site !== defaultSite || !(Date.parse(expiresAt) > Date.now())) return reply(res, 404, { error: 'missing' });
          if (name === '/safari-home.png') return reply(res, 200, qrCode(site + '/'), 'image/png');
          if (name === '/desk/iphone-code.png') {
            if (!mobile) return reply(res, 404, { error: 'missing' });
            return reply(res, 200, qrCode(mobile.url + packagePath), 'image/png');
          }
          // The optional phone download includes only the distributable Safari bundle.
          const pkg = await (packagePromise ??= iphonePackage().catch(error => { packagePromise = null; throw error; }));
          if (Date.parse(pkg.expiresAt) <= Date.now()) {
            packagePromise = null;
            return reply(res, 404, { error: 'missing' });
          }
          res.setHeader('Content-Disposition', 'attachment; filename="ZlibraryNo-iPhone.zip"');
          return reply(res, 200, pkg.archive, 'application/zip');
        }
        if (name === '/catalog.json') {
          const { site, expiresAt } = await getSite();
          return reply(res, 200, { site, expiresAt, role: local ? 'desktop' : 'phone' });
        }
        if (name === '/sample.epub' || name === '/sample.json') {
          const book = await (sample ??= sampleBook());
          if (name === '/sample.json') return reply(res, 200, book.meta);
          res.setHeader('Content-Disposition', 'attachment; filename="sample.epub"');
          return reply(res, 200, book.file, 'application/epub+zip');
        }
        if (local && name === '/desk/phone.cer' && mobile?.trust && req.headers['sec-fetch-site'] !== 'cross-site') {
          res.setHeader('Content-Disposition', 'attachment; filename="' + mobile.trust.filename + '"');
          return reply(res, 200, lan.root, 'application/pkix-cert');
        }
        if (name === '/site.json') {
          const info = await getSite();
          return reply(res, 200, { ...info, role: local ? 'desktop' : 'phone', ...(local && { mobile }) });
        }
      }
      if (req.method !== 'POST') return reply(res, 404, { error: 'missing' });
      if (req.headers.origin !== origin || req.headers['x-zlibraryno'] !== 'pwa' ||
          req.headers['sec-fetch-site'] === 'cross-site' || req.headers['transfer-encoding']) {
        return reply(res, 403, { error: 'forbidden' });
      }
      const size = Number(req.headers['content-length'] ?? 0);
      let input, controller;
      if (['/search', '/details', '/download'].includes(req.url)) {
        if (!size || size > 1024 || req.headers['content-type'] !== 'application/json') {
          return reply(res, 400, { error: 'bad-query' });
        }
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        try { input = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
        catch { return reply(res, 400, { error: 'bad-query' }); }
      } else if (size !== 0) return reply(res, 403, { error: 'forbidden' });
      // These unpaired LAN notices only power a local setup checklist, never permissions.
      if (!local && ['/phone/browser', '/phone/standalone', '/phone/sample'].includes(req.url)) {
        visits[req.url.slice(7)] = Date.now();
        return reply(res, 200, {});
      }
      if (local && mobile && req.url === '/desk/visits') return reply(res, 200, visits);
      if (local && mobile && req.url === '/desk/close-lan') {
        mobile = undefined;
        listeners.splice(listeners.indexOf(phoneServer), 1);
        await Promise.all([stop(phoneServer), bridge('/desk/revoke', true, req.headers)]);
        return reply(res, 200, { closed: true });
      }
      if (req.url === '/search' || bookRoutes.has(req.url)) {
        controller = new AbortController();
        res.once('close', () => controller.abort());
      }
      if (local && req.url === '/desk/stop-pwa') {
        res.once('finish', () => setImmediate(() => void close()));
        return reply(res, 200, { stopped: true });
      }
      const [status, data, type] = await bridge(req.url, local, req.headers, input, controller?.signal);
      if (type) res.setHeader('Content-Disposition', 'attachment');
      if (!res.destroyed) reply(res, status, data, type);
    };
    const server = tls ? https.createServer(tls) : http.createServer();
    server.on('request', (req, res) => handle(req, res).catch(() => reply(res, 503, { error: 'failed' })));
    server.requestTimeout = 10000;
    server.headersTimeout = 10000;
    server.maxConnections = 24;
    server.listen(requested, binding.address);
    await once(server, 'listening');
    listeners.push(server);
    if (!local) phoneServer = server;
    origin = new URL((local ? 'http://' : 'https://') + hostname + ':' + server.address().port).origin;
    return origin;
  }
  try {
    if (lan) {
      const binding = opdsInterfaces().find(item => item.address === lan.address && item.address !== '127.0.0.1');
      if (!binding || !lan.cert || !lan.key) throw new Error('请指定本机私有 IPv4 网卡、HTTPS 证书与私钥。');
      const host = lan.host || binding.address;
      const cert = new X509Certificate(lan.cert);
      if (!(host === binding.address ? cert.checkIP(host) : /^[a-zA-Z0-9.-]+$/.test(host) && cert.checkHost(host)) ||
          Date.parse(cert.validFrom) > Date.now() || Date.parse(cert.validTo) <= Date.now()) {
        throw new Error('HTTPS 证书已失效或与手机访问地址不符。');
      }
      const url = await listen(binding, { cert: lan.cert, key: lan.key, minVersion: 'TLSv1.2' }, host, port);
      const qr = qrcode(0, 'M');
      qr.addData(url + '/send.html');
      qr.make();
      mobile = { url, qr: qr.createDataURL(6), expires: Date.parse(cert.validTo) };
      if (lan.root) {
        const issuer = new X509Certificate(lan.root);
        if (!issuer.ca || !issuer.raw.equals(lan.root) || !cert.verify(issuer.publicKey)) throw new Error('测试证书签发者不匹配。');
        mobile.trust = { name: issuer.subject.replace(/^CN=/, ''), fingerprint: issuer.fingerprint256,
          filename: 'ZlibraryNo-' + issuer.fingerprint256.replaceAll(':', '').slice(0, 10) + '.cer' };
      }
    }
    const origin = await listen({ address: '127.0.0.1' }, null, '127.0.0.1', port);
    return { origin, close };
  } catch (error) { await close(); throw error; }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv.includes('--static')) {
    const destination = new URL('../out/pwa-login/', import.meta.url);
    await exportStatic(destination);
    console.log('下载与传书静态版已生成于 ' + fileURLToPath(destination));
  } else {
    const { PWA_ADDRESS: address, PWA_HOST: host, PWA_CERT, PWA_KEY, PWA_PORT } = process.env;
    const port = Number(PWA_PORT || 3766);
    if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('PWA_PORT 必须为 1024 至 65535。');
    if (process.argv.includes('--stop')) {
      const origin = 'http://127.0.0.1:' + port;
      const response = await fetch(origin + '/desk/stop-pwa', {
        method: 'POST', headers: { Origin: origin, 'X-ZlibraryNo': 'pwa' }, redirect: 'error',
        signal: AbortSignal.timeout(3000),
      }).catch(() => null);
      if (response?.ok && (await response.json()).stopped) console.log('验证服务已停止。');
      else console.log('未找到运行中的验证服务，请核对 PWA_PORT。');
      process.exit(0);
    }
    const auto = process.argv.includes('--phone') && !PWA_CERT && !PWA_KEY && !host;
    if (!auto && (address || host || PWA_CERT || PWA_KEY) && !(address && PWA_CERT && PWA_KEY)) {
      throw new Error('自备证书需要 PWA_ADDRESS、PWA_CERT 和 PWA_KEY。');
    }
    const lan = auto ? await phoneTls(address) : address && { address, host, cert: await readFile(PWA_CERT), key: await readFile(PWA_KEY) };
    const service = await startPwa({ port, lan });
    console.log('ZlibraryNo 登录验证  ' + service.origin + '/');
    console.log(lan ? '使用电脑页面生成一次性配对码。' : '仅本机可用，未开放局域网端口。');
    for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => void service.close());
  }
}
