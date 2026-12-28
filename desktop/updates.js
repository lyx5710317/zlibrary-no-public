import { tr } from '../public/i18n.js';
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, readFile, writeFile, rename, rm, readdir, lstat, statfs } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import path from 'node:path';
import { feedUrl, readFeed, selectUpdate, maxFeedBytes } from '../src/update-feed.js';

const day = 86400000;
const allowed = new Set(['github.com', 'objects.githubusercontent.com', 'release-assets.githubusercontent.com']);
const partialSize = async file => {
  try {
    const info = await lstat(file);
    if (!info.isFile() || info.nlink !== 1) throw Error('Invalid cache');
    return info.size;
  } catch (e) { if (e.code === 'ENOENT') return 0; throw e; }
};

async function resumableBytes(file, expected) {
  const size = await partialSize(file + '.part');
  return size <= expected ? size : 0;
}

async function fetchManifest(request, signal) {
  const response = await request(new URL(feedUrl), { signal, headers: {} });
  if (response.status !== 200) {
    await response.body?.cancel();
    throw Error('Feed unavailable');
  }
  const bytes = [];
  let count = 0;
  for await (const chunk of response.body) {
    count += chunk.byteLength;
    if (count > maxFeedBytes) throw Error('Feed too large');
    bytes.push(chunk);
  }
  return Buffer.concat(bytes).toString('utf8');
}

async function asset(request, url, offset, signal) {
  let target = new URL(url);
  for (let hop = 0; hop < 5; hop++) {
    if (target.protocol !== 'https:' || target.port || target.username || target.password || !allowed.has(target.hostname))
      throw Error('Invalid download host');
    const headers = offset ? { Range: 'bytes=' + offset + '-' } : {};
    const response = await request(target, { signal, headers });
    if (![301,302,303,307,308].includes(response.status)) return response;
    await response.body?.cancel();
    target = new URL(response.headers.get('location'), target);
  }
  throw Error('Redirect limit');
}

export async function verifyFile(file, item, signal) {
  if (await partialSize(file) !== item.size) return false;
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file, { signal })) hash.update(chunk);
  return hash.digest('hex') === item.sha256;
}

export async function downloadUpdate({ request, item, file, signal, progress }) {
  const part = file + '.part';
  let offset = await partialSize(part);
  if (offset > item.size) { await rm(part); offset = 0; }
  if (offset < item.size) {
    const { bavail, bsize } = await statfs(path.dirname(file));
    if (bavail * bsize < item.size - offset + 32 * 1024 ** 2) throw Error('space');
    const response = await asset(request, item.url, offset, signal);
    if (response.status === 200) offset = 0;
    else if (!offset || response.status !== 206 ||
        response.headers.get('content-range') !== 'bytes ' + offset + '-' + (item.size - 1) + '/' + item.size) {
      await response.body?.cancel();
      if ([206,416].includes(response.status)) await rm(part, { force: true });
      throw Error('Invalid download response');
    }
    const length = response.headers.get('content-length');
    if (length != null && Number(length) !== item.size - offset) {
      await response.body?.cancel();
      if (response.status === 206) await rm(part, { force: true });
      throw Error('Wrong file length');
    }
    let received = offset;
    const source = Readable.fromWeb(response.body);
    await pipeline(source, async function* (input) {
      for await (const chunk of input) {
        received += chunk.length;
        if (received > item.size) throw Error('Oversized download');
        progress(received);
        yield chunk;
      }
    }, createWriteStream(part, { flags: offset ? 'a' : 'w', mode: 0o600 }), { signal });
    if (received !== item.size) throw Error('Interrupted download');
  }
  if (!await verifyFile(part, item, signal)) {
    await rm(part, { force: true });
    throw Error('digest');
  }
  signal.throwIfAborted();
  await rename(part, file);
}

export async function createUpdater({ directory, platform, current, request, confirm, install, notify, parse = readFeed }) {
  const settings = path.join(directory, 'state.json');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const stored = await readFile(settings, 'utf8').then(JSON.parse).catch(() => null);
  let auto = stored?.auto !== false;
  let ignored = stored?.ignored;
  let last = 0, lastAttempt = 0, sequence = 0, signed, item, ready = false, bytes = 0;
  let task = '', message = '', controller;
  const file = () => path.join(directory, item.sha256 + path.extname(item.file));
  const state = () => ({
    auto, last, item, ready, bytes, task, message, dot: !!item && ignored !== item.version,
  });
  const persist = async () => {
    await writeFile(settings + '.tmp', JSON.stringify({ auto, last, lastAttempt, ignored, signed }), { mode: 0o600 });
    await rename(settings + '.tmp', settings);
  };
  async function refresh(text) {
    const data = parse(text);
    if (data.sequence < sequence || (data.sequence === sequence && JSON.parse(signed).payload !== JSON.parse(text).payload)) throw Error('Rollback');
    const next = selectUpdate(data, platform, current);
    // Never overwrite the last good offer until its replacement and cache are readable.
    const keep = next && next.sha256 + path.extname(next.file);
    const target = next && path.join(directory, keep);
    const complete = !!next && await partialSize(target) === next.size;
    const count = !next ? 0 : complete ? next.size : await resumableBytes(target, next.size);
    const names = await readdir(directory);
    item = next;
    signed = text;
    sequence = data.sequence;
    ready = complete;
    bytes = count;
    for (const name of names) {
      if (/^[0-9a-f]{64}\.(exe|dmg)(\.part)?$/.test(name) && name !== keep && name !== keep + '.part')
        await rm(path.join(directory, name), { force: true }).catch(() => {});
    }
  }
  if (stored?.signed) {
    try {
      await refresh(stored.signed);
      last = Number(stored.last) || 0;
      lastAttempt = Number(stored.lastAttempt) || 0;
    } catch { /* Check again if local cache is invalid. */ }
  } else lastAttempt = Number(stored?.lastAttempt) || 0;
  const run = async action => {
    if (action === 'cancel' && task === 'download') controller.abort();
    if (task || !['check', 'automatic', 'download', 'install', 'ignore', 'enable', 'disable'].includes(action)) return state();
    const silent = action === 'automatic';
    const elapsed = Date.now() - lastAttempt;
    if (silent && (!auto || (elapsed >= 0 && elapsed < day))) return state();
    task = action;
    message = '';
    controller = new AbortController();
    const signal = controller.signal;
    if (action === 'enable' || action === 'disable') auto = action === 'enable';
    try {
      notify(state());
      if (action === 'check' || silent) {
        lastAttempt = Date.now();
        const timeout = AbortSignal.any([signal, AbortSignal.timeout(12000)]);
        await refresh(await fetchManifest(request, timeout));
        last = Date.now();
        if (!silent) ignored = undefined;
        message = item ? '' : tr('已是最新版本');
      } else if (item && action === 'ignore') { ignored = item.version; message = tr('已关闭本版本提醒'); }
      else if (item && action === 'download' && !ready) {
        let tick = 0;
        await downloadUpdate({ request, item, file: file(), signal: AbortSignal.any([signal, AbortSignal.timeout(3600000)]),
          progress: count => {
            bytes = count;
            if (Date.now() - tick >= 250) { tick = Date.now(); notify(state()); }
          } });
        ready = true;
      } else if (item && ready && action === 'install' && (!confirm || await confirm(item))) {
        if (!await verifyFile(file(), item, signal)) {
          ready = false;
          await rm(file(), { force: true });
          throw Error('digest');
        }
        message = await install(file(), item);
      }
    } catch (err) {
      if (!silent) message = signal.aborted ? tr('已暂停，可继续下载')
        : err.message === 'digest' ? tr('安装包校验失败，请重新下载')
        : err.message === 'space' ? tr('可用空间不足')
        : action === 'check' ? tr('未能获取或验证更新，请重试或查看发布页')
        : action === 'install' ? tr('无法启动安装，请前往发布页')
        : tr('下载中断，请重试或使用备用入口');
      if (item && !ready) bytes = await resumableBytes(file(), item.size).catch(() => 0);
    } finally {
      try { await persist(); } catch { if (!silent) message = tr('更新设置未保存，请检查磁盘空间'); }
      task = '';
      notify(state());
    }
    return state();
  };
  return { run, state, close: () => controller?.abort() };
}
