import { downloadNoticeError } from './download-errors.js';
import { isDownloadNetworkError } from './http-download.js';

// The account belongs to the verified site. A file host must never inherit the
// account cookie, a query string in the referrer or an authorization header.
export function fileDestination(value, site) {
  const invalid = () => Error('下载地址无效或不安全，请重新获取下载链接。');
  let url;
  try { url = new URL(value); } catch { throw invalid(); }
  const local = name => ['127.0.0.1', 'localhost', '[::1]'].includes(name);
  const source = new URL(site);
  const fixture = local(source.hostname) && local(url.hostname) && url.protocol === 'http:';
  if (url.username || url.password || (!fixture && (url.protocol !== 'https:' ||
      (url.origin !== source.origin && (!url.hostname.includes('.') || /^[\d.]+$/.test(url.hostname) ||
        /\.(?:internal|localhost|local)\.?$/i.test(url.hostname)))))) throw invalid();
  return url;
}

// Some /dl links serve a small same-site transition page. Deliver that exact
// response to its original navigation once, so its normal click flow continues
// without requesting a second download or opening a native browser download.
async function transitionPage(response) {
  const reader = response.body?.getReader();
  const chunks = [];
  let size = 0;
  try {
    while (reader) {
      const chunk = await reader.read();
      if (chunk.done) break;
      size += chunk.value.byteLength;
      if (size > 1024 * 1024) throw Error('下载页面过大，请在专用浏览器中检查站点提示。');
      chunks.push(chunk.value);
    }
  } finally { await reader?.cancel().catch(() => {}); }
  const body = Buffer.concat(chunks);
  const problem = downloadNoticeError(body.toString('utf8'), response.status);
  if (problem) throw problem;
  const headers = Object.fromEntries(response.headers);
  // Fetch already decoded the body. Do not replay Set-Cookie through a
  // synthesized document or allow it to initiate a native attachment.
  for (const name of ['content-disposition', 'content-encoding', 'content-length', 'transfer-encoding', 'connection', 'set-cookie']) delete headers[name];
  return { status: response.status, headers, body };
}

async function requestCookies(context, address, signal) {
  signal.throwIfAborted();
  const stopped = Promise.withResolvers();
  const cancel = () => stopped.reject(signal.reason);
  signal.addEventListener('abort', cancel, { once: true });
  try { return await Promise.race([context.cookies(address), stopped.promise]); }
  finally { signal.removeEventListener('abort', cancel); }
}

export function bookFetch({ site, referer, context, fetchImpl = fetch, onResponse, onFile, onPage }) {
  const origin = new URL(site).origin;
  return async (address, options) => {
    let url = fileDestination(address, site);
    let sameSite = url.origin === origin;
    for (let hop = 0; hop < 8; hop++) {
      const headers = new Headers(options.headers);
      for (const name of [...headers.keys()]) {
        if (!['accept', 'accept-language', 'user-agent', 'range', 'if-range', 'accept-encoding'].includes(name)) headers.delete(name);
      }
      headers.set('referer', sameSite ? referer : origin + '/');
      if (headers.has('range') && fetchImpl !== fetch) headers.set('accept-encoding', 'identity');
      if (sameSite) {
        const cookies = await requestCookies(context, url.href, options.signal);
        if (cookies.length) headers.set('cookie', cookies.map(({ name, value }) => name + '=' + value).join('; '));
      }
      options.signal.throwIfAborted();
      const reply = await fetchImpl(url.href, { headers, redirect: 'manual', signal: options.signal });
      onResponse?.();
      if ([301, 302, 303, 307, 308].includes(reply.status) && reply.headers.has('location')) {
        await reply.body?.cancel();
        let next;
        try { next = new URL(reply.headers.get('location'), url); } catch { throw Error('下载地址无效或不安全，请重新获取下载链接。'); }
        url = fileDestination(next.href, site);
        sameSite = sameSite && url.origin === origin;
        continue;
      }
      if (onPage && sameSite && hop === 0 && reply.status === 200 &&
          /text\/html|application\/xhtml\+xml/i.test(reply.headers.get('content-type') || '')) {
        const landing = await transitionPage(reply);
        onPage(landing);
        throw Object.assign(Error('Download navigation continued'), { code: 'DOWNLOAD_PAGE' });
      }
      onFile?.();
      return reply;
    }
    throw Error('下载地址无效或不安全，请重新获取下载链接。');
  };
}

// Claim only a navigation from the book's own main frame. Release the queue's
// initiation slot at response headers, not after a large file finishes writing.
export function interceptBookFile({ context, page, site, referer, transfer, signal, headers, onProgress, fetchImpl }) {
  const controller = new AbortController();
  const pending = Promise.withResolvers();
  let active, armed = false, pages = 0, answered = false;
  // Once /dl has answered, a second browser attempt could redeem the same
  // link twice, even if the file host never sent its own response headers.
  function startFailure(error) {
    if (answered && (isDownloadNetworkError(error) || error.code === 'DOWNLOAD_START_TIMEOUT')) {
      return Error('链接已被站点接受，后续连接中断。为避免重复扣减额度，请确认后手动重试。');
    }
    return error;
  }
  const handler = async route => {
    const request = route.request();
    const fallback = () => route.fallback().catch(() => {});
    if (!armed || request.method() !== 'GET' || !request.isNavigationRequest() || request.frame() !== page.mainFrame()) return fallback();
    const url = new URL(request.url());
    const same = url.origin === new URL(site).origin;
    if (same && !/^\/(dl|download)\//i.test(url.pathname) && !pages) return fallback();
    armed = false;
    let landing;
    let fileResponse = false;
    const accepted = () => {
      fileResponse = true;
      pending.resolve({ url: url.href, task: active, fileResponse: true });
      void route.abort('aborted').catch(() => {});
    };
    try {
      fileDestination(url, site);
      onProgress('正在使用内置下载器…');
      active = transfer({
        url: url.href, headers, signal: AbortSignal.any([signal, controller.signal]),
        fetchImpl: bookFetch({ site, referer, context, fetchImpl, onFile: accepted,
          onResponse: () => { answered = true; }, onPage: value => { landing = value; } }),
      });
      await active;
      if (!fileResponse) accepted();
    } catch (error) {
      if (fileResponse) return; // The consumer is already awaiting this exact transfer.
      if (landing && error.code === 'DOWNLOAD_PAGE' && ++pages <= 4 && !controller.signal.aborted && !signal.aborted) {
        armed = true;
        try { await route.fulfill(landing); return; }
        catch { /* The task may have been cancelled while delivering the page. */ }
      }
      pending.resolve({ url: url.href, error: startFailure(error) });
      await route.abort('aborted').catch(() => {});
    }
  };
  return {
    handler,
    startFailure,
    result: pending.promise,
    arm() { armed = true; },
    async close() {
      armed = false;
      controller.abort();
      await active?.catch(() => {});
    },
  };
}
