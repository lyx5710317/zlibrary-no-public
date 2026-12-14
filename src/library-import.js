import path from 'node:path';
import { createHash } from 'node:crypto';
import { constants, createWriteStream } from 'node:fs';
import { copyFile, link, lstat, mkdir, mkdtemp, open, opendir, realpath, rmdir, unlink } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import { Transform } from 'node:stream';
import { fileFormat, inspectLibraryImport } from './local-library.js';
import { libraryMetadata } from './library-metadata.js';

async function scan(roots, signal, skipped, progress) {
  const files = new Set();
  const pending = [...roots];
  const seen = new Set();
  while (pending.length) {
    signal.throwIfAborted();
    const file = pending.pop();
    if (seen.has(file)) continue;
    seen.add(file);
    try {
      const info = await lstat(file);
      if (info.isSymbolicLink()) continue;
      if (info.isDirectory()) {
        for await (const item of await opendir(file)) {
          signal.throwIfAborted();
          if (item.name.startsWith('.') || item.isSymbolicLink()) continue;
          if (item.isDirectory() || fileFormat(item.name)) pending.push(path.join(file, item.name));
        }
      } else if (info.isFile() && fileFormat(path.basename(file))) files.add(file);
      progress({ phase: 'scan', total: files.size });
    } catch (error) {
      signal.throwIfAborted();
      skipped(file, '无法读取此目录或文件');
    }
  }
  return [...files];
}

async function hashFile(file, size, signal, staged) {
  signal.throwIfAborted();
  const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
  try {
    const before = await handle.stat();
    if (!before.isFile() || before.size !== size) throw new Error();
    const hash = createHash('sha256');
    let count = 0;
    signal.throwIfAborted();
    const reader = handle.createReadStream({ autoClose: false });
    if (staged) {
      const track = new Transform({
        transform(chunk, _encoding, done) {
          hash.update(chunk);
          count += chunk.length;
          done(null, chunk);
        },
      });
      await pipeline(reader, track, createWriteStream(staged, { flags: 'wx', mode: 0o600, flush: true }), { signal });
    } else {
      for await (const chunk of reader) {
        signal.throwIfAborted();
        hash.update(chunk);
        count += chunk.length;
      }
    }
    const after = await handle.stat();
    if (count !== size || before.ctimeMs !== after.ctimeMs || before.mtimeMs !== after.mtimeMs) throw new Error();
    return hash.digest('hex');
  } finally { await handle.close(); }
}

async function publish(temp, folder, filename, digest, size, signal) {
  const { name, ext } = path.parse(filename);
  for (let i = 1; i <= 1000; i++) {
    signal.throwIfAborted();
    const file = path.join(folder, i === 1 ? filename : name + ' (' + i + ')' + ext);
    try {
      try { await link(temp, file); }
      catch (error) {
        if (!['EPERM', 'ENOTSUP', 'ENOSYS', 'EXDEV', 'EINVAL'].includes(error.code)) throw error;
        await copyFile(temp, file, constants.COPYFILE_EXCL);
      }
      return { file, created: true };
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const existing = await lstat(file);
      if (existing.isFile() && existing.size === size && await hashFile(file, size, signal) === digest) return { file };
    }
  }
  throw new Error();
}

// Index sizes once per selection. Only read the content of an existing file if the incoming size matches.
async function fingerprintIndex(library, signal) {
  const paths = library.indexedFiles();
  const bySize = new Map(), digests = new Set(), indexed = new Set(paths);
  for (let offset = 0; offset < paths.length; offset += 16) {
    signal.throwIfAborted();
    await Promise.all(paths.slice(offset, offset + 16).map(async file => {
      const info = await lstat(file).catch(() => null);
      if (!info?.isFile()) return;
      if (!bySize.has(info.size)) bySize.set(info.size, []);
      bySize.get(info.size).push(file);
    }));
  }
  return {
    includes: file => indexed.has(file),
    mayMatch: size => bySize.has(size),
    add(size, digest) {
      if (!bySize.has(size)) bySize.set(size, []);
      digests.add(digest);
    },
    async has(size, digest) {
      const candidates = bySize.get(size);
      while (candidates?.length && !digests.has(digest)) {
        signal.throwIfAborted();
        const file = candidates.pop();
        try { digests.add(await hashFile(file, size, signal)); }
        catch { signal.throwIfAborted(); }
      }
      return digests.has(digest);
    },
  };
}

async function importFiles({ roots, mode, library, directory, signal, progress }) {
  const result = { added: 0, duplicate: 0, related: 0, failed: 0, errors: [], cancelled: false };
  function failed(file, reason) {
    result.failed++;
    if (result.errors.length < 30) result.errors.push({ filename: path.basename(file), reason });
  }
  const records = [];
  async function commit() {
    if (!records.length) return;
    const outcomes = await library.register(records);
    for (const item of outcomes) {
      if (item.skipped) result.duplicate++;
      else {
        result.added++;
        if (item.related) result.related++;
      }
    }
    records.length = 0;
  }
  let stage, folder;
  try {
    const files = await scan(roots, signal, failed, progress);
    if (!files.length) return result;
    progress({ phase: 'check', total: files.length });
    const index = await fingerprintIndex(library, signal);
    if (mode === 'copy') {
      await mkdir(directory, { recursive: true });
      folder = path.join(await realpath(directory), '本地导入');
      await mkdir(folder, { recursive: true });
      if (!(await lstat(folder)).isDirectory()) throw new Error('导入目录不可用。');
      stage = await mkdtemp(path.join(folder, '.import-'));
    }
    for (const [i, file] of files.entries()) {
      signal.throwIfAborted();
      const filename = path.basename(file);
      progress({ phase: 'import', current: i + 1, total: files.length, filename });
      signal.throwIfAborted();
      const temp = stage && path.join(stage, 'book.part');
      let created;
      try {
        const source = await inspectLibraryImport(file);
        if (!source) { failed(file, '文件内容与格式不符或无法读取'); continue; }
        // A selected file already linked by its canonical path cannot be registered twice.
        // Avoid hashing the whole book twice when rescanning a large existing shelf.
        if (index.includes(source.file)) { result.duplicate++; continue; }
        // Only stage on the first pass when no existing file could match.
        const checkFirst = temp && index.mayMatch(source.bytes);
        const digest = await hashFile(source.file, source.bytes, signal, checkFirst ? undefined : temp);
        if (await index.has(source.bytes, digest)) { result.duplicate++; continue; }
        signal.throwIfAborted();
        let book = source;
        if (temp) {
          if (checkFirst && await hashFile(source.file, source.bytes, signal, temp) !== digest) throw new Error();
          const published = await publish(temp, folder, filename, digest, source.bytes, signal);
          if (published.created) created = published.file;
          book = await inspectLibraryImport(published.file);
          if (!book) throw new Error();
        }
        const metadata = await libraryMetadata({ ...book, filename });
        records.push({ book, metadata, digest, source: 'local', mode });
        index.add(source.bytes, digest);
      } catch (error) {
        if (created) await unlink(created).catch(() => {});
        signal.throwIfAborted();
        failed(file, error.code === 'ENOSPC' ? '磁盘空间不足' : '文件发生变化或无法读写');
      } finally { if (temp) await unlink(temp).catch(() => {}); }
      if (records.length >= 32) await commit();
    }
  } catch (error) {
    if (!signal.aborted) throw new Error('无法完成导入，请检查书库和下载目录权限及剩余空间。');
    result.cancelled = true;
  } finally {
    if (stage) await rmdir(stage).catch(() => {});
  }
  await commit();
  return result;
}

export function createLibraryImporter({ library, getDirectory, demo, onChange }) {
  let task, controller, closed = false;
  return {
    start(roots, mode, progress = () => {}) {
      if (demo || closed || task) throw new Error('当前无法开始新的导入任务。');
      if (!['copy', 'link'].includes(mode) || !Array.isArray(roots) || !roots.length || !roots.every(file => path.isAbsolute(file))) {
        throw new Error('请选择本地电子书或文件夹。');
      }
      controller = new AbortController();
      task = importFiles({ roots, mode, library, directory: getDirectory(), signal: controller.signal, progress })
        .finally(() => { controller = null; task = null; onChange?.(); });
      return task;
    },
    isWorking: () => !!task,
    cancel() { controller?.abort(); },
    async close() { closed = true; controller?.abort(); await task; },
  };
}
