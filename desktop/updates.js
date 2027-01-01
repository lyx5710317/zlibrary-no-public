import { tr } from '../public/i18n.js';
import { createHash } from 'node:crypto';
import { constants, createReadStream } from 'node:fs';
import { mkdir, open, readFile, writeFile, rename, rm, readdir, lstat, statfs } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import path from 'node:path';
import { feedUrl, readFeed, selectUpdate, maxFeedBytes } from '../src/update-feed.js';

const day = 86400000;
const allowed = new Set(['github.com', 'objects.githubusercontent.com', 'release-assets.githubusercontent.com']);
const noFollow = constants.O_NOFOLLOW ?? 0;
const cacheSize = async file => {
  try {
    const info = await lstat(file);
    return info.isFile() && info.nlink === 1 ? info.size : -1;
  } catch (e) { if (e.code === 'ENOENT') return 0; throw e; }
};

async function resumableBytes(file, expected) {
  const size = await cacheSize(file + '.part');
  return size > 0 && size <= expected ? size : 0;
}

async function partialOutput(part, offset) {
  // Never truncate the destination before validating the opened file, even if it
  // was replaced while the download request was pending.
  const flags = constants.O_WRONLY | constants.O_CREAT | noFollow | (constants.O_NONBLOCK ?? 0);
  const handle = await open(part, flags, 0o600);
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.nlink !== 1 || (offset && info.size !== offset)) throw Error('Invalid cache');
    if (!offset) await handle.truncate(0);
    return handle.createWriteStream({ start:offset });
  } catch (error) {
    await handle.close();
    throw error;
  }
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
  try {
    if (await cacheSize(file) !== item.size) return false;
    const hash = createHash('sha256');
    const stream = createReadStream(file, { flags: constants.O_RDONLY | noFollow, signal });
    for await (const chunk of stream) hash.update(chunk);
    return hash.digest('hex') === item.sha256;
  } catch (err) {
    if (err.code === 'ENOENT' || err.code === 'ELOOP') return false;
    throw err;
  }
}

export async function downloadUpdate({ request, item, file, signal, progress }) {
  const part = file + '.part';
  let offset = await cacheSize(part);
  if (offset < 0 || offset > item.size) { await rm(part); offset = 0; }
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
    if (!response.body || (length != null && Number(length) !== item.size - offset)) {
      await response.body?.cancel();
      if (response.status === 206) await rm(part, { force: true });
      throw Error('Wrong file length');
    }
    let received = offset;
    const sink = await partialOutput(part, offset).catch(async error => {
      await response.body?.cancel();
      throw error;
    });
    const source = Readable.fromWeb(response.body);
    await pipeline(source, async function* (input) {
      for await (const chunk of input) {
        received += chunk.length;
        if (received > item.size) throw Error('Oversized download');
        progress(received);
        yield chunk;
      }
    }, sink, { signal });
    if (received !== item.size) throw Error('Interrupted download');
  }
  if (!await verifyFile(part, item, signal)) {
    await rm(part, { force: true });
    throw Error('digest');
  }
  signal.throwIfAborted();
  await rename(part, file);
}

export async function createUpdater({ directory, platform, current, request, confirm, install, notify,
  parse = readFeed, deferCleanup = false }) {
  const settings = path.join(directory, 'state.json');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const stored = await readFile(settings, 'utf8').then(JSON.parse).catch(() => null);
  let auto = stored?.auto !== false;
  let ignored = stored?.ignored;
  let last = 0, lastAttempt = 0, sequence = 0, signed, item, ready = false, bytes = 0;
  let task = '', message = '', controller;
  // A restored offer may be several releases behind, even inside the daily polling interval.
  let checkedHere = 0;
  const file = () => path.join(directory, item.sha256 + path.extname(item.file));
  const state = () => ({
    auto, last, item, ready, bytes, task, message, dot: !!item && ignored !== item.version,
  });
  const persist = async () => {
    await rm(settings + '.tmp', { force: true });
    await writeFile(settings + '.tmp', JSON.stringify({ auto, last, lastAttempt, ignored, signed }), { mode: 0o600, flag: 'wx' });
    await rename(settings + '.tmp', settings);
  };
  // The replacement app must be healthy before discarding the previous app's fallback download.
  async function cleanup() {
    deferCleanup = false;
    if (!signed) return;
    for (const name of await readdir(directory)) {
      const keep = item && path.basename(file());
      if (/^[0-9a-f]{64}\.(exe|dmg)(\.part)?$/.test(name) && name !== keep && name !== keep + '.part')
        await rm(path.join(directory, name), { force: true }).catch(() => {});
    }
  }
  async function refresh(text) {
    const data = parse(text);
    if (data.sequence < sequence || (data.sequence === sequence && JSON.parse(signed).payload !== JSON.parse(text).payload)) throw Error('Rollback');
    const next = selectUpdate(data, platform, current);
    // Never overwrite the last good offer until its replacement and cache are readable.
    const target = next && path.join(directory, next.sha256 + path.extname(next.file));
    const complete = !!next && await verifyFile(target, next);
    const count = !next ? 0 : complete ? next.size : await resumableBytes(target, next.size);
    item = Object.freeze(next);
    signed = text;
    sequence = data.sequence;
    ready = complete;
    bytes = count;
    if (!deferCleanup) await cleanup().catch(() => {});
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
      const checking = action === 'check' || silent;
      let useOffer = item && (action === 'download' && !ready || action === 'install' && ready);
      const age = Date.now() - checkedHere;
      if (checking || (useOffer && (!checkedHere || age < 0 || age >= 15 * 60000))) {
        const previous = item;
        checkedHere = 0;
        lastAttempt = Date.now();
        const timeout = AbortSignal.any([signal, AbortSignal.timeout(12000)]);
        let text;
        try {
          text = await fetchManifest(request, timeout);
          await refresh(text);
          checkedHere = last = Date.now();
          // Save the new signed offer before any possible handoff to the replacement process.
          if (action === 'install') await persist();
          if (action === 'check') ignored = undefined;
          if (!item) message = tr('已是最新版本');
          else if (!checking && (previous.version !== item.version || previous.sha256 !== item.sha256)) {
            message = tr('发现更新版本，请确认后下载');
            useOffer = false;
          }
        } catch (err) {
          if (signal.aborted) throw err;
          if (!silent) message = tr('未能获取或验证更新，请重试或查看发布页');
          // An offline installation still requires confirmation and a matching signed digest.
          useOffer = action === 'install' && text === undefined;
        }
      }
      if (item && action === 'ignore') {
        ignored = item.version;
        message = ready && platform === 'darwin-arm64' ? tr('更新已保留，可稍后重启应用并更新。') : tr('已关闭本版本提醒');
      } else if (item && useOffer && action === 'download' && !ready) {
        let tick = 0;
        await downloadUpdate({ request, item, file: file(), signal: AbortSignal.any([signal, AbortSignal.timeout(3600000)]),
          progress: count => {
            bytes = count;
            if (Date.now() - tick >= 250) { tick = Date.now(); notify(state()); }
          } });
        ready = true;
      } else if (item && useOffer && ready && action === 'install' && (!confirm || await confirm(item))) {
        // Recheck the signed offer and cached bytes even when restarting offline.
        const offer = selectUpdate(parse(signed), platform, current);
        if (offer?.file !== item.file || offer.sha256 !== item.sha256 || !await verifyFile(file(), offer, signal))
          throw Error('digest');
        signal.throwIfAborted();
        message = await install(file(), offer);
      }
    } catch (err) {
      if (action === 'install' && item && err.message === 'digest') {
        ready = false;
        await rm(file(), { force: true }).catch(() => {});
      }
      if (!silent) message = signal.aborted ? tr('已暂停，可继续下载')
        : err.message === 'digest' ? tr('安装包校验失败，请重新下载')
        : err.message === 'space' ? tr('可用空间不足')
        : action === 'check' ? tr('未能获取或验证更新，请重试或查看发布页')
        : action === 'install' && err.code === 'MAC_UPDATE' ? err.message
        : action === 'install' ? tr('无法启动安装，请前往发布页')
        : tr('下载中断，请重试或使用备用入口');
      if (item && !ready) bytes = await resumableBytes(file(), item.size).catch(() => 0);
    } finally {
      // Installation doesn't change preferences and can already have handed off to a new process.
      if (action !== 'install') {
        try { await persist(); } catch { if (!silent) message = tr('更新设置未保存，请检查磁盘空间'); }
      }
      task = '';
      notify(state());
    }
    return state();
  };
  return { run, state, cleanup, close: () => controller?.abort() };
}
