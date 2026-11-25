import { readFb2Publication } from './convert-fb2.js';

const xlink = 'http://www.w3.org/1999/xlink';
const xml = 'http://www.w3.org/XML/1998/namespace';
const ignored = new Set(['binary', 'description', 'script', 'stylesheet']);
const maxOutputBytes = 96 * 1024 * 1024;
const blockSeparators = new Set(['p', 'v', 'stanza', 'subtitle', 'title', 'text-author', 'date', 'poem', 'cite', 'epigraph']);
const inlineMarkers = new Map([['strong', '**'], ['emphasis', '*'], ['strikethrough', '~~']]);

function children(node, name) {
  return Array.from(node?.childNodes || []).filter(child => child.nodeType === 1 && child.namespaceURI === node.namespaceURI
    && !ignored.has(child.localName) && (!name || child.localName === name));
}

function idOf(node) {
  const id = node.getAttribute('id') || node.getAttributeNS(xml, 'id') || '';
  return /^[\p{L}\p{N}_:.\p{M}-]{1,500}$/u.test(id) ? id : '';
}

function href(node) {
  return node.getAttributeNS(xlink, 'href') || node.getAttribute('href') || '';
}

function targetFor(node, context) {
  const url = href(node);
  if (!url.startsWith('#')) return undefined;
  let fragment = url.slice(1);
  try { fragment = decodeURIComponent(fragment); } catch { /* Use the literal XML identifier. */ }
  return context.byId.get(fragment)?.anchor;
}

function escapeMarkdown(text) {
  return text.replaceAll('\u0000', '\ufffd').replace(/[&<>]/gu, character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[character]))
    .replace(/[\\`*_[\]{}#|~]/gu, '\\$&');
}

function prose(text) {
  return escapeMarkdown(text).replace(/^( {0,3})([-+=]|\d{1,9}[.)])(?=\s)/gmu,
    (_match, whitespace, marker) => whitespace + marker.slice(0, -1) + '\\' + marker.at(-1));
}

function textOf(node) {
  return (node?.textContent || '').replace(/\s+/gu, ' ').trim().slice(0, 500);
}

function sectionTitle(node) {
  const title = children(node, 'title')[0];
  return children(title, 'p').map(textOf).filter(Boolean).join(' ').slice(0, 500) || textOf(title);
}

function collectNotes(chapters, context) {
  const explicit = new Set();
  const notesByAnchor = new Map();
  const roots = new Map();
  function visit(node, action) {
    context.signal?.throwIfAborted();
    action(node);
    for (const child of children(node)) visit(child, action);
  }
  for (const chapter of chapters) for (const node of chapter.content) visit(node, element => {
    if (element.localName !== 'a' || element.getAttribute('type') !== 'note') return;
    const target = targetFor(element, context);
    if (target) explicit.add(target);
  });

  function assign(node, notesBody, note) {
    context.signal?.throwIfAborted();
    const anchor = context.byNode.get(node)?.anchor;
    if (!note && anchor && (explicit.has(anchor) || (notesBody && node.localName === 'section'))) {
      note = anchor;
      roots.set(node, anchor);
    }
    if (note && anchor) notesByAnchor.set(anchor, note);
    for (const child of children(node)) assign(child, notesBody, note);
  }
  for (const chapter of chapters) for (const node of chapter.content) assign(node, chapter.notes);
  return { roots, notesByAnchor };
}

function contents(node, context, suppressNotes) {
  let text = '', markdown = '';
  for (const child of node.childNodes || []) {
    const item = render(child, context, suppressNotes);
    if (!item.text && !item.markdown) continue;
    text += item.text;
    markdown += item.markdown;
    if (blockSeparators.has(child.localName)) {
      text += '\n';
      markdown += child.localName === 'v' ? '  \n' : '\n\n';
    }
  }
  return { text, markdown };
}

function render(node, context, suppressNotes = true) {
  context.signal?.throwIfAborted();
  if (node.nodeType === 3 || node.nodeType === 4) {
    const text = (node.data || '').replace(/[\t\r\n ]+/gu, ' ');
    return { text, markdown: escapeMarkdown(text) };
  }
  const name = node.localName;
  if (node.nodeType !== 1 || node.namespaceURI !== context.namespace || ignored.has(name)
      || (suppressNotes && context.notes.roots.has(node))) return { text: '', markdown: '' };
  if (name === 'empty-line') return { text: '\n', markdown: '\n\n' };
  if (name === 'image') {
    const image = context.includeAssets && context.imageFor(node);
    const alt = escapeMarkdown((node.getAttribute('alt') || node.getAttribute('title') || '').replace(/\s+/gu, ' ').slice(0, 500));
    const destination = image && (context.markdownReferences?.asset(image.file) || `assets/${image.file}`);
    return { text: '', markdown: destination ? `![${alt}](${destination})` : alt };
  }
  if (name === 'table') {
    const rows = children(node, 'tr').map(row => children(row).filter(cell => ['td', 'th'].includes(cell.localName))
      .map(cell => contents(cell, context, suppressNotes)));
    const width = rows.reduce((maximum, row) => Math.max(maximum, row.length), 0);
    if (width && width <= 60 && width * rows.length <= 10000) {
      const cells = row => '| ' + Array.from({ length: width }, (_, index) =>
        row[index]?.markdown.trim().replace(/\s*\n\s*/gu, ' ') || '').join(' | ') + ' |';
      const text = rows.map(row => row.map(cell => cell.text.trim()).join('\t')).join('\n');
      return { text, markdown: [cells(rows[0]), '| ' + Array(width).fill('---').join(' | ') + ' |', ...rows.slice(1).map(cells)].join('\n') };
    }
    const values = rows.map(row => row.map(cell => cell.text.trim()).filter(Boolean).join('\t')).filter(Boolean);
    return { text: values.join('\n'), markdown: values.map(prose).join('  \n') };
  }
  const result = contents(node, context, suppressNotes);
  const marker = inlineMarkers.get(name);
  if (marker && result.markdown.trim()) result.markdown = result.markdown.replace(/\S(?:[\s\S]*\S)?/u, text => marker + text + marker);
  if (['sub', 'sup'].includes(name) && result.markdown.trim()) result.markdown = `<${name}>${result.markdown.trim()}</${name}>`;
  if (name === 'code' && result.text.trim()) {
    const text = result.text.replaceAll('\u0000', '\ufffd');
    let count = 1;
    for (const match of text.matchAll(/`+/gu)) count = Math.max(count, match[0].length + 1);
    const fence = '`'.repeat(count);
    const code = /^(?: |`)|(?: |`)$/u.test(text) ? ' ' + text + ' ' : text;
    result.markdown = fence + code + fence;
  }
  if (name === 'a') {
    const anchor = targetFor(node, context);
    const note = context.notes.notesByAnchor.get(anchor);
    if (note) return { text: '', markdown: context.markdownReferences?.note(note) || `[^${note}]` };
    const url = href(node);
    if (anchor && result.markdown.trim()) {
      const destination = context.markdownReferences?.anchor(anchor) || `#${anchor}`;
      result.markdown = `[${result.markdown.trim()}](${destination})`;
    }
    else if (/^(?:https?:\/\/|mailto:)/iu.test(url) && !/[\s<>\p{Cc}]/u.test(url) && URL.canParse(url) && result.markdown.trim()) {
      result.markdown = `[${result.markdown.trim()}](<${new URL(url).href}>)`;
    }
  }
  if (['cite', 'epigraph'].includes(name)) result.markdown = result.markdown.trim().split('\n').map(line => `> ${line}`).join('\n');
  return result;
}

function anchorMarkup(node, context, anchors) {
  if (context.notes.roots.has(node)) return '';
  const anchor = context.byNode.get(node)?.anchor;
  if (anchor) anchors?.push(anchor);
  return (anchor ? `<a id="${anchor}"></a>\n\n` : '')
    + children(node).map(child => anchorMarkup(child, context, anchors)).join('');
}

function buildDocument(publication, options) {
  const { chapters, targets, imageFor, images, coverNode, namespace } = publication;
  const context = { ...targets, imageFor, namespace, ...options };
  context.notes = collectNotes(chapters, context);
  const sections = [], toc = [];
  const bodyScopes = new Map();
  let bytes = 0;
  function add(blocks, scope, type, { text, markdown }, node, structure) {
    if (!text && !markdown) return;
    bytes += Buffer.byteLength(text) + Buffer.byteLength(markdown);
    if (bytes > maxOutputBytes) throw new Error('FB2 正文超过导出大小限制。');
    const fragment = node && idOf(node);
    blocks.push({ type, text, markdown, ...structure, locator: { section_id: scope.id, block: ++scope.count,
      ...(fragment && { fragment }) },
      ...((scope.notes || ['anchor', 'footnote', 'image'].includes(type)) && { excludeFromCorpus: true }) });
  }

  function sectionContent(nodes, scope, target, title, depth, includeHeading) {
    let blocks = [], first = true;
    if (target) add(blocks, scope, 'anchor', { text: '', markdown: `<a id="${target}"></a>` }, undefined,
      context.markdownReferences && { markdownAnchors: [target] });
    const heading = nodes.find(node => node.localName === 'title');
    if (includeHeading && title && !heading) {
      add(blocks, scope, 'heading', { text: title, markdown: `${'#'.repeat(Math.min(6, depth + 1))} ${escapeMarkdown(title)}` });
    }
    function flush() {
      if (!blocks.length) return;
      sections.push({ id: scope.id, title: first && includeHeading ? title : '', ...(title && { chapterTitle: title }),
        ...(first && target && { target }), blocks });
      first = false;
      blocks = [];
    }

    for (const node of nodes) {
      context.signal?.throwIfAborted();
      if (context.notes.roots.has(node)) continue;
      if (node.localName === 'section') {
        flush();
        const anchor = context.byNode.get(node).anchor;
        const label = scope.labels?.get(node) || sectionTitle(node);
        const sectionDepth = scope.labels ? depth : depth + 1;
        if (label && !scope.notes) toc.push({ title: label, target: anchor, depth: sectionDepth });
        sectionContent(children(node), { id: idOf(node) || '@' + anchor, count: 0, notes: scope.notes },
          anchor, label, sectionDepth, true);
        continue;
      }
      const result = render(node, context);
      let text = result.text.trim();
      let markdown = result.markdown.trim();
      let type = node.localName === 'image' ? 'image' : 'paragraph';
      if (['title', 'subtitle'].includes(node.localName) && markdown) {
        type = 'heading';
        text = text.replace(/\s+/gu, ' ');
        const level = Math.min(6, depth + (node.localName === 'subtitle' ? 2 : 1));
        markdown = `${'#'.repeat(level)} ${markdown.replace(/\s*\n\s*/gu, ' ')}`;
      } else if (node.localName === 'p') markdown = markdown.replace(/^( {0,3})([-+=]|\d{1,9}[.)])(?=\s)/gmu,
        (_match, whitespace, marker) => whitespace + marker.slice(0, -1) + '\\' + marker.at(-1));
      const anchors = context.markdownReferences ? [] : undefined;
      add(blocks, scope, type, { text, markdown: anchorMarkup(node, context, anchors) + markdown }, node,
        anchors?.length && { markdownAnchors: anchors });
    }
    flush();
  }

  const cover = options.includeAssets && coverNode && imageFor(coverNode);
  if (cover) {
    const scope = { id: '@cover', count: 0 };
    const blocks = [];
    const destination = context.markdownReferences?.asset(cover.file) || `assets/${cover.file}`;
    add(blocks, scope, 'image', { text: '', markdown: `![${escapeMarkdown(publication.bookTitle)}](${destination})` });
    sections.push({ id: scope.id, title: '', blocks, ...(context.markdownReferences && { markdownIndex: true }) });
  }
  for (const chapter of chapters) {
    let scope = bodyScopes.get(chapter.body);
    if (!scope) {
      scope = { id: idOf(chapter.body) || `@body-${bodyScopes.size + 1}`, count: 0, notes: chapter.notes, labels: new Map() };
      bodyScopes.set(chapter.body, scope);
    }
    if (chapter.subject) scope.labels.set(chapter.subject, chapter.label);
    const start = sections.length;
    sectionContent(chapter.content, scope, undefined, chapter.subject ? '' : chapter.label, 1, !chapter.subject && !chapter.notes);
    if (context.markdownReferences && sections[start]) {
      sections[start].markdownChapter = { title: chapter.label, target: chapter.subject && context.byNode.get(chapter.subject)?.anchor };
    }
  }

  if (context.notes.roots.size) {
    const blocks = [];
    const scope = { id: '@footnotes', count: 0, notes: true };
    for (const [node, anchor] of context.notes.roots) {
      const { text, markdown } = contents(node, context, false);
      const definition = `[^${anchor}]: ${markdown.trim().replace(/\n/gu, '\n    ') || ' '}`;
      add(blocks, scope, 'footnote', { text: text.trim(), markdown: definition }, node,
        context.markdownReferences && { markdownNote: anchor });
    }
    sections.push({ id: scope.id, title: '', blocks });
  }
  if (!sections.some(section => section.blocks.some(block => !block.excludeFromCorpus && block.type !== 'heading' && block.text))) {
    throw new Error('FB2 中没有可导出的正文。');
  }
  return { title: publication.bookTitle, author: publication.creators.join(', '), language: publication.lang, sections,
    assets: [...images.values()].map(({ file, data }) => ({ name: file, data })), toc };
}

export async function readFb2ForExport(input, { includeAssets = true, markdownReferences, ...options } = {}) {
  try {
    const publication = await readFb2Publication(input, options);
    return buildDocument(publication, { signal: options.signal, includeAssets, markdownReferences });
  } catch (error) {
    options.signal?.throwIfAborted();
    const detail = /^(?:FB2\s+)?[\u3400-\u9fff]/u.test(error.message) ? error.message : '请检查文件内容和访问权限。';
    throw new Error(`无法导出 FB2。${detail}`, { cause: error });
  }
}
