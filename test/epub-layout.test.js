import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { buffer } from 'node:stream/consumers';
import test from 'node:test';
import { DOMParser } from '@xmldom/xmldom';
import yauzl from 'yauzl';
import yazl from 'yazl';
import { convertEpubLayout } from '../src/epub-layout.js';
import { convertEpubToAzw3, kindleWriterUnavailable } from '../src/convert-kindle.js';

const cover = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x0a, 0xff, 0x0d]);
const nav = '<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><head><title>目次</title></head><body><nav epub:type="toc"><ol><li><a href="../文本/第一章.xhtml#opening">第一章</a></li></ol></nav></body></html>';
const first = '<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE html><html xmlns="http://www.w3.org/1999/xhtml"><head><title>第一章</title><link href="../OPS/書.css" rel="stylesheet"/></head><body style="color:black;writing-mode:horizontal-tb !important"><p id="opening"><ruby>日本<rt>にほん</rt></ruby>語 &amp; 繁體文字。</p><img src="../OPS/img.png" alt="図"/></body></html>';
const second = '<html xmlns="http://www.w3.org/1999/xhtml"><head><title>後記</title></head><body><p>第二章です。</p><a href="第一章.xhtml#opening">上の章</a></body></html>';
const css = 'p { text-indent: 1em; } .caption { font-size: 0.9em }';

function publication({ version = '3.0', metadata = '', spineProps = '', firstChapter = first, secondChapter = second, extras = {} } = {}) {
  return {
    mimetype: 'application/epub+zip',
    'META-INF/container.xml': '<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OPS/book.opf" media-type="application/oebps-package+xml"/></rootfiles></container>',
    'OPS/book.opf': `<package xmlns="http://www.idpf.org/2007/opf" version="${version}" unique-identifier="id"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:identifier id="id">urn:example:book</dc:identifier><dc:title>读书</dc:title>${metadata}</metadata><manifest><item id="later" href="../%E6%96%87%E6%9C%AC/%E5%BE%8C%E8%A8%98.xhtml" media-type="application/xhtml+xml"/><item id="opening" href="../文本/第一章.xhtml" media-type="application/xhtml+xml"/><item id="nav" href="toc.xhtml" properties="nav" media-type="application/xhtml+xml"/><item id="img" href="img.png" media-type="image/png"/><item id="css" href="書.css" media-type="text/css"/></manifest><spine${spineProps}><itemref idref="opening"/><itemref idref="later" linear="no"/></spine></package>`,
    '文本/第一章.xhtml': firstChapter,
    '文本/後記.xhtml': secondChapter,
    'OPS/toc.xhtml': nav,
    'OPS/書.css': css,
    'OPS/img.png': cover,
    ...extras,
  };
}

async function fixture(t, files = publication()) {
  const dir = await mkdtemp(path.join(tmpdir(), 'zlib-epub-layout-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const input = path.join(dir, '原本.epub');
  const vertical = path.join(dir, '竖排.epub');
  const horizontal = path.join(dir, '横排.epub');
  const zip = new yazl.ZipFile();
  const result = buffer(zip.outputStream);
  for (const [name, bytes] of Object.entries(files)) {
    zip.addBuffer(Buffer.from(bytes), name, { compress: !['mimetype', 'OPS/img.png'].includes(name), forceDosTimestamp: true });
  }
  zip.end();
  await writeFile(input, await result);
  return { input, vertical, horizontal };
}

async function unzip(file) {
  const archive = await yauzl.openPromise(file, { autoClose: false, strictFileNames: true });
  const data = new Map();
  try {
    for await (const entry of archive.eachEntry()) {
      data.set(entry.fileName, await buffer(await archive.openReadStreamPromise(entry)));
    }
  } finally { archive.close(); }
  return data;
}

test('AZW3 conversion rejects a missing writer, cancellation, and a protected EPUB without publishing anything', async t => {
  const { input, vertical: output } = await fixture(t, publication({ extras: { 'META-INF/rights.xml': '<rights/>' } }));
  const original = await readFile(input);
  await assert.rejects(convertEpubToAzw3({ input, output }), { message: kindleWriterUnavailable });
  const signal = AbortSignal.abort(new Error('cancelled'));
  await assert.rejects(convertEpubToAzw3({ input, output, signal }), { message: 'cancelled' });
  await assert.rejects(convertEpubToAzw3({ input, output, workerPath: process.execPath }), /包含加密或数字签名/);
  await assert.rejects(readFile(output), { code: 'ENOENT' });
  assert.deepEqual(await readFile(input), original);
});

function checkChapters(data, mode, progression) {
  const opf = data.get('OPS/book.opf').toString();
  const opening = data.get('文本/第一章.xhtml').toString();
  const late = data.get('文本/後記.xhtml').toString();
  assert.match(opf, new RegExp(`page-progression-direction="${progression}"`));
  assert.match(opf, /<itemref idref="opening"\/><itemref idref="later" linear="no"\/>/);
  assert.match(opening, /<ruby>日本<rt>にほん<\/rt><\/ruby>語 &amp; 繁體文字。/);
  assert.match(opening, /<img src="\.\.\/OPS\/img\.png" alt="図"\/>/);
  assert.match(opening, /href="\.\.\/OPS\/書\.css"/);
  assert.match(opening, /style="color:black/);
  assert.match(late, /href="第一章\.xhtml#opening"/);
  for (const source of [opening, late]) {
    assert.equal(Array.from(source.matchAll(/id="zlib-layout-override"/g)).length, 1);
    assert.match(source, new RegExp(`<style[^>]*>html,html body\\{[^<]+writing-mode:${mode} !important;`));
    const parsed = new DOMParser().parseFromString(source, 'application/xhtml+xml');
    assert.equal(parsed.documentElement.localName, 'html');
  }
  assert.equal(data.get('OPS/toc.xhtml').toString(), nav);
  assert.equal(data.get('OPS/書.css').toString(), css);
  assert.deepEqual(data.get('OPS/img.png'), cover);
}

test('EPUB changes reading direction in either direction and retains the original text, spine order, navigation and assets', async t => {
  const { input, vertical, horizontal } = await fixture(t);
  const original = await readFile(input);
  await convertEpubLayout({ input, output: vertical, layout: 'vertical-rtl' });
  const bytes = await readFile(vertical);
  assert.equal(bytes.readUInt16LE(8), 0);
  assert.equal(bytes.readUInt16LE(28), 0);
  assert.equal(bytes.subarray(30, 58).toString(), 'mimetypeapplication/epub+zip');
  checkChapters(await unzip(vertical), 'vertical-rl', 'rtl');

  await convertEpubLayout({ input: vertical, output: horizontal, layout: 'horizontal' });
  checkChapters(await unzip(horizontal), 'horizontal-tb', 'ltr');
  assert.deepEqual(await readFile(input), original);
});

test('EPUB 2 keeps its package version and can use CSS to lay out the XHTML text', async t => {
  const { input, vertical } = await fixture(t, publication({
    version: '2.0', metadata: '<meta name="primary-writing-mode" content="horizontal-tb"/>',
  }));
  await convertEpubLayout({ input, output: vertical, layout: 'vertical-rtl' });
  const book = await unzip(vertical);
  const opf = book.get('OPS/book.opf').toString();
  assert.match(opf, /version="2\.0"/);
  assert.match(opf, /primary-writing-mode" content="vertical-rl"/);
  assert.doesNotMatch(opf, /page-progression-direction/);
  assert.match(book.get('文本/第一章.xhtml').toString(), /writing-mode:vertical-rl !important;/);
});

test('fixed-layout, protected and image-only EPUBs are rejected with no output file', async t => {
  const options = [
    [publication({ metadata: '<meta property="rendition:layout">pre-paginated</meta>' }), /固定版式/],
    [publication({ spineProps: ' page-progression-direction="rtl"', firstChapter: first.replace('</head>',
      '<meta name="viewport" content="width=1200,height=1600"/></head>') }), /固定版式/],
    [publication({ extras: { 'META-INF/rights.xml': '<rights/>' } }), /加密|数字签名/],
    [publication({ firstChapter: '<html><body><img alt="图片" src="../OPS/img.png"/></body></html>',
      secondChapter: '<html><body><svg xmlns="http://www.w3.org/2000/svg"><text>图形标签</text></svg></body></html>' }), /图片版/],
  ];
  for (const [files, message] of options) {
    const { input, vertical } = await fixture(t, files);
    await assert.rejects(convertEpubLayout({ input, output: vertical, layout: 'vertical-rtl' }), message);
    await assert.rejects(readFile(vertical), { code: 'ENOENT' });
  }
});

test('EPUB layout cancellation and an existing output leave input and previously written content intact', async t => {
  const { input, vertical } = await fixture(t);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(convertEpubLayout({ input, output: vertical, layout: 'vertical-rtl', signal: controller.signal }),
    { name: 'AbortError' });
  await assert.rejects(readFile(vertical), { code: 'ENOENT' });
  await writeFile(vertical, 'previous');
  await assert.rejects(convertEpubLayout({ input, output: vertical, layout: 'vertical-rtl' }), /已存在/);
  assert.equal(await readFile(vertical, 'utf8'), 'previous');
});

test('EPUB layout detects a damaged streamed asset and removes only its incomplete output', async t => {
  const { input, vertical } = await fixture(t);
  const bytes = await readFile(input);
  const start = bytes.indexOf(cover);
  assert.ok(start > 0);
  bytes[start + 4] ^= 1;
  await writeFile(input, bytes);
  await assert.rejects(convertEpubLayout({ input, output: vertical, layout: 'vertical-rtl' }), /数据校验失败/);
  await assert.rejects(readFile(vertical), { code: 'ENOENT' });
  assert.deepEqual(await readFile(input), bytes);
});
