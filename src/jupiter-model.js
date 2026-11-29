import { createHash } from 'node:crypto';
import { constants, createReadStream, createWriteStream } from 'node:fs';
import { lstat, mkdir, readFile, rename, statfs, unlink } from 'node:fs/promises';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { atomicJson } from './utils.js';

const jupiterVersion = '0.1.0-preview.2';
const jupiterFilename = 'qwen35-08b-zlibrary-pdf-reflow-q8_0.gguf';

export const jupiterAsset = Object.freeze({
  name: 'qwen35-08b-zlibrary-pdf-reflow',
  version: jupiterVersion,
  filename: jupiterFilename,
  downloadUrl: `https://github.com/lyx5710317/zlibrary-no-models/releases/download/v${jupiterVersion}/${jupiterFilename}`,
  bytes: 811_841_184,
  sha256: '8252d1266045ec8db0fb53b65fbd9e5c144141e0bb9aa4a45db09b454078364b',
});

const readFlags = constants.O_RDONLY | (constants.O_NOFOLLOW || 0);
const metadata = file => lstat(file).catch(error => {
  if (error.code === 'ENOENT') return null;
  throw error;
});
const removeFile = file => unlink(file).catch(error => {
  if (error.code !== 'ENOENT') throw error;
});

function secureUrl(value) {
  const url = URL.parse(value);
  return url?.protocol === 'https:' && !url.username && !url.password ? url : null;
}

async function openDownload(url, start, size, signal, fetchModel) {
  for (let redirects = 0; redirects <= 4; redirects++) {
    const response = await fetchModel(url, { redirect: 'manual', credentials: 'omit', signal,
      headers: { 'accept-encoding': 'identity', ...(start > 0 && { range: `bytes=${start}-` }) } });
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      await response.body?.cancel();
      const location = response.headers.get('location');
      url = location && secureUrl(URL.parse(location, url)?.href);
      if (!url) break;
      continue;
    }
    const offset = response.status === 200 ? 0 : start;
    const validRange = response.status === 206 && start > 0
      && response.headers.get('content-range') === `bytes ${start}-${size - 1}/${size}`;
    const length = response.headers.get('content-length');
    const encoding = response.headers.get('content-encoding');
    if (response.body && (response.status === 200 || validRange) && (!length || Number(length) === size - offset)
        && (!encoding || encoding === 'identity')) {
      return { stream: Readable.fromWeb(response.body), offset };
    }
    await response.body?.cancel();
    break;
  }
  throw new Error('模型下载响应不完整，请重试。');
}

async function verifyAsset(file, asset, signal) {
  const hash = createHash('sha256');
  let bytes = 0;
  let signature;
  for await (const chunk of createReadStream(file, { flags: readFlags, signal })) {
    signature ??= chunk.subarray(0, 4).toString('ascii');
    bytes += chunk.length;
    if (bytes > asset.bytes) return false;
    hash.update(chunk);
  }
  return signature === 'GGUF' && bytes === asset.bytes && hash.digest('hex') === asset.sha256;
}

export function createJupiterModel({
  dataDir, demo, source, asset = jupiterAsset, runtimeAvailable, onInactive = async () => {}, fetchModel = fetch,
}) {
  const directory = path.join(dataDir, 'jupiter-model');
  const valid = !demo && Number.isSafeInteger(asset.bytes) && asset.bytes > 24 && /^[a-f0-9]{64}$/u.test(asset.sha256);
  const file = path.join(directory, asset.sha256 + '.gguf');
  const part = path.join(directory, asset.sha256 + '.part');
  const preference = path.join(directory, 'settings.json');
  const url = source && secureUrl(source);
  const suppliedFile = !url && typeof source === 'string' && path.isAbsolute(source) ? source : null;
  let transfer, removal, latestError, closing = false;
  let preferredEnabled;
  let preferenceWrites = Promise.resolve();

  async function profile() {
    if (!valid || removal) return null;
    const current = await metadata(file);
    return current?.isFile() && current.size === asset.bytes
      ? { id: asset.sha256, model: asset.name, file } : null;
  }

  async function preferenceEnabled() {
    if (preferredEnabled === undefined) {
      let saved;
      try {
        const info = await metadata(preference);
        if (info?.isFile() && info.size <= 4096) saved = JSON.parse(await readFile(preference, 'utf8'));
      } catch { /* Unreadable settings require a fresh opt-in. */ }
      preferredEnabled ??= saved?.version === 1 && saved.model === asset.sha256 && saved.enabled === true;
    }
    return preferredEnabled;
  }

  async function activeProfile() {
    const installed = await profile();
    return installed && await preferenceEnabled() ? installed : null;
  }

  function writeEnabled(enabled, { userAction = false, stopInference = false } = {}) {
    const change = preferenceWrites.then(async () => {
      if (userAction && (closing || removal)) throw new Error('模型状态正在更改，请稍后重试。');
      if (enabled && (!await profile() || !await runtimeAvailable())) throw new Error('请先下载并安装此模型。');
      if (await preferenceEnabled() !== enabled) {
        await atomicJson(preference, { version: 1, model: asset.sha256, enabled });
        preferredEnabled = enabled;
      }
      if (!enabled && stopInference) await onInactive();
    });
    preferenceWrites = change.catch(() => {});
    return change;
  }

  async function setEnabled({ enabled } = {}) {
    if (!valid || typeof enabled !== 'boolean') throw new Error('模型启用设置无效。');
    await writeEnabled(enabled, { userAction: true, stopInference: true });
    return snapshot();
  }

  async function sourceAvailable() {
    if (url) return true;
    const current = suppliedFile && await metadata(suppliedFile).catch(() => null);
    return current?.isFile() && current.size === asset.bytes;
  }

  async function snapshot() {
    const summary = { name: asset.name, version: asset.version, bytes: asset.bytes, enabled: false };
    if (!valid || !await runtimeAvailable()) return { ...summary, available: false, state: 'unavailable', receivedBytes: 0 };
    if (transfer) return { ...summary, available: true, state: 'downloading', receivedBytes: transfer.receivedBytes };
    if (await profile()) return { ...summary, available: true, state: 'installed', receivedBytes: asset.bytes,
      enabled: await preferenceEnabled() };
    const sourceReady = await sourceAvailable();
    if (!sourceReady) return { ...summary, available: false, state: 'unavailable', receivedBytes: 0 };
    const pending = await metadata(part);
    const receivedBytes = pending?.isFile() ? Math.min(pending.size, asset.bytes) : 0;
    const state = latestError ? 'failed' : receivedBytes > 0 ? 'paused' : 'available';
    return { ...summary, available: true, state, receivedBytes, ...(latestError && { error: latestError }) };
  }

  async function install(task) {
    const signal = AbortSignal.any([task.controller.signal, AbortSignal.timeout(30 * 60_000)]);
    await mkdir(directory, { recursive: true });
    if (!(await lstat(directory)).isDirectory()) throw new Error('模型目录不可用。');
    const pending = await metadata(part);
    if (pending && !pending.isFile()) throw new Error('模型的暂存路径不可用。');
    if (pending?.size > asset.bytes) await removeFile(part);
    const start = pending?.size <= asset.bytes ? pending.size : 0;
    task.receivedBytes = start;
    if (start < asset.bytes) {
      const filesystem = await statfs(directory, { bigint: true });
      if (filesystem.bavail * filesystem.bsize < BigInt(asset.bytes - start)) throw new Error('磁盘空间不足，无法安装模型。');
      const opened = url ? await openDownload(url, start, asset.bytes, signal, fetchModel)
        : { stream: createReadStream(suppliedFile, { flags: readFlags, start, signal }), offset: start };
      task.receivedBytes = opened.offset;
      const limit = new Transform({ transform(chunk, _encoding, callback) {
        task.receivedBytes += chunk.length;
        callback(task.receivedBytes > asset.bytes ? new Error('模型文件超过清单大小。') : null, chunk);
      } });
      const flags = constants.O_WRONLY | constants.O_CREAT | (constants.O_NOFOLLOW || 0)
        | (opened.offset ? constants.O_APPEND : constants.O_TRUNC);
      await pipeline(opened.stream, limit, createWriteStream(part, { flags }), { signal });
      if (task.receivedBytes !== asset.bytes) throw new Error('模型下载中断，可以继续下载。');
    }
    if (!await verifyAsset(part, asset, signal)) {
      await removeFile(part);
      throw new Error('模型校验失败，请重新下载。');
    }
    await writeEnabled(false);
    signal.throwIfAborted();
    await rename(part, file);
  }

  async function download() {
    if (closing || !valid || !await runtimeAvailable() || !await sourceAvailable()) throw new Error('此版本暂无可下载的注释识别模型。');
    if (await profile() || transfer || removal || closing) return snapshot();
    const task = { controller: new AbortController(), receivedBytes: 0 };
    latestError = undefined;
    transfer = task;
    task.done = install(task).catch(error => {
      if (!task.controller.signal.aborted) latestError = error.code || error instanceof TypeError || error.name === 'TimeoutError'
        ? '模型下载失败，请检查网络、模型文件和磁盘权限后重试。' : error.message;
    }).finally(() => { transfer = undefined; });
    return snapshot();
  }

  async function pause() {
    if (transfer) {
      transfer.controller.abort();
      await transfer.done;
    }
    return snapshot();
  }

  async function remove() {
    if (!valid || closing) throw new Error('当前无法移除模型。');
    if (!removal) removal = (async () => {
      await pause();
      await writeEnabled(false, { stopInference: true });
      await removeFile(file);
      await removeFile(part);
      latestError = undefined;
    })().finally(() => { removal = undefined; });
    await removal;
    return snapshot();
  }

  async function close() {
    closing = true;
    transfer?.controller.abort();
    await Promise.all([transfer?.done, removal, preferenceWrites]);
  }

  return { profile, activeProfile, snapshot, download, pause, setEnabled, remove, close, isWorking: () => Boolean(transfer || removal) };
}
