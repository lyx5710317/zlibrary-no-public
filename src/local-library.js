import { hashFile } from './library-file.js';
import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { copyFile, lstat, open, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { atomicJson, bookCoverUrl, safeFilename } from './utils.js';
import { coverVersion, createCoverCache } from './cover-cache.js';
import { matchesFb2Signature } from './convert-fb2.js';
import { hasEpubPackage } from './epub-layout.js';
import { catalog, originOf, queryLibrary, syncLabel } from './library-query.js';
import { decodedText, libraryMetadata } from './library-metadata.js';

const formats = new Set(['EPUB', 'PDF', 'MOBI', 'AZW3', 'TXT', 'DJVU', 'FB2', 'DEMO']);
const pageSize = 32;
const idPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

function validId(value) {
  return typeof value === 'string' && idPattern.test(value);
}

function normalized(value, size) {
  return typeof value === 'string' ? value.trim().slice(0, size) : '';
}

// This list also defines which fields are allowed to cross device boundaries.
function sharedFields(entry) {
  const result = {};
  for (const key of ['title', 'author', 'publisher', 'year', 'language', 'isbn']) {
    const value = normalized(entry?.[key], key === 'language' ? 80 : 500)
      .replace(/[\p{Cc}\u202a-\u202e\u2066-\u2069]/gu, '').toWellFormed();
    if (value) result[key] = value;
  }
  return result;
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

export function fileFormat(filename, demo = false) {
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

// The original file may no longer exist, so realpath cannot resolve alternate
// spellings. Be conservative when allocating new names on macOS volumes.
function importKey(file) {
  return process.platform === 'darwin' ? pathKey(file).normalize('NFC').toLowerCase() : pathKey(file);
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
    if (!matchesFormat(header.subarray(0, bytesRead), format)) {
      const epubZip = format === 'EPUB' && bytesRead >= 30 && header.readUInt32LE(0) === 0x04034b50;
      if (!epubZip || !await hasEpubPackage(handle.fd)) return { availability: 'invalid' };
    }
    return { availability: 'available', file: canonical, filename: path.basename(file), format, bytes: info.size,
      mtime: info.mtimeMs, ctime: info.ctimeMs };
  } catch (error) {
    return { availability: ['ENOENT', 'ENOTDIR'].includes(error.code) ? 'missing' : 'unreadable' };
  } finally {
    await handle?.close();
  }
}

export async function inspectLibraryImport(file) {
  const format = fileFormat(path.basename(file));
  const result = await inspectFile(file, format, false);
  return result.availability === 'available' ? result : null;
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
    for (const job of entry.jobs) if (!byDownloadJob.has(job)) byDownloadJob.set(job, entry.id);
    const conversion = jobIdForConversion(entry);
    if (conversion) byConversionJob.set(conversion, entry);
    if (entry.removedAt) continue;
    byId.set(entry.id, entry);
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
  return { byId, byDownloadJob, byConversionJob, bySource, byEdition, ...catalog(entries) };
}

export async function createLocalLibrary({ dataDir, demo = false, getJobs, filePath, pdfWorkerPath, onDownloaded }) {
  const indexFile = path.join(dataDir, 'local-library.json');
  const coverCache = createCoverCache(dataDir, pdfWorkerPath);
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
      const downloads = [];
      const files = new Map(next.filter(item => item.file && !item.removedAt).map(item => [pathKey(item.file), item]));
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
          if (downloadedAt) downloads.push(entry.id);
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
      if (downloads.length) onDownloaded?.(downloads);
      return true;
    });
  }

  // Only listing may reuse a validated header. Opening, conversion and removal
  // always inspect the actual file again, even when the catalog is unchanged.
  const headers = new WeakMap();
  async function inspect(entry) {
    const previous = headers.get(entry);
    if (previous) {
      try {
        const stat = await lstat(entry.file);
        if (stat.isFile() && stat.size === previous.bytes && stat.mtimeMs === previous.mtime
            && stat.ctimeMs === previous.ctime && await realpath(entry.file) === previous.file) return previous;
      } catch { /* Recheck below to distinguish inaccessible and missing files. */ }
      headers.delete(entry);
    }
    const file = await inspectFile(entry.file, entry.format, demo);
    if (file.availability === 'available') headers.set(entry, file);
    return file;
  }
  // Downloaded Kindle books may predate metadata indexing but still have an EXTH cover.
  const canReadCover = entry => entry.syncedCover || ['EPUB', 'AZW3', 'MOBI'].includes(entry.format)
    || entry.hasImage || (entry.format === 'PDF' && !!pdfWorkerPath);
  async function list(filters = {}, statuses = new Map(), selection = false, signal) {
    await sync();
    const { query: rawQuery, format: rawFormat, page: rawPage } = filters;
    const query = normalized(rawQuery, 300);
    const format = bookFormat(rawFormat);
    const page = Math.max(1, Number.isSafeInteger(Number(rawPage)) ? Number(rawPage) : 1);
    const index = lookup;
    const matching = await queryLibrary(index, { ...filters, format, query }, inspect, statuses, signal);
    let downloads;
    const eligible = (entry, file) => {
      if (file.availability !== 'available') return false;
      if (originOf(entry) === 'download') downloads ??= downloadHistory();
      return canTrash(entry, downloads, file.file);
    };
    if (selection) {
      const items = matching.map(({ entry }) => ({ id: entry.id, format: entry.format, title: entry.title }));
      if (items.length <= 50) {
        for (let start = 0; start < items.length; start += 16) {
          signal?.throwIfAborted();
          await Promise.all(matching.slice(start, start + 16).map(async ({ entry, file }, i) => {
            items[start + i].canTrash = eligible(entry, file || await inspect(entry));
          }));
        }
      }
      return { items };
    }
    const pages = Math.max(1, Math.ceil(matching.length / pageSize));
    const current = Math.min(page, pages);
    const items = await Promise.all(matching.slice((current - 1) * pageSize, current * pageSize).map(async ({ entry, file: verified, label }) => {
      const { id, title, author, format, year, language, filename, derivedFrom } = entry;
      const file = verified || await inspect(entry);
      const embedded = file.availability === 'available' && canReadCover(entry) ? file : null;
      const source = demo ? '' : bookCoverUrl(entry.coverSource);
      const cover = embedded || source ? { cover: `/api/library/covers/${id}?v=${coverVersion(embedded, source)}` } : {};
      const editions = index.related(entry, filters.bookId ? Infinity : 13);
      const moreEditions = !filters.bookId && editions.length > 12;
      if (moreEditions) editions.pop();
      return { id, title, author, format, year, language, languageLabel: language && label, filename, availability: file.availability, canRelink: !!format, canTrash: eligible(entry, file),
        ...libraryDates(entry), source: originOf(entry), mode: entry.mode, isbn: entry.isbn, publisher: entry.publisher,
        openedAt: entry.openedAt, bytes: file.bytes, syncStatus: syncLabel(statuses.get(id), file),
        moreEditions, editions: editions.map(({ id, title, format, year, publisher, filename }) => ({ id, title, format, year, publisher, filename })),
        ...(derivedFrom && { derivedFrom }), ...(entry.localConversionJobId && { converted: true }), ...cover };
    }));
    return { items, query, format, page: current, total: matching.length, pages, warning, languages: index.languages };
  }

  // Expose a metadata-only snapshot. No paths, source URLs or transfer history leave the library.
  async function opdsCatalog() {
    await sync();
    // A new index invalidates this snapshot without retaining an older copy of the entire library.
    lookup.opdsRows ??= lookup.ordered.filter(({ entry }) => formats.has(entry.format) && entry.format !== 'DEMO')
      .map(({ entry }) => ({
        id: entry.id, ...sharedFields(entry), format: entry.format,
        converted: !!jobIdForConversion(entry), addedAt: libraryDates(entry).addedAt, cover: !!canReadCover(entry),
      }));
    return lookup.opdsRows;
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

  function downloadHistory() {
    return new Map(getJobs().filter(job => job.status === 'completed').map(job => [job.id, job]));
  }

  function canTrash(entry, downloads, file) {
    if (demo || readOnly || entry.mode === 'link') return false;
    if (entry.source === 'local') return entry.mode === 'copy' && !!entry.digest && pathKey(entry.file) === pathKey(file);
    if (originOf(entry) !== 'download') return false;
    // A skipped download can point to a pre-existing original, including after an index rebuild.
    return entry.jobs.some(id => {
      const job = downloads.get(id);
      if (!job || job.reused || job.linkedFile) return false;
      try { return pathKey(filePath(job)) === pathKey(file); } catch { return false; }
    });
  }

  async function resolveTrashable(id, verify = true) {
    const result = await resolveEntry(id);
    if (!result) return null;
    const downloads = originOf(result.entry) === 'download' ? downloadHistory() : null;
    const { entry, file } = result;
    if (!canTrash(entry, downloads, file.file)) return null;
    if (verify && entry.source === 'local') {
      try {
        if (await hashFile(file.file, file.bytes, new AbortController().signal) !== entry.digest) return null;
      } catch { return null; }
    }
    return file;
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
      const { title, author, year, language, coverSource, publisher, isbn } = source;
      const addedAt = new Date().toISOString();
      const derived = {
        id: randomUUID(), title, author, year, language, coverSource, publisher, isbn,
        filename: output.filename, format: output.format, file: output.file,
        jobs: [], editions: [], completedAt: addedAt, addedAt,
        ...(fromLocalFile ? { localConversionJobId: jobId } : { derivedFrom: sourceId, conversionJobId: jobId }),
      };
      await save([...entries, derived]);
      return derived.id;
    });
  }

  function reservedForOtherBook(file, digest) {
    // Publishing at a missing entry's path would silently attach the new
    // contents to the old metadata. Only restore an exact, verified match.
    lookup.importPaths ??= new Map(entries.filter(item => !item.removedAt && nativePath(item.file))
      .map(item => [importKey(item.file), item]));
    const entry = lookup.importPaths.get(importKey(file));
    return !!entry && (entry.file !== file || entry.digest !== digest);
  }

  async function webdavCandidates(filename, digest) {
    await serialized;
    return entries.filter(entry => !entry.removedAt && (entry.filename === filename || entry.webdavDigest === digest || entry.digest === digest))
      .map(entry => entry.id);
  }

  async function addWebdav(file, digest) {
    const book = !demo && await inspectLibraryImport(file);
    if (!book) throw new Error('无法登记 WebDAV 文件');
    const metadata = await libraryMetadata(book);
    const [result] = await register([{ book, digest, metadata, source: 'webdav' }]);
    return result.id;
  }

  async function sharedMetadata(id) {
    await serialized;
    return sharedFields(lookup.byId.get(id));
  }

  async function mergeWebdav(id, digest, metadata, image, signal) {
    await change(async () => {
      const entry = lookup.byId.get(id);
      if (!entry || entry.source !== 'webdav' || entry.digest !== digest) return;
      const file = await inspectFile(entry.file, entry.format, demo);
      if (file.availability !== 'available') throw new Error('书籍已移动。');
      const next = { ...entry };
      for (const [key, value] of Object.entries(sharedFields(metadata))) {
        if (!next[key] || (key === 'title' && next.title === path.parse(entry.filename).name)) next[key] = value;
      }
      if (image && !entry.syncedCover) {
        const version = coverVersion(file, '');
        await coverCache.storeSynced(id, version, image, signal);
        next.syncedCover = version;
      }
      signal.throwIfAborted();
      if (Object.keys(next).some(key => next[key] !== entry[key])) await save(entries.map(item => item === entry ? next : item));
    });
  }

  function register(records) {
    return change(async () => {
      if (demo) throw new Error('演示模式不支持导入。');
      const next = entries.slice();
      const byFile = new Map(entries.filter(item => item.file && !item.removedAt).map(item => [pathKey(item.file), item]));
      const results = [];
      for (const { book, digest, metadata, mode, source } of records) {
        if (!/^[a-f0-9]{64}$/.test(digest)) throw new Error('导入校验失败。');
        const key = pathKey(book.file);
        if (byFile.has(key)) { results.push({ id: byFile.get(key).id, skipped: true }); continue; }
        const addedAt = new Date().toISOString();
        const entry = {
          id: randomUUID(), source, mode, digest, ...metadata, filename: book.filename, format: book.format, file: book.file,
          jobs: [], editions: [], completedAt: addedAt, addedAt,
        };
        next.push(entry);
        byFile.set(key, entry);
        results.push({ id: entry.id });
      }
      if (next.length > entries.length) await save(next);
      return results.map(result => ({ ...result, related: lookup.related(lookup.byId.get(result.id), 1).length > 0 }));
    });
  }

  function markOpened(id) {
    return change(async () => {
      if (lookup.byId.has(id)) await save(entries.map(entry => entry.id === id ? { ...entry, openedAt: new Date().toISOString() } : entry));
    });
  }

  async function removeRecords(selected) {
    // Keep job IDs so startup reconciliation cannot resurrect removed downloads or conversions.
    if (selected.size) await save(entries.flatMap(entry => !selected.has(entry.id) ? [entry]
      : entry.jobs.length || jobIdForConversion(entry) ? [{ ...entry, file: null, removedAt: new Date().toISOString() }] : []));
    return { removed: selected.size };
  }

  function remove(ids) {
    return change(async () => {
      if (!Array.isArray(ids) || !ids.length || !ids.every(validId)) throw new Error('请选择要移出的书籍。');
      return removeRecords(new Set(ids.filter(id => lookup.byId.has(id))));
    });
  }

  async function trash(id, expected, move) {
    // Hash outside the write queue. Serialize only the final identity check, OS move and index change.
    const verified = await resolveTrashable(id);
    const same = file => file && ['file', 'mtime', 'ctime', 'bytes'].every(key => file[key] === expected[key]);
    if (!same(verified)) return false;
    return change(async () => {
      const entry = lookup.byId.get(id);
      if (!entry) return false;
      const current = await inspectFile(entry.file, entry.format, demo);
      if (!same(current) || !canTrash(entry, originOf(entry) === 'download' ? downloadHistory() : null, current.file)) return false;
      if (!await move(current.file)) return false;
      await removeRecords(new Set([id]));
      return true;
    });
  }

  async function cover(id, signal) {
    if (demo || !idPattern.test(id)) return null;
    await serialized;
    const entry = lookup.byId.get(id);
    if (!entry) return null;
    const file = canReadCover(entry) ? await inspectFile(entry.file, entry.format, demo) : null;
    const embedded = file?.availability === 'available' ? file : null;
    const source = bookCoverUrl(entry.coverSource);
    const version = coverVersion(embedded, source);
    const synced = embedded && entry.syncedCover === version ? await coverCache.getSynced(id, version) : null;
    const image = synced || (embedded ? await coverCache.get(id, version, embedded.file, signal) : null);
    return image ? { image, version } : source ? { source } : null;
  }

  async function idForJob(jobId) {
    if (typeof jobId !== 'string' || !normalized(jobId, 128) || jobId.length > 128) return null;
    await serialized;
    const indexed = lookup.byDownloadJob.get(jobId);
    if (indexed) return lookup.byId.has(indexed) ? indexed : null;
    const job = getJobs().find(item => item.id === jobId && item.status === 'completed');
    if (!job) return null;
    await sync([job]);
    return lookup.byDownloadJob.get(jobId) || null;
  }

  async function relink(id, file) {
    if (!idPattern.test(id)) return false;
    return change(async () => {
      const index = entries.findIndex(entry => entry.id === id && !entry.removedAt);
      if (index === -1) return false;
      const validated = await inspectFile(file, entries[index].format, demo);
      if (validated.availability !== 'available') throw new Error('无法读取所选文件或文件格式不匹配，请选择原书籍文件');
      if (entries.some(entry => entry.id !== id && entry.file && pathKey(entry.file) === pathKey(validated.file))) {
        throw new Error('此文件已关联到书库中的另一本书');
      }
      const next = entries.slice();
      next[index] = { ...entries[index], file: validated.file, filename: validated.filename };
      next[index].mode = 'link';
      delete next[index].webdavDigest;
      delete next[index].syncedCover;
      delete next[index].digest;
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
  async function syncCandidates(ids) {
    await serialized;
    const candidates = ids ? [...ids].map(id => lookup.byId.get(id)).filter(Boolean) : lookup.byId.values();
    return Array.from(candidates, entry => ({
      id: entry.id, filename: entry.filename, source: originOf(entry), converted: !!jobIdForConversion(entry),
    }));
  }
  return { sync, list, opdsCatalog, bookDetails, known, findExisting, resolve, resolveTrashable, trash, cover, idForJob, relink, conversionSource, conversionWorkKey,
    recordedFilename: id => lookup.byId.get(id)?.filename,
    addDerived, derivedIdForJob, webdavCandidates, addWebdav, sharedMetadata, mergeWebdav, register, markOpened, remove, syncCandidates,
    reservedForOtherBook,
    indexedFiles: () => entries.filter(entry => !entry.removedAt && nativePath(entry.file)).map(entry => entry.file) };
}
