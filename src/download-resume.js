import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, rename, statfs, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';

const flags = (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0);
const snapshot = file => lstat(file, { bigint: true }).catch(error => {
  if (error.code !== 'ENOENT') throw error;
  return null;
});
const regular = info => info?.isFile() && info.nlink === 1n;
const same = (a, b) => a && b && a.dev === b.dev && a.ino === b.ino;
const unchanged = (a, b) => regular(b) && same(a, b) && a.size === b.size &&
  a.ctimeNs === b.ctimeNs && a.mtimeNs === b.mtimeNs;
const safeCount = n => Number.isSafeInteger(n) && n > 0;
const digest = input => createHash('sha256').update(input).digest('hex');
const changed = () => new Error('下载临时文件已变化，请重新下载。');

// A stable job ID, never a book title, URL, credential or server-supplied path.
// Strong validators only. A weak tag or a modification time cannot identify
// byte-for-byte equal content after the user obtains a fresh download link.
function names(directory, key) {
  const base = path.join(directory, '.zlibrary-download-' + digest(key));
  return { file: base + '.part', manifest: base + '.resume' };
}
const strongTag = tag => typeof tag === 'string' && /^"[\x21\x23-\x7e]{1,256}"$/.test(tag) && !tag.includes('://');

export function progressOf(bytes, total) {
  return { receivedBytes: bytes, totalBytes: total, percent: total ? Math.min(99, Math.floor(bytes * 100 / total)) : null };
}

async function load(directory, key) {
  if (!key) return null;
  const { file, manifest } = names(directory, key);
  const entry = await snapshot(manifest);
  if (!regular(entry) || entry.size > 2048n) return null;
  const handle = await open(manifest, constants.O_RDONLY | flags);
  try {
    if (!unchanged(entry, await handle.stat({ bigint: true }))) return null;
    const meta = JSON.parse(await handle.readFile('utf8'));
    if (meta?.version !== 1 || !safeCount(meta.bytes) || !safeCount(meta.total) || meta.bytes >= meta.total ||
        !strongTag(meta.etag) || !/^[a-f0-9]{64}$/.test(meta.digest) ||
        (meta.expected && !/^[a-f0-9]{64}$/.test(meta.expected))) return null;
    const info = await snapshot(file);
    if (!regular(info) || String(info.dev) !== meta.dev || String(info.ino) !== meta.ino) return null;
    return { file, manifest, entry, info, meta };
  } finally { await handle.close(); }
}

export async function readPartial(directory, key) {
  const saved = await load(directory, key).catch(() => null);
  return saved && saved.info.size >= saved.meta.bytes && saved.info.size <= saved.meta.total
    ? progressOf(saved.meta.bytes, saved.meta.total) : null;
}

async function removeOwned(file, info) {
  if (!info) return;
  const now = await snapshot(file);
  if (regular(now) && same(now, info)) await unlink(file);
}

async function remove(saved) {
  await removeOwned(saved.file, saved.info);
  await removeOwned(saved.manifest, saved.entry);
}

export async function discardPartial(directory, key) {
  const saved = await load(directory, key).catch(() => null);
  if (saved) await remove(saved);
}

export async function checkSpace(file, bytes) {
  const space = await statfs(path.dirname(file)).catch(() => null);
  if (space?.bsize && space.bavail >= 0 && space.bavail * space.bsize < bytes)
    throw Object.assign(new Error('磁盘空间不足，请清理空间或更改保存目录。'), { code: 'ENOSPC' });
}

export async function restorePartial(directory, key, signal, report) {
  const saved = await load(directory, key).catch(() => null);
  if (!saved) return null;
  const { meta, file, info } = saved;
  const handle = await open(file, constants.O_RDWR | flags);
  let retained = false;
  try {
    const now = await handle.stat({ bigint: true });
    if (!unchanged(info, now)) throw changed();
    report('正在校验已下载部分…', meta.bytes, meta.total, true);
    const hash = createHash('sha256');
    let bytes = 0;
    for await (const chunk of handle.createReadStream({ autoClose: false, start: 0, end: meta.bytes - 1 })) {
      signal.throwIfAborted();
      hash.update(chunk);
      bytes += chunk.length;
    }
    if (bytes === meta.bytes && info.size <= meta.total && hash.copy().digest('hex') === meta.digest) {
      await checkSpace(file, meta.total - bytes);
      retained = true;
      return { ...saved, handle, hash, bytes };
    }
  } finally { if (!retained) await handle.close(); }
  await remove(saved);
  report('已下载部分校验失败，已从头下载', 0, 0, false);
  return null;
}

export async function resumeStage(stage) {
  // Recheck after waiting for the remote response. A crash may have left
  // uncheckpointed bytes; only truncate the exact file we just verified.
  if (!unchanged(stage.info, await snapshot(stage.file))) throw changed();
  if (stage.info.size > stage.bytes) await stage.handle.truncate(stage.bytes);
}

// If an unrelated file or a malformed checkpoint already occupies our names,
// don't truncate it or follow any links. A fresh one-shot transfer is safe.
export async function newStage(directory, key, etag, total, expected) {
  let resumable = key && strongTag(etag) && total && names(directory, key);
  if (resumable && (await snapshot(resumable.file) || await snapshot(resumable.manifest))) resumable = null;
  const file = resumable?.file || path.join(directory, '.zlibrary-download-' + randomUUID() + '.part');
  const handle = await open(file, 'wx+', 0o600);
  const info = await handle.stat({ bigint: true });
  const meta = resumable ? { version: 1, dev: String(info.dev), ino: String(info.ino), total, etag, bytes: 0, expected } : null;
  return { file, handle, info, meta, manifest: resumable?.manifest, hash: createHash('sha256'), bytes: 0 };
}

export async function checkStage(stage) {
  const now = await snapshot(stage.file);
  if (!regular(now) || !same(now, stage.info) || now.size !== BigInt(stage.bytes)) throw changed();
}

export async function checkpoint(stage) {
  const { handle, hash, meta, bytes, manifest, entry } = stage;
  if (!meta || !bytes || bytes >= meta.total || bytes === meta.bytes) return;
  await handle.sync();
  await checkStage(stage);
  const next = { ...meta, bytes, digest: hash.copy().digest('hex') };
  const temporary = manifest + '.' + randomUUID();
  try {
    await writeFile(temporary, JSON.stringify(next), { flag: 'wx', mode: 0o600, flush: true });
    const old = await snapshot(manifest);
    if (entry ? !unchanged(entry, old) : old) throw changed();
    await rename(temporary, manifest);
    stage.entry = await snapshot(manifest);
    stage.meta = next;
  } catch (error) {
    if (error.code !== 'EEXIST') await unlink(temporary).catch(() => {});
    throw error;
  }
}

export async function closeStage(stage, keep) {
  try { await stage.handle.close(); }
  finally {
    if (!keep) await remove(stage);
  }
}
