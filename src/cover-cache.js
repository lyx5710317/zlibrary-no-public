import { createHash } from 'node:crypto';
import { open } from 'node:fs/promises';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { TaskLimiter } from './task-limiter.js';
import { atomicJson } from './utils.js';

export function coverVersion(file, source) {
  const fingerprint = [1, file?.file, file?.bytes, file?.mtime, file?.ctime, source];
  return createHash('sha256').update(JSON.stringify(fingerprint)).digest('hex').slice(0, 20);
}

function makeThumbnail(file) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./epub-cover.js', import.meta.url), { workerData: file, execArgv: [] });
    const timer = setTimeout(() => void worker.terminate().catch(reject), 10_000);
    worker.on('message', value => resolve(value ? Buffer.from(value) : null));
    worker.on('error', reject);
    worker.on('exit', () => { clearTimeout(timer); resolve(null); });
  });
}

async function readCover(cacheFile, version) {
  let handle;
  try {
    handle = await open(cacheFile, 'r');
    const info = await handle.stat();
    if (!info.isFile() || info.size > 1_200_000) return null;
    const saved = JSON.parse(await handle.readFile('utf8'));
    if (saved?.version !== version || typeof saved.image !== 'string') return null;
    const image = Buffer.from(saved.image, 'base64');
    return image[0] === 0xff && image[1] === 0xd8 ? image : null;
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => {});
  }
}

export function createCoverCache(dataDir) {
  const pending = new Map();
  const misses = new Map();
  const limiter = new TaskLimiter(2);

  async function load(id, version, file) {
    const cacheFile = path.join(dataDir, 'cover-cache', id + '.json');
    const saved = await readCover(cacheFile, version);
    if (saved) return saved;
    const image = await makeThumbnail(file).catch(() => null);
    if (image) await atomicJson(cacheFile, { version, image: image.toString('base64') }).catch(() => {});
    return image;
  }

  function get(id, version, file) {
    const key = id + ':' + version;
    if (pending.has(key)) return pending.get(key);
    if ((misses.get(key) || 0) > Date.now()) return null;
    const result = limiter.run(() => load(id, version, file)).then(image => {
      if (!image) {
        misses.delete(key);
        misses.set(key, Date.now() + 60_000);
        if (misses.size > 256) misses.delete(misses.keys().next().value);
      }
      return image;
    }).finally(() => pending.delete(key));
    pending.set(key, result);
    return result;
  }

  return { get };
}
