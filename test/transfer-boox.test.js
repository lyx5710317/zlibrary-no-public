import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm, rmdir, writeFile } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createBooxTransfer, normalizeBooxTarget } from '../src/transfer-boox.js';

const target = { url: 'http://192.168.1.20:8085' };

test('BOOX requires a literal private device address', () => {
  assert.deepEqual(normalizeBooxTarget({ url: ` ${target.url}/ ` }), target);
  assert.equal(normalizeBooxTarget({ url: 'http://[fd12::1]:8085' }).url, 'http://[fd12::1]:8085');
  for (const url of [
    'http://boox.local:8085', 'http://127.0.0.1:8085', 'http://1.1.1.1:8085', 'http://[::1]:8085',
    'http://0254.16.1.1:8085', 'http://192.168.1.20:0', 'http://192.168.1.20:8085/#',
    'http://192.168.1.20:8085/api/device', 'http://user@192.168.1.20:8085', 'http:///192.168.1.20:8085',
  ]) assert.throws(() => normalizeBooxTarget({ url }), /局域网地址/);
});

test('BOOX streams a named file and checks the device response before reporting delivery', async t => {
  const destination = await mkdtemp(path.join(tmpdir(), 'boox-transfer-'));
  const content = Buffer.from('电子书\n'.repeat(20000));
  const file = path.join(destination, '示例.txt');
  t.after(async () => {
    await rm(file, { force: true });
    await rmdir(destination);
  });
  await writeFile(file, content);
  const book = { file, filename: '示例.txt', format: 'TXT', bytes: content.length };
  let probeBody = { deviceName: 'Test BOOX' };
  let behavior = 'success';
  const paths = [];
  let requestHeaders;
  let uploaded;
  const server = createServer(async (req, res) => {
    paths.push(`${req.method} ${req.url}`);
    if (req.url === '/api/device') return res.end(JSON.stringify(probeBody));
    requestHeaders = req.headers;
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    uploaded = Buffer.concat(chunks);
    switch (behavior) {
      case 'rejected': return res.end(JSON.stringify({ successful: false, message: 'raw remote error' }));
      case 'redirected': return res.writeHead(307, { Location: '/elsewhere' }).end();
      case 'disconnected': return res.destroy();
      default: return res.end(JSON.stringify({ successful: true, message: '/storage/emulated/0/Books/示例.txt' }));
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  const { port } = server.address();
  const transfer = createBooxTransfer({ requestImpl(url, options, callback) {
    assert.equal(url.origin, target.url);
    return request(`http://127.0.0.1:${port}${url.pathname}`, options, callback);
  } });
  assert.deepEqual(await transfer.test(target), { status: 'ready', message: '已连接 BOOXDrop（Test BOOX）' });
  assert.equal((await transfer.send(target, book)).status, 'sent');
  assert.equal(Number(requestHeaders['content-length']), uploaded.length);
  const boundary = requestHeaders['content-type'].split('boundary=')[1];
  const header = Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="示例.txt"\r\nContent-Type: application/octet-stream\r\n\r\n`);
  assert.deepEqual(uploaded, Buffer.concat([header, content, Buffer.from(`\r\n--${boundary}--\r\n`)]));

  behavior = 'rejected';
  await assert.rejects(transfer.send(target, book), error => /BOOXDrop 拒绝上传/.test(error.message) && !error.message.includes('raw remote error'));
  behavior = 'redirected';
  assert.equal((await transfer.send(target, book)).status, 'unconfirmed');
  assert.ok(!paths.includes('POST /elsewhere'));
  behavior = 'disconnected';
  assert.equal((await transfer.send(target, book)).status, 'unconfirmed');

  probeBody = { unrelated: true };
  const previousPosts = paths.filter(entry => entry.startsWith('POST ')).length;
  await assert.rejects(transfer.send(target, book), /未返回可识别/);
  assert.equal(paths.filter(entry => entry.startsWith('POST ')).length, previousPosts);
});
