import { createHash } from 'node:crypto';
import { open, mkdtemp, readFile, rmdir, unlink } from 'node:fs/promises';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { TaskLimiter } from './task-limiter.js';
import { atomicJson } from './utils.js';
import { renderPdfPage } from './convert-pdf.js';

export function coverVersion(file, source) {
  const fingerprint = [1, file?.file, file?.bytes, file?.mtime, file?.ctime, source];
  return createHash('sha256').update(JSON.stringify(fingerprint)).digest('hex').slice(0, 20);
}

function makeThumbnail(file, signal) {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const worker = new Worker(new URL('./epub-cover.js', import.meta.url), { workerData: file, execArgv: [] });
    const terminate = () => void worker.terminate().catch(reject);
    const timer = setTimeout(terminate, 10_000);
    let image;
    worker.once('message', value => { image = value ? Buffer.from(value) : null; });
    worker.once('error', reject);
    worker.once('exit', code => {
      clearTimeout(timer);
      signal.removeEventListener('abort', terminate);
      resolve(code === 0 && !signal.aborted ? image ?? null : null);
    });
    signal.addEventListener('abort', terminate, { once: true });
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

export function createCoverCache(dataDir, pdfWorkerPath) {
  const pending = new Map();
  const misses = new Map();
  const limiter = new TaskLimiter(2);
  const pdfLimiter = new TaskLimiter(1);

  async function pdfCover(input, signal) {
    const previewDirectory = await mkdtemp(path.join(dataDir, 'pdf-cover-'));
    const output = path.join(previewDirectory, 'page-1.jpg');
    try {
      const previewSignal = AbortSignal.any([signal, AbortSignal.timeout(30_000)]);
      if (!await renderPdfPage({ input, signal: previewSignal, executable: pdfWorkerPath, page: 1, previewDirectory })) return null;
      return await readFile(output);
    } finally {
      await unlink(output).catch(() => {});
      await rmdir(previewDirectory).catch(() => {});
    }
  }

  async function load(id, version, file, signal) {
    const cacheFile = path.join(dataDir, 'cover-cache', id + '.json');
    const saved = await readCover(cacheFile, version);
    if (saved) return saved;
    const image = await (/\.pdf$/i.test(file) ? pdfCover(file, signal) : makeThumbnail(file, signal)).catch(() => null);
    if (signal.aborted) return null;
    if (image) await atomicJson(cacheFile, { version, image: image.toString('base64') }).catch(() => {});
    return image;
  }

  async function get(id, version, file, signal) {
    if (signal?.aborted) return null;
    const key = id + ':' + version;
    if ((misses.get(key) || 0) > Date.now()) return null;
    let entry = pending.get(key);
    if (!entry) {
      const controller = new AbortController();
      entry = { controller, readers: 0, done: false };
      const queue = /\.pdf$/i.test(file) ? pdfLimiter : limiter;
      entry.result = queue.run(() => load(id, version, file, controller.signal), controller.signal).then(image => {
        if (!image && !controller.signal.aborted) {
          misses.delete(key);
          misses.set(key, Date.now() + 60_000);
          if (misses.size > 256) misses.delete(misses.keys().next().value);
        }
        return image;
      }).catch(error => {
        if (controller.signal.aborted) return null;
        throw error;
      }).finally(() => {
        entry.done = true;
        if (pending.get(key) === entry) pending.delete(key);
      });
      pending.set(key, entry);
    }
    entry.readers++;
    let onAbort;
    try {
      if (!signal) return await entry.result;
      const stopped = new Promise(resolve => {
        onAbort = () => resolve(null);
        signal.addEventListener('abort', onAbort, { once: true });
      });
      return await Promise.race([entry.result, stopped]);
    } finally {
      signal?.removeEventListener('abort', onAbort);
      if (--entry.readers === 0 && !entry.done) {
        pending.delete(key);
        entry.controller.abort();
      }
    }
  }

  const synced = id => path.join(dataDir, 'cover-cache', id + '-synced.json');
  async function storeSynced(id, version, bytes, signal) {
    const image = await limiter.run(() => makeThumbnail(bytes, signal), signal);
    if (!image || signal.aborted) throw new Error('无法读取同步封面。');
    await atomicJson(synced(id), { version, image: image.toString('base64') });
  }
  return { get, storeSynced, getSynced: (id, version) => readCover(synced(id), version) };
}
