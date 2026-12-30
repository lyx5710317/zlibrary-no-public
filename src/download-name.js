import path from 'node:path';
import { createHash } from 'node:crypto';
import { hashFile, publishStagedFile } from './library-file.js';
import { filenamePrefix, safeFilename } from './utils.js';

// Keep the historical byte limit so existing shortened filenames still match.
const downloadFilenameBytes = 255 - 8 - 42;

function downloadExtension(filename) {
  return filename.endsWith('.demo.txt') ? '.demo.txt' : path.extname(filename);
}

export function limitDownloadFilename(filename) {
  return limitComponent(filename, downloadFilenameBytes, downloadExtension(filename));
}

export function booklistFolder(title) {
  return limitComponent(safeFilename(String(title || '').trim() || '未命名书单'), 255, '');
}

function limitComponent(filename, maxBytes, extension) {
  if (Buffer.byteLength(filename) <= maxBytes) return filename;
  const stem = filename.slice(0, filename.length - extension.length);
  const fingerprint = createHash('sha256').update(filename).digest('hex').slice(0, 12);
  const suffix = `-${fingerprint}${extension}`;
  const limit = maxBytes - Buffer.byteLength(suffix);
  let bytes = 0, end = 0;
  for (const char of stem) {
    bytes += Buffer.byteLength(char);
    if (bytes > limit) break;
    end += char.length;
  }
  return stem.slice(0, end).replace(/[. ]+$/g, '') + suffix;
}

function cleanMetadata(value) {
  return String(value || '').replace(/[（(\[]([^）)\]]+)[）)\]]/g, (whole, content) => {
    const parts = content.trim().split(/[,;\s]+/);
    return parts.every(p => /^(?:z-library|z-lib|1lib|b-ok)(?:\.[a-z0-9-]+)+$/i.test(p)) ? '' : whole;
  }).replace(/\s+/g, ' ').trim();
}

export function bookFilename(book, suggested = '', { demo = false } = {}) {
  const suggestedExt = path.extname(suggested).slice(1).toLowerCase();
  const format = String(book.format || '').toLowerCase();
  const extension = /^[a-z0-9]{1,10}$/.test(suggestedExt) ? suggestedExt : /^[a-z0-9]{1,10}$/.test(format) ? format : 'bin';
  const suffix = demo ? '.demo.txt' : `.${extension}`;
  const title = safeFilename(cleanMetadata(book.title) || '未命名书籍');
  const rawAuthor = cleanMetadata(book.author);
  const author = rawAuthor ? filenamePrefix(safeFilename(rawAuthor), 64) : '';
  const rawYear = cleanMetadata(book.year);
  const year = rawYear ? filenamePrefix(safeFilename(rawYear), 24) : '';
  const authorPart = author ? `(${author})` : '';
  const yearPart = year ? `-${year}` : '';
  // Reserve room for author, year and extension when a long title must be shortened.
  const titlePart = filenamePrefix(title, 180 - suffix.length - authorPart.length - yearPart.length);
  return `${titlePart}${authorPart}${yearPart}${suffix}`;
}

export function legacyBookFilename(book, suggested = '', { demo = false } = {}) {
  const suggestedExt = path.extname(suggested).slice(1).toLowerCase();
  const format = String(book.format || '').toLowerCase();
  const extension = /^[a-z0-9]{1,10}$/.test(suggestedExt) ? suggestedExt : /^[a-z0-9]{1,10}$/.test(format) ? format : 'bin';
  const suffix = demo ? '.demo.txt' : `.${extension}`;
  const title = safeFilename(cleanMetadata(book.title) || '未命名书籍');
  const rawAuthor = cleanMetadata(book.author);
  const author = rawAuthor ? filenamePrefix(safeFilename(rawAuthor), 64) : '';
  const authorPart = author ? ` - ${author}` : '';
  const titlePart = filenamePrefix(title, 180 - suffix.length - authorPart.length);
  return `${titlePart}${authorPart}${suffix}`;
}

// Stage in the destination directory and claim a name only after the bytes are complete.
// A placeholder at the final path can be replaced by Finder while a transfer is in flight.
export async function publishDownload(staged, filename, size, signal) {
  const directory = path.dirname(staged);
  const digest = await hashFile(staged, size, signal);
  filename = limitDownloadFilename(filename);
  const extension = downloadExtension(filename);
  const stem = filename.slice(0, filename.length - extension.length);
  for (let n = 1; n <= 10000; n++) {
    const name = n === 1 ? filename : `${stem} (${n})${extension}`;
    try {
      signal.throwIfAborted();
      const rollback = await publishStagedFile(staged, path.join(directory, name), digest, size);
      return { filename: name, rollback };
    } catch (error) { if (error.code !== 'EEXIST') throw error; }
  }
  throw new Error('同名文件过多，请整理下载目录后重试');
}
