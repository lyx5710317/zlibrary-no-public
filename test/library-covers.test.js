import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { deflateRawSync } from 'node:zlib';
import jpeg from 'jpeg-js';
import { PNG } from 'pngjs';
import { createLocalLibrary } from '../src/local-library.js';
import { createCoverCache } from '../src/cover-cache.js';
import { startLibrary } from '../src/server.js';
import { validateBook } from '../src/utils.js';

function crc32(data) {
  let value = 0xffffffff;
  for (const byte of data) {
    value ^= byte;
    for (let bit = 0; bit < 8; bit++) value = (value >>> 1) ^ ((value & 1) ? 0xedb88320 : 0);
  }
  return (value ^ 0xffffffff) >>> 0;
}

function zip(files) {
  const body = [], directory = [];
  let offset = 0;
  for (const [filename, content] of files) {
    const name = Buffer.from(filename);
    const data = Buffer.from(content);
    const stored = filename === 'mimetype';
    const packed = stored ? data : deflateRawSync(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x800, 6);
    local.writeUInt16LE(stored ? 0 : 8, 8);
    local.writeUInt32LE(crc32(data), 14);
    local.writeUInt32LE(packed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50);
    central.writeUInt16LE(20, 4);
    local.copy(central, 6, 4);
    central.writeUInt32LE(offset, 42);
    body.push(local, name, packed);
    directory.push(central, name);
    offset += local.length + name.length + packed.length;
  }
  const central = Buffer.concat(directory);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(central.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...body, central, end]);
}

function epub({ color, legacy, coverHref = '../images/Front%20Image.png' }) {
  const image = new PNG({ width: 400, height: 800 });
  for (let i = 0; i < image.data.length; i += 4) image.data.set([...color, 255], i);
  const legacyMeta = legacy === true ? '<meta name="cover" content="front"/>' : '';
  const guide = legacy === 'microsoft' ? `<guide><reference type="other.ms-coverimage-standard" href="${coverHref}"/></guide>` : '';
  const properties = legacy ? '' : ' properties="cover-image"';
  return zip([
    ['mimetype', 'application/epub+zip'],
    ['META-INF/container.xml', '<container xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OPS/text/book.opf"/></rootfiles></container>'],
    ['OPS/text/book.opf', `<package xmlns="http://www.idpf.org/2007/opf"><metadata>${legacyMeta}</metadata><manifest><item id="front" href="${coverHref}" media-type="image/png"${properties}/></manifest>${guide}</package>`],
    ['OPS/images/Front Image.png', PNG.sync.write(image)],
  ]);
}

async function fixture(t) {
  const root = await mkdtemp(path.join(tmpdir(), 'zlib-library-covers-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const dataDir = path.join(root, 'data');
  const defaultDirectory = path.join(root, 'books');
  await Promise.all([mkdir(dataDir), mkdir(defaultDirectory)]);
  return { dataDir, defaultDirectory };
}

test('derives and caches thumbnails for old EPUBs and refreshes them after relinking', async t => {
  const { dataDir, defaultDirectory } = await fixture(t);
  const first = path.join(defaultDirectory, 'first.epub');
  const second = path.join(defaultDirectory, 'second.epub');
  const id = '4eb2facf-44c0-4205-8433-bbf55b8c3777';
  await writeFile(first, epub({ color: [220, 30, 25] }));
  await writeFile(second, epub({ color: [20, 60, 235], legacy: true }));
  const entry = { id, file: first, filename: 'first.epub', title: '历史电子书', author: '', year: '', language: '',
    format: 'EPUB', completedAt: '', jobs: [], editions: [] };
  await writeFile(path.join(dataDir, 'local-library.json'), JSON.stringify({ version: 1, entries: [entry] }));

  const options = { dataDir, getJobs: () => [], filePath: () => undefined };
  const library = await createLocalLibrary(options);
  const list = await library.list();
  assert.deepEqual(await readdir(dataDir), ['local-library.json']);
  const firstUrl = list.items[0].cover;
  assert.match(firstUrl, /^\/api\/library\/covers\//);
  const thumbnail = await library.cover(id);
  const firstImage = jpeg.decode(thumbnail.image);
  assert.equal(firstImage.height, 640);
  assert.ok(firstImage.data[0] > firstImage.data[2]);
  assert.ok((await readFile(path.join(dataDir, 'cover-cache', id + '.json'), 'utf8')).includes(thumbnail.version));

  assert.equal(await library.relink(id, second), true);
  const restarted = await createLocalLibrary(options);
  assert.notEqual((await restarted.list()).items[0].cover, firstUrl);
  const secondImage = jpeg.decode((await restarted.cover(id)).image);
  assert.ok(secondImage.data[2] > secondImage.data[0]);
});

test('cancelling a cover request preserves a shared request and does not cache a false miss', async t => {
  const { dataDir, defaultDirectory } = await fixture(t);
  const file = path.join(defaultDirectory, 'cover.epub');
  await writeFile(file, epub({ color: [220, 30, 25] }));
  const cache = createCoverCache(dataDir);
  const abandoned = new AbortController();
  const first = cache.get('first', 'version', file, abandoned.signal);
  abandoned.abort();
  assert.equal(await first, null);
  const duplicate = new AbortController();
  const cancelled = cache.get('first', 'version', file, duplicate.signal);
  const remaining = cache.get('first', 'version', file);
  duplicate.abort();
  assert.equal(await cancelled, null);
  assert.ok(jpeg.decode(await remaining).height > 0);
});

test('served cover URLs prefer local thumbnails and fall back to eligible site covers', async t => {
  const config = await fixture(t);
  const rootUrl = 'https://books.example';
  const source = 'https://images.example/catalog/cover.jpg';
  const files = [
    ['local.epub', epub({ color: [220, 30, 25], legacy: 'microsoft' }), source],
    ['missing.epub', epub({ color: [0, 0, 0], legacy: true, coverHref: 'https://used-only-in-test.example/img.png' }), source],
    ['no-cover.epub', epub({ color: [0, 0, 0], coverHref: 'http://127.0.0.1:8080/private' }), 'file:///secret.jpg'],
  ];
  const entries = [];
  for (const [filename, data, cover] of files) {
    const file = path.join(config.defaultDirectory, filename);
    await writeFile(file, data);
    const book = validateBook({ url: rootUrl + '/book/' + (entries.length + 1), title: filename, cover }, rootUrl);
    entries.push({ id: '4eb2facf-44c0-4205-8433-bbf55b8c377' + entries.length, file, filename, title: filename,
      author: '', year: '', language: '', format: 'EPUB', completedAt: '', jobs: [], editions: [], coverSource: book.cover });
  }
  await writeFile(path.join(config.dataDir, 'local-library.json'), JSON.stringify({ version: 1, entries }));
  const service = await startLibrary(config);
  try {
    const list = await fetch(service.origin + '/api/library').then(response => response.json());
    const urls = Object.fromEntries(list.items.map(item => [item.filename, service.origin + item.cover]));
    const local = await fetch(urls['local.epub']);
    assert.equal(local.status, 200);
    assert.equal(local.headers.get('content-type'), 'image/jpeg');
    assert.ok(jpeg.decode(Buffer.from(await local.arrayBuffer())).height > 0);
    const redirected = await fetch(urls['missing.epub'], { redirect: 'manual' });
    assert.equal(redirected.status, 302);
    assert.equal(redirected.headers.get('location'), source);
    assert.equal(redirected.headers.get('referrer-policy'), 'no-referrer');
    assert.equal((await fetch(urls['no-cover.epub'])).status, 404);
  } finally {
    await service.close();
  }
});
