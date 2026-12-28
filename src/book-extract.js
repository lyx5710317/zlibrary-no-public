// Playwright serializes this function into the page.
export function extractBooksDom({ booklist = false, html, source = document, base = location } = {}) {
  const search = !booklist && typeof html !== 'string';
  const searchResults = search && source.querySelector('#searchResultBox');
  const root = typeof html === 'string' ? source.createElement('div') : booklist ? source.querySelector('.readlist-view, .booklist-main') : searchResults || source;
  if (typeof html === 'string') root.innerHTML = html;
  if (!root) return { books: [], hasNext: false, body: '' };

  const hidden = '[hidden], [aria-hidden="true"], [inert]';
  // A detached search response has no layout. Keep explicit hidden-state checks.
  const visible = node => !node.closest(hidden) && (source === document
    ? getComputedStyle(node).visibility === 'visible' && node.getClientRects().length > 0
    : !node.closest('.hidden, .d-none, [style*="display:none" i], [style*="display: none" i]'));
  const elements = (within, selector) => [...within.querySelectorAll(selector)].filter(node => !search || visible(node));
  const bookLink = 'a[href*="/book/"]';
  const legacyCard = '.book-item, .resItemBox';
  const attribute = (node, name) => node?.getAttribute(name)?.trim();
  const text = (el, selectors) => {
    for (const selector of selectors) {
      const value = el.querySelector(selector)?.textContent?.trim();
      if (value) return value;
    }
    return '';
  };
  const describeBook = (el, anchor) => {
    const link = attribute(el, 'href') || attribute(anchor, 'href');
    if (!link) return null;
    let url;
    try { url = new URL(link, base.href); } catch { return null; }
    const raw = el.innerText || el.textContent || '';
    const year = attribute(el, 'year') || text(el, ['.year', '[data-field="year"]', '.property_year .property_value']) || raw.match(/(?:Year|年份|出版年)\s*:?\s*(\d{4})/i)?.[1] || '';
    const file = text(el, ['.property__file', '.property_file .property_value']);
    const img = el.querySelector('img') || el.shadowRoot?.querySelector('img');
    const coverSource = attribute(el, 'cover') || attribute(el, 'cover_url') || attribute(img, 'data-src') || attribute(img, 'data-original')
      || attribute(img, 'data-lazy-src') || attribute(img, 'src') || img?.currentSrc || '';
    let cover = '';
    try {
      const imageUrl = new URL(coverSource, base.href);
      if (coverSource && imageUrl.protocol === 'https:' && !imageUrl.username && !imageUrl.password) cover = imageUrl.href;
    } catch {}
    return {
      url: url.href,
      cover,
      title: attribute(el, 'title') || text(el, ['[slot="title"]', 'h3', '.book-title']) || anchor?.textContent?.trim(),
      author: attribute(el, 'author') || text(el, ['[slot="author"]', '.authors', '.author', 'a[href*="/author/"]']),
      year,
      language: attribute(el, 'language') || text(el, ['.property_language .property_value', '.property__language', '.language']),
      format: (attribute(el, 'extension') || attribute(el, 'format') || file.match(/epub|pdf|mobi|azw3|txt|djvu|fb2/i)?.[0] || raw.match(/\b(epub|pdf|mobi|azw3|txt|djvu|fb2)\b/i)?.[0] || '').toUpperCase(),
      size: attribute(el, 'filesize') || file.match(/[\d.,]+\s*[KMGT]?B/i)?.[0] || raw.match(/[\d.,]+\s*[KMGT]B/i)?.[0] || '',
    };
  };

  if (!search) {
    const cards = elements(root, 'z-bookcard');
    const nodes = cards.length ? cards : elements(root, legacyCard);
    const roots = nodes.length ? nodes : elements(root, bookLink).map(anchor => anchor.closest('tr') || anchor.closest('article') || anchor.parentElement);
    const books = roots.map(el => describeBook(el, el.matches(bookLink) ? el : elements(el, bookLink)[0]))
      .filter(book => book?.title && /\/book\//.test(book.url));
    const next = source.querySelector('a[rel="next"], .next a, a.next, .paginator .next');
    return { books, hasNext: !!next && !next.matches('.disabled, [aria-disabled="true"]'), body: (source.body.innerText || '').slice(0, 15000) };
  }

  const byBook = new Map();
  for (const node of elements(root, `z-bookcard, ${legacyCard}, ${bookLink}`)) {
    if (!searchResults && node.closest('header, nav, footer, aside')) continue;
    const card = node.matches('z-bookcard');
    const legacy = node.matches(legacyCard);
    if (legacy && !node.hasAttribute('href')) continue;
    if (!card && node.closest('z-bookcard')) continue;
    const container = card || legacy ? node : node.closest(`${legacyCard}, tr, article`);
    if (!container && !searchResults) continue;
    const metadataRoot = container && root.contains(container) && visible(container) ? container : node;
    const book = describeBook(metadataRoot, card || legacy ? elements(node, bookLink)[0] : node);
    if (!book) continue;
    const url = new URL(book.url);
    const key = url.pathname.match(/^\/book\/([\w-]+)(?:\/|$)/)?.[1];
    if (!key || url.origin !== base.origin || url.username || url.password) continue;
    const previous = byBook.get(key);
    if (previous) {
      for (const field of ['title', 'cover', 'author', 'year', 'language', 'format', 'size']) {
        if (!previous[field] && book[field]) previous[field] = book[field];
      }
    } else byBook.set(key, { ...book, id: url.pathname });
  }
  const books = [...byBook.values()].filter(book => book.title);
  const busy = Boolean(searchResults?.matches('[aria-busy="true"]') || (searchResults && elements(root, '[aria-busy="true"], [role="progressbar"], .search-loading, .search-results-loading').length));
  const emptyMessage = /(?:^|\n)\s*(?:no (?:books|results|matches) found|nothing found|(?:按照您的查询[，,])?\s*没有找到任何信息|暂无搜索结果)[.!。！]?\s*(?:\n|$)/i;
  const noResults = !books.length && !busy && (elements(root, '.notFound, .no-results, [data-search-empty]').length > 0
    || emptyMessage.test(((searchResults || source.body).innerText || (searchResults || source.body).textContent || '').slice(0, 15000)));

  const pager = '.paginator, .pagination, z-pagination, [data-pagination]';
  const controls = 'a[href], [data-href], [data-url]';
  const nav = elements(source, 'a[rel~="next"], a[rel~="prev"], a[rel~="previous"], a.next, a.prev, a.previous, .next a, .prev a, .previous a');
  const disabled = '.disabled, [disabled], [aria-disabled="true"]';
  for (const widget of elements(source, pager)) {
    nav.push(...elements(widget, controls));
    if (widget.shadowRoot && !widget.closest(disabled)) nav.push(...elements(widget.shadowRoot, controls));
  }
  nav.push(...source.head.querySelectorAll('link[rel~="next"], link[rel~="prev"], link[rel~="previous"]'));
  const pageLinks = [];
  for (const link of new Set(nav)) {
    if (link.closest(disabled)) continue;
    const raw = link.getAttribute('href') || link.getAttribute('data-href') || link.getAttribute('data-url');
    if (!raw || raw.startsWith('#')) continue;
    const label = [link.rel, link.getAttribute('aria-label'), link.getAttribute('title'), link.className, link.parentElement?.className, link.textContent?.trim()].join(' ');
    const direction = /\bnext\b|下一[页頁]|[›»→]/i.test(label) ? 'next'
      : /\bprev(?:ious)?\b|上一[页頁]|[‹«←]/i.test(label) ? 'previous' : '';
    try { pageLinks.push({ url: new URL(raw, base.href).href, direction }); } catch {}
  }
  return { books, noResults, busy, missing: byBook.size - books.length, pageLinks };
}
