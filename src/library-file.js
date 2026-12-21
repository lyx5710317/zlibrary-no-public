import { createHash } from 'node:crypto';
import { constants, createWriteStream } from 'node:fs';
import { open } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import { Transform } from 'node:stream';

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
