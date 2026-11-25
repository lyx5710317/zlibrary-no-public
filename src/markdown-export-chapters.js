import path from 'node:path';
import { exportChapterPath, maxExportChapters } from './export-chapter-paths.js';

// Mark only references emitted by the source readers so code and literal Markdown stay intact.
const referencePattern = /\u0000(asset|anchor|note):([a-z0-9_.-]+)\u0000/gu;
const reference = (kind, id) => `\u0000${kind}:${id}\u0000`;
export const chapterMarkdownReferences = Object.freeze({
  asset: id => reference('asset', id),
  anchor: id => reference('anchor', id),
  note: id => reference('note', id),
});

export function resolveChapterReferences(markdown, currentPath, anchorPaths, notes) {
  return markdown.replace(referencePattern, (_marker, kind, id) => {
    if (kind === 'asset') return `${currentPath ? '../' : ''}assets/${id}`;
    if (kind === 'note') {
      notes.add(id);
      return `[^${id}]`;
    }
    const targetPath = anchorPaths.get(id);
    const relative = targetPath && currentPath ? path.posix.relative('chapters', targetPath) : targetPath;
    return `${targetPath && targetPath !== currentPath ? relative : ''}#${id}`;
  });
}

export function planMarkdownChapters(document, sourceFormat, signal) {
  const chapters = [], indexBlocks = [];
  const anchorPaths = new Map(), notes = new Map();
  const tocByAnchor = new Map();
  for (const item of document.toc || []) {
    if (!tocByAnchor.has(item.target)) tocByAnchor.set(item.target, item);
  }
  const epubTitles = new Map();
  if (sourceFormat === 'EPUB' && !tocByAnchor.size) for (const { markdownDocumentTitle: title } of document.sections) {
    if (title && title !== document.title) epubTitles.set(title, (epubTitles.get(title) || 0) + 1);
  }
  let chapter;
  let hasContent = false;
  function begin({ title, target, depth = 1 } = {}) {
    if (chapters.length === maxExportChapters) throw new Error('书籍章节过多，请使用整本 Markdown 方式导出。');
    chapter = { title, target, depth, path: exportChapterPath(chapters.length + 1), blocks: [], contents: [] };
    chapters.push(chapter);
    hasContent = false;
  }
  function add(block) {
    chapter.blocks.push(block);
    for (const anchor of block.markdownAnchors || []) anchorPaths.set(anchor, chapter.path);
    hasContent ||= Boolean(block.text || ['image', 'separator'].includes(block.type) || block.markdown?.includes('\u0000'));
  }
  function collectNote(block) {
    if (block.markdown) notes.set(block.markdownNote, block);
  }

  for (const section of document.sections) {
    signal?.throwIfAborted();
    if (section.markdownIndex) {
      indexBlocks.push(...section.blocks);
      continue;
    }
    if (sourceFormat !== 'EPUB') {
      if (sourceFormat === 'TXT') begin({ title: section.title || (document.sections.length > 1 ? '前言' : '正文') });
      else if (section.markdownChapter) begin(section.markdownChapter);
      for (const block of section.blocks) {
        signal?.throwIfAborted();
        if (block.markdownNote) collectNote(block);
        else {
          if (!chapter) begin({ title: '正文' });
          add(block);
        }
      }
      continue;
    }

    let headingLevel = 7;
    if (!tocByAnchor.size) for (const block of section.blocks) {
      signal?.throwIfAborted();
      if (block.markdownHeadingLevel) headingLevel = Math.min(headingLevel, block.markdownHeadingLevel);
    }
    let first = true;
    for (const block of section.blocks) {
      signal?.throwIfAborted();
      if (block.markdownNote) {
        collectNote(block);
        continue;
      }
      const entry = tocByAnchor.get(block.markdownAnchors?.[0]);
      const fallbackTitle = block.markdownHeadingLevel === headingLevel ? block.text
        : first && headingLevel === 7 && epubTitles.get(section.markdownDocumentTitle) === 1 ? section.markdownDocumentTitle : '';
      const boundary = entry || (fallbackTitle && { title: fallbackTitle, target: block.markdownAnchors?.[0] });
      if (boundary) {
        if (!chapter || hasContent) begin(boundary);
        else Object.assign(chapter, boundary);
      } else if (!chapter) {
        begin({ title: tocByAnchor.size || headingLevel < 7 ? '前言' : '正文', target: section.target });
      }
      first = false;
      add(block);
    }
  }

  const byPath = new Map(chapters.map(item => [item.path, item]));
  for (const item of document.toc || []) {
    signal?.throwIfAborted();
    const owner = byPath.get(anchorPaths.get(item.target));
    if (owner && item.title && !(item.target === owner.target && item.title === owner.title)) owner.contents.push(item);
  }
  return { chapters, indexBlocks, anchorPaths, notes };
}
