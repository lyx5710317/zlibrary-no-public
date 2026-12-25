const atom = 'application/atom+xml;profile=opds-catalog;kind=';
const navigation = atom + 'navigation';
const acquisition = atom + 'acquisition';
const searchType = 'application/opensearchdescription+xml';
const opds = 'http://opds-spec.org/';
const declaration = '<?xml version="1.0" encoding="utf-8"?>';
const pageSize = 24;
const compare = new Intl.Collator('zh-CN', { numeric: true, sensitivity: 'base' }).compare;
const fold = text => text.normalize('NFKC').toLowerCase().trim();
export const mimeTypes = {
  EPUB: 'application/epub+zip', PDF: 'application/pdf', MOBI: 'application/x-mobipocket-ebook',
  AZW3: 'application/vnd.amazon.mobi8-ebook', FB2: 'application/x-fictionbook+xml',
  TXT: 'text/plain', DJVU: 'image/vnd.djvu',
};

function xml(value) {
  return String(value).toWellFormed().replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/gu, '')
    .replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&apos;');
}
function link(rel, href, type, extra = '') {
  return '<link rel="' + rel + '" href="' + xml(href) + '" type="' + type + '"' + extra + '/>';
}
function header(id, title, time) {
  return '<id>' + xml(id) + '</id><title>' + xml(title) + '</title><updated>' + time + '</updated>';
}
function group(url, title, time, type = acquisition, subtitle = '') {
  return '<entry>' + header(url, title, time) + link('subsection', url, type) +
    (subtitle ? '<content type="text">' + xml(subtitle) + '</content>' : '') + '</entry>';
}
export function fileRoute(book, id) {
  return '/opds/file/' + id + '/' + encodeURIComponent(book.filename.toWellFormed());
}
function publication(origin, row, file, now) {
  const { id, title, author, format, publisher, year, language, isbn, converted, addedAt } = row;
  const cover = origin + '/opds/cover/' + id + '.jpg';
  const knownLanguage = language && !/^und$/i.test(language);
  const info = [converted ? '转换版' : '原书', format, publisher, year, knownLanguage && language, isbn && 'ISBN ' + isbn].filter(Boolean);
  const name = title || file.filename;
  return '<entry>' + header('urn:uuid:' + id, name + ' · ' + (converted ? '转换版 ' : '') + format, addedAt || now)
    + '<author><name>' + xml(author || '未知作者') + '</name></author>'
    + '<summary type="text">' + xml(info.join(' · ')) + '</summary>'
    + (knownLanguage ? '<dc:language>' + xml(language) + '</dc:language>' : '')
    + (publisher ? '<dc:publisher>' + xml(publisher) + '</dc:publisher>' : '')
    + (isbn ? '<dc:identifier>urn:isbn:' + xml(isbn) + '</dc:identifier>' : '')
    + (row.cover ? link(opds + 'image/thumbnail', cover, 'image/jpeg') + link(opds + 'image', cover, 'image/jpeg') : '')
    + link(opds + 'acquisition', origin + fileRoute(file, id), mimeTypes[format],
      ' title="' + format + '" length="' + file.bytes + '"') + '</entry>';
}

function indexRows(rows) {
  const authors = new Map();
  const entries = rows.map(row => {
    const author = row.author || '未知作者';
    authors.set(author, (authors.get(author) || 0) + 1);
    return { row, author, text: fold([row.title, row.author, row.publisher, row.isbn].join(' ')) };
  });
  return {
    recent: [...entries].sort((a, b) => (b.row.addedAt || '').localeCompare(a.row.addedAt || '')),
    titles: entries.sort((a, b) => compare(a.row.title || '', b.row.title || '')),
    authors: [...authors].sort((a, b) => compare(a[0], b[0])),
  };
}

export function opdsCatalog(library) {
  let source, index;
  return async function catalog(url, signal) {
    const { origin, pathname, searchParams } = url;
    const root = origin + '/opds';
    const search = root + '/search.xml';
    if (pathname === '/opds/search.xml') {
      return { type: searchType, text: declaration + '<OpenSearchDescription xmlns="http://a9.com/-/spec/opensearch/1.1/">' +
        '<ShortName>ZlibraryNo</ShortName><Description>按书名、作者、出版社或 ISBN 搜索书库</Description>' +
        '<Url type="' + acquisition + '" template="' + root + '/books?q={searchTerms}"/>' +
        '<InputEncoding>UTF-8</InputEncoding></OpenSearchDescription>' };
    }
    const home = pathname === '/opds' || pathname === '/opds/';
    const authors = pathname === '/opds/authors';
    if (!home && !authors && pathname !== '/opds/books') return null;
    const now = new Date().toISOString();
    const type = home || authors ? navigation : acquisition;
    const page = Number(searchParams.get('page') || 1);
    if (!Number.isSafeInteger(page) || page < 1) return null;
    let title = 'ZlibraryNo', items, paging = '';
    if (home) {
      items = [
        group(root + '/books', '最近添加', now, acquisition, '按入库时间查看全部书籍'),
        group(root + '/books?sort=title', '全部书籍', now, acquisition, '按书名排序'),
        group(root + '/authors', '按作者浏览', now, navigation),
        group(root + '/books?version=converted', '转换版本', now, acquisition, '已加入书库的转换结果'),
      ];
    } else {
      const rows = await library.opdsCatalog();
      if (source !== rows) { source = rows; index = indexRows(rows); }
      const q = fold(searchParams.get('q') || '');
      const author = searchParams.get('author');
      const converted = searchParams.get('version') === 'converted';
      const byTitle = searchParams.get('sort') === 'title' || author;
      const matches = authors ? index.authors : (byTitle ? index.titles : index.recent).filter(item =>
        (!q || item.text.includes(q)) && (!author || item.author === author) && (!converted || item.row.converted));
      const start = (page - 1) * pageSize;
      if (page > 1 && start >= matches.length) return null;
      const chunk = matches.slice(start, start + pageSize);
      const pageLink = (rel, n) => {
        const next = new URL(url);
        next.searchParams.set('page', n);
        return link(rel, next.href, type);
      };
      if (page > 1) paging += pageLink('previous', page - 1);
      if (start + pageSize < matches.length) paging += pageLink('next', page + 1);
      if (authors) {
        title = '按作者浏览';
        items = chunk.map(([name, count]) => group(root + '/books?author=' + encodeURIComponent(name),
          name, now, acquisition, count + ' 本'));
      } else {
        title = q ? '搜索 · ' + q : author || (converted ? '转换版本' : byTitle ? '全部书籍' : '最近添加');
        items = await Promise.all(chunk.map(async ({ row }) => {
          signal.throwIfAborted();
          const file = await library.resolve(row.id);
          return file && file.format === row.format ? publication(origin, row, file, now) : '';
        }));
      }
    }
    return { type, text: declaration + '<feed xmlns="http://www.w3.org/2005/Atom" xmlns:dc="http://purl.org/dc/terms/">' +
      header(home ? root : url.href, title, now) + '<author><name>ZlibraryNo</name></author>' +
      link('self', url.href, type) + link('start', root, navigation) + link('search', search, searchType) +
      paging + items.join('') + '</feed>' };
  };
}
