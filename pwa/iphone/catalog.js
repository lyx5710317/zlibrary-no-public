// Browser-only code, bundled with the same parsers used by the Android client.
import { extractBooksDom } from '../../src/book-extract.js';
import { downloadCandidates } from '../../src/download-link.js';
import { accessScreen } from '../../src/site-access.js';
import { downloadLimitFromText } from '../../src/download-limit.js';
import { buildSearchUrl } from '../../src/utils.js';
import { sameSearchPath } from '../../src/search-page.js';

export function makeCatalog({ site, expiresAt, request = fetch }) {
  const max = 64 * 1024 * 1024;
  const types = { EPUB: 'application/epub+zip', PDF: 'application/pdf', TXT: 'text/plain' };
  const stop = text => { throw new Error(text); };
  const login = '请点「网站」完成登录或验证，再打开 ZlibraryNo。';
  const denied = '网站拒绝访问，已停止。请在网站上检查访问权限。';
  const quota = '今天的下载额度已用完，请等额度恢复后再试。';
  const limit = '请求过于频繁，已停止。请稍后手动重试。';
  const tooBig = '文件超过本版 64 MB 的内存限制，请选择较小的版本。';
  function check(value) {
    if (!(Date.parse(expiresAt) > Date.now())) stop('站点名单已过期，请更新此版本。');
    const url = new URL(value, site);
    if (url.origin !== site || url.username || url.password) stop('地址指向其他站点，已停止。');
    if (/^\/(?:login|signin|sign-in|auth)(?:\/|$)/i.test(url.pathname)) stop(login);
    return url;
  }
  async function get(address, signal) {
    const url = check(address);
    const result = await request(url.href, {
      mode: 'same-origin', credentials: 'same-origin', referrerPolicy: 'same-origin',
      cache: 'no-store', signal,
    });
    const final = check(result.url || url.href);
    if (result.status === 401 || result.status === 517) stop(login);
    if (result.status === 403) stop(denied);
    if (result.status === 429) stop(limit);
    if (result.status === 513) stop(quota);
    if (result.status !== 200 || !result.body) stop('网站没有返回完整内容（HTTP ' + result.status + '）。');
    return { result, final };
  }
  async function read(result, ceiling, progress = () => {}) {
    const size = Number(result.headers.get('content-length')) || 0;
    const fail = () => stop(ceiling === max ? tooBig : '网站返回的页面过大，已停止。');
    if (size > ceiling) fail();
    const reader = result.body.getReader();
    const chunks = [];
    let count = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        count += value.byteLength;
        if (count > ceiling) fail();
        chunks.push(value);
        progress(count, size);
      }
    } finally { await reader.cancel().catch(() => {}); }
    if (!count) stop('网站返回了空文件。');
    if (size && !result.headers.has('content-encoding') && size !== count) stop('传输中断，文件不完整。');
    return new Blob(chunks);
  }
  const hidden = '[hidden],[inert],[aria-hidden="true"],.hidden,.d-none,[style*="display:none" i],[style*="display: none" i],[style*="visibility:hidden" i],[style*="visibility: hidden" i]';
  function parse(text, detail) {
    // Keep the response detached. Do not load its assets or run its scripts.
    const doc = document.implementation.createHTMLDocument('');
    doc.documentElement.innerHTML = text;
    doc.querySelectorAll('script,style,noscript,template,iframe,object,embed').forEach(el => el.remove());
    const screen = accessScreen(doc.title, doc.body.textContent);
    if (screen === 'denied') stop(denied);
    if (screen || [...doc.querySelectorAll('input[type=password]')].some(el =>
      !el.closest(hidden + ',.modal,dialog:not([open])'))) stop(login);
    if (detail) {
      doc.querySelectorAll('.book-description,#bookDescription,#book-description,.description,[slot=description],z-bookcard').forEach(el => el.remove());
      if (downloadLimitFromText(doc.body.textContent)) stop(quota);
    }
    return doc;
  }
  async function page(address, signal, detail = false) {
    const { result, final } = await get(address, signal);
    if (!/^(?:text\/html|application\/xhtml\+xml)\b/i.test(result.headers.get('content-type') || '')) {
      stop('网站没有返回可识别的书籍页面。');
    }
    const html = await (await read(result, 6 * 1024 * 1024)).text();
    return { doc: parse(html, detail), final };
  }
  async function search({ query, format, language, number }, signal) {
    if (!query || query.length > 100 || /[\/\\\u0000-\u001f]|^\.{1,2}$/.test(query)) stop('请输入书名、作者或 ISBN。');
    const wanted = new URL(buildSearchUrl(site, query, { format, language }, number));
    const { doc, final } = await page(wanted, signal);
    if (!sameSearchPath(final, wanted) || Number(final.searchParams.get('page') || 1) !== number) {
      stop('网站返回了其他页面，请检查登录或验证状态。');
    }
    const result = listing(doc, final, number);
    if (!result) stop('暂时无法识别搜索结果，请检查站点登录状态或页面版本。');
    return result;
  }
  function listing(doc, final, number) {
    const found = extractBooksDom({ source: doc, base: final });
    if (!found.books.length && !found.noResults) return null;
    const more = found.pageLinks.some(({ url }) => {
      const link = new URL(url);
      return sameSearchPath(link, final) && Number(link.searchParams.get('page')) === number + 1;
    });
    return { books: found.books, incomplete: Boolean(found.busy || found.missing), more };
  }
  // A Safari tab can already contain rendered results. Read them without a second request.
  function currentSearch() {
    if (!document.getElementById('searchResultBox') || !(Date.parse(expiresAt) > Date.now())) return null;
    const url = new URL(location.href);
    const part = url.pathname.match(/^\/s\/([^/]+)\/?$/)?.[1];
    if (url.origin !== site || !part || url.username || url.password) return null;
    let query;
    try { query = decodeURIComponent(part); } catch { return null; }
    if (!query.trim() || query.length > 100 || /[\/\\\u0000-\u001f]|^\.{1,2}$/.test(query)) return null;
    const number = Number(url.searchParams.get('page') || 1);
    if (!Number.isSafeInteger(number) || number < 1) return null;
    const filter = key => url.searchParams.get(key + '[]') || url.searchParams.get(key + '[0]') || '';
    const result = listing(document, url, number);
    return result && { ...result, query, number, format: filter('extensions').toUpperCase(), language: filter('languages') };
  }
  async function download(book, signal, progress) {
    if (!Object.hasOwn(types, book.format)) stop('此版本仅支持 EPUB、PDF、TXT。');
    const address = check(book.url);
    const bookId = /^\/book\/([\w-]+)(?:\/|$)/;
    const id = address.pathname.match(bookId)?.[1];
    if (!id) stop('所选书籍地址无效。');
    const { doc, final } = await page(address, signal, true);
    if (final.pathname.match(bookId)?.[1] !== id) stop('网站返回的版本与所选书籍不一致。');
    const controls = [...doc.querySelectorAll('a[href]')].filter(a => !a.closest(hidden))
      .map(a => ({ href: a.getAttribute('href'), label: a.textContent, className: a.className,
        disabled: !!a.closest('.disabled,[aria-disabled=true],[disabled]') }));
    const target = downloadCandidates(controls, final.href)[0];
    if (!target) stop('这个版本没有可用的下载按钮，请检查账号权限或换一个版本。');
    const href = check(new URL(target.href, final));
    const token = href.pathname.split('/')[2];
    if (/^\d+$/.test(token) && /^\d+$/.test(id) && token !== id) stop('文件与所选版本不一致。');
    const { result } = await get(href, signal);
    const mime = (result.headers.get('content-type') || '').split(';')[0].toLowerCase();
    if (/html|json|xml/.test(mime)) {
      parse(await (await read(result, 2 * 1024 * 1024)).text(), true);
      stop('网站返回了说明页，未收到电子书。请检查下载权限。');
    }
    const blob = await read(result, max, progress);
    const start = new TextDecoder().decode(await blob.slice(0, 1024).arrayBuffer());
    const valid = book.format === 'EPUB' ? start.startsWith('PK\x03\x04') && start.includes('application/epub+zip')
      : book.format === 'PDF' ? start.includes('%PDF-')
      : !/^\s*(?:<|%PDF-|PK\x03\x04|\{|\[")/.test(start) && !start.includes('\0');
    if (!valid) stop('文件内容与所选格式不符，已停止。请核对网站提示。');
    const name = book.title.replace(/[\u0000-\u001f\\/:*?"<>|\u202a-\u202e\u2066-\u2069]/g, ' ').trim().slice(0, 76) || '电子书';
    return new File([blob], name + '.' + book.format.toLowerCase(), { type: types[book.format] });
  }
  return { search, download, currentSearch };
}
