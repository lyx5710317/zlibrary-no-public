import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { copyFile, lstat, open, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { atomicJson, bookCoverUrl, safeFilename } from './utils.js';
import { coverVersion, createCoverCache } from './cover-cache.js';
import { matchesFb2Signature } from './convert-fb2.js';

const formats = new Set(['EPUB', 'PDF', 'MOBI', 'AZW3', 'TXT', 'DJVU', 'FB2', 'DEMO']);
const pageSize = 32;
const idPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

function validId(value) {
  return typeof value === 'string' && idPattern.test(value);
}

function normalized(value, size) {
  return typeof value === 'string' ? value.trim().slice(0, size) : '';
}

function timestamp(value) {
  const time = typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isFinite(time) ? new Date(time).toISOString() : null;
}

function downloadTime(job) {
  return job.status === 'completed' && !job.reused && !job.linkedFile ? timestamp(job.finishedAt) : null;
}

function libraryDates(entry) {
  const exactAddedAt = timestamp(entry.addedAt);
  const addedAt = exactAddedAt || timestamp(entry.completedAt);
  return {
    addedAt,
    downloadedAt: timestamp(entry.downloadedAt),
    addedAtEstimated: !!addedAt && !exactAddedAt && entry.jobs.length > 0,
  };
}

function fileFormat(filename, demo) {
  if (demo && filename.toLowerCase().endsWith('.demo.txt')) return 'DEMO';
  if (filename.toLowerCase().endsWith('.demo.txt')) return '';
  const extension = path.extname(filename).slice(1).toUpperCase();
  if (extension === 'DJV') return 'DJVU';
  return formats.has(extension) && extension !== 'DEMO' ? extension : '';
}

function bookFormat(value) {
  const format = normalized(value, 20).toUpperCase();
  return format === 'DJV' ? 'DJVU' : format;
}

function editionKey(value) {
  if (typeof value !== 'string' || value.length > 2048) return '';
  try {
    const url = new URL(value);
    const identifier = url.pathname.match(/^\/book\/[\w-]+(?=\/|$)/i)?.[0];
    if (url.protocol === 'https:' && !url.username && !url.password && identifier) return url.origin + identifier;
  } catch {
    // Ignore imported book URLs that cannot identify an edition.
  }
  return '';
}

function nativePath(file) {
  return typeof file === 'string' && file.length <= 32768 && !file.includes('\0') && path.isAbsolute(file)
    && (process.platform !== 'win32' || /^[a-z]:[\\/]|^\\\\[^.?]/i.test(file));
}

function pathKey(file) {
  if (/^[a-z]:[\\/]|^\\\\/i.test(file)) return path.win32.normalize(file).toLocaleLowerCase('en-US');
  return path.posix.normalize(file);
}

function savedForeignPath(job, filename) {
  const root = job.downloadRoot;
  const folder = job.folder || '';
  const foreign = process.platform === 'win32' ? path.posix : path.win32;
  if (!job.foreignDownloadRoot || typeof root !== 'string' || nativePath(root) || !foreign.isAbsolute(root)
      || /\u0000/u.test(root) || typeof folder !== 'string' || /[\\/:\u0000]/u.test(folder) || ['.', '..'].includes(folder)) return null;
  return foreign.join(root, folder, filename);
}

function isEpub(data) {
  if (data.length < 30 || data.readUInt32LE(0) !== 0x04034b50 || data.readUInt16LE(8) !== 0) return false;
  const nameBytes = data.readUInt16LE(26);
  const contentStart = 30 + nameBytes + data.readUInt16LE(28);
  const mime = 'application/epub+zip';
  return data.subarray(30, 30 + nameBytes).toString('ascii') === 'mimetype'
    && data.readUInt32LE(18) === mime.length
    && data.subarray(contentStart, contentStart + mime.length).toString('ascii') === mime;
}

function decodedText(data) {
  let encodings = ['utf-8', 'gb18030'];
  if (data[0] === 0xff && data[1] === 0xfe) encodings = ['utf-16le'];
  if (data[0] === 0xfe && data[1] === 0xff) encodings = ['utf-16be'];
  for (const encoding of encodings) {
    try {
      const text = new TextDecoder(encoding, { fatal: true }).decode(data, { stream: true });
      if (text.trim() && !/[\u0000-\u0008\u000e-\u001f]/u.test(text)) return text;
    } catch { /* Try the next text encoding. */ }
  }
  return '';
}

function matchesFormat(data, format) {
  switch (format) {
    case 'PDF': return data.subarray(0, 5).toString('ascii') === '%PDF-';
    case 'EPUB': return isEpub(data);
    case 'MOBI':
    case 'AZW3': return data.subarray(60, 68).toString('ascii') === 'BOOKMOBI';
    case 'DJVU': return data.subarray(0, 8).toString('ascii') === 'AT&TFORM' && /^DJV[UM]/.test(data.subarray(12, 16).toString('ascii'));
    case 'FB2': return matchesFb2Signature(data);
    case 'TXT': return !!decodedText(data);
    case 'DEMO': return decodedText(data).startsWith('演示下载占位文件（不是电子书）');
    default: return false;
  }
}

async function inspectFile(file, format, demo) {
  if (!nativePath(file)) return { availability: 'missing' };
  if (!format || fileFormat(path.basename(file), demo) !== format) return { availability: 'invalid' };
  let handle;
  try {
    const candidate = await lstat(file);
    if (!candidate.isFile()) return { availability: 'invalid' };
    const canonical = await realpath(file);
    handle = await open(canonical, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
    const info = await handle.stat();
    if (!info.isFile() || info.size === 0) return { availability: 'invalid' };
    const header = Buffer.alloc(8192);
    const { bytesRead } = await handle.read(header, 0, header.length, 0);
    if (!matchesFormat(header.subarray(0, bytesRead), format)) return { availability: 'invalid' };
    return { availability: 'available', file: canonical, filename: path.basename(file), format, bytes: info.size,
      mtime: info.mtimeMs, ctime: info.ctimeMs };
  } catch (error) {
    return { availability: ['ENOENT', 'ENOTDIR'].includes(error.code) ? 'missing' : 'unreadable' };
  } finally {
    await handle?.close();
  }
}

export async function inspectLocalConversionSource(file) {
  if (!nativePath(file)) return null;
  const format = fileFormat(path.basename(file), false);
  if (!['TXT', 'EPUB', 'PDF', 'FB2', 'MOBI', 'AZW3'].includes(format)) return null;
  const inspected = await inspectFile(file, format, false);
  if (inspected.availability !== 'available') return null;
  const title = safeFilename(path.parse(inspected.filename).name.trim() || '本地文件');
  return { ...inspected, title, author: '', year: '', language: '' };
}

function jobIdForConversion(entry) {
  // Older builds can still read picker results as ordinary library entries.
  return entry.conversionJobId ?? entry.localConversionJobId;
}

function isStoredEntry(entry) {
  return entry && validId(entry.id) && (entry.file === null || typeof entry.file === 'string')
    && ['filename', 'title', 'author', 'format', 'year', 'language', 'completedAt'].every(key => typeof entry[key] === 'string')
    && (formats.has(entry.format) || entry.format === '')
    && Array.isArray(entry.jobs) && entry.jobs.every(job => typeof job === 'string')
    && Array.isArray(entry.editions) && entry.editions.every(edition => typeof edition?.key === 'string' && typeof edition.format === 'string')
    && ((entry.derivedFrom === undefined && entry.conversionJobId === undefined
        && (entry.localConversionJobId === undefined || validId(entry.localConversionJobId)))
      || (validId(entry.derivedFrom) && entry.derivedFrom !== entry.id
        && validId(entry.conversionJobId) && entry.localConversionJobId === undefined));
}

async function readIndex(file) {
  try {
    const parsed = JSON.parse(await readFile(file, 'utf8'));
    if (parsed?.version !== 1 || !Array.isArray(parsed.entries) || !parsed.entries.every(isStoredEntry)
        || new Set(parsed.entries.map(entry => entry.id)).size !== parsed.entries.length) return { invalid: true };
    const conversionJobs = parsed.entries.map(jobIdForConversion).filter(Boolean);
    if (new Set(conversionJobs).size !== conversionJobs.length) return { invalid: true };
    return { entries: parsed.entries };
  } catch (error) {
    if (error.code === 'ENOENT') return { missing: true };
    if (error instanceof SyntaxError) return { invalid: true };
    if (['EACCES', 'EPERM', 'EISDIR', 'ENOTDIR', 'EBUSY'].includes(error.code)) return { unreadable: true };
    throw error;
  }
}

function indexEntries(entries) {
  const byId = new Map(), byDownloadJob = new Map(), byConversionJob = new Map();
  const bySource = new Map(), byEdition = new Map();
  for (const entry of entries) {
    byId.set(entry.id, entry);
    for (const job of entry.jobs) if (!byDownloadJob.has(job)) byDownloadJob.set(job, entry.id);
    const conversion = jobIdForConversion(entry);
    if (conversion) byConversionJob.set(conversion, entry);
    if (entry.derivedFrom) {
      const related = bySource.get(entry.derivedFrom) || [];
      related.push(entry);
      bySource.set(entry.derivedFrom, related);
    }
    for (const { key, format } of entry.editions) {
      const editions = byEdition.get(key) || [];
      editions.push({ entry, format });
      byEdition.set(key, editions);
    }
  }
  const ordered = entries.slice().sort((a, b) => b.completedAt.localeCompare(a.completedAt))
    .map(entry => ({ entry, text: (entry.title + ' ' + entry.author).normalize('NFKC').toLowerCase() }));
  return { byId, byDownloadJob, byConversionJob, bySource, byEdition, ordered };
}

export async function createLocalLibrary({ dataDir, demo = false, getJobs, filePath }) {
  const indexFile = path.join(dataDir, 'local-library.json');
  const coverCache = createCoverCache(dataDir);
  const main = await readIndex(indexFile);
  const backup = main.entries ? {} : await readIndex(indexFile + '.bak');
  let entries = main.entries || backup.entries || [];
  let rebuild = !main.entries && !!(main.invalid || backup.entries);
  let warning = '';
  let readOnly = main.unreadable || backup.unreadable;
  if (main.invalid && !readOnly) {
    try {
      await copyFile(indexFile, indexFile + '.corrupt-' + randomUUID(), constants.COPYFILE_EXCL);
    } catch {
      readOnly = true;
    }
    warning = backup.entries ? '书库索引已从备份恢复。' : '书库索引已损坏，已从现有下载记录重建。';
  }
  if (readOnly) warning = '书库索引暂时无法写入，当前列出可以读取的记录。';
  let serialized = Promise.resolve();
  let lookup = indexEntries(entries);

  function change(work) {
    const pending = serialized.then(work);
    serialized = pending.catch(() => {});
    return pending;
  }

  async function save(next, { transient = false } = {}) {
    if (!readOnly) {
      try {
        await atomicJson(indexFile, { version: 1, entries: next }, { backup: !rebuild });
      } catch (error) {
        if (!transient || !['EACCES', 'EPERM', 'EISDIR', 'ENOTDIR', 'EBUSY', 'EROFS', 'ENOSPC'].includes(error.code)) throw error;
        readOnly = true;
        warning = '书库索引暂时无法写入，当前列出可以读取的记录。';
      }
    } else if (!transient) throw new Error('书库索引暂时无法写入，请检查数据目录权限后重新启动应用');
    entries = next;
    lookup = indexEntries(next);
    rebuild = false;
  }

  function sync(snapshot = getJobs()) {
    const jobs = [];
    for (const job of snapshot) {
      if (job.status !== 'completed' || !normalized(job.id, 128) || !job.book || lookup.byDownloadJob.has(job.id)) continue;
      const filename = normalized(job.filename, 255);
      if (!filename || filename === '.' || filename === '..' || /[\\/:\u0000]/u.test(filename)) continue;
      let file;
      try { file = filePath(job); } catch { /* Keep the record when its historical path is unavailable. */ }
      jobs.push({ ...job, filename, file: nativePath(file) ? file : savedForeignPath(job, filename) });
    }
    if (!jobs.length && !rebuild) return serialized.then(() => false);
    return change(async () => {
      const pending = jobs.filter(job => !lookup.byDownloadJob.has(job.id));
      if (!pending.length && !rebuild) return false;
      const next = structuredClone(entries);
      const files = new Map(next.filter(item => item.file).map(item => [pathKey(item.file), item]));
      for (const job of pending) {
        const { book, filename, file } = job;
        const format = fileFormat(filename, demo) || bookFormat(book.format);
        // A present symlink is kept at its recorded path so it fails the open check.
        const metadata = nativePath(file) ? await lstat(file).catch(() => null) : null;
        const canonical = metadata?.isFile() ? await realpath(file).catch(() => file) : file;
        const downloadedAt = downloadTime(job);
        let entry = canonical ? files.get(pathKey(canonical)) : undefined;
        if (!entry) {
          entry = {
            id: randomUUID(),
            title: normalized(book.title, 500) || filename,
            author: normalized(book.author, 500),
            year: normalized(book.year, 12),
            language: normalized(book.language, 80),
            filename,
            format: formats.has(format) ? format : '',
            file: canonical,
            jobs: [],
            editions: [],
            completedAt: normalized(job.finishedAt || job.createdAt, 50),
            addedAt: new Date().toISOString(),
          };
          next.push(entry);
          if (canonical) files.set(pathKey(canonical), entry);
        }
        entry.jobs.push(job.id);
        if (downloadedAt && (!entry.downloadedAt || downloadedAt < entry.downloadedAt)) entry.downloadedAt = downloadedAt;
        const coverSource = bookCoverUrl(book.cover, book.url);
        if (coverSource && !entry.coverSource) entry.coverSource = coverSource;
        const key = editionKey(book.url);
        const editionFormat = bookFormat(book.format) || entry.format;
        if (key && !entry.editions.some(edition => edition.key === key && edition.format === editionFormat)) {
          entry.editions.push({ key, format: editionFormat });
        }
      }
      await save(next, { transient: true });
      return true;
    });
  }

  async function list({ query: rawQuery, format: rawFormat, page: rawPage } = {}) {
    await sync();
    const query = normalized(rawQuery, 300);
    const normalizedQuery = query.normalize('NFKC').toLowerCase();
    const format = bookFormat(rawFormat);
    const page = Math.max(1, Number.isSafeInteger(Number(rawPage)) ? Number(rawPage) : 1);
    const matching = lookup.ordered.filter(({ entry, text }) => (!format || entry.format === format) && text.includes(normalizedQuery));
    const pages = Math.max(1, Math.ceil(matching.length / pageSize));
    const current = Math.min(page, pages);
    const items = await Promise.all(matching.slice((current - 1) * pageSize, current * pageSize).map(async ({ entry }) => {
      const { id, title, author, format, year, language, filename, derivedFrom } = entry;
      const file = await inspectFile(entry.file, format, demo);
      const embedded = file.availability === 'available' && format === 'EPUB' ? file : null;
      const source = demo ? '' : bookCoverUrl(entry.coverSource);
      const cover = embedded || source ? { cover: `/api/library/covers/${id}?v=${coverVersion(embedded, source)}` } : {};
      return { id, title, author, format, year, language, filename, availability: file.availability, canRelink: !!format,
        ...libraryDates(entry),
        ...(derivedFrom && { derivedFrom }), ...(entry.localConversionJobId && { converted: true }), ...cover };
    }));
    return { items, query, format, page: current, total: matching.length, pages, warning };
  }

  async function bookDetails(id, requestedPage = 1) {
    await sync();
    const { byId, bySource } = lookup;
    const book = byId.get(id);
    if (!book) return null;

    const ancestors = new Set([book.id]);
    let anchor = book;
    while (anchor.derivedFrom) {
      const ancestor = byId.get(anchor.derivedFrom);
      if (!ancestor || ancestors.has(ancestor.id)) break;
      ancestors.add(ancestor.id);
      anchor = ancestor;
    }

    const branch = [anchor];
    const seen = new Set([anchor.id]);
    for (let index = 0; index < branch.length; index++) {
      for (const child of bySource.get(branch[index].id) || []) {
        if (seen.has(child.id)) continue;
        seen.add(child.id);
        branch.push(child);
      }
    }
    const related = branch.slice(1).filter(entry => entry.id !== book.id)
      .sort((a, b) => b.completedAt.localeCompare(a.completedAt) || a.id.localeCompare(b.id));
    const total = related.length;
    const pages = Math.max(1, Math.ceil(total / pageSize));
    const page = Math.min(requestedPage, pages);
    const derived = related.slice((page - 1) * pageSize, page * pageSize);
    const parent = byId.get(book.derivedFrom);
    const original = !anchor.derivedFrom && !anchor.localConversionJobId ? anchor : null;
    const visible = new Set([book, parent, original, ...derived].filter(Boolean));
    const references = new Map(await Promise.all([...visible].map(async entry => {
      const { id, format, conversionJobId } = entry;
      const { availability } = await inspectFile(entry.file, format, demo);
      return [id, { id, title: normalized(entry.title, 500), format, availability, ...(conversionJobId && { conversionJobId }) }];
    })));

    return {
      book: {
        ...references.get(book.id), author: normalized(book.author, 500), year: normalized(book.year, 12),
        language: normalized(book.language, 80), converted: !!jobIdForConversion(book),
      },
      lineage: {
        original: references.get(original?.id) || null,
        parent: references.get(parent?.id) || null,
        derived: derived.map(entry => references.get(entry.id)), page, pages, total,
      },
    };
  }

  async function matchBooks(books, limit) {
    if (!Array.isArray(books) || books.length > limit) throw new Error('每次可检查最多 ' + limit + ' 个书籍版本');
    await sync();
    const { byEdition } = lookup;
    const cache = new Map();
    async function match(book) {
      const key = editionKey(book?.url);
      const format = bookFormat(book?.format);
      if (!key) return null;
      for (const { entry, format: sourceFormat } of byEdition.get(key) || []) {
        if (format && format !== (entry.format === 'DEMO' ? sourceFormat : entry.format)) continue;
        if (!cache.has(entry.id)) cache.set(entry.id, inspectFile(entry.file, entry.format, demo));
        const file = await cache.get(entry.id);
        if (file.availability === 'available') return { book, file };
      }
      return null;
    }
    const matches = [];
    for (let offset = 0; offset < books.length; offset += pageSize) {
      matches.push(...await Promise.all(books.slice(offset, offset + pageSize).map(match)));
    }
    return matches;
  }

  async function known(books) {
    const matches = await matchBooks(books, 200);
    return matches.filter(Boolean).map(({ book }) => ({ url: book.url, format: book.format }));
  }

  async function findExisting(books) {
    const matches = await matchBooks(books, 5000);
    return new Map(matches.filter(Boolean).map(({ book, file }) => [book.url, file]));
  }

  async function resolveEntry(id) {
    if (!validId(id)) return null;
    await serialized;
    const entry = lookup.byId.get(id);
    if (!entry) return null;
    const file = await inspectFile(entry.file, entry.format, demo);
    return file.availability === 'available' ? { entry, file } : null;
  }

  async function resolve(id) {
    return (await resolveEntry(id))?.file || null;
  }

  async function conversionSource(id) {
    if (demo) return null;
    const resolved = await resolveEntry(id);
    if (!resolved) return null;
    const { title, author, year, language } = resolved.entry;
    return { ...resolved.file, title, author, year, language };
  }

  async function conversionWorkKey(id) {
    if (demo || !validId(id)) return undefined;
    await serialized;
    const seen = new Set();
    let entry = lookup.byId.get(id);
    while (entry?.derivedFrom && !seen.has(id)) {
      seen.add(id);
      id = entry.derivedFrom;
      entry = lookup.byId.get(id);
    }
    if (entry?.localConversionJobId) return `conversion:${entry.localConversionJobId}`;
    return `library:${seen.has(id) ? [...seen].sort()[0] : id}`;
  }

  async function derivedIdForJob(jobId) {
    if (demo || !validId(jobId)) return null;
    await serialized;
    return lookup.byConversionJob.get(jobId)?.id || null;
  }

  async function addDerived({ sourceId, sourceTitle, jobId, file, format }) {
    if (demo) throw new Error('演示模式下无法保存转换结果');
    const fromLocalFile = sourceId === undefined;
    const localTitle = normalized(sourceTitle, 500);
    if (!validId(jobId) || (fromLocalFile ? !localTitle : !validId(sourceId))) throw new Error('转换任务或原书籍无效');
    return change(async () => {
      const existing = lookup.byConversionJob.get(jobId);
      if (existing) {
        if (existing.derivedFrom !== sourceId || existing.format !== format || (fromLocalFile && existing.title !== localTitle)) {
          throw new Error('转换任务与已登记结果不匹配');
        }
        return existing.id;
      }
      const source = fromLocalFile ? { title: localTitle, author: '', year: '', language: '' } : lookup.byId.get(sourceId);
      if (!source) throw new Error('找不到转换来源书籍');
      const output = await inspectFile(file, format, false);
      if (output.availability !== 'available') throw new Error('无法读取转换结果或转换文件格式不匹配');
      if (entries.some(entry => entry.file && pathKey(entry.file) === pathKey(output.file))) {
        throw new Error('转换文件已关联到书库中的其他记录');
      }
      const { title, author, year, language, coverSource } = source;
      const addedAt = new Date().toISOString();
      const derived = {
        id: randomUUID(), title, author, year, language, coverSource,
        filename: output.filename, format: output.format, file: output.file,
        jobs: [], editions: [], completedAt: addedAt, addedAt,
        ...(fromLocalFile ? { localConversionJobId: jobId } : { derivedFrom: sourceId, conversionJobId: jobId }),
      };
      await save([...entries, derived]);
      return derived.id;
    });
  }

  async function cover(id, signal) {
    if (demo || !idPattern.test(id)) return null;
    await serialized;
    const entry = lookup.byId.get(id);
    if (!entry) return null;
    const file = entry.format === 'EPUB' ? await inspectFile(entry.file, entry.format, demo) : null;
    const embedded = file?.availability === 'available' ? file : null;
    const source = bookCoverUrl(entry.coverSource);
    const version = coverVersion(embedded, source);
    const image = embedded ? await coverCache.get(id, version, embedded.file, signal) : null;
    return image ? { image, version } : source ? { source } : null;
  }

  async function idForJob(jobId) {
    if (typeof jobId !== 'string' || !normalized(jobId, 128) || jobId.length > 128) return null;
    await serialized;
    const indexed = lookup.byDownloadJob.get(jobId);
    if (indexed) return indexed;
    const job = getJobs().find(item => item.id === jobId && item.status === 'completed');
    if (!job) return null;
    await sync([job]);
    return lookup.byDownloadJob.get(jobId) || null;
  }

  async function relink(id, file) {
    if (!idPattern.test(id)) return false;
    return change(async () => {
      const index = entries.findIndex(entry => entry.id === id);
      if (index === -1) return false;
      const validated = await inspectFile(file, entries[index].format, demo);
      if (validated.availability !== 'available') throw new Error('无法读取所选文件或文件格式不匹配，请选择原书籍文件');
      if (entries.some(entry => entry.id !== id && entry.file && pathKey(entry.file) === pathKey(validated.file))) {
        throw new Error('此文件已关联到书库中的另一本书');
      }
      const next = entries.slice();
      next[index] = { ...entries[index], file: validated.file, filename: validated.filename };
      await save(next);
      return true;
    });
  }

  const initialJobs = getJobs();
  const recoveredDownloads = new Map();
  for (const job of initialJobs) {
    const entry = lookup.byId.get(lookup.byDownloadJob.get(job.id));
    if (!entry || entry.downloadedAt) continue;
    const time = downloadTime(job);
    if (time && (!recoveredDownloads.has(entry.id) || time < recoveredDownloads.get(entry.id))) recoveredDownloads.set(entry.id, time);
  }
  if (recoveredDownloads.size) {
    await save(entries.map(entry => recoveredDownloads.has(entry.id)
      ? { ...entry, downloadedAt: recoveredDownloads.get(entry.id) } : entry), { transient: true });
  }
  await sync(initialJobs);
  return { sync, list, bookDetails, known, findExisting, resolve, cover, idForJob, relink, conversionSource, conversionWorkKey, addDerived, derivedIdForJob };
}
