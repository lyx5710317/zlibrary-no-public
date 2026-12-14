import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { copyFile, link, lstat, mkdir, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { checkRemoteSpace, SyncError } from './webdav-client.js';
import { fileStamp, localHash, remoteHash, sendLocal } from './webdav-files.js';
import { discardPartial, downloadStage } from './webdav-stage.js';

// All paths are derived locally from known kinds and verified digests. A manifest
// cannot supply a URL, filename, local book ID or a destination on either device.
const kinds = {
  metadata: { folder: 'Metadata', name: 'metadata.json', limit: 32 * 1024, flag: 'm' },
  covers: { folder: 'Covers', name: 'cover.jpg', limit: 4 * 1024 ** 2, flag: 'c' },
  markdown: { folder: 'Exports', name: 'book.md', limit: 256 * 1024 ** 2, flag: 'd' },
  jsonl: { folder: 'Exports', name: 'corpus.jsonl', limit: 256 * 1024 ** 2, flag: 'j' },
};
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const serialize = item => Buffer.from(JSON.stringify(item) + '\n');
const invalid = () => new SyncError('附属文件或清单校验失败，未覆盖已有文件。');
const manifestName = /^(\d{13})-(m?c?d?j?)-([a-f0-9]{64})\.json$/;
export const enabledAssets = policy => Object.keys(kinds).filter(key => policy[key] === true);

function location(managed, kind, sha256) {
  const { folder, name } = kinds[kind];
  return (managed ? '' : '.zlibraryno/') + folder + '/' + sha256 + path.extname(name);
}

async function localFile(file, limit) {
  const stat = await lstat(file);
  if (!stat.isFile() || stat.nlink !== 1 || stat.size <= 0 || stat.size > limit || await realpath(file) !== file) {
    throw new SyncError('附属文件不符合大小或路径要求。');
  }
  return { file, bytes: stat.size, mtime: stat.mtimeMs, ctime: stat.ctimeMs };
}

function attachmentProgress(progress) {
  return (bytes, total) => progress(bytes, total, 'attachments');
}

async function put({ client, signal, progress }, relative, source, sha256) {
  const bytes = source.length ?? source.bytes;
  const report = attachmentProgress(progress);
  await client.ensureFolder(path.posix.dirname(relative));
  async function verify(name, info) {
    if (info.directory || (info.bytes !== null && info.bytes !== bytes)) throw invalid();
    const match = await remoteHash(client, name, info, report, bytes);
    if (match.digest !== sha256) throw invalid();
  }
  const previous = await client.inspect(relative, { optional: true });
  if (previous) {
    await verify(relative, previous.self);
    return;
  }
  checkRemoteSpace((await client.inspect('', { directory: true })).self, bytes);
  const sent = Buffer.isBuffer(source) ? await client.upload(relative, source, bytes, verify)
    : await sendLocal(client, relative, source, sha256, signal, report);
  const { self } = await client.inspect(relative);
  if (!sent || !sent.etag || sent.etag !== self.etag || self.bytes !== bytes) await verify(relative, self);
}

async function manifests(client, folder) {
  const result = await client.inspect(folder, { directory: true, optional: true, list: true });
  return (result?.items || []).filter(item => !item.directory && manifestName.test(item.name))
    .sort((a, b) => b.name.localeCompare(a.name));
}

async function push(options, folder) {
  const { library, signal, book, selected, client, index, managed, syncExports } = options;
  const sources = {};
  if (selected.includes('metadata')) sources.metadata = serialize(await library.sharedMetadata(book.libraryId));
  if (selected.includes('covers')) {
    const cover = await library.cover(book.libraryId, signal);
    if (cover?.image) sources.covers = cover.image; // Never fetch a remote cover URL for sync.
  }
  const formats = selected.filter(kind => kind === 'markdown' || kind === 'jsonl');
  if (formats.length && syncExports) {
    for (const { kind, file, sha256 } of await syncExports(book.libraryId, book.digest, formats)) {
      const source = await localFile(file, kinds[kind].limit);
      if (await localHash(source, signal, attachmentProgress(options.progress)) !== sha256) {
        throw new SyncError('导出文件已修改，请重新导出后再同步。');
      }
      sources[kind] = { ...source, sha256 };
    }
  }
  if (fileStamp(await library.resolve(book.libraryId)) !== fileStamp(book.local)) throw new SyncError('书库原件已变化。');
  const assets = {};
  for (const [kind, source] of Object.entries(sources)) {
    const bytes = source.length ?? source.bytes;
    if (!bytes || bytes > kinds[kind].limit) throw new SyncError('附属文件超出大小限制。');
    const sha256 = source.sha256 || hash(source);
    await put(options, location(managed, kind, sha256), source, sha256);
    assets[kind] = { sha256, bytes };
  }
  const keys = Object.keys(assets);
  if (!keys.length && !managed) return 0;
  const device = index.deviceKey;
  if (managed) {
    const identity = serialize({ version: 1, device });
    await put(options, '.zlibraryno/devices/' + device + '.json', identity, hash(identity));
  }
  // Publish immutable snapshots last. Parallel writers never replace each other's records.
  const body = serialize({ version: 1, device, book: { sha256: book.digest, bytes: book.bytes, relative: book.relative }, assets });
  const digest = hash(body);
  const suffix = '-' + keys.map(kind => kinds[kind].flag).join('') + '-' + digest + '.json';
  await client.ensureFolder(folder);
  const previous = (await manifests(client, folder)).find(item => item.name.endsWith(suffix));
  await put(options, folder + '/' + (previous?.name || Date.now() + suffix), body, digest);
  return keys.length;
}

async function readManifest(client, folder, item, digest, book) {
  if (item.bytes > 16384) throw invalid();
  return client.get(folder + '/' + item.name, item, async res => {
    const blocks = [];
    let bytes = 0;
    for await (const chunk of res) {
      if ((bytes += chunk.length) > 16384) throw invalid();
      blocks.push(chunk);
    }
    const body = Buffer.concat(blocks);
    if (hash(body) !== digest) throw invalid();
    let value;
    try { value = JSON.parse(body.toString()); } catch { throw invalid(); }
    if (value?.version !== 1 || value.book?.sha256 !== book.digest || value.book?.bytes !== book.bytes) throw invalid();
    return value.assets;
  });
}

async function subfolder(parent, name) {
  const folder = path.join(parent, name);
  await mkdir(folder, { mode: 0o700 }).catch(error => { if (error.code !== 'EEXIST') throw error; });
  if (!(await lstat(folder)).isDirectory() || await realpath(folder) !== folder) throw new SyncError('本地附属文件目录无效。');
  return folder;
}

async function pullFile(options, root, destination, kind, ref) {
  const { client, managed, signal, progress } = options;
  const { name, limit } = kinds[kind];
  if (typeof ref?.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(ref.sha256)
      || !Number.isSafeInteger(ref.bytes) || ref.bytes < 1 || ref.bytes > limit) throw invalid();
  const relative = location(managed, kind, ref.sha256);
  const job = { name, relative };
  const report = attachmentProgress(progress);
  const { name: stem, ext } = path.parse(name);
  const filenames = [name, stem + '-' + ref.sha256.slice(0, 16) + ext];
  // Do not download a large export again when an earlier import already verified it.
  if (kind === 'markdown' || kind === 'jsonl') {
    for (const filename of filenames) {
      const existing = await localFile(path.join(destination, filename), limit).catch(() => null);
      if (existing?.bytes === ref.bytes && await localHash(existing, signal, report) === ref.sha256) return;
    }
  }
  const { self } = await client.inspect(relative);
  if (self.directory || (self.bytes !== null && self.bytes !== ref.bytes)) throw invalid();
  try {
    const { staged, digest } = await downloadStage({ client, job, signal, progress: report, checkpoint: async () => {} },
      root, { ...self, bytes: ref.bytes });
    if (digest !== ref.sha256 || await localHash(await localFile(staged, limit), signal, report) !== digest) throw invalid();
    let result;
    if (kind === 'metadata') {
      try { result = JSON.parse(await readFile(staged, 'utf8')); } catch { throw invalid(); }
      if (!result || typeof result !== 'object' || Array.isArray(result)) throw invalid();
    } else if (kind === 'covers') {
      result = await readFile(staged);
      if (result[0] !== 255 || result[1] !== 216) throw invalid();
    }
    for (const filename of filenames) {
      const target = path.join(destination, filename);
      signal.throwIfAborted();
      try {
        try { await link(staged, target); }
        catch (error) {
          if (!['ENOTSUP', 'ENOSYS', 'EPERM', 'EXDEV', 'EINVAL'].includes(error.code)) throw error;
          await copyFile(staged, target, constants.COPYFILE_EXCL);
        }
        return result;
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        const previous = await localFile(target, limit).catch(() => null);
        if (previous?.bytes === ref.bytes && await localHash(previous, signal, report) === digest) return result;
      }
    }
    throw new SyncError('本地已有不同版本的附属文件，已保留原文件。');
  } finally { await discardPartial(job); }
}

async function pull(options, folder) {
  const { client, selected, book, library, signal, directory } = options;
  const pending = new Set(selected);
  const found = {};
  // Select the newest snapshot for each requested kind, reading at most four manifests.
  for (const item of await manifests(client, folder)) {
    const [, , flags, digest] = manifestName.exec(item.name);
    const wanted = [...pending].filter(kind => flags.includes(kinds[kind].flag));
    if (!wanted.length) continue;
    const assets = await readManifest(client, folder, item, digest, book);
    for (const kind of wanted) {
      found[kind] = assets?.[kind];
      pending.delete(kind);
    }
    if (!pending.size) break;
  }
  const count = Object.keys(found).length;
  if (!count) return 0;
  await mkdir(directory, { recursive: true });
  const root = await subfolder(await realpath(directory), 'WebDAV');
  const base = await subfolder(root, '附属文件');
  const title = [...book.name].slice(0, 42).join('');
  const destination = await subfolder(base, title + ' - ' + book.digest.slice(0, 16));
  const values = {};
  for (const [kind, ref] of Object.entries(found)) values[kind] = await pullFile(options, root, destination, kind, ref);
  if (values.metadata || values.covers) {
    if (fileStamp(await library.resolve(book.libraryId)) !== fileStamp(book.local)) throw new SyncError('书库原件已变化。');
    await library.mergeWebdav(book.libraryId, book.digest, values.metadata, values.covers, signal);
  }
  return count;
}

export async function syncAssets(options) {
  const folder = '.zlibraryno/manifests/' + options.book.digest;
  return options.book.direction === 'upload' ? push(options, folder) : pull(options, folder);
}
