import { createHash, randomUUID } from 'node:crypto';
import { constants, createWriteStream } from 'node:fs';
import { lstat, mkdir, mkdtemp, open, readdir, realpath, rename, rmdir, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { atomicJson, safeFilename } from './utils.js';

const formats = ['EPUB', 'PDF', 'MOBI', 'AZW3', 'TXT', 'DJVU', 'FB2'];
const maxBytes = 512 * 1024 * 1024;
const maxMetadataBytes = 16 * 1024;
const markerName = '.zlibraryno-handoff.json';
const idPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const digestPattern = /^[0-9a-f]{64}$/;
const receiptStates = new Set(['added', 'duplicate', 'review', 'failed']);
const readOnly = constants.O_RDONLY | (constants.O_NOFOLLOW || 0);

function validId(value) {
  return typeof value === 'string' && idPattern.test(value);
}

function absolutePath(value) {
  return typeof value === 'string' && !value.includes('\0') && path.isAbsolute(value);
}

export function calibreNoHandoffPreferences(appData) {
  const override = process.env.ZLIB_CALIBRENO_HANDOFF_PREFERENCES_PATH;
  if (absolutePath(override)) return path.normalize(override);
  return path.join(appData, 'ZlibraryNo-CalibreNo', 'preferences.json');
}

function validFilename(name, format) {
  if (typeof name !== 'string' || !name.isWellFormed() || /[<>:"/\\|?*\x00-\x1f\x7f]|[. ]$/u.test(name)
      || /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]|conin\$|conout\$) *\./iu.test(name)) return false;
  const extension = path.extname(name).slice(1).toUpperCase();
  return extension === format || (format === 'DJVU' && extension === 'DJV');
}

function missing(error) {
  return error.code === 'ENOENT';
}

async function readJson(file, limit) {
  try {
    if (!(await lstat(file)).isFile()) throw new Error('不是普通的交接记录。');
    const handle = await open(file, readOnly);
    try {
      const stats = await handle.stat();
      if (!stats.isFile() || stats.size > limit) throw new Error('交接记录超过大小限制。');
      const buffer = Buffer.alloc(stats.size + 1);
      let size = 0;
      while (size < buffer.length) {
        const { bytesRead } = await handle.read(buffer, size, buffer.length - size, size);
        if (!bytesRead) break;
        size += bytesRead;
      }
      if (size !== stats.size) throw new Error('交接记录读取期间已变更。');
      return JSON.parse(buffer.subarray(0, size).toString('utf8'));
    } finally { await handle.close(); }
  } catch (error) {
    if (missing(error)) return undefined;
    throw error;
  }
}

function validRecord(record) {
  return record && validId(record.id) && validId(record.libraryId)
    && (record.jobId === undefined || (typeof record.jobId === 'string' && record.jobId.length <= 128))
    && formats.includes(record.format) && typeof record.title === 'string' && record.title.length <= 500
    && (record.filename === undefined
      ? typeof record.sourceName === 'string' && record.sourceName.length <= 180 && record.sourceName === safeFilename(record.sourceName)
      : record.filename === record.sourceName && validFilename(record.filename, record.format))
    && (record.directory === undefined || absolutePath(record.directory))
    && typeof record.sha256 === 'string' && digestPattern.test(record.sha256)
    && Number.isSafeInteger(record.bytes) && record.bytes > 0 && record.bytes <= maxBytes
    && typeof record.createdAt === 'string' && !Number.isNaN(Date.parse(record.createdAt))
    && (record.targetLibraryId === undefined || validId(record.targetLibraryId));
}

function manifestFor(record) {
  const { id, sourceName, bytes, sha256, targetLibraryId } = record;
  return { version: 1, id, filename: record.filename ?? 'book.' + record.format.toLowerCase(), sourceName, bytes, sha256,
    ...(targetLibraryId && { targetLibraryId }) };
}

async function markInbox(directory) {
  const marker = path.join(directory, markerName);
  try {
    await writeFile(marker, JSON.stringify({ version: 1 }), { flag: 'wx', flush: true, mode: 0o600 });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    if ((await readJson(marker, maxMetadataBytes))?.version !== 1) throw new Error('文件夹的交接标记无效。');
  }
}

function receiptFor(record, receipt) {
  if (!receipt || receipt.version !== 1 || receipt.id !== record.id || receipt.sha256 !== record.sha256
      || !receiptStates.has(receipt.status)
      || (receipt.libraryId !== undefined && !validId(receipt.libraryId))
      || (record.targetLibraryId && receipt.libraryId?.toLowerCase() !== record.targetLibraryId)
      || (receipt.bookId !== undefined && (!Number.isSafeInteger(receipt.bookId) || receipt.bookId < 1))) return null;
  if (['added', 'duplicate'].includes(receipt.status) && (!receipt.libraryId || !receipt.bookId)) return null;
  return receipt;
}

function sameManifest(manifest, record) {
  const expected = manifestFor(record);
  return manifest && Object.keys(expected).every(key => manifest[key] === expected[key])
    && manifest.targetLibraryId === expected.targetLibraryId;
}

async function copyAndHash(source, destination, signal) {
  const handle = await open(source.file, readOnly);
  try {
    const before = await handle.stat();
    if (!before.isFile() || before.size !== source.bytes || before.mtimeMs !== source.mtime || before.ctimeMs !== source.ctime) {
      throw new Error('源文件已变更，请从书库重新选择。');
    }
    const hash = createHash('sha256');
    let bytes = 0;
    const measure = new Transform({
      transform(chunk, _encoding, done) {
        bytes += chunk.length;
        if (bytes > source.bytes) return done(new Error('源文件已变更，请从书库重新选择。'));
        hash.update(chunk);
        done(null, chunk);
      },
    });
    await pipeline(handle.createReadStream({ autoClose: false }), measure, createWriteStream(destination, { flags: 'wx', flush: true }), { signal });
    const after = await handle.stat();
    if (bytes !== source.bytes || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs) {
      throw new Error('源文件已变更，请从书库重新选择。');
    }
    return hash.digest('hex');
  } finally { await handle.close(); }
}

export function createCalibreNoHandoff({ dataDir, demo, directory, preferencesPath, legacyDirectory, library }) {
  const override = absolutePath(directory) ? path.normalize(directory) : null;
  const available = !demo && (absolutePath(preferencesPath) || override !== null);
  const index = path.join(dataDir, 'calibreno-handoffs.json');
  const controller = new AbortController();
  let active, sendingId;

  async function history() {
    const saved = await readJson(index, 16 * 1024 * 1024);
    if (!saved) return [];
    if (saved.version !== 1 || !Array.isArray(saved.items) || !saved.items.every(validRecord)) {
      throw new Error('无法读取本地 CalibreNo 交接记录。');
    }
    return saved.items;
  }

  function recordDirectory(record) {
    return record.directory ?? override ?? (absolutePath(legacyDirectory) ? legacyDirectory : null);
  }

  async function getDirectory(handoffId) {
    if (!available) return null;
    if (handoffId !== undefined) {
      if (!validId(handoffId)) return null;
      const record = (await history()).find(item => item.id === handoffId);
      return record ? recordDirectory(record) : null;
    }
    if (override) return override;
    const saved = await readJson(preferencesPath, maxMetadataBytes);
    if (!saved) return null;
    if (saved.version !== 1 || !absolutePath(saved.directory)) throw new Error('无法读取待整理文件夹设置。');
    return path.normalize(saved.directory);
  }

  async function existingSpool(directory) {
    if (!directory) return undefined;
    try {
      if (!(await lstat(directory)).isDirectory()) throw new Error('收件箱不是普通目录。');
      return await realpath(directory);
    } catch (error) {
      if (missing(error)) return undefined;
      throw error;
    }
  }

  async function setDirectory(selection) {
    if (!available || !absolutePath(preferencesPath) || override) {
      throw new Error('无法更改此版本的待整理文件夹。');
    }
    if (!absolutePath(selection)) throw new Error('请选择待整理文件夹。');
    try {
      const selected = await realpath(selection);
      if (!await existingSpool(selected)) throw new Error('文件夹不存在。');
      await markInbox(selected);
      await atomicJson(preferencesPath, { version: 1, directory: selected }, { mode: 0o600 });
      return selected;
    } catch (error) {
      throw new Error('无法保存待整理文件夹，请检查权限。', { cause: error });
    }
  }

  async function existingPublication(root, record) {
    if (!root) return false;
    const handoff = path.join(root, record.id);
    try {
      if (!(await lstat(handoff)).isDirectory()) throw new Error('交接目录无效。');
      const committed = await readJson(path.join(handoff, 'manifest.json'), maxMetadataBytes);
      if (!sameManifest(committed, record)) throw new Error('交接记录与已发布的文件不匹配。');
      return true;
    } catch (error) {
      if (missing(error)) return false;
      throw error;
    }
  }

  async function present(record, spoolFor = existingSpool) {
    const { id, libraryId, jobId, title, format, createdAt } = record;
    const directory = recordDirectory(record);
    const item = { id, libraryId, ...(jobId && { jobId }), title, format, createdAt, state: 'waiting',
      filename: record.filename ?? record.sourceName, directory };
    try {
      const root = await spoolFor(directory);
      if (!await existingPublication(root, record)) return { ...item, state: 'failed', retryable: true };
      const raw = await readJson(path.join(root, id, 'receipt.json'), maxMetadataBytes).catch(() => undefined);
      const receipt = receiptFor(record, raw);
      if (!receipt) return item;
      return { ...item, state: receipt.status, ...(receipt.libraryId && { targetLibraryId: receipt.libraryId }),
        ...(receipt.bookId && ['added', 'duplicate'].includes(receipt.status) && { targetBookId: receipt.bookId }) };
    } catch {
      // Invalid or unavailable files cannot be treated as a successful import.
      return { ...item, state: 'failed' };
    }
  }

  async function sourceId({ jobId, libraryId } = {}) {
    if (jobId !== undefined) return library.idForJob(jobId);
    return validId(libraryId) ? libraryId : null;
  }

  async function pageOfRecords(input, size, requestedPage) {
    if (!available) return { directory: null, items: [], page: 1, pages: 1, total: 0 };
    try {
      const directory = await getDirectory();
      const filter = input.jobId !== undefined || input.libraryId !== undefined;
      const libraryId = filter ? await sourceId(input) : null;
      const filtered = (await history()).filter(item => !filter || item.libraryId === libraryId
        || (input.jobId !== undefined && item.jobId === input.jobId));
      const total = filtered.length;
      const pages = Math.max(1, Math.ceil(total / size));
      const page = Math.min(requestedPage, pages);
      const records = filtered.slice((page - 1) * size, page * size);
      const spools = new Map();
      function spoolFor(directory) {
        if (!spools.has(directory)) spools.set(directory, existingSpool(directory));
        return spools.get(directory);
      }
      return { directory, page, pages, total, items: await Promise.all(records.map(record => present(record, spoolFor))) };
    } catch (error) {
      throw new Error('无法读取本机 CalibreNo 收件箱或交接记录。', { cause: error });
    }
  }

  async function snapshot(input = {}) {
    if (!available) return { available, formats: [], items: [] };
    if (input.capability === '1') return { available, formats, items: [] };
    const { directory, items } = await pageOfRecords(input, 100, 1);
    return { available, configured: directory !== null, directory, formats, items };
  }

  async function listPage(input = {}) {
    const { directory, ...results } = await pageOfRecords(input, 20, input.page ?? 1);
    return { ...results, available, configured: directory !== null };
  }

  async function get(handoffId) {
    if (!available || !validId(handoffId)) return null;
    const record = (await history()).find(item => item.id === handoffId);
    return record ? present(record) : null;
  }

  async function publish(input) {
    const { signal } = controller;
    const selected = await getDirectory();
    if (!selected) throw new Error('请先选择待整理文件夹。');
    const libraryId = await sourceId(input);
    sendingId = libraryId;
    const source = libraryId ? await library.conversionSource(libraryId) : null;
    if (!source) throw new Error('找不到可交接的书籍，请先完成下载或重新关联文件。');
    if (!formats.includes(source.format)) throw new Error('CalibreNo 收件箱不支持此书籍格式。');
    if (!Number.isSafeInteger(source.bytes) || source.bytes <= 0 || source.bytes > maxBytes) {
      throw new Error('收件箱仅接收大小不超过 512 MB 的书籍。');
    }
    const { jobId, targetLibraryId: rawTarget } = input;
    if (rawTarget !== undefined && !validId(rawTarget)) throw new Error('目标书库无效。');
    const targetLibraryId = rawTarget?.toLowerCase();
    let stage;
    let stagedBook;
    const name = source.filename;
    if (!validFilename(name, source.format)) throw new Error('无法保留原文件名。');
    const invalidName = '待整理文件夹无法保留此文件名。';
    try {
      signal.throwIfAborted();
      if (override) await mkdir(selected, { recursive: true, mode: 0o700 });
      const root = await existingSpool(selected);
      if (!root) throw new Error('待整理文件夹不可用。');
      await markInbox(root);
      stage = await mkdtemp(path.join(root, '.partial-'));
      stagedBook = path.join(stage, name);
      const sha256 = await copyAndHash(source, stagedBook, signal).catch(error => {
        if (['ENAMETOOLONG', 'EINVAL'].includes(error.code)) throw new Error(invalidName, { cause: error });
        throw error;
      });
      if (!(await readdir(stage)).includes(name)) throw new Error(invalidName);
      signal.throwIfAborted();
      const items = await history();
      let record = items.find(item => item.libraryId === libraryId && item.sha256 === sha256
        && item.format === source.format && item.targetLibraryId === targetLibraryId
        && item.directory === root && item.filename === name);
      if (record && await existingPublication(root, record)) return present(record);
      if (!record) {
        record = { id: randomUUID(), libraryId, ...(jobId && { jobId }), format: source.format,
          title: source.title, sourceName: name, filename: name, directory: root, bytes: source.bytes, sha256,
          createdAt: new Date().toISOString(), ...(targetLibraryId && { targetLibraryId }) };
        if (Buffer.byteLength(JSON.stringify(manifestFor(record), null, 2)) > maxMetadataBytes) throw new Error(invalidName);
        await atomicJson(index, { version: 1, items: [record, ...items] }, { mode: 0o600 });
      }
      await atomicJson(path.join(stage, 'manifest.json'), manifestFor(record), { mode: 0o600 });
      signal.throwIfAborted();
      // The receiver can observe the final directory only after both committed files are present.
      await rename(stage, path.join(root, record.id));
      return await present(record);
    } catch (error) {
      if (signal.aborted) throw new Error('程序正在退出，交接未继续。', { cause: error });
      if (['源文件已变更，请从书库重新选择。', '待整理文件夹不可用。', invalidName].includes(error.message)) throw error;
      throw new Error('无法写入待整理文件夹，请检查权限和磁盘空间。', { cause: error });
    } finally {
      if (stage) {
        await unlink(stagedBook).catch(() => {});
        await unlink(path.join(stage, 'manifest.json')).catch(() => {});
        await rmdir(stage).catch(() => {});
      }
    }
  }

  async function send(input) {
    if (!available) throw new Error('请在 ZlibraryNo 桌面版中送交 CalibreNo。');
    if (active) throw new Error('正在发送另一本书，请稍候重试。');
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('请选择要交接的书籍。');
    const { jobId } = input;
    if (jobId !== undefined && (typeof jobId !== 'string' || !jobId.trim() || jobId.length > 128)) {
      throw new Error('下载任务无效。');
    }
    active = publish(input);
    try { return { item: await active }; }
    finally { active = sendingId = undefined; }
  }

  async function close() {
    controller.abort();
    await active?.catch(() => {});
  }

  return { usesBooks: ids => ids.has(sendingId), send, snapshot, listPage, get, close, getDirectory, setDirectory };
}
