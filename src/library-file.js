import path from 'node:path';
import { createHash } from 'node:crypto';
import { constants, createWriteStream } from 'node:fs';
import { copyFile, link, lstat, open, unlink } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import { Transform } from 'node:stream';

export function numberedFilename(name, index) {
  if (!index) return name;
  const ext = path.extname(name);
  const suffix = ' (' + (index + 1) + ')' + ext;
  if (Buffer.byteLength(suffix) > 255) throw new Error('文件扩展名过长。');
  let stem = name.slice(0, name.length - ext.length);
  while (Buffer.byteLength(stem + suffix) > 255) {
    stem = stem.slice(0, /[\uDC00-\uDFFF]$/.test(stem) ? -2 : -1);
  }
  return stem + suffix;
}

// A published path may be edited or replaced before indexing finishes. Never
// roll it back on path alone, including on volumes that cannot hard-link.
export async function publishStagedFile(staged, target, digest, size) {
  try { await link(staged, target); }
  catch (error) {
    if (!['EPERM', 'ENOTSUP', 'ENOSYS', 'EXDEV', 'EINVAL'].includes(error.code)) throw error;
    await copyFile(staged, target, constants.COPYFILE_EXCL);
  }
  const published = await lstat(target, { bigint: true });
  async function unchanged() {
    const now = await lstat(target, { bigint: true });
    return now.isFile() && now.dev === published.dev && now.ino === published.ino && now.ino !== 0n
      && now.ctimeNs === published.ctimeNs && now.mtimeNs === published.mtimeNs && Number(now.size) === size;
  }
  return async function rollback() {
    try {
      if (!await unchanged() || await hashFile(target, size, new AbortController().signal) !== digest) return;
      if (await unchanged()) await unlink(target);
    } catch { /* Leave an unverified file in place. */ }
  };
}

export async function hashFile(file, size, signal, staged) {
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
