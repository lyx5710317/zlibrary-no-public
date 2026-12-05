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

function makeEpub(picture, chapter, navigation, fragments = []) {
  const archive = new yazl.ZipFile();
  const output = buffer(archive.outputStream);
  const manifest = fragments.map((_fragment, index) => `<item id="f${index}" href="fragment${index}.xhtml" media-type="application/xhtml+xml"/>`).join('');
  const spine = fragments.map((_fragment, index) => `<itemref idref="f${index}"/>`).join('');
  const entries = {
    mimetype: 'application/epub+zip',
    'META-INF/container.xml': '<container xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OPS/book.opf" media-type="application/oebps-package+xml"/></rootfiles></container>',
    'OPS/book.opf': '<package xmlns="http://www.idpf.org/2007/opf" version="3.0"><metadata><dc:title xmlns:dc="http://purl.org/dc/elements/1.1/">書籍原名</dc:title><dc:language xmlns:dc="http://purl.org/dc/elements/1.1/">ja</dc:language></metadata><manifest><item id="toc" href="toc.xhtml" media-type="application/xhtml+xml" properties="nav"/><item id="chapter" href="chapter.xhtml" media-type="application/xhtml+xml"/><item id="image" href="illustration.png" media-type="image/png"/>' + manifest + '</manifest><spine><itemref idref="chapter"/>' + spine + '</spine></package>',
    'OPS/toc.xhtml': '<html xmlns:epub="http://www.idpf.org/2007/ops"><body>' + (navigation || '<nav epub:type="toc"><ol><li><a href="chapter.xhtml#intro">第一章</a><ol><li><a href="chapter.xhtml#detail">細目</a></li></ol></li></ol></nav>') + '</body></html>',
    'OPS/chapter.xhtml': '<html xmlns:epub="http://www.idpf.org/2007/ops"><body>' + (chapter || '<h1 id="intro">第一章</h1><p id="body"><ruby>日本<rt>にほん</rt></ruby>語與繁體字。<a href="#foot" epub:type="noteref">1</a></p><h2 id="detail">細目</h2><p>第二段正文。</p><img src="illustration.png" alt="插圖"/><aside id="foot" epub:type="footnote"><p>註釋原文。</p></aside>') + '</body></html>',
    'OPS/illustration.png': picture,
  };
  for (const [index, fragment] of fragments.entries()) entries[`OPS/fragment${index}.xhtml`] = fragment;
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

test('chaptered EPUB splits one XHTML by navigation anchors and rehomes links, footnotes and shared images', async t => {
  const picture = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aHo8AAAAASUVORK5CYII=', 'base64');
  const navigation = '<nav epub:type="toc"><ol><li><a href="chapter.xhtml#first">同名</a><ol><li><a href="chapter.xhtml#second">同名</a></li></ol></li></ol></nav>';
  const body = '<h1 id="first">同名</h1><p id="para">第一段。<a href="#second">去下一章</a><a href="#foot" epub:type="noteref">1</a></p>'
    + '<pre>[示例](#text) ![图](assets/example.png)</pre><h2 id="second">同名</h2>'
    + '<p>第二段。<a href="#para">返回原段</a><a href="#foot" epub:type="noteref">1</a></p><img src="illustration.png" alt="插圖"/>'
    + '<aside id="foot" epub:type="footnote"><p>註釋。<a href="#second">说明位置</a></p></aside>';
  const original = await makeEpub(picture, body, navigation);
  const input = await fixture(t, 'book.epub', 'EPUB', original);
  const single = path.join(input.base, 'single');
  await mkdir(single);
  await writeBookExport({ ...input, directory: single, formats: ['markdown', 'jsonl'] });
  const exported = await writeBookExport({ ...input, formats: ['markdown', 'jsonl'], markdownLayout: 'chapters' });
  const chapters = ['chapters/chapter-000001.md', 'chapters/chapter-000002.md'];
  assert.deepEqual(exported, { files: [{ format: 'markdown', name: 'index.md' }, { format: 'jsonl', name: 'corpus.jsonl' }],
    records: 2, markdownChapters: chapters });
  const first = await readFile(path.join(input.directory, chapters[0]), 'utf8');
  const second = await readFile(path.join(input.directory, chapters[1]), 'utf8');
  const index = await readFile(path.join(input.directory, 'index.md'), 'utf8');
  assert.match(index, /- \[同名\]\(chapters\/chapter-000001\.md\)\n  - \[同名\]\(chapters\/chapter-000002\.md\)/u);
  assert.match(first, /\[返回目录\]\(\.\.\/index\.md\)/u);
  const secondAnchor = /\[去下一章\]\(chapter-000002\.md#(epub-[a-f0-9]+)\)/u.exec(first)?.[1];
  const firstAnchor = /\[返回原段\]\(chapter-000001\.md#(epub-[a-f0-9]+)\)/u.exec(second)?.[1];
  assert.ok(secondAnchor && second.includes(`<a id="${secondAnchor}"></a>`));
  assert.ok(firstAnchor && first.includes(`<a id="${firstAnchor}"></a>`));
  assert.match(first, /\[示例\]\(#text\) !\[图\]\(assets\/example\.png\)/u);
  const note = /\[\^(epub-[a-f0-9]+)\]: 註釋。/u.exec(first)?.[1];
  assert.ok(note && second.includes(`[^${note}]: 註釋。`));
  assert.ok(first.includes(`(chapter-000002.md#${secondAnchor})`) && second.includes(`(#${secondAnchor})`));
  const image = /\(\.\.\/assets\/([a-z0-9_-]+\.png)\)/u.exec(second)?.[1];
  assert.deepEqual(await readdir(path.join(input.directory, 'assets')), [image]);
  assert.deepEqual(await readFile(path.join(input.directory, 'assets', image)), picture);
  assert.deepEqual(await readFile(path.join(input.directory, 'corpus.jsonl')), await readFile(path.join(single, 'corpus.jsonl')));
  assert.ok([first, second, index].every(markdown => !markdown.includes('\u0000')));
});

test('chaptered EPUB combines untitled spine fragments and resumes a navigation chapter across resources', async t => {
  const picture = Buffer.alloc(0);
  const noBoundaries = await makeEpub(picture, '<p>首片。</p>',
    '<nav epub:type="toc"><ol><li><a href="chapter.xhtml#missing">错误指向</a></li></ol></nav>',
    ['<html><head><title>書籍原名</title></head><body><p>続片。</p></body></html>', '<html><body><p>末片。</p></body></html>']);
  const untitled = await fixture(t, 'untitled.epub', 'EPUB', noBoundaries);
  const one = await writeBookExport({ ...untitled, formats: ['markdown'], markdownLayout: 'chapters' });
  assert.equal(one.markdownChapters.length, 1);
  const merged = await readFile(path.join(untitled.directory, one.markdownChapters[0]), 'utf8');
  assert.match(merged, /# 正文[\s\S]*首片。[\s\S]*続片。[\s\S]*末片。/u);

  const outlined = await makeEpub(picture, '<h1 id="head">首章</h1><p>首片。</p>',
    '<nav epub:type="toc"><ol><li><a href="chapter.xhtml#head">首章</a></li><li><a href="fragment1.xhtml#head">後章</a></li></ol></nav>',
    ['<html><head><title>Other title</title></head><body><p>続片。</p></body></html>', '<html><body><p>章前続文。</p><h1 id="head">後章</h1><p>末片。</p></body></html>']);
  const continued = await fixture(t, 'continued.epub', 'EPUB', outlined);
  const two = await writeBookExport({ ...continued, formats: ['markdown'], markdownLayout: 'chapters' });
  assert.equal(two.markdownChapters.length, 2);
  const chapters = await Promise.all(two.markdownChapters.map(file => readFile(path.join(continued.directory, file), 'utf8')));
  assert.match(chapters[0], /# 首章[\s\S]*首片。[\s\S]*続片。[\s\S]*章前続文。/u);
  assert.match(chapters[1], /# 後章[\s\S]*末片。/u);
});

test('chaptered TXT keeps untitled opening and repeated chapter names in stable numbered files', async t => {
  const input = await fixture(t, 'book.txt', 'TXT', Buffer.from('序文。\n\n第一章：同名\n\n甲文。\n\n第一章：同名\n\n乙文。'));
  const result = await writeBookExport({ ...input, formats: ['markdown'], markdownLayout: 'chapters' });
  assert.deepEqual(result.markdownChapters, ['chapters/chapter-000001.md', 'chapters/chapter-000002.md', 'chapters/chapter-000003.md']);
  const bodies = await Promise.all(result.markdownChapters.map(file => readFile(path.join(input.directory, file), 'utf8')));
  assert.match(bodies[0], /# 前言\n\n序文。/u);
  assert.match(bodies[1], /# 第一章：同名\n\n甲文。/u);
  assert.match(bodies[2], /# 第一章：同名\n\n乙文。/u);
  const index = await readFile(path.join(input.directory, 'index.md'), 'utf8');
  assert.match(index, /\[前言\]\(chapters\/chapter-000001.md\)/u);
  await assert.rejects(writeBookExport({ ...input, formats: ['jsonl'], markdownLayout: 'chapters' }), /按章 Markdown/u);
  await assert.rejects(writeBookExport({ ...input, formats: ['markdown'], markdownLayout: 'chapters', signal: AbortSignal.abort() }), { name: 'AbortError' });
});

test('chaptered TXT generates a single readable chapter when the source has no chapter titles', async t => {
  const input = await fixture(t, 'book.txt', 'TXT', Buffer.from('一段話。\n\n第二段話。'));
  const result = await writeBookExport({ ...input, formats: ['markdown'], markdownLayout: 'chapters' });
  assert.deepEqual(result.markdownChapters, ['chapters/chapter-000001.md']);
  assert.match(await readFile(path.join(input.directory, result.markdownChapters[0]), 'utf8'), /# 正文\n\n一段話。\n\n第二段話。/u);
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
    { page: 5, total: 5, ocr: true, rawText: '故書\n註文。', text: '故書註文。', lowConfidence: [], ai: 'checked', possibleMargins: ['卷二'] },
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
    ['第 5 页', 'ocr', 'needs_review', '故書註文。'],
  ]);
  assert.deepEqual(records.map(record => record.source), [
    { format: 'PDF', locators: [{ page: 1, block: 1 }, { page: 1, block: 2 }] },
    { format: 'PDF', locators: [{ page: 2, block: 1 }] },
    { format: 'PDF', locators: [{ page: 5, block: 1 }] },
  ]);
  assert.deepEqual(records[1].quality, { low_confidence_count: 1, ai: 'fallback' });
  assert.match(markdown, /^## 第 5 页\n\n> 待复核 · 含疑似页眉或页脚。/mu);
  assert.deepEqual(records[2].quality, { low_confidence_count: 0, ai: 'checked', possible_margin_count: 1 });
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

test('optional PDF cross-page joins preserve both locators and skip headings, breaks, and low-confidence pages', async t => {
  const options = await fixture(t, 'book.pdf', 'PDF', Buffer.from('%PDF-1.4'));
  const texts = [
    'This paragraph starts with words',
    'that continue until the punctuation.',
    '古籍書頁前一段還未說完，',
    '下一頁接續全文，到這裡結束。',
    '這裡有個可能繼續的句子，',
    '第二章　新標題\n\n正文起於本頁。',
    '這一頁的識別需要複查，',
    '後續文字收在這一頁中。',
    'a'.repeat(64 * 1024),
    'another paragraph on the last page.',
  ];
  const pdfPages = texts.map((text, index) => ({ page: index + 1, total: texts.length,
    text, rawText: text, ocr: false, lowConfidence: index === 6 ? ['需要複查'] : [], layout: 'horizontal', language: 'auto' }));
  const original = structuredClone(pdfPages);
  await writeBookExport({ ...options, pdfPages, formats: ['markdown', 'jsonl'], pdfMergeAcrossPages: true });
  const { markdown, records } = await results(options.directory);
  assert.deepEqual(pdfPages, original);
  const joined = records.filter(row => row.source.cross_page);
  assert.deepEqual(joined.map(row => row.text), [
    'This paragraph starts with words that continue until the punctuation.',
    '古籍書頁前一段還未說完，下一頁接續全文，到這裡結束。',
  ]);
  assert.deepEqual(joined.map(row => row.source.locators.map(locator => locator.page)), [[1, 2], [3, 4]]);
  assert.match(markdown, /PDF 第 1、2 页/u);
  assert.match(markdown, /## 第 2 页\n\n> 本页开头接续在第 1 页/u);
  assert.deepEqual([...new Set(records.filter(row => row.source.locators[0].page >= 5)
    .map(row => row.source.locators[0].page))], [5, 6, 7, 8, 9, 10]);
  const separate = path.join(options.base, 'separate');
  await mkdir(separate);
  await writeBookExport({ ...options, directory: separate, pdfPages, formats: ['markdown', 'jsonl'] });
  const otherwise = await results(separate);
  assert.deepEqual([...new Set(otherwise.records.map(row => row.source.locators[0].page))], [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  assert.ok(otherwise.records.every(row => !row.source.cross_page));
});
