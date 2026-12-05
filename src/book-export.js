import { createWriteStream } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { bookLanguage, readTextForConversion } from './convert-ebook.js';
import { validPageDetails } from './convert-pdf.js';
import { chapterIndexFile } from './export-chapter-paths.js';
import { chapterMarkdownReferences, planMarkdownChapters, resolveChapterReferences } from './markdown-export-chapters.js';
import { joinPdfPageParagraphs } from './pdf-page-joins.js';
import { readEpubForExport } from './read-epub-export.js';
import { readFb2ForExport } from './read-fb2-export.js';

export const exportFileNames = Object.freeze({ markdown: 'book.md', jsonl: 'corpus.jsonl' });
const schemaVersion = 1;
const chunkSize = 1200;
const maxChunkBlocks = 24;
const maxTextBlocks = 100_000;
const maxChapterMarkdownBytes = 192 * 1024 * 1024;
const chapterHeading = /^(?:第\s*[零〇一二三四五六七八九十百千萬万兩两\d]+\s*[章节節卷部篇回]|chapter\s+(?:\d+|[ivxlcdm]+))(?=$|[\s:：.．])/iu;

function escapeMarkdown(text) {
  return text.replace(/[\\\u0060*_{}\[\]<>#~|&]/gu, '\\$&');
}

function plainParagraph(text) {
  return escapeMarkdown(text)
    .replace(/^( {0,3}\d{1,9})([.)])(?=[\t ])/gmu, '$1\\$2')
    .replace(/^( {0,3})([-+=])/gmu, '$1\\$2')
    .replace(/^(?: {0,3}\t| {4})[\t ]*/gmu, space => space.replaceAll(' ', '&#32;').replaceAll('\t', '&#9;'));
}

function metadataText(value) {
  if (typeof value !== 'string') return '';
  return value.replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, ' ').trim().slice(0, 500).replace(/[\ud800-\udbff]$/u, '');
}

async function readTxtForExport(input, signal) {
  const text = await readTextForConversion(input, signal);
  const sections = [{ title: '', blocks: [] }];
  let paragraph, section = sections[0], blockCount = 0;

  function flushParagraph() {
    if (!paragraph) return;
    if (++blockCount > maxTextBlocks) throw new Error('TXT 段落过多，请拆分为多个文件后导出。');
    const { offset, end, lineStart, lineEnd } = paragraph;
    section.blocks.push({
      type: 'paragraph',
      text: text.slice(offset, end).trim(),
      locator: { line_start: lineStart, line_end: lineEnd },
    });
    paragraph = undefined;
  }

  for (let offset = 0, line = 1; offset < text.length; line++) {
    signal?.throwIfAborted();
    const next = text.indexOf('\n', offset);
    const end = next < 0 ? text.length : next;
    const content = text.slice(offset, end).trim();
    if (!content) flushParagraph();
    else if (content.length <= 120 && chapterHeading.test(content.normalize('NFKC'))) {
      flushParagraph();
      if (sections.length >= maxTextBlocks) throw new Error('TXT 章节过多，请拆分为多个文件后导出。');
      section = { title: content, line, blocks: [] };
      sections.push(section);
    } else {
      paragraph ??= { offset, lineStart: line };
      paragraph.end = end;
      paragraph.lineEnd = line;
    }
    offset = end + 1;
  }
  flushParagraph();

  // A short TXT may consist solely of lines that resemble chapter headings.
  if (!blockCount) {
    return { sections: [{ title: '', blocks: sections.slice(1).map(({ title, line }) => ({
      type: 'paragraph', text: title, locator: { line_start: line, line_end: line },
    })) }], assets: [] };
  }
  return { sections: sections[0].blocks.length ? sections : sections.slice(1), assets: [] };
}

function pdfDocumentForExport(pages, signal, mergeAcrossPages) {
  if (!Array.isArray(pages) || !pages.length || pages.length !== pages[0]?.total) {
    throw new Error('PDF 页级结果不完整，请先完成全文分析。');
  }
  const sections = [];
  let blockCount = 0;
  for (const [index, frame] of pages.entries()) {
    signal?.throwIfAborted();
    if (!validPageDetails(frame) || frame.page !== index + 1 || frame.total !== pages.length) {
      throw new Error('PDF 页级结果不完整，请先完成全文分析。');
    }
    const { page, text: extractedText, ocr, warning, ai, lowConfidence = [], possibleMargins = [], modelNotes } = frame;
    const text = extractedText.trim();
    const needsReview = Boolean(lowConfidence.length || warning === 'PAGE_READ' || ai === 'fallback'
      || possibleMargins.length || modelNotes?.state === 'failed');
    const notes = [];
    if (warning === 'PAGE_READ') notes.push('读取或识别此页失败。');
    else if (!text || warning === 'EMPTY') notes.push('本页未提取到可用文字。');
    if (lowConfidence.length) notes.push('OCR 有 ' + lowConfidence.length + ' 处低置信片段。');
    if (ai === 'fallback') notes.push('AI 分段未完成，保留提取后的原断行。');
    if (possibleMargins.length) notes.push('含疑似页眉或页脚。');
    if (modelNotes?.state === 'failed') notes.push('本地模型注释识别未完成。');
    const blocks = [];
    if (notes.length) blocks.push({
      type: 'quality', text: '', markdown: '> ' + (needsReview ? '待复核 · ' : '') + notes.join(''),
      excludeFromCorpus: true,
    });
    if (text) {
      const paragraphs = text.split(/\n(?:[\t ]*\n)+/u, maxTextBlocks - blockCount + 1);
      blockCount += paragraphs.length;
      if (blockCount > maxTextBlocks) throw new Error('PDF 正文段落过多，请拆分后导出。');
      for (const [index, text] of paragraphs.entries()) {
        blocks.push({ type: 'paragraph', text, locator: { page, block: index + 1 } });
      }
    }
    sections.push({
      title: '第 ' + page + ' 页',
      blocks,
      pdfPage: {
        page,
        layout: frame.layout,
        language: frame.language,
        extraction: ocr ? 'ocr' : 'text',
        review_status: needsReview ? 'needs_review' : 'unreviewed',
        quality: {
          low_confidence_count: lowConfidence.length, ...(warning && { warning }), ...(ai && { ai }),
          ...(possibleMargins.length > 0 && { possible_margin_count: possibleMargins.length }),
        },
      },
    });
  }
  if (mergeAcrossPages) joinPdfPageParagraphs(sections, chunkSize, signal);
  return { sections, assets: [] };
}

function markdownFrontmatter(metadata) {
  return '---\n' + Object.entries(metadata).map(([key, value]) => key + ': ' + JSON.stringify(value)).join('\n') + '\n---\n\n';
}

function* markdownLines(document, metadata, signal) {
  yield markdownFrontmatter(metadata);
  yield '# ' + escapeMarkdown(metadata.title) + '\n\n';

  const sectionAnchors = document.sections.map((section, index) => section.target || 'book-export-chapter-' + (index + 1));
  const tableOfContents = document.toc?.length
    ? document.toc
    : document.sections.map((section, index) => ({ title: section.title, target: sectionAnchors[index], depth: 1 }));
  const links = tableOfContents.filter(({ title, target }) => title && /^[a-z0-9_-]+$/iu.test(target || ''));
  if (links.length > 1 || (links.length && document.toc?.length)) {
    yield '## 目录\n\n';
    for (const { title, target, depth } of links) {
      const indentation = '  '.repeat(Math.max(0, Math.min(8, (depth ?? 1) - 1)));
      yield indentation + '- [' + escapeMarkdown(metadataText(title)) + '](#' + target + ')\n';
    }
    yield '\n';
  }
  for (const [index, section] of document.sections.entries()) {
    signal?.throwIfAborted();
    const title = metadataText(section.title);
    if (title && !section.target && links.length > 1) {
      yield '<a id="' + sectionAnchors[index] + '"></a>\n\n';
    }
    const first = section.blocks.find(block => block.type !== 'anchor');
    if (title && (first?.type !== 'heading' || metadataText(first.text) !== title)) {
      yield '## ' + escapeMarkdown(title) + '\n\n';
    }
    for (const block of section.blocks) {
      signal?.throwIfAborted();
      const value = block.markdown ?? plainParagraph(block.text);
      if (value.trim()) yield value.trimEnd() + '\n\n';
      if (block.locators) yield `> 原文出处 · PDF 第 ${block.locators.map(({ page }) => page).join('、')} 页。\n\n`;
    }
  }
}

function* chapterFootnotes(notes, plan, currentPath, referenced, signal) {
  for (const id of notes) {
    signal?.throwIfAborted();
    referenced.add(id);
    const block = plan.notes.get(id);
    if (block) yield resolveChapterReferences(block.markdown, currentPath, plan.anchorPaths, notes).trimEnd() + '\n\n';
  }
}

function* chapterMarkdownLines(chapter, plan, metadata, referenced, signal) {
  const title = metadataText(chapter.title) || '正文';
  const notes = new Set();
  yield markdownFrontmatter({ ...metadata, chapter: title });
  yield '[返回目录](../' + chapterIndexFile + ')\n\n';
  const first = chapter.blocks.find(block => block.type !== 'anchor');
  const nativeHeading = first?.type === 'heading' && metadataText(first.text) === title;
  if (!nativeHeading) yield '# ' + escapeMarkdown(title) + '\n\n';
  for (const block of chapter.blocks) {
    signal?.throwIfAborted();
    let value = block.markdown ?? plainParagraph(block.text);
    if (nativeHeading && first === block) value = value.replace(/(^|\n)#{2,6}(?= )/u, '$1#');
    if (value.trim()) yield resolveChapterReferences(value, chapter.path, plan.anchorPaths, notes).trimEnd() + '\n\n';
  }
  yield* chapterFootnotes(notes, plan, chapter.path, referenced, signal);
}

function* chapterIndexLines(plan, metadata, referenced, signal) {
  yield markdownFrontmatter(metadata);
  yield '# ' + escapeMarkdown(metadata.title) + '\n\n';
  const notes = new Set();
  for (const block of plan.indexBlocks) {
    signal?.throwIfAborted();
    yield resolveChapterReferences(block.markdown ?? plainParagraph(block.text), '', plan.anchorPaths, notes).trimEnd() + '\n\n';
  }
  yield '## 目录\n\n';
  for (const chapter of plan.chapters) {
    signal?.throwIfAborted();
    const depth = Math.max(1, Math.min(9, chapter.depth));
    const indentation = '  '.repeat(depth - 1);
    yield indentation + '- [' + escapeMarkdown(metadataText(chapter.title) || '正文') + '](' + chapter.path + ')\n';
    for (const item of chapter.contents) {
      const indentation = '  '.repeat(Math.min(9, Math.max(depth, item.depth - 1)));
      yield indentation + '- [' + escapeMarkdown(metadataText(item.title)) + '](' + chapter.path + '#' + item.target + ')\n';
    }
  }
  yield '\n';
  const unassigned = [...plan.notes.keys()].filter(id => !referenced.has(id) && !notes.has(id));
  if (unassigned.length) {
    yield '## 附注\n\n';
    for (const id of unassigned) {
      signal?.throwIfAborted();
      notes.add(id);
      yield '- [^' + id + ']\n';
    }
    yield '\n';
  }
  yield* chapterFootnotes(notes, plan, '', referenced, signal);
}

async function writeChapterMarkdown(document, metadata, directory, signal) {
  const plan = planMarkdownChapters(document, metadata.source_format, signal);
  const referenced = new Set();
  let bytes = 0;
  function* bounded(lines) {
    for (const line of lines) {
      signal?.throwIfAborted();
      bytes += Buffer.byteLength(line);
      if (bytes > maxChapterMarkdownBytes) throw new Error('按章 Markdown 结果过大，请使用整本 Markdown 方式导出。');
      yield line;
    }
  }
  if (!plan.chapters.length) throw new Error('没有可导出的 Markdown 章节。');
  await mkdir(path.join(directory, 'chapters'));
  for (const chapter of plan.chapters) {
    await pipeline(bounded(chapterMarkdownLines(chapter, plan, metadata, referenced, signal)),
      createWriteStream(path.join(directory, chapter.path), { flags: 'wx' }), { signal });
  }
  await pipeline(bounded(chapterIndexLines(plan, metadata, referenced, signal)),
    createWriteStream(path.join(directory, chapterIndexFile), { flags: 'wx' }), { signal });
  return plan.chapters.map(chapter => chapter.path);
}

function lastBreak(text, pattern) {
  let offset = 0;
  for (const match of text.matchAll(pattern)) offset = match.index + match[0].length;
  return offset >= Math.floor(chunkSize / 2) ? offset : 0;
}

function* splitBlock(block) {
  const text = block.text.trim();
  if (text.length <= chunkSize) {
    if (text) yield { text, locator: block.locator };
    return;
  }

  let start = 0, part = 1;
  while (start < text.length) {
    let end = Math.min(text.length, start + chunkSize);
    if (end < text.length) {
      if (/[\udc00-\udfff]/u.test(text[end])) end--;
      const window = text.slice(start, end);
      const sentence = lastBreak(window, /(?:[。！？!?…]+[」』”’】）)]*|\.+["')\]]*(?=\s|$))/gu);
      const whitespace = lastBreak(window, /\s+/gu);
      end = start + (sentence || whitespace || window.length);
    }
    const segment = text.slice(start, end).trim();
    if (segment) yield { text: segment, locator: { ...block.locator, part } };
    start = end;
    part++;
  }
}

function* sectionChunks(section, signal) {
  let pieces = [], length = 0, heading = '';
  for (const block of section.blocks) {
    signal?.throwIfAborted();
    if (block.excludeFromCorpus || ['anchor', 'image', 'footnote', 'navigation'].includes(block.type)) continue;
    if (block.type === 'heading') {
      if (pieces.length) yield { pieces, heading };
      pieces = [];
      length = 0;
      heading = metadataText(block.text);
      continue;
    }
    if (block.locators) {
      if (pieces.length) yield { pieces, heading };
      yield { pieces: [{ text: block.text, locators: block.locators }], heading, crossPage: true };
      pieces = [];
      length = 0;
      continue;
    }
    for (const piece of splitBlock(block)) {
      signal?.throwIfAborted();
      if (pieces.length === maxChunkBlocks || (pieces.length && length + piece.text.length + 2 > chunkSize)) {
        yield { pieces, heading };
        pieces = [];
        length = 0;
      }
      length += piece.text.length + (pieces.length ? 2 : 0);
      pieces.push(piece);
    }
  }
  if (pieces.length) yield { pieces, heading };
}

function corpusLocator(locator, sourceFormat) {
  const { part } = locator;
  if (sourceFormat === 'TXT') {
    const { line_start, line_end } = locator;
    return { line_start, line_end, ...(part && { part }) };
  }
  if (sourceFormat === 'PDF') {
    const { page, block } = locator;
    return { page, block, ...(part && { part }) };
  }
  if (sourceFormat === 'FB2') {
    const { section_id, fragment, block } = locator;
    if (typeof section_id !== 'string' || !/^@?[\p{L}\p{M}\p{N}_:.-]{1,500}$/u.test(section_id)) {
      throw new Error('FB2 正文定位包含无效的章节标识。');
    }
    return { section_id, ...(fragment && { fragment }), block, ...(part && { part }) };
  }
  const { href, fragment, block } = locator;
  if (typeof href !== 'string' || /^(?:\/|[a-z][a-z0-9+.-]*:)|[\\\0]/iu.test(href)
      || href.split('/').some(segment => !segment || segment === '.' || segment === '..')) {
    throw new Error('EPUB 正文定位包含无效的资源路径。');
  }
  return { href, ...(fragment && { fragment }), block, ...(part && { part }) };
}

function* corpusRecords(document, metadata, signal) {
  const { document_id, title, author, language, source_format } = metadata;
  let records = 0;
  for (const section of document.sections) {
    const chapter = metadataText(section.chapterTitle || section.title);
    const { page, extraction = 'text', review_status, quality } = section.pdfPage || {};
    let pageChunk = 0;
    for (const { pieces, heading, crossPage } of sectionChunks(section, signal)) {
      records++;
      const suffix = page ? 'page-' + page + ':' + (++pageChunk) : records;
      const chunk_id = document_id + ':' + suffix;
      yield {
        schema_version: schemaVersion, document_id, chunk_id, title, author, language,
        chapter, ...(heading && heading !== chapter && { heading }),
        text: pieces.map(piece => piece.text).join('\n\n'),
        source: {
          format: source_format,
          locators: pieces.flatMap(piece => (piece.locators || [piece.locator]).map(locator => corpusLocator(locator, source_format))),
          ...(crossPage && { cross_page: true }),
        },
        extraction, ...(review_status && { review_status, quality }),
      };
    }
  }
}

function* jsonlLines(document, metadata, stats, signal) {
  for (const row of corpusRecords(document, metadata, signal)) {
    stats.records++;
    yield JSON.stringify(row) + '\n';
  }
  if (!stats.records) throw new Error('没有可导出的正文语料。');
}

async function writeAssets(directory, assets, signal) {
  if (!assets.length) return;
  const subdirectory = path.join(directory, 'assets');
  const names = new Set();
  await mkdir(subdirectory);
  for (const { name, data } of assets) {
    signal?.throwIfAborted();
    if (typeof name !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,119}\.(?:avif|gif|jpe?g|png|webp)$/iu.test(name)
        || /^(?:con|prn|aux|nul|com\d|lpt\d)\./iu.test(name) || names.has(name.toLowerCase()) || !Buffer.isBuffer(data)) {
      throw new Error('原书包含无法安全导出的图片。');
    }
    names.add(name.toLowerCase());
    await writeFile(path.join(subdirectory, name), data, { flag: 'wx', signal });
  }
}

function validateBookSource({ sourceFormat, sourceDigest }, signal) {
  signal?.throwIfAborted();
  if (!['TXT', 'EPUB', 'FB2', 'PDF'].includes(sourceFormat)) throw new Error('仅支持导出 EPUB、TXT、FB2 和已完成全文分析的 PDF。');
  if (typeof sourceDigest !== 'string' || !/^[a-f0-9]{64}$/iu.test(sourceDigest)) throw new Error('书籍内容标识无效。');
}

async function readBookDocument({ input, sourceFormat, sourceDigest, title, author, language, pdfPages, pdfMergeAcrossPages = false },
  { signal, includeAssets = false, chaptered = false } = {}) {
  const readerOptions = { title, author, language, signal, includeAssets,
    ...(chaptered && { markdownReferences: chapterMarkdownReferences }) };
  let document;
  if (sourceFormat === 'EPUB') document = await readEpubForExport(input, readerOptions);
  else if (sourceFormat === 'FB2') document = await readFb2ForExport(input, readerOptions);
  else if (sourceFormat === 'TXT') document = await readTxtForExport(input, signal);
  else document = pdfDocumentForExport(pdfPages, signal, pdfMergeAcrossPages);
  const fileTitle = typeof input === 'string' ? path.parse(input).name : '';
  const metadata = {
    title: metadataText(document.title) || metadataText(title) || metadataText(fileTitle) || '电子书',
    author: metadataText(document.author) || metadataText(author),
    language: bookLanguage(metadataText(document.language) || metadataText(language)),
    source_format: sourceFormat,
    document_id: 'sha256:' + sourceDigest.toLowerCase(),
  };
  return { document, metadata };
}

export async function readBookCorpus(source, signal) {
  validateBookSource(source, signal);
  const { document, metadata } = await readBookDocument(source, { signal });
  return { metadata, records: corpusRecords(document, metadata, signal) };
}

export async function writeBookExport({ formats, directory, signal, markdownLayout = 'single', ...source }) {
  validateBookSource(source, signal);
  if (!Array.isArray(formats) || !formats.length || new Set(formats).size !== formats.length
      || !formats.every(format => Object.hasOwn(exportFileNames, format))) throw new Error('请选择需要的导出格式。');
  const withMarkdown = formats.includes('markdown');
  const chaptered = markdownLayout === 'chapters';
  if (markdownLayout !== 'single' && (!chaptered || !withMarkdown || source.sourceFormat === 'PDF')) {
    throw new Error('按章 Markdown 导出仅适用于 EPUB、TXT 和 FB2。');
  }
  const { document, metadata } = await readBookDocument(source, { signal, includeAssets: withMarkdown, chaptered });
  const stats = { records: 0 };
  const files = [];
  let markdownChapters;
  if (withMarkdown) await writeAssets(directory, document.assets, signal);
  for (const format of formats) {
    if (format === 'markdown' && chaptered) {
      markdownChapters = await writeChapterMarkdown(document, metadata, directory, signal);
      files.push({ format, name: chapterIndexFile });
      continue;
    }
    const name = exportFileNames[format];
    const lines = format === 'markdown' ? markdownLines(document, metadata, signal) : jsonlLines(document, metadata, stats, signal);
    await pipeline(lines, createWriteStream(path.join(directory, name), { flags: 'wx' }), { signal });
    files.push({ format, name });
  }
  return { files, ...(formats.includes('jsonl') && { records: stats.records }), ...(markdownChapters && { markdownChapters }) };
}
