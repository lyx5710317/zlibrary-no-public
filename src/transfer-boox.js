import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { Agent, request } from 'node:http';
import { isIP } from 'node:net';
import { Readable } from 'node:stream';

const formats = new Set(['EPUB', 'PDF', 'MOBI', 'AZW3', 'TXT', 'DJVU', 'FB2']);
const deviceTimeout = 5000;
const uploadTimeout = 600000;
const idleTimeout = 30000;
const responseLimit = 32768;
const disconnected = '无法连接 BOOXDrop。请确认两台设备在同一网络、BOOXDrop 已开启且地址正确。';
const incompatible = '此地址未返回可识别的 BOOXDrop 设备信息。请检查设备地址，或打开设备传书网页。';
const unconfirmed = 'BOOX 未确认传输结果。请先检查设备的「接收」，再决定是否重发。';

function isPrivateAddress(hostname) {
  const address = hostname.replace(/^\[|\]$/g, '');
  if (isIP(address) === 6) return /^f[cd]/i.test(address);
  if (isIP(address) !== 4) return false;
  const [first, second] = address.split('.').map(Number);
  return first === 10 || (first === 172 && second >= 16 && second <= 31) || (first === 192 && second === 168);
}

export function normalizeBooxTarget(input) {
  const address = typeof input?.url === 'string' ? input.url.trim() : '';
  const match = /^http:\/\/(\d{1,3}(?:\.\d{1,3}){3}|\[[\da-f:]+\])(?::\d{1,5})?\/?$/i.exec(address);
  const url = match && URL.canParse(address) ? new URL(address) : null;
  if (!url || !isIP(match[1].replace(/^\[|\]$/g, '')) || !isPrivateAddress(url.hostname) || url.port === '0') {
    throw new Error('请输入设备上显示的 BOOXDrop 局域网地址，例如 http://192.168.1.20:8085');
  }
  return { url: url.origin };
}

async function readResponse(response) {
  const status = response.statusCode;
  if (status < 200 || status >= 300) {
    response.destroy();
    return { status, value: null };
  }
  const chunks = [];
  let bytes = 0;
  for await (const chunk of response) {
    bytes += chunk.length;
    if (bytes > responseLimit) throw new Error('BOOXDrop 响应过大');
    chunks.push(chunk);
  }
  try {
    return { status, value: JSON.parse(Buffer.concat(chunks).toString('utf8')) };
  } catch {
    return { status, value: null };
  }
}

function timeoutSignal(signal, timeout) {
  const timer = AbortSignal.timeout(timeout);
  return signal ? AbortSignal.any([signal, timer]) : timer;
}

export function createBooxTransfer({ requestImpl = request } = {}) {
  // A separate agent keeps local transfers off the system or download proxy.
  const agent = new Agent({ keepAlive: false });

  function requestDevice(url, { signal, headers, body, onConnect } = {}) {
    return new Promise((resolve, reject) => {
      const req = requestImpl(url, { agent, signal, method: body ? 'POST' : 'GET', headers }, response => {
        readResponse(response).then(result => resolve({ ...result, uploadFinished: req.writableFinished }), reject);
      });
      req.once('error', reject);
      req.setTimeout(idleTimeout, () => req.destroy(new Error('BOOXDrop 连接超时')));
      if (!body) {
        req.end();
        return;
      }
      req.once('socket', socket => {
        if (socket.connecting) socket.once('connect', onConnect);
        else onConnect();
      });
      req.once('close', () => body.destroy());
      body.once('error', error => req.destroy(error));
      body.pipe(req);
    });
  }

  async function probe(url, signal) {
    let response;
    try {
      response = await requestDevice(new URL('/api/device', url), { signal: timeoutSignal(signal, deviceTimeout) });
    } catch (error) {
      throw new Error(signal?.aborted ? 'BOOXDrop 连接检查已取消' : disconnected, { cause: error });
    }
    const { value } = response;
    const name = [value?.deviceName, value?.model].find(item => typeof item === 'string' && item.trim());
    if (!name) throw new Error(incompatible);
    return name.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 100);
  }

  async function test(target, { signal } = {}) {
    const { url } = normalizeBooxTarget(target);
    const deviceName = await probe(url, signal);
    return { status: 'ready', message: deviceName ? `已连接 BOOXDrop（${deviceName}）` : '已连接 BOOXDrop' };
  }

  async function send(target, book, { signal } = {}) {
    const { url } = normalizeBooxTarget(target);
    if (!formats.has(book.format)) throw new Error('BOOXDrop 不支持当前书籍格式');
    if (typeof book.filename !== 'string' || !book.filename || /[\\/\u0000-\u001f\u007f]/u.test(book.filename)) {
      throw new Error('本地书籍文件名无法用于传书');
    }
    await probe(url, signal);
    const handle = await open(book.file, constants.O_RDONLY | (constants.O_NOFOLLOW || 0))
      .catch(error => { throw new Error('无法读取本地书籍文件，请检查文件是否已移动', { cause: error }); });
    let connected = false;
    let body;
    let response;
    try {
      const info = await handle.stat();
      if (!info.isFile() || !info.size || info.size !== book.bytes) throw new Error('本地书籍文件已变化，请重新选择后发送');
      if (signal?.aborted) throw new Error('BOOX 传书已取消');
      const boundary = `BooxDrop-${randomUUID()}`;
      const filename = book.filename.replaceAll('"', '%22');
      const prefix = Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: application/octet-stream\r\n\r\n`);
      const suffix = Buffer.from(`\r\n--${boundary}--\r\n`);
      body = Readable.from((async function* () {
        yield prefix;
        let uploaded = 0;
        for await (const chunk of handle.createReadStream({ start: 0, end: info.size - 1, autoClose: false })) {
          uploaded += chunk.length;
          yield chunk;
        }
        if (uploaded !== info.size) throw new Error('传书期间本地文件大小发生变化');
        yield suffix;
      })(), { objectMode: false });
      try {
        response = await requestDevice(new URL('/api/storage/upload', url), {
          body,
          headers: { 'Content-Type': `multipart/form-data; boundary=${boundary}`, 'Content-Length': prefix.length + info.size + suffix.length },
          signal: timeoutSignal(signal, uploadTimeout),
          onConnect() { connected = true; },
        });
      } catch (error) {
        if (connected) return { status: 'unconfirmed', message: unconfirmed };
        throw new Error(signal?.aborted ? 'BOOX 传书已取消' : disconnected, { cause: error });
      }
    } finally {
      body?.destroy();
      await handle.close();
    }
    const { status, value, uploadFinished } = response;
    if (value?.successful === true && uploadFinished) return { status: 'sent', message: '已传到 BOOX，请在设备的「接收」中查看' };
    if (value?.successful === false || (status >= 400 && status < 500) || status === 507) {
      throw new Error('BOOXDrop 拒绝上传。请检查设备存储空间，或打开设备传书网页重试。');
    }
    return { status: 'unconfirmed', message: unconfirmed };
  }

  return { test, send };
}
