import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { buffer } from 'node:stream/consumers';
import test from 'node:test';
import yazl from 'yazl';
import { exportFileNames, writeBookExport } from '../src/book-export.js';

async function fixture(t, name, sourceFormat, original, fields = {}) {
  const base = await mkdtemp(path.join(tmpdir(), 'zlib-export-writers-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const input = path.join(base, name);
  await writeFile(input, original);
  const directory = path.join(base, 'stage');
  await mkdir(directory);
  const sourceDigest = createHash('sha256').update(original).digest('hex');
  return { base, input, directory, sourceFormat, sourceDigest, ...fields };
}

async function results(directory) {
  const markdown = await readFile(path.join(directory, exportFileNames.markdown), 'utf8');
  const corpus = await readFile(path.join(directory, exportFileNames.jsonl), 'utf8');
  assert.ok(!corpus.startsWith('\ufeff'));
  assert.ok(corpus.endsWith('\n'));
  assert.ok(!corpus.includes('\r'));
  const records = corpus.slice(0, -1).split('\n').map(line => JSON.parse(line));
  return { markdown, corpus, records };
}

test('one TXT export writes Markdown and JSONL while preserving distinct chapters, UTF-16 source text, and line locations', async t => {
  const original = Buffer.from('\ufeff第一章：開端\r\n\r\n繁體文字 & 日本語。\r\n# 文字中的標記\r\n\r\n第二章：続き\r\n\r\n原文 <em>不應成為標籤</em>。\r\n1. 第一項\r\n', 'utf16le');
  const input = await fixture(t, '私密名稱.txt', 'TXT', original, {
    title: '引號 "與冒號": 原文', language: 'zh-Hant', author: '作者',
  });
  assert.deepEqual(await writeBookExport({ ...input, formats: ['markdown', 'jsonl'] }), {
    files: [{ format: 'markdown', name: 'book.md' }, { format: 'jsonl', name: 'corpus.jsonl' }], records: 2,
  });
  const { markdown, corpus, records } = await results(input.directory);
  assert.ok(markdown.includes('title: "引號 \\"與冒號\\": 原文"'));
  assert.ok(markdown.includes('## 目录\n\n- [第一章：開端](#book-export-chapter-1)'));
  assert.ok(markdown.includes('<a id="book-export-chapter-2"></a>\n\n## 第二章：続き'));
  assert.ok(markdown.includes('繁體文字 \\& 日本語。\n\\# 文字中的標記'));
  assert.ok(markdown.includes('原文 \\<em\\>不應成為標籤\\</em\\>。\n1\\. 第一項'));
  assert.deepEqual(records.map(record => record.chapter), ['第一章：開端', '第二章：続き']);
  assert.deepEqual(records.map(record => record.source), [
    { format: 'TXT', locators: [{ line_start: 3, line_end: 4 }] },
    { format: 'TXT', locators: [{ line_start: 8, line_end: 9 }] },
  ]);
  assert.equal(records[0].text, '繁體文字 & 日本語。\n# 文字中的標記');
  assert.equal(records[1].text, '原文 <em>不應成為標籤</em>。\n1. 第一項');
  assert.equal(records[0].document_id, 'sha256:' + input.sourceDigest);
  assert.ok(!corpus.includes(input.base));
  assert.deepEqual(await readFile(input.input), original);
});

test('JSONL-only TXT exports bound long passages, keep characters intact, and reproduce IDs on repeat exports', async t => {
  const firstSentence = '日'.repeat(1000) + '。';
  const text = firstSentence + '📚'.repeat(800) + '。';
  const original = Buffer.from(text);
  const input = await fixture(t, 'plain.txt', 'TXT', original);
  const exported = await writeBookExport({ ...input, formats: ['jsonl'] });
  assert.ok(exported.records >= 3);
  assert.deepEqual(await readdir(input.directory), ['corpus.jsonl']);
  const corpus = await readFile(path.join(input.directory, 'corpus.jsonl'), 'utf8');
  const records = corpus.trimEnd().split('\n').map(JSON.parse);
  assert.equal(records[0].text, firstSentence);
  assert.equal(records.map(record => record.text).join(''), text);
  assert.ok(records.every(record => record.text.length <= 1200));
  assert.deepEqual(records.map(record => record.source.locators[0].part), records.map((_, index) => index + 1));
  const repeated = path.join(input.base, 'repeat');
  await mkdir(repeated);
  await writeBookExport({ ...input, directory: repeated, formats: ['jsonl'] });
  assert.equal(await readFile(path.join(repeated, 'corpus.jsonl'), 'utf8'), corpus);
});

function makeEpub(picture) {
  const archive = new yazl.ZipFile();
  const output = buffer(archive.outputStream);
  const entries = {
    mimetype: 'application/epub+zip',
    'META-INF/container.xml': '<container xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OPS/book.opf" media-type="application/oebps-package+xml"/></rootfiles></container>',
    'OPS/book.opf': '<package xmlns="http://www.idpf.org/2007/opf" version="3.0"><metadata><dc:title xmlns:dc="http://purl.org/dc/elements/1.1/">書籍原名</dc:title><dc:language xmlns:dc="http://purl.org/dc/elements/1.1/">ja</dc:language></metadata><manifest><item id="toc" href="toc.xhtml" media-type="application/xhtml+xml" properties="nav"/><item id="chapter" href="chapter.xhtml" media-type="application/xhtml+xml"/><item id="image" href="illustration.png" media-type="image/png"/></manifest><spine><itemref idref="chapter"/></spine></package>',
    'OPS/toc.xhtml': '<html xmlns:epub="http://www.idpf.org/2007/ops"><body><nav epub:type="toc"><ol><li><a href="chapter.xhtml#intro">第一章</a><ol><li><a href="chapter.xhtml#detail">細目</a></li></ol></li></ol></nav></body></html>',
    'OPS/chapter.xhtml': '<html xmlns:epub="http://www.idpf.org/2007/ops"><body><h1 id="intro">第一章</h1><p id="body"><ruby>日本<rt>にほん</rt></ruby>語與繁體字。<a href="#foot" epub:type="noteref">1</a></p><h2 id="detail">細目</h2><p>第二段正文。</p><img src="illustration.png" alt="插圖"/><aside id="foot" epub:type="footnote"><p>註釋原文。</p></aside></body></html>',
    'OPS/illustration.png': picture,
  };
  for (const [name, value] of Object.entries(entries)) {
    archive.addBuffer(Buffer.from(value), name, { compress: name !== 'mimetype' });
  }
  archive.end();
  return output;
}

test('EPUB dual export keeps navigable nested contents, ruby, notes and local images in Markdown and source blocks in JSONL', async t => {
  const picture = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aHo8AAAAASUVORK5CYII=', 'base64');
  const original = await makeEpub(picture);
  const input = await fixture(t, 'source.epub', 'EPUB', original);
  await writeBookExport({ ...input, formats: ['markdown', 'jsonl'] });
  const { markdown, records } = await results(input.directory);
  assert.match(markdown, /^---\ntitle: "書籍原名"/u);
  const links = /^## 目录\n\n- \[第一章\]\(#([a-z0-9_-]+)\)\n  - \[細目\]\(#([a-z0-9_-]+)\)/mu.exec(markdown);
  assert.ok(links);
  for (const anchor of links.slice(1)) assert.ok(markdown.includes('id="' + anchor + '"'));
  assert.match(markdown, /日本.*にほん/u);
  assert.match(markdown, /\[\^[-a-z0-9]+\]: .*註釋原文。/iu);
  const imagePath = /\(assets\/([a-z0-9_-]+\.png)\)/iu.exec(markdown)?.[1];
  assert.ok(imagePath);
  assert.deepEqual(await readFile(path.join(input.directory, 'assets', imagePath)), picture);
  assert.equal(records.length, 2, 'do not merge text across headings within one EPUB resource');
  assert.equal(records[1].heading, '細目');
  const text = records.map(row => row.text).join('\n');
  assert.match(text, /日本語與繁體字。/u);
  assert.match(text, /第二段正文。/u);
  assert.doesNotMatch(text, /にほん|註釋原文|插圖/u);
  assert.ok(records.flatMap(row => row.source.locators).some(locator => locator.href === 'OPS/chapter.xhtml' && locator.fragment === 'body'));
  assert.deepEqual(await readFile(input.input), original);
});

test('saved PDF pages export without the original file and distinguish scan quality, physical pages, and missing text', async t => {
  const { input: sourceFile, ...options } = await fixture(t, '原件.pdf', 'PDF', Buffer.from('%PDF-1.4'), {
    title: '復核記錄', author: '書籍作者', language: 'zh-Hant',
  });
  await rm(sourceFile);
  const pdfPages = [
    { page: 1, total: 5, ocr: false, rawText: '甲\n\n乙', text: '甲\n\n乙', lowConfidence: [] },
    { page: 2, total: 5, ocr: true, rawText: '識別', text: '識別', lowConfidence: ['別'], ai: 'fallback' },
    { page: 3, total: 5, ocr: true, rawText: '', text: '', lowConfidence: [], warning: 'EMPTY' },
    { page: 4, total: 5, ocr: true, rawText: '', text: '', lowConfidence: [], warning: 'PAGE_READ' },
    { page: 5, total: 5, ocr: true, rawText: '故書\n註文。', text: '故書註文。', lowConfidence: [], ai: 'checked' },
  ];
  const exported = await writeBookExport({ ...options, pdfPages, formats: ['markdown', 'jsonl'] });
  assert.deepEqual(exported, {
    files: [{ format: 'markdown', name: 'book.md' }, { format: 'jsonl', name: 'corpus.jsonl' }], records: 3,
  });
  const { markdown, corpus, records } = await results(options.directory);
  assert.match(markdown, /^# 復核記錄$/mu);
  assert.match(markdown, /^## 第 2 页\n\n> 待复核 · OCR 有 1 处低置信片段。AI 分段未完成，保留提取后的原断行。/mu);
  assert.match(markdown, /^## 第 3 页\n\n> 本页未提取到可用文字。/mu);
  assert.match(markdown, /^## 第 4 页\n\n> 待复核 · 读取或识别此页失败。/mu);
  assert.deepEqual(records.map(record => [record.chapter, record.extraction, record.review_status, record.text]), [
    ['第 1 页', 'text', 'unreviewed', '甲\n\n乙'],
    ['第 2 页', 'ocr', 'needs_review', '識別'],
    ['第 5 页', 'ocr', 'unreviewed', '故書註文。'],
  ]);
  assert.deepEqual(records.map(record => record.source), [
    { format: 'PDF', locators: [{ page: 1, block: 1 }, { page: 1, block: 2 }] },
    { format: 'PDF', locators: [{ page: 2, block: 1 }] },
    { format: 'PDF', locators: [{ page: 5, block: 1 }] },
  ]);
  assert.deepEqual(records[1].quality, { low_confidence_count: 1, ai: 'fallback' });
  assert.deepEqual(records[2].quality, { low_confidence_count: 0, ai: 'checked' });
  assert.doesNotMatch(corpus, /rawText|低置信片段|原件\.pdf/u);

  const revised = path.join(options.base, 'revised');
  await mkdir(revised);
  const expandedPage = { ...pdfPages[0], text: '甲'.repeat(1300) };
  await writeBookExport({ ...options, directory: revised, pdfPages: [expandedPage, ...pdfPages.slice(1)], formats: ['jsonl'] });
  const revisedCorpus = await readFile(path.join(revised, 'corpus.jsonl'), 'utf8');
  const revisedRecords = revisedCorpus.trimEnd().split('\n').map(JSON.parse);
  assert.deepEqual(revisedRecords.slice(-2).map(record => record.chunk_id), records.slice(-2).map(record => record.chunk_id));
});

test('PDF export rejects unfinished page sets before creating any files', async t => {
  const options = await fixture(t, 'book.pdf', 'PDF', Buffer.from('%PDF-1.4'));
  const first = { page: 1, total: 3, rawText: '正文', text: '正文', ocr: false, lowConfidence: [] };
  await assert.rejects(writeBookExport({ ...options, pdfPages: [first], formats: ['markdown', 'jsonl'] }), /页级结果不完整/u);
  await assert.rejects(writeBookExport({
    ...options, pdfPages: [first, { ...first, page: 3 }, { ...first, page: 3 }], formats: ['markdown'],
  }), /页级结果不完整/u);
  assert.deepEqual(await readdir(options.directory), []);
});
