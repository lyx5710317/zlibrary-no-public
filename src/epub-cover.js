import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { parentPort, workerData } from 'node:worker_threads';
import { DOMParser } from '@xmldom/xmldom';
import jpeg from 'jpeg-js';
import { PNG } from 'pngjs';
import yauzl from 'yauzl';

const xmlLimit = 1_000_000;
const imageLimit = 10_000_000;
const maxPixels = 16_000_000;
const archiveOrigin = 'https://epub.invalid';
const pngMagic = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

async function listEntries(zip) {
  if (zip.entryCount > 25_000) return new Map();
  const entries = new Map();
  for await (const entry of zip.eachEntry()) {
    if (!entries.has(entry.fileName)) entries.set(entry.fileName, entry);
  }
  return entries;
}

async function readEntry(zip, entry, limit) {
  if (!entry || !entry.uncompressedSize || entry.uncompressedSize > limit || entry.compressedSize > limit) return null;
  const stream = await zip.openReadStreamPromise(entry);
  const chunks = [];
  let bytes = 0;
  for await (const chunk of stream) {
    bytes += chunk.length;
    if (bytes > limit) return null;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, bytes);
}

function archivePath(parent, href) {
  if (!href || /^\s*(?:[a-z][a-z\d+.-]*:|[\\/])/i.test(href) || href.includes('\\')) return '';
  try {
    const base = parent.split('/').map(encodeURIComponent).join('/');
    const url = new URL(href, archiveOrigin + '/' + base);
    if (url.origin !== archiveOrigin) return '';
    const parts = url.pathname.slice(1).split('/').map(decodeURIComponent);
    if (parts.some(part => !part || part === '.' || part === '..' || /[\\/\0]/.test(part))) return '';
    return parts.join('/');
  } catch {
    return '';
  }
}

function xml(data) {
  if (!data) return null;
  const [first, second] = data;
  const encoding = first === 0xff && second === 0xfe ? 'utf-16le'
    : first === 0xfe && second === 0xff ? 'utf-16be' : 'utf-8';
  try {
    const value = new TextDecoder(encoding, { fatal: true }).decode(data);
    if (/<!ENTITY\b/i.test(value)) return null;
    return new DOMParser({ onError(level) {
      if (level !== 'warning') throw new Error('Invalid EPUB metadata');
    } }).parseFromString(value, 'application/xml');
  } catch {
    return null;
  }
}

const nodes = (document, name) => document ? Array.from(document.getElementsByTagNameNS('*', name)) : [];

function coverCandidates(document) {
  const manifest = nodes(document, 'manifest')[0];
  const items = nodes(manifest, 'item');
  const coverId = nodes(nodes(document, 'metadata')[0], 'meta').find(item => item.getAttribute('name') === 'cover')?.getAttribute('content');
  const declared = items.filter(item => /(?:^|\s)cover-image(?:\s|$)/.test(item.getAttribute('properties'))
    || (coverId && item.getAttribute('id') === coverId));
  const guide = nodes(nodes(document, 'guide')[0], 'reference')
    .filter(item => /^(?:cover|other\.ms-coverimage(?:-standard)?)$/i.test(item.getAttribute('type')));
  const coverIds = items.filter(item => /^(?:cover|cover[-_]?image(?:standard)?)$/i.test(item.getAttribute('id')));
  const named = items.filter(item => /^image\//i.test(item.getAttribute('media-type'))
    && /(?:^|\/)(?:cover|cover[-_ ]image|front[-_ ]cover)\.[^/?#]+(?:[?#]|$)/i.test(item.getAttribute('href')));
  return new Set([...declared, ...guide, ...coverIds, ...named].map(item => item.getAttribute('href')).filter(Boolean));
}

function imageSizeAccepted(width, height) {
  return width > 0 && height > 0 && width * height <= maxPixels;
}

function raster(data) {
  if (!data?.length) return null;
  if (data[0] === 0xff && data[1] === 0xd8) {
    return jpeg.decode(data, { maxResolutionInMP: maxPixels / 1_000_000, maxMemoryUsageInMB: 160 });
  }
  if (data.length < 24 || !data.subarray(0, pngMagic.length).equals(pngMagic)) return null;
  if (!imageSizeAccepted(data.readUInt32BE(16), data.readUInt32BE(20))) return null;
  return PNG.sync.read(data);
}

function thumbnail(data) {
  try {
    const image = raster(data);
    if (!image || !imageSizeAccepted(image.width, image.height)) return null;
    const scale = Math.min(1, 640 / Math.max(image.width, image.height));
    const width = Math.max(1, Math.round(image.width * scale));
    const height = Math.max(1, Math.round(image.height * scale));
    const pixels = Buffer.allocUnsafe(width * height * 4);
    for (let y = 0; y < height; y++) {
      const sourceY = Math.min(image.height - 1, Math.floor((y + 0.5) / scale));
      for (let x = 0; x < width; x++) {
        const sourceX = Math.min(image.width - 1, Math.floor((x + 0.5) / scale));
        const from = (sourceY * image.width + sourceX) * 4;
        const to = (y * width + x) * 4;
        const alpha = image.data[from + 3] / 255;
        for (let color = 0; color < 3; color++) pixels[to + color] = Math.round(alpha * image.data[from + color] + (1 - alpha) * 255);
        pixels[to + 3] = 255;
      }
    }
    return jpeg.encode({ data: pixels, width, height }, 82).data;
  } catch {
    return null;
  }
}

export async function extractEpub(file, metadataOnly = false) {
  const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
  try {
    if (!(await handle.stat()).isFile()) return null;
    const zip = await yauzl.fromFdPromise(handle.fd, { lazyEntries: true, autoClose: false });
    const entries = await listEntries(zip);
    const container = xml(await readEntry(zip, entries.get('META-INF/container.xml'), xmlLimit));
    const packages = nodes(container, 'rootfile').map(item => archivePath('', item.getAttribute('full-path'))).filter(Boolean);
    for (const packagePath of packages.slice(0, 4)) {
      const metadata = xml(await readEntry(zip, entries.get(packagePath), xmlLimit));
      if (metadataOnly) {
        const info = nodes(metadata, 'metadata')[0];
        if (!info) continue;
        const values = name => nodes(info, name).map(node => node.textContent.trim()).filter(Boolean);
        return { title: values('title')[0], author: values('creator').join('、'), publisher: values('publisher')[0],
          language: values('language')[0], year: values('date')[0], identifiers: values('identifier') };
      }
      for (const href of [...coverCandidates(metadata)].slice(0, 12)) {
        const imagePath = archivePath(packagePath, href);
        const data = await readEntry(zip, entries.get(imagePath), imageLimit);
        const image = thumbnail(data);
        if (image) return image;
        if (!/\.(?:x?html|svg)$/i.test(imagePath) || !data || data.length > xmlLimit) continue;
        const coverPage = xml(data);
        for (const element of [...nodes(coverPage, 'img'), ...nodes(coverPage, 'image')].slice(0, 8)) {
          const ref = element.getAttribute('src') || element.getAttribute('href') || element.getAttributeNS('http://www.w3.org/1999/xlink', 'href');
          const nested = thumbnail(await readEntry(zip, entries.get(archivePath(imagePath, ref)), imageLimit));
          if (nested) return nested;
        }
      }
    }
    return null;
  } finally {
    await handle.close();
  }
}

if (parentPort && workerData instanceof Uint8Array) {
  parentPort.postMessage(thumbnail(Buffer.from(workerData)));
} else if (parentPort && typeof workerData === 'string') {
  const result = await (async () => {
    if (/\.epub$/i.test(workerData)) return extractEpub(workerData);
    const { readEmbeddedImage } = await import('./library-metadata.js');
    return thumbnail(await readEmbeddedImage(workerData));
  })().catch(() => null);
  parentPort.postMessage(result);
}
