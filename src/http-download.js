import { open, rename, stat } from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import tls from 'node:tls';
import { atDownloadStage, downloadHttpError, downloadNoticeError } from './download-errors.js';
import { readDownloadNotice } from './download-limit.js';
import { checkpoint, checkSpace, checkStage, closeStage, newStage, progressOf, restorePartial, resumeStage } from './download-resume.js';

export { discardPartial, readPartial } from './download-resume.js';

function enableSystemCertificates() {
  if (typeof tls.getCACertificates !== 'function' || typeof tls.setDefaultCACertificates !== 'function') return;
  const certificates = [...new Set([...tls.getCACertificates('default'), ...tls.getCACertificates('system')])];
  if (certificates.length) tls.setDefaultCACertificates(certificates);
}

enableSystemCertificates();

function causes(error) {
  const values = [];
  for (let current = error; current && !values.includes(current); current = current.cause) values.push(current);
  return values;
}

const networkCodes = new Set(['DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'ENOTFOUND', 'ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'ENETUNREACH', 'EHOSTUNREACH', 'EAI_AGAIN', 'EPIPE',
  'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT', 'UND_ERR_SOCKET',
  'ERR_STREAM_PREMATURE_CLOSE', 'DOWNLOAD_HTTP_TIMEOUT']);

export function isDownloadNetworkError(error) {
  return causes(error).some(item => networkCodes.has(item?.code));
}

function networkError(error) {
  const cause = causes(error).find(item => networkCodes.has(item?.code));
  if (['DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE'].includes(cause?.code)) {
    return '无法验证下载服务器的证书，请检查系统时间、代理设置和系统证书库。';
  }
  if (cause?.code === 'ENOTFOUND') return `无法解析下载服务器域名${cause.hostname ? ` ${cause.hostname}` : ''}，请检查 DNS、代理或网络连接。`;
  if (cause && cause.code !== 'DOWNLOAD_HTTP_TIMEOUT') return '网络连接中断，请检查网络后重试。';
  return '';
}

const invalidRange = () => Object.assign(new Error('服务器返回的续传范围无效或文件已变化，请重新下载。'), { invalidRange: true });
const interrupted = () => Object.assign(new Error('直连文件传输中断：接收字节数与文件大小不符，请稍后重试'), { code: 'DOWNLOAD_INCOMPLETE' });

// Content-Digest covers the response body (only the suffix on a 206).
// Repr-Digest covers the entire representation, even when fetching a range.
function expectedDigest(response) {
  const encoding = response.headers.get('content-encoding')?.trim().toLowerCase();
  if (encoding && encoding !== 'identity') return;
  const fields = response.status === 206 ? ['repr-digest'] : ['repr-digest', 'content-digest', 'digest'];
  for (const field of fields) {
    const encoded = response.headers.get(field)?.match(/(?:^|,)\s*sha-256\s*=\s*:?([a-z0-9+/]{43}=):?(?=\s*(?:,|$))/i)?.[1];
    if (encoded) return Buffer.from(encoded, 'base64').toString('hex');
  }
}

function responseSize(response, previous) {
  const encoding = response.headers.get('content-encoding')?.trim().toLowerCase();
  // Fetch decodes compressed bodies. Their wire length and byte offsets do not
  // correspond to bytes on disk and must never be used to append data.
  const unencoded = !encoding || encoding === 'identity';
  const declared = response.headers.get('content-length');
  const length = Number(declared);
  if (response.status === 206) {
    if (!previous) throw downloadHttpError(206);
    const { total, bytes, etag } = previous.meta;
    if (!unencoded || response.headers.get('content-range') !== `bytes ${bytes}-${total - 1}/${total}` ||
        response.headers.get('etag') !== etag || (declared !== null && length !== total - bytes)) throw invalidRange();
    return total;
  }
  if (response.headers.has('content-range')) throw invalidRange();
  return unencoded && Number.isSafeInteger(length) && length > 0 ? length : 0;
}

async function writeChunk(stage, chunk) {
  let offset = 0;
  while (offset < chunk.length) {
    const { bytesWritten } = await stage.handle.write(chunk, offset, chunk.length - offset, stage.bytes + offset);
    if (!bytesWritten) throw Error('本地文件写入失败。');
    offset += bytesWritten;
  }
  stage.hash.update(chunk);
  stage.bytes += offset;
}

// Some gateways label a login page as application/octet-stream. Inspect only
// a small prefix of the actual file, including any bytes restored from disk.
async function checkContent(stage, status) {
  const bytes = Buffer.alloc(Math.min(4096, stage.bytes));
  const { bytesRead } = await stage.handle.read(bytes, 0, bytes.length, 0);
  const text = bytes.subarray(0, bytesRead).toString('utf8').trimStart();
  if (/^(?:<!doctype\s+html\b|<(?:html|head|body|title|form)\b|\{\s*"(?:error|message|status|code)"\s*:)/i.test(text)) {
    throw downloadNoticeError(text, status) || new Error('网站返回了网页而非电子书，请检查登录状态或下载额度');
  }
  if (stage.bytes <= 4096 && !text.includes('\0') && !text.startsWith('%PDF-')) {
    const notice = downloadNoticeError(text, status);
    if (notice) throw notice;
  }
}

export async function checkBrowserFile(file, bytes) {
  const handle = await open(file, 'r');
  try { await checkContent({ handle, bytes }, 200); }
  finally { await handle.close(); }
}

export async function downloadHttp({ url, destination, resumeKey, headers = {}, signal, onProgress = () => {}, fetchImpl = fetch,
  requestTimeoutMs = 120000, idleTimeoutMs = 120000, totalTimeoutMs = 3600000 }) {
  const directory = path.dirname(destination);
  const controller = new AbortController();
  const transferSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
  let timer, stage = 'starting', part, response, keep = false, reading = false, checked = false;
  const fail = message => controller.abort(Object.assign(new Error(message), { code: 'DOWNLOAD_HTTP_TIMEOUT' }));
  const armIdle = (timeoutMs, message) => { clearTimeout(timer); timer = setTimeout(() => fail(message), timeoutMs); };
  const idleMessage = `直连文件传输连续 ${Math.ceil(idleTimeoutMs / 1000)} 秒没有收到新数据`;
  const totalTimer = setTimeout(() => fail(`直连文件传输超过 ${Math.ceil(totalTimeoutMs / 60000)} 分钟仍未完成`), totalTimeoutMs);
  const report = (message, bytes, total, resumable) => onProgress({
    state: 'inProgress', message, transfer: 'internal', resumable, ...progressOf(bytes, total),
  });
  try {
    transferSignal.throwIfAborted();
    part = await restorePartial(directory, resumeKey, transferSignal, report);
    const requestHeaders = Object.fromEntries(new Headers(headers));
    delete requestHeaders.range;
    delete requestHeaders['if-range'];
    if (resumeKey && !part) requestHeaders['accept-encoding'] = 'identity';
    // Node fetch adds identity itself when Range is present.
    if (part) {
      requestHeaders.range = 'bytes=' + part.bytes + '-';
      requestHeaders['if-range'] = part.meta.etag;
      keep = true;
    }
    transferSignal.throwIfAborted();
    armIdle(requestTimeoutMs, `直连下载服务器超时（${Math.ceil(requestTimeoutMs / 1000)} 秒未收到响应）`);
    response = await fetchImpl(url, { headers: requestHeaders, redirect: 'follow', signal: transferSignal });
    const contentType = response.headers.get('content-type') || '';
    const isPage = /text\/html|application\/(?:xhtml\+xml|json)/i.test(contentType);
    if (isPage || (!response.ok && /text\/plain/i.test(contentType))) {
      const problem = downloadNoticeError(await readDownloadNotice(response), response.status);
      if (problem) throw problem;
    }
    if (part && [412, 416].includes(response.status)) throw invalidRange();
    if (!response.ok) throw downloadHttpError(response.status);
    if (isPage) throw new Error('网站返回了网页而非电子书，请检查登录状态或下载额度');
    if (!response.body) throw new Error('下载服务器没有返回文件内容');
    clearTimeout(timer);
    const total = responseSize(response, part);
    const expected = expectedDigest(response);
    const restarted = part && response.status !== 206;
    if (restarted) {
      // If-Range can legitimately return a new 200. Consume it once, never
      // concatenate it or issue another potentially quota-consuming request.
      await closeStage(part, false);
      part = null;
      keep = false;
    }
    if (!part) {
      await checkSpace(destination, total);
      const etag = response.headers.get('accept-ranges')?.toLowerCase() === 'none' ? null : response.headers.get('etag');
      part = await newStage(directory, resumeKey, etag, total, expected);
    } else {
      if (expected && part.meta.expected && expected !== part.meta.expected) throw invalidRange();
      await resumeStage(part);
    }
    stage = 'transferring';
    const message = restarted ? '服务器不支持续传或文件已变化，已从头下载'
      : part.bytes ? '正在续传文件…' : resumeKey && !part.meta ? '正在传输文件，服务器未提供可靠的续传信息' : '正在传输文件…';
    const progress = () => report(message, part.bytes, total, Boolean(part.meta));
    if (resumeKey) progress();
    let lastPercent = -1, lastReport = 0, savedAt = Date.now();
    armIdle(idleTimeoutMs, idleMessage);
    reading = true;
    await pipeline(Readable.fromWeb(response.body), async source => {
      for await (const chunk of source) {
        transferSignal.throwIfAborted();
        if (!chunk.length) continue;
        armIdle(idleTimeoutMs, idleMessage);
        if (total && part.bytes + chunk.length > total) throw invalidRange();
        await writeChunk(part, chunk);
        if (!checked && part.bytes >= 4096) {
          await checkContent(part, response.status);
          checked = true;
        }
        const now = Date.now();
        if (part.meta && (!part.meta.bytes || part.bytes - part.meta.bytes >= 16 * 1024 ** 2 || now - savedAt >= 5000)) {
          await checkpoint(part);
          savedAt = now;
        }
        const { percent } = progressOf(part.bytes, total);
        if (percent !== lastPercent || now - lastReport >= 500 || part.bytes === total) {
          lastPercent = percent; lastReport = now;
          progress();
        }
      }
    }, { signal: transferSignal });
    clearTimeout(timer);
    if (!part.bytes) throw new Error('下载的文件为空');
    if (!checked) await checkContent(part, response.status);
    if (total && part.bytes !== total) throw interrupted();
    reading = false;
    keep = false;
    const checksum = expected || part.meta?.expected;
    if (checksum && part.hash.copy().digest('hex') !== checksum) throw Error('文件校验失败，请重新下载。');
    stage = 'saving';
    await part.handle.sync();
    await checkStage(part);
    await part.handle.close();
    transferSignal.throwIfAborted();
    await rename(part.file, destination);
    return await stat(destination);
  } catch (error) {
    void response?.body?.cancel().catch(() => {});
    if (controller.signal.aborted && !signal?.aborted) error = controller.signal.reason;
    if (error.invalidRange) keep = false;
    else if (reading && part?.meta && part.bytes > 0 && part.bytes < part.meta.total) {
      try {
        if (!checked) await checkContent(part, response.status);
        await checkpoint(part);
        keep = true;
      } catch { keep = false; }
    }
    if (keep && !signal?.aborted && reading && (isDownloadNetworkError(error) || error.code === 'DOWNLOAD_INCOMPLETE')) {
      throw atDownloadStage(Object.assign(new Error('网络连接中断，已保留下载进度。', { cause: error }),
        { code: 'DOWNLOAD_INTERRUPTED', partial: true }), stage);
    }
    const message = networkError(error);
    const failure = message ? new Error(message, { cause: error }) : error;
    if (keep && !signal?.aborted) failure.partial = true;
    throw atDownloadStage(failure, stage);
  } finally {
    clearTimeout(timer);
    clearTimeout(totalTimer);
    if (part) await closeStage(part, keep);
  }
}
