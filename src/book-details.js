export function extractBookDetailsDom() {
  const text = (value, limit) => typeof value === 'string' ? value.trim().slice(0, limit) : '';
  const name = value => text(typeof value === 'string' ? value : value?.name, 300).replace(/\s+/g, ' ');
  const names = value => (Array.isArray(value) ? value : [value]).map(name).filter(Boolean);
  const descriptionText = value => {
    const raw = text(value, 32000);
    if (!raw) return '';
    // JSON-LD descriptions sometimes contain formatting markup. Return only text.
    const template = document.createElement('template');
    template.innerHTML = raw.replace(/<br\s*\/?\s*>|<\/(?:p|div|li)>/gi, '\n');
    template.content.querySelectorAll('script, style').forEach(node => node.remove());
    return template.content.textContent.split(/\r?\n/).map(line => line.trim()).join('\n').trim().slice(0, 12000);
  };
  const isbnText = value => {
    const digits = text(value, 150).replace(/^ISBN(?:[-\s]*(?:10|13))?\s*[:：]?\s*/i, '').replace(/[\s\p{Dash_Punctuation}]/gu, '');
    return /^(?:\d{9}[\dX]|97[89]\d{10})$/i.test(digits) ? digits.toUpperCase() : '';
  };
  const nodeText = node => node.getAttribute('content') || node.innerText || node.textContent;
  const detailBox = document.querySelector('.bookDetailsBox') || document.querySelector('[itemscope][itemtype$="/Book"]');
  const fields = (root, selector) => [...root.querySelectorAll(selector)].filter(node => {
    const card = node.closest('z-bookcard, .book-item, .resItemBox');
    return (!card || card.contains(detailBox)) && !node.closest('[hidden], [aria-hidden="true"], [inert]')
      && (node.hasAttribute('content') || (node.getClientRects().length && getComputedStyle(node).visibility === 'visible'));
  });
  const firstField = (root, selector, normalize) => fields(root, selector).map(node => normalize(nodeText(node))).find(Boolean);
  const detailField = (selector, normalize) => (detailBox && firstField(detailBox, selector, normalize))
    || firstField(document.body, selector, normalize);
  const structured = [];
  const readBooks = (value, depth = 0) => {
    if (depth > 6 || !value || typeof value !== 'object') return;
    if (Array.isArray(value)) { value.forEach(item => readBooks(item, depth + 1)); return; }
    const types = [].concat(value['@type'] || []);
    if (types.some(type => /^(?:https?:\/\/schema\.org\/)?Book$/i.test(type))) structured.push(value);
    readBooks(value['@graph'], depth + 1);
    readBooks(value.mainEntity, depth + 1);
  };
  for (const script of [...document.querySelectorAll('script[type="application/ld+json"]')].slice(0, 20)) {
    if (script.textContent.length > 256000) continue;
    try { readBooks(JSON.parse(script.textContent)); } catch {}
  }
  const sameBook = candidate => {
    try {
      const url = new URL(candidate.url || candidate['@id'] || '', location.href);
      return Boolean(candidate.url || candidate['@id']) && url.origin === location.origin && url.pathname.split('/')[2] === location.pathname.split('/')[2] && url.pathname.startsWith('/book/');
    } catch { return false; }
  };
  const book = structured.find(sameBook) || (structured.length === 1 && !structured[0].url && !structured[0]['@id'] ? structured[0] : {});
  const description = descriptionText(book.description)
    || detailField('[itemprop="description"], .book-description, #book-description, [slot="description"]', value => text(value, 12000))
    || (detailBox && firstField(detailBox, '.description', value => text(value, 12000)));
  const publisher = names(book.publisher)[0] || detailField(
    '[itemprop="publisher"] [itemprop="name"], [itemprop="publisher"], .property_publisher .property_value, [data-field="publisher"]', name);
  const isbn = [].concat(book.isbn || []).map(isbnText).find(Boolean) || detailField(
    '[itemprop="isbn"], .property_isbn .property_value, .property_isbn10 .property_value, .property_isbn13 .property_value, [data-field="isbn"]', isbnText);
  const structuredAuthors = names(book.author);
  const authorFields = '[itemprop="author"] [itemprop="name"], a[itemprop="author"], .authors a, a[href*="/author/"]';
  const authors = [...new Set(structuredAuthors.length ? structuredAuthors : detailBox
    ? fields(detailBox, authorFields).map(node => name(nodeText(node))).filter(Boolean)
    : [])].slice(0, 24);
  return { ...(description ? { description } : {}), ...(publisher ? { publisher } : {}), ...(isbn ? { isbn } : {}), ...(authors.length ? { authors } : {}) };
}
