import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { copyFile, link, lstat, mkdir, open, realpath, unlink } from 'node:fs/promises';
import path from 'node:path';
import { fileFormat, inspectLibraryImport } from './local-library.js';
import { checkRemoteSpace, SyncError, remotePath } from './webdav-client.js';
import { discardPartial, downloadStage, maxBytes } from './webdav-stage.js';

export function bookName(relative) {
  const name = remotePath(relative).at(-1);
  if (!name || !fileFormat(name) || /[<>:"|?*]|^[. ]|[. ]$/u.test(name)
      || /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]|conin\$|conout\$) *\./iu.test(name)) {
    throw new SyncError('文件名或电子书格式不支持。');
  }
  return name;
}

export function fileStamp(file) {
  return createHash('sha256').update(JSON.stringify([file.file, file.bytes, file.mtime, file.ctime])).digest('hex');
}

function checkSize(bytes) {
  if (bytes !== null && (bytes <= 0 || bytes > maxBytes)) throw new SyncError('请选择非空且不超过 2 GiB 的电子书。');
}

function numbered(name, index) {
  if (!index) return name;
  const ext = path.extname(name);
  const suffix = ' (' + (index + 1) + ')' + ext;
  let stem = name.slice(0, -ext.length);
  while (Buffer.byteLength(stem + suffix) > 255) {
    stem = stem.slice(0, /[\uDC00-\uDFFF]$/.test(stem) ? -2 : -1);
  }
  return stem + suffix;
}

async function verify(handle, file) {
  const stat = await handle.stat();
  if (!stat.isFile() || stat.size !== file.bytes || stat.mtimeMs !== file.mtime || stat.ctimeMs !== file.ctime) {
    throw new SyncError('本地文件已变化，请重新选择。');
  }
}

export async function localHash(file, signal, progress) {
  signal.throwIfAborted();
  const handle = await open(file.file, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
  try {
    await verify(handle, file);
    const hash = createHash('sha256');
    let bytes = 0;
    for await (const chunk of handle.createReadStream({ autoClose: false })) {
      signal.throwIfAborted();
      hash.update(chunk);
      bytes += chunk.length;
      progress?.(bytes, file.bytes, 'verifyLocal');
    }
    await verify(handle, file);
    return hash.digest('hex');
  } finally { await handle.close(); }
}

export async function remoteHash(client, relative, info, progress, limit = maxBytes) {
  return client.get(relative, info, async (res, total) => {
    checkSize(total);
    if (total > limit) throw new SyncError('远程文件超出预期大小。');
    const hash = createHash('sha256');
    let bytes = 0;
    for await (const chunk of res) {
      bytes += chunk.length;
      if (bytes > limit) throw new SyncError('远程文件超出预期大小。');
      checkSize(bytes);
      if (total !== null && bytes > total) throw new SyncError('远程文件大小发生变化，请重试。');
      progress(bytes, total, 'verifyRemote');
      hash.update(chunk);
    }
    if (!bytes || (total !== null && bytes !== total)) throw new SyncError('文件传输不完整，请重试。');
    return { digest: hash.digest('hex'), bytes, etag: info.etag };
  });
}

export async function uploadBook({ library, client, job, signal, progress, index }) {
  const file = await library.resolve(job.libraryId);
  if (!file || file.filename !== job.name) throw new SyncError('书库文件缺失或已更改，请重新选择。');
  if (job.stamp && job.stamp !== fileStamp(file)) throw new SyncError('本地文件已变化，请重新查看差异。');
  checkSize(file.bytes);
  const { self: directory } = await client.inspect('', { directory: true });
  const digest = await localHash(file, signal, progress);
  // A lower-numbered conflict may have been removed since the last successful upload.
  // Check a previously assigned sibling before filling that gap with a duplicate.
  let checked;
  for (const record of index.values()) {
    if (record.libraryId !== job.libraryId || record.digest !== digest || record.relative === job.name) continue;
    const suffix = / \((\d{1,3})\)\.[^.]+$/.exec(record.relative);
    if (!suffix || +suffix[1] < 2 || +suffix[1] > 100 || numbered(job.name, +suffix[1] - 1) !== record.relative) continue;
    const { relative } = record;
    const remote = await client.inspect(relative, { optional: true });
    const known = index.lookup(relative, remote?.self);
    if (!remote || remote.self.directory || (remote.self.bytes !== null && remote.self.bytes !== file.bytes)) continue;
    if (known || (await remoteHash(client, relative, remote.self, progress)).digest === digest) {
      return { relative, digest, bytes: file.bytes, etag: remote.self.etag, skipped: true, local: file };
    }
    checked = relative;
  }
  for (let i = 0; i < 100; i++) {
    const relative = numbered(file.filename, i);
    if (relative === checked) continue;
    let remote = await client.inspect(relative, { optional: true });
    if (remote && job.automatic) throw new SyncError('远端已有同名文件，请查看差异。');
    const known = index.lookup(relative, remote?.self);
    if (!remote) {
      checkRemoteSpace(directory, file.bytes);
      const sent = await sendLocal(client, relative, file, digest, signal, progress);
      if (sent) {
        const { self } = await client.inspect(relative);
        if (self.directory || (self.bytes !== null && self.bytes !== file.bytes)
          || ((!self.etag || self.etag !== sent.etag) && (await remoteHash(client, relative, self, progress)).digest !== digest)) {
          throw new SyncError('提交后远程文件已变化，请重新核对。');
        }
        return { relative, digest, bytes: file.bytes, etag: self.etag, local: file };
      }
      // A concurrent writer may have claimed this name. Recheck it just once.
      remote = await client.inspect(relative, { optional: true });
      if (!remote) throw new SyncError('服务器拒绝提交上传文件，请确认支持 WebDAV MOVE。');
      if (job.automatic) throw new SyncError('远端已有同名文件，请查看差异。');
    }
    const { self } = remote;
    if (self.directory || (self.bytes !== null && self.bytes !== file.bytes)) continue;
    const match = known || await remoteHash(client, relative, self, progress);
    if (match.digest === digest) return { relative, digest, bytes: file.bytes, etag: self.etag, skipped: true, local: file };
  }
  throw new SyncError('同名文件过多，请更换远程目录。');
}

export async function sendLocal(client, relative, file, digest, signal, progress) {
  const handle = await open(file.file, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
  try {
    await verify(handle, file);
    let bytes = 0;
    const hash = createHash('sha256');
    async function* chunks() {
      for await (const chunk of handle.createReadStream({ autoClose: false })) {
        signal.throwIfAborted();
        bytes += chunk.length;
        if (bytes > file.bytes) throw new SyncError('本地文件已变化。');
        hash.update(chunk);
        progress(bytes, file.bytes, 'uploading');
        yield chunk;
      }
    }
    return await client.upload(relative, chunks(), file.bytes, async (temp, info) => {
      await verify(handle, file);
      if (bytes !== file.bytes || hash.digest('hex') !== digest) throw new SyncError('上传内容已变化，请重试。');
      const remote = await remoteHash(client, temp, info, progress, file.bytes);
      if (remote.digest !== digest) throw new SyncError('服务器暂存内容校验失败，未提交。');
      await verify(handle, file);
      signal.throwIfAborted();
      progress(0, null, 'committing');
    });
  } finally { await handle.close(); }
}

async function publish(staged, folder, name, { digest, bytes }, signal) {
  for (let i = 0; i < 100; i++) {
    signal.throwIfAborted();
    const target = path.join(folder, numbered(name, i));
    try {
      try { await link(staged, target); }
      catch (error) {
        if (!['ENOTSUP', 'ENOSYS', 'EPERM', 'EXDEV', 'EINVAL'].includes(error.code)) throw error;
        await copyFile(staged, target, constants.COPYFILE_EXCL);
      }
      return { target, created: true };
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const existing = await inspectLibraryImport(target);
      if (existing?.bytes === bytes && await localHash(existing, signal) === digest) return { target, created: false };
    }
  }
  throw new SyncError('本地同名文件过多，请整理下载目录。');
}

export async function importBook(options) {
  const { library, client, job, directory, signal, progress, index } = options;
  const { relative } = job;
  const remote = await client.inspect(relative, { optional: true });
  const known = index.lookup(relative, remote?.self);
  if (!remote) throw new SyncError('找不到远程文件，请刷新后重试。');
  const { self } = remote;
  if (self.directory) throw new SyncError('请选择电子书文件。');
  if (job.expected && (self.bytes !== job.expected.bytes || (job.expected.tagHint
      ? job.expected.tagHint !== (self.etag || self.tagHint) : self.etag !== job.expected.etag))) {
    throw new SyncError('远端文件已变化，请重新查看差异。');
  }
  checkSize(self.bytes);
  if (known) {
    const file = await library.resolve(known.libraryId);
    if (file && file.bytes === known.bytes && await localHash(file, signal, progress) === known.digest) {
      await discardPartial(job);
      return { libraryId: known.libraryId, digest: known.digest, bytes: file.bytes, etag: self.etag, skipped: true, local: file };
    }
  }

  await mkdir(directory, { recursive: true });
  const folder = path.join(await realpath(directory), 'WebDAV');
  await mkdir(folder, { recursive: true });
  if (!(await lstat(folder)).isDirectory()) throw new SyncError('本地 WebDAV 目录无效，请检查下载位置。');
  const { staged, ...result } = await downloadStage(options, folder, self).catch(error => {
    if (error.status !== 416 && !error.invalidRange) throw error;
    return downloadStage(options, folder, self);
  });
  try {
    progress(0, null, 'verifyLocal');
    const local = await inspectLibraryImport(staged);
    if (!local || local.bytes !== result.bytes) throw new SyncError('文件内容与电子书格式不符，未加入书库。');
    if (await localHash(local, signal, progress) !== result.digest) throw new SyncError('本地文件校验失败，请重试。');
    const candidates = new Set(await library.webdavCandidates(job.name, result.digest));
    for (const id of index.matching(result.digest)) candidates.add(id);
    for (const libraryId of candidates) {
      const file = await library.resolve(libraryId);
      if (file && file.bytes === result.bytes && await localHash(file, signal, progress) === result.digest) {
        return { ...result, libraryId, skipped: true, local: file };
      }
    }
    signal.throwIfAborted();
    progress(0, null, 'registering');
    const { target, created } = await publish(staged, folder, job.name, result, signal);
    try {
      const libraryId = await library.addWebdav(target, result.digest);
      return { ...result, libraryId, savedAs: path.basename(target) };
    } catch {
      if (created) await unlink(target).catch(() => {});
      throw new SyncError('无法写入书库，请检查数据目录权限和可用空间。');
    }
  } finally { await discardPartial(job); }
}
