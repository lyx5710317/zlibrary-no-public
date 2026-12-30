import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, realpath, rmdir, statfs, unlink } from 'node:fs/promises';
import path from 'node:path';
import { SyncError } from './webdav-client.js';

export const maxBytes = 2 * 1024 ** 3;

// A case-insensitive volume may already have "webdav". Resolve only this
// ordinary child of the selected folder, never a redirected staging area.
async function checkedFolder(requested) {
  const actual = await realpath(requested);
  if (!(await lstat(requested)).isDirectory() || path.dirname(actual) !== path.dirname(requested)
      || path.basename(actual).toLowerCase() !== 'webdav') {
    throw new SyncError('本地 WebDAV 目录无效，请检查下载位置。');
  }
  return actual;
}

export async function localWebdavFolder(directory) {
  await mkdir(directory, { recursive: true });
  const requested = path.join(await realpath(directory), 'WebDAV');
  await mkdir(requested, { recursive: true, mode: 0o700 });
  return checkedFolder(requested);
}

async function ownedPath(part, name) {
  if (!part || typeof part.folder !== 'string' || !path.isAbsolute(part.folder) || path.basename(part.folder).toLowerCase() !== 'webdav'
    || !/^[0-9a-f-]{36}$/.test(part.id) || path.basename(name) !== name) return;
  const requested = path.join(path.dirname(part.folder), 'WebDAV');
  const folder = await checkedFolder(requested).catch(() => null);
  if (!folder || (part.folder !== folder && part.folder !== requested)) return;
  const dir = path.join(folder, '.zlibraryno-' + part.id);
  const file = path.join(dir, name);
  if (await realpath(dir).catch(() => '') !== dir) return;
  const info = await lstat(file, { bigint: true }).catch(() => null);
  if (info?.isFile() && String(info.ino) === part.ino && String(info.dev) === part.dev) return file;
}

// Never scan for similarly named files. Only release the exact file this task created.
export async function discardPartial(job) {
  const file = await ownedPath(job.partial, job.name);
  if (file) {
    await unlink(file).catch(() => {});
    await rmdir(path.dirname(file)).catch(() => {});
  }
  delete job.partial;
}

async function checkSpace(folder, bytes) {
  if (bytes === null) return;
  const stats = await statfs(folder).catch(() => null);
  if (stats?.bsize && stats.bavail >= 0 && stats.bavail * stats.bsize < bytes) throw new SyncError('本地磁盘空间不足。');
}

async function reuse(job, folder, info, signal, progress) {
  const part = job.partial;
  if (!part || part.folder !== folder || !info.etag || info.etag !== part.etag || part.total !== info.bytes
    || !Number.isSafeInteger(part.bytes) || part.bytes <= 0 || part.bytes >= info.bytes) return;
  const staged = await ownedPath(part, job.name);
  if (!staged) return;
  const handle = await open(staged, constants.O_RDWR | (constants.O_NOFOLLOW || 0));
  let valid = false;
  try {
    const stat = await handle.stat({ bigint: true });
    if (String(stat.ino) !== part.ino || String(stat.dev) !== part.dev || stat.nlink !== 1n || Number(stat.size) < part.bytes) return;
    const hash = createHash('sha256');
    let bytes = 0;
    for await (const chunk of handle.createReadStream({ autoClose: false, start: 0, end: part.bytes - 1 })) {
      signal.throwIfAborted();
      hash.update(chunk);
      bytes += chunk.length;
      progress(bytes, part.bytes, 'verifyLocal');
    }
    if (bytes !== part.bytes || hash.copy().digest('hex') !== part.digest) return;
    await checkSpace(folder, info.bytes - bytes);
    await handle.truncate(bytes);
    valid = true;
    return { hash, handle, staged, bytes };
  } finally { if (!valid) await handle.close(); }
}

async function stageFile(job, folder, info, signal, progress) {
  const saved = await reuse(job, folder, info, signal, progress);
  if (saved) return saved;
  await discardPartial(job);
  signal.throwIfAborted();
  await checkSpace(folder, info.bytes);
  const id = randomUUID();
  const dir = path.join(folder, '.zlibraryno-' + id);
  const staged = path.join(dir, job.name);
  await mkdir(dir, { mode: 0o700 });
  let handle;
  try {
    handle = await open(staged, 'wx+', 0o600);
    const { ino, dev } = await handle.stat({ bigint: true });
    job.partial = { folder, id, ino: String(ino), dev: String(dev), bytes: 0, total: info.bytes, etag: info.etag };
    return { handle, staged, hash: createHash('sha256'), bytes: 0 };
  } catch (error) {
    if (handle) {
      await handle.close();
      await unlink(staged).catch(() => {});
    }
    await rmdir(dir).catch(() => {});
    throw error;
  }
}

export async function downloadStage({ client, job, signal, progress, checkpoint }, folder, info) {
  const resumable = info.etag && info.bytes >= 1024 ** 2;
  const { handle, staged, ...prefix } = await stageFile(job, folder, info, signal, progress);
  let { bytes, hash } = prefix;
  let keep = false, complete = false;
  async function save() {
    await handle.sync();
    job.partial.bytes = bytes;
    job.partial.digest = hash.copy().digest('hex');
    await checkpoint();
  }
  try {
    await checkpoint();
    let resumed = false;
    const result = await client.get(job.relative, info, async (res, total, offset) => {
      resumed = offset > 0;
      if (total !== null && (total <= 0 || total > maxBytes)) throw new SyncError('请选择非空且不超过 2 GiB 的电子书。');
      if (bytes && !offset) {
        // This server ignored Range. Never append a full response to an old prefix.
        await checkSpace(folder, total - bytes);
        await handle.truncate(0);
        bytes = 0;
        hash = createHash('sha256');
        job.partial.bytes = 0;
      }
      progress(bytes, total, offset ? 'resuming' : 'downloading');
      for await (const chunk of res) {
        signal.throwIfAborted();
        if (bytes + chunk.length > (total ?? maxBytes)) throw new SyncError('远程文件大小发生变化，请重试。');
        let written = 0;
        while (written < chunk.length) {
          const part = await handle.write(chunk, written, chunk.length - written, bytes + written);
          if (!part.bytesWritten) throw new SyncError('本地文件写入失败。');
          written += part.bytesWritten;
        }
        hash.update(chunk);
        bytes += written;
        progress(bytes, total, offset ? 'resuming' : 'downloading');
        if (resumable && bytes - job.partial.bytes >= 16 * 1024 ** 2 && bytes < total) await save();
      }
      if (!bytes || (total !== null && bytes !== total)) throw new SyncError('文件传输不完整，请重试。');
      await handle.sync();
      return { digest: hash.copy().digest('hex'), bytes, etag: info.etag, staged };
    }, bytes);
    if (resumed) {
      const { self } = await client.inspect(job.relative);
      if (self.etag !== info.etag || self.bytes !== bytes) throw new SyncError('续传期间远程文件已变化，请重新下载。');
    }
    complete = true;
    return result;
  } catch (error) {
    if (resumable && bytes > 0 && bytes < info.bytes && ![412, 416].includes(error.status) && !error.invalidRange) {
      try { await save(); keep = true; } catch { /* An unverified prefix must not be reused. */ }
    }
    throw error;
  } finally {
    await handle.close();
    if (!complete && !keep) await discardPartial(job);
  }
}
