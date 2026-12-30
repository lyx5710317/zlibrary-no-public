import { net, session } from 'electron';

// Only expose the failure class. Chromium errors can include a signed URL.
function networkFailure(error) {
  const kind = /net::ERR_([A-Z0-9_]+)/.exec(error?.message)?.[1] || '';
  let code;
  if (kind.startsWith('CERT_')) code = 'UNABLE_TO_VERIFY_LEAF_SIGNATURE';
  else if (kind === 'NAME_NOT_RESOLVED') code = 'ENOTFOUND';
  else if (kind === 'CONNECTION_REFUSED') code = 'ECONNREFUSED';
  else if (kind.endsWith('TIMED_OUT')) code = 'ETIMEDOUT';
  else if (['PROXY_CONNECTION_FAILED', 'TUNNEL_CONNECTION_FAILED', 'INTERNET_DISCONNECTED', 'ADDRESS_UNREACHABLE'].includes(kind)) code = 'ENETUNREACH';
  else if (!error || ['CONNECTION_RESET', 'CONNECTION_CLOSED', 'CONNECTION_ABORTED', 'CONNECTION_FAILED',
    'CONTENT_LENGTH_MISMATCH', 'INCOMPLETE_CHUNKED_ENCODING', 'EMPTY_RESPONSE', 'NETWORK_CHANGED'].includes(kind)) code = 'ECONNRESET';
  // Unknown failures, including policy denials, must not trigger a second request.
  else return new Error('下载服务器请求失败。');
  return Object.assign(new Error('下载服务器连接中断，请检查网络连接。'), { code });
}

// Single-hop GET. bookFetch validates each redirect and supplies fresh,
// origin-scoped headers. Never follow it with the original Cookie header.
export async function macDownloadFetch(url, { headers, signal, redirect = 'manual' } = {}) {
  if (redirect !== 'manual') throw new TypeError('下载请求必须逐次处理跳转。');
  const aborted = () => new DOMException('已取消下载', 'AbortError');
  if (signal?.aborted) throw aborted();
  let request;
  try {
    request = net.request({
      session: session.fromPartition('memory-book-downloads', { cache: false }),
      url: String(url), method: 'GET', redirect, credentials: 'omit', cache: 'no-store',
      headers: Object.fromEntries(new Headers(headers)),
    });
  } catch { throw new TypeError('下载请求格式无效。'); }

  return new Promise((resolve, reject) => {
    let controller, finished = false;
    function finish() {
      if (finished) return false;
      finished = true;
      signal?.removeEventListener('abort', abort);
      return true;
    }
    function fail(error) {
      if (!finish()) return;
      controller?.error(error);
      reject(error);
      request.abort();
    }
    const abort = () => fail(aborted());
    const disconnected = error => fail(networkFailure(error));
    signal?.addEventListener('abort', abort, { once: true });
    request.on('error', disconnected);
    request.once('abort', disconnected);
    request.once('redirect', (status, _method, location) => {
      if (!finish()) return;
      try { resolve(new Response(null, { status, headers: { location } })); }
      catch { reject(new TypeError('下载跳转无效。')); }
      finally { request.abort(); }
    });
    request.once('response', incoming => {
      incoming.on('error', disconnected);
      incoming.once('aborted', disconnected);
      if (finished) return;
      try {
        const status = incoming.statusCode;
        const headers = new Headers(incoming.headers);
        headers.delete('set-cookie');
        if ([204, 205, 304].includes(status)) {
          const empty = new Response(null, { status, headers });
          finish();
          resolve(empty);
          request.abort();
          return;
        }
        const body = new ReadableStream({
          start(stream) {
            controller = stream;
            incoming.once('end', () => { if (finish()) stream.close(); });
            incoming.once('close', disconnected);
            incoming.on('data', chunk => {
              if (finished) return;
              stream.enqueue(chunk);
              if (stream.desiredSize <= 0) incoming.pause();
            });
          },
          pull() { if (!finished) incoming.resume(); },
          cancel() { if (finish()) request.abort(); },
        }, new ByteLengthQueuingStrategy({ highWaterMark: 64 * 1024 }));
        resolve(new Response(body, { status, headers }));
      } catch { fail(new TypeError('下载服务器响应无效。')); }
    });
    try { request.end(); } catch (error) { disconnected(error); }
  });
}
