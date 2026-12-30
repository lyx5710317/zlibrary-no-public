import { spawn } from 'node:child_process';
import { createReadStream, createWriteStream } from 'node:fs';
import { lstat, mkdtemp, open, rm, stat, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { writeKindleEpub } from './kindle-epub.js';
import { validateEpubForAzw3 } from './epub-layout.js';

export const kindleUnavailable = '缺少内置 MOBI／AZW3 转换组件，请在设置的诊断页检查转换组件。';
export const kindleWriterUnavailable = '缺少内置 MOBI／AZW3 生成组件，请在设置的诊断页检查转换组件。';
const inputTooLarge = 'MOBI／AZW3 原件超过 256 MB，无法转换。';
const epubTooLarge = 'EPUB 原件超过 256 MB，无法转换为 AZW3。';
const unsupported = '无法读取 MOBI／AZW3 原件，请确认文件完整且格式受支持。';
const protectedBook = '此 MOBI／AZW3 包含 DRM 或加密，无法转换。';
const noEpub = '无法从该 MOBI／AZW3 重建 EPUB，文件可能损坏或使用不支持的版式。';
const noAzw3 = '无法从该 EPUB 生成 AZW3。请检查原件是否损坏或使用了不受支持的版式。';
const maxInput = 256 * 1024 * 1024;

export async function kindleWorkerAvailable(workerPath) {
  if (!workerPath || !path.isAbsolute(workerPath)) return false;
  const file = await stat(workerPath).catch(() => null);
  return Boolean(file?.isFile() && file.size && (process.platform === 'win32' || (file.mode & 0o111)));
}

async function kindleHeader(input, azw3Output = false) {
  const file = await open(input, 'r');
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size < 120) throw new Error(unsupported);
    if (info.size > maxInput) throw new Error(inputTooLarge);
    const header = Buffer.alloc(82);
    if ((await file.read(header, 0, header.length, 0)).bytesRead !== header.length
        || header.toString('ascii', 60, 68) !== 'BOOKMOBI') throw new Error(unsupported);
    const records = header.readUInt16BE(76);
    const start = header.readUInt32BE(78);
    const record = Buffer.alloc(40);
    if (!records || start < 78 + 8 * records || start + record.length > info.size
        || (await file.read(record, 0, record.length, start)).bytesRead !== record.length
        || record.toString('ascii', 16, 20) !== 'MOBI') throw new Error(unsupported);
    if (record.readUInt16BE(12)) throw new Error(protectedBook);
    if (azw3Output) {
      const textRecords = record.readUInt16BE(8);
      if (records < 3 || !textRecords || textRecords >= records || record.readUInt32BE(36) !== 8
          || ![1, 2].includes(record.readUInt16BE(0)) || record.readUInt32BE(28) !== 65001) throw new Error(noAzw3);
      const index = Buffer.alloc(8 * records);
      if ((await file.read(index, 0, index.length, 78)).bytesRead !== index.length) throw new Error(noAzw3);
      let previous = 78 + index.length - 1;
      for (let offset = 0; offset < index.length; offset += 8) {
        const next = index.readUInt32BE(offset);
        if (next <= previous || next >= info.size) throw new Error(noAzw3);
        previous = next;
      }
    }
  } finally { await file.close(); }
}

function runWorker(executable, cwd, signal, writer = false) {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    // Relative names keep both workers inside the isolated job directory and support narrow-path libmobi builds.
    const args = writer ? ['book.epub', '-o', writer] : ['-e', 'book.mobi'];
    const child = spawn(executable, args, { cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let log = '';
    let processError, timedOut = false;
    const absorb = chunk => { log = (log + chunk.toString('utf8')).slice(-8192); };
    child.stdout.on('data', absorb);
    child.stderr.on('data', absorb);
    child.once('error', error => { processError = error; });
    const abort = () => {
      child.kill('SIGKILL');
      child.stdout.destroy();
      child.stderr.destroy();
    };
    const timer = setTimeout(() => { timedOut = true; abort(); }, 180_000);
    timer.unref();
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
    child.once('close', code => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      if (signal?.aborted) reject(signal.reason);
      else if (timedOut) reject(new Error(writer ? 'EPUB 转 AZW3 超时。' : 'MOBI／AZW3 离线转换超时。'));
      else if (processError) reject(new Error(writer ? kindleWriterUnavailable : kindleUnavailable, { cause: processError }));
      else if (!writer && code !== 0 && /\((?:encrypted file|unsupported encryption)\)/i.test(log)) reject(new Error(protectedBook));
      else if (writer && code !== 0 && /pre-paginated section [^\r\n]* has no page presentation|unsupported fixed-page viewport:/i.test(log)) {
        reject(new Error('EPUB 固定版式所需信息不完整，无法转换为 AZW3。'));
      }
      // The pinned writer reserves exit code 1 for a successfully written book with warnings.
      else if (code === 0 || (writer && code === 1)) resolve({ hasWarnings: code === 1 });
      else reject(new Error(writer ? noAzw3 : noEpub));
    });
  });
}

export async function convertEpubToAzw3({ input, output, workerPath, signal, format = 'AZW3' }) {
  signal?.throwIfAborted();
  if (!await kindleWorkerAvailable(workerPath)) throw new Error(kindleWriterUnavailable);
  let work;
  let created = false;
  try {
    const source = await stat(input);
    if (source.size > maxInput) throw new Error(epubTooLarge);
    if (!source.isFile() || !source.size) throw new Error(noAzw3);
    work = await mkdtemp(path.join(tmpdir(), 'zlib-azw3-'));
    const staged = path.join(work, 'book.epub');
    const filename = format === 'MOBI' ? 'book.mobi' : 'book.azw3';
    const result = path.join(work, filename);
    await pipeline(createReadStream(input, { start: 0, end: maxInput }), createWriteStream(staged, { flags: 'wx' }), { signal });
    if ((await stat(staged)).size > maxInput) throw new Error(epubTooLarge);
    await validateEpubForAzw3(staged, signal);
    const outcome = await runWorker(workerPath, work, signal, filename);
    const file = await lstat(result);
    if (!file.isFile()) throw new Error(noAzw3);
    await kindleHeader(result, format !== 'MOBI');
    signal?.throwIfAborted();
    const destination = await open(output, 'wx');
    created = true;
    try {
      await pipeline(createReadStream(result), destination.createWriteStream(), { signal });
    } finally { await destination.close(); }
    signal?.throwIfAborted();
    return outcome;
  } catch (error) {
    if (created) await unlink(output).catch(() => {});
    signal?.throwIfAborted();
    if (error.code === 'EEXIST') throw new Error('输出文件已存在，请选择新的位置。', { cause: error });
    if (/^(?:EPUB\s+)?[\p{Script=Han}]/u.test(error.message)) {
      if (format === 'MOBI' && error.message !== kindleWriterUnavailable && error.message.includes('AZW3')) {
        throw new Error(error.message.replaceAll('AZW3', 'MOBI'), { cause: error });
      }
      throw error;
    }
    throw new Error(noAzw3.replace('AZW3', format), { cause: error });
  } finally {
    if (work) await rm(work, { force: true, recursive: true, maxRetries: 4, retryDelay: 100 }).catch(() => {});
  }
}

export async function convertKindleToEpub({ input, output, workerPath, signal, title, author, language }) {
  signal?.throwIfAborted();
  if (!await kindleWorkerAvailable(workerPath)) throw new Error(kindleUnavailable);
  let work;
  try {
    await kindleHeader(input);
    work = await mkdtemp(path.join(tmpdir(), 'zlib-kindle-'));
    const staged = path.join(work, 'book.mobi');
    const result = path.join(work, 'book.epub');
    await pipeline(createReadStream(input, { start: 0, end: maxInput }), createWriteStream(staged, { flags: 'wx' }), { signal });
    await kindleHeader(staged);
    await runWorker(workerPath, work, signal);
    const file = await lstat(result).catch(() => null);
    if (!file?.isFile() || !file.size) throw new Error(noEpub);
    await writeKindleEpub(result, output, { signal, title, author, language });
  } catch (error) {
    signal?.throwIfAborted();
    if (/^[\p{Script=Han}]/u.test(error.message)) throw error;
    throw new Error(noEpub, { cause: error });
  } finally {
    if (work) await rm(work, { force: true, recursive: true, maxRetries: 4, retryDelay: 100 }).catch(() => {});
  }
}
