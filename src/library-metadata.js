import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import path from 'node:path';
import { DOMParser } from '@xmldom/xmldom';

const clean = (value, limit = 500) => typeof value === 'string'
  ? value.replace(/[\x00-\x1f\x7f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, limit) : '';

export function decodedText(data) {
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

function isbn(value) {
  const code = clean(value).replace(/^(?:urn:)?isbn(?:-1[03])?[: ]*/i, '').replace(/[\s-]/g, '').toUpperCase();
  if (/^97[89]\d{10}$/.test(code) && [...code].reduce((sum, c, i) => sum + c * (i % 2 ? 3 : 1), 0) % 10 === 0) return code;
  if (/^\d{9}[\dX]$/.test(code) && [...code].reduce((sum, c, i) => sum + (c === 'X' ? 10 : Number(c)) * (10 - i), 0) % 11 === 0) return code;
  return '';
}

async function block(handle, offset, length) {
  const data = Buffer.alloc(length);
  const { bytesRead } = await handle.read(data, 0, length, offset);
  return data.subarray(0, bytesRead);
}

function parseFb2(bytes, image) {
  const encoding = bytes[0] === 255 ? 'utf-16le' : bytes[0] === 254 ? 'utf-16be'
    : bytes.subarray(0, 160).toString().match(/encoding=["']([^"']+)/i)?.[1] || 'utf-8';
  const xml = new TextDecoder(encoding).decode(bytes);
  const start = xml.search(/<(?:[\w.-]+:)?FictionBook\b/i);
  const end = /<\/(?:[\w.-]+:)?description\s*>/i.exec(xml);
  if (start < 0 || !end || /<!ENTITY|<!DOCTYPE/i.test(xml)) return {};
  const rootTag = xml.slice(start + 1).match(/^[\w.:-]+/)[0];
  const doc = new DOMParser({ onError() { throw new Error(); } }).parseFromString(
    xml.slice(start, end.index + end[0].length) + '</' + rootTag + '>', 'application/xml');
  const elements = (parent, key) => Array.from(parent?.getElementsByTagNameNS('*', key) || []);
  const value = (node, key) => clean(elements(node, key)[0]?.textContent);
  const info = elements(doc, 'title-info')[0], pub = elements(doc, 'publish-info')[0];
  const cover = elements(elements(info, 'coverpage')[0], 'image')[0];
  const ref = cover?.getAttributeNS('http://www.w3.org/1999/xlink', 'href') || cover?.getAttribute('href');
  if (image && ref?.startsWith('#')) {
    for (const binary of xml.matchAll(/<(?:[\w.-]+:)?binary\b([^>]{1,1024})>([a-z0-9+/=\s]+)<\//gi)) {
      if (binary[1].match(/\bid\s*=\s*["']([^"']+)["']/i)?.[1] === ref.slice(1)) return { image: Buffer.from(binary[2], 'base64') };
    }
  }
  return { title: value(info, 'book-title'), language: value(info, 'lang'), hasImage: Boolean(ref),
    author: elements(info, 'author').map(a => ['first-name', 'middle-name', 'last-name'].map(k => value(a, k))
      .filter(Boolean).join(' ') || value(a, 'nickname')).filter(Boolean).join('、'),
    publisher: value(pub, 'publisher'), identifiers: [value(pub, 'isbn')], year: value(pub, 'year') || value(info, 'date') };
}

async function kindle(handle, bytes, image) {
  const count = bytes.readUInt16BE(76);
  const offset = index => bytes.readUInt32BE(78 + index * 8);
  const head = offset(0);
  const mobi = head + 16;
  if (!count || bytes.toString('ascii', mobi, mobi + 4) !== 'MOBI') return {};
  const decode = new TextDecoder(bytes.readUInt32BE(mobi + 12) === 1252 ? 'windows-1252' : 'utf-8');
  const start = head + bytes.readUInt32BE(mobi + 68);
  const result = { title: decode.decode(bytes.subarray(start, start + Math.min(2048, bytes.readUInt32BE(mobi + 72)))) };
  const exth = mobi + bytes.readUInt32BE(mobi + 4);
  if (bytes.toString('ascii', exth, exth + 4) !== 'EXTH') return result;
  let pos = exth + 12;
  const fields = new Map([[100, 'author'], [101, 'publisher'], [106, 'year'], [503, 'title'], [524, 'language']]);
  const records = Math.min(2048, bytes.readUInt32BE(exth + 8));
  for (let i = 0; i < records && pos + 8 <= bytes.length; i++) {
    const type = bytes.readUInt32BE(pos), length = bytes.readUInt32BE(pos + 4);
    if (length < 8 || pos + length > bytes.length) break;
    const data = bytes.subarray(pos + 8, pos + length);
    if (fields.has(type)) result[fields.get(type)] = decode.decode(data.subarray(0, 2048));
    if (type === 104) result.identifiers = [decode.decode(data)];
    if (type === 201 && data.length >= 4) {
      const index = bytes.readUInt32BE(mobi + 92) + data.readUInt32BE();
      result.hasImage = index < count;
      if (image && result.hasImage) {
        const size = (index + 1 < count ? offset(index + 1) : (await handle.stat()).size) - offset(index);
        if (size > 0 && size <= 10_000_000) result.image = await block(handle, offset(index), size);
      }
    }
    pos += length;
  }
  return result;
}

function pdf(bytes) {
  const source = bytes.toString('latin1');
  function field(key) {
    const match = new RegExp('/' + key + '\\s*(?:\\(((?:\\\\.|[^()\\\\]){0,2048})\\)|<([a-fA-F0-9]{2,4096})>)').exec(source);
    if (!match) return '';
    const raw = match[1] !== undefined ? Buffer.from(match[1].replace(/\\([\\()])/g, '$1'), 'latin1') : Buffer.from(match[2], 'hex');
    if (raw[0] === 254 && raw[1] === 255) return new TextDecoder('utf-16be').decode(raw);
    try { return new TextDecoder('utf-8', { fatal: true }).decode(raw); }
    catch { return new TextDecoder('windows-1252').decode(raw); }
  }
  return { title: field('Title'), author: field('Author'), year: field('CreationDate'), language: field('Lang') };
}

async function embedded(file, format, image = false) {
  if (format === 'EPUB') return (await import('./epub-cover.js')).extractEpub(file, true);
  if (!['FB2', 'MOBI', 'AZW3', 'PDF', 'TXT'].includes(format)) return {};
  const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) return {};
    const limit = format === 'TXT' ? 4096 : (format === 'FB2' && image) ? 16 * 1024 ** 2 : 1024 ** 2;
    const bytes = await block(handle, 0, Math.min(stat.size, limit));
    if (format === 'FB2') return parseFb2(bytes, image);
    if (format === 'PDF') return pdf(stat.size > limit ? Buffer.concat([bytes, await block(handle, stat.size - limit, limit)]) : bytes);
    if (format === 'TXT') {
      const lines = decodedText(bytes).split(/\r?\n/).slice(0, 15);
      const tags = {};
      for (const line of lines) {
        const match = line.trim().match(/^(书名|作者|出版社|语言|出版年份|ISBN)\s*[:：]\s*(.{1,160})$/i);
        if (match) tags[match[1].toUpperCase()] = match[2];
      }
      return { title: tags.书名, author: tags.作者, publisher: tags.出版社, language: tags.语言, year: tags.出版年份, identifiers: [tags.ISBN] };
    }
    return await kindle(handle, bytes, image);
  } finally { await handle.close(); }
}

export async function readEmbeddedImage(file) {
  return (await embedded(file, path.extname(file).slice(1).toUpperCase(), true)).image;
}

export async function libraryMetadata(book) {
  const raw = await embedded(book.file, book.format).catch(() => null) || {};
  const stem = path.parse(book.filename).name;
  const parsed = stem.match(/^《(.+?)》\s*[-—_ ]*\s*(.+)$/) || stem.match(/^(.+?)\s+[-—]\s+(.+)$/);
  const code = (raw.identifiers || []).map(isbn).find(Boolean) || isbn(stem.match(/(?:97[89][\d-]{10,15}|\d{9}[\dX])\b/)?.[0]);
  return { title: clean(raw.title) || clean(parsed?.[1]) || stem, author: clean(raw.author) || clean(parsed?.[2]),
    language: clean(raw.language, 80), year: clean(raw.year).match(/(?:1[0-9]|20)\d{2}/)?.[0] || '',
    publisher: clean(raw.publisher), isbn: code, hasImage: !!raw.hasImage };
}
