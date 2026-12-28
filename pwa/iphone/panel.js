import { createDelivery } from '../delivery.js';
import { makeCatalog } from './catalog.js';
import { accessScreen } from '../../src/site-access.js';

export function startPanel({ site, expiresAt, markup, css, demo, request, sample }) {
  if (self !== top || document.getElementById('zlibraryno-iphone')) return;
  if (!demo && (location.origin !== site || !/^\/(?:$|s\/|book\/)/.test(location.pathname))) return;
  const catalog = makeCatalog({ site, expiresAt, request });
  const host = document.createElement('div');
  host.id = 'zlibraryno-iphone';
  const root = host.attachShadow({ mode: 'closed' });
  root.innerHTML = markup;
  const style = document.createElement('style');
  style.textContent = css;
  root.prepend(style);
  document.body.append(host);
  const el = id => root.getElementById(id);
  const panel = el('panel');
  const progress = root.querySelector('progress');
  const delivery = createDelivery(el('delivery'));
  const size = bytes => bytes < 1048576 ? (bytes / 1024).toFixed(1) + ' KB' : (bytes / 1048576).toFixed(1) + ' MB';
  const describe = book => [book.author, book.year, book.language, book.size].filter(Boolean).join(' · ');
  let pending, listing, selected, fileUrl, fileId, loginTimer, resultsTimer;
  let editing = false;

  function status(text = '', error = false) {
    el('status').textContent = text;
    el('status').toggleAttribute('data-error', error);
  }
  function view(files) {
    el('find').setAttribute('aria-pressed', String(!files));
    el('files').setAttribute('aria-pressed', String(files));
    el('search').hidden = files;
    el('transfers').hidden = !files;
    panel.scrollTop = 0;
    status();
  }
  function busy(active) {
    for (const item of root.querySelectorAll('form button, form input, form select, li button, nav button, .tabs button, #confirm, #back')) {
      item.disabled = active;
    }
    progress.hidden = el('cancel').hidden = !active;
    progress.removeAttribute('value');
  }
  async function run(task, wait) {
    if (pending) return;
    const controller = new AbortController();
    pending = controller;
    busy(true);
    let expired = false;
    const timer = setTimeout(() => { expired = true; controller.abort(); }, wait);
    try {
      await task(controller.signal);
    } catch (error) {
      if (controller.signal.aborted) status(expired ? '请求超时，已停止。请检查网络。' : '已取消，不会自动重试。', true);
      else status(error instanceof TypeError ? '没有收到站内响应。请检查网络，文件跨站跳转时本版无法接收。' : error.message, true);
    } finally {
      controller.abort();
      clearTimeout(timer);
      pending = undefined;
      busy(false);
    }
  }
  function leave() {
    pending?.abort();
    clearInterval(resultsTimer);
    if (panel.open) panel.close();
    el('launch').textContent = '返回 ZlibraryNo';
    el('launch').hidden = false;
    if (!demo && !loggedIn()) waitForLogin();
  }
  function open() {
    clearInterval(loginTimer);
    el('launch').hidden = true;
    if (!panel.open) panel.show();
    if (!demo && !editing && !listing && !fileUrl && /^\/s\//.test(location.pathname)) {
      loadCurrentSearch();
    }
  }
  function loadCurrentSearch() {
    clearInterval(resultsTimer);
    const deadline = Date.now() + 12000;
    function readTab() {
      if (editing || listing || pending || fileUrl || !panel.open || Date.now() > deadline) return true;
      const page = catalog.currentSearch();
      if (!page) return false;
      el('query').value = page.query;
      for (const key of ['format', 'language']) {
        const options = el(key).options;
        if (page[key] && ![...options].some(option => option.value === page[key])) {
          el(key).add(new Option(page[key], page[key]));
        }
        el(key).value = page[key];
      }
      listing = page;
      renderResults();
      return true;
    }
    if (!readTab()) resultsTimer = setInterval(() => {
      if (readTab()) clearInterval(resultsTimer);
    }, 500);
  }
  el('website').onclick = leave;
  panel.oncancel = event => { event.preventDefault(); leave(); };
  el('launch').onclick = open;
  el('find').onclick = () => { review(); view(false); };
  el('files').onclick = () => view(true);
  el('cancel').onclick = () => pending?.abort();
  el('back').onclick = () => review();
  function review(book) {
    selected = book;
    el('review').hidden = !book;
    el('results').hidden = el('query-form').hidden = Boolean(book);
    el('hint').hidden = Boolean(book);
    el('pager').hidden = Boolean(book) || !listing || (!listing.more && listing.number === 1);
    status();
    if (!book) return;
    el('book-title').textContent = book.title;
    el('edition').textContent = [book.format, describe(book)].filter(Boolean).join(' · ');
    el('consent').textContent = demo ? '试用自制样书，无需账号，不消耗下载额度。' :
      '仅下载有权获取的版本。确认后可能消耗网站额度。' +
      (fileUrl ? '下载成功后会替换上一份临时文件，请先保存。' : '');
    panel.scrollTop = 0;
  }
  function renderResults() {
    const items = el('results');
    items.replaceChildren();
    if (!listing) return;
    const { books, number, more, incomplete } = listing;
    el('hint').textContent = (books.length ? '本页 ' + books.length + ' 个版本' : '没有找到匹配的书，请换关键词或格式。') +
      (incomplete ? ' · 部分结果未加载' : '') + (demo ? ' · 本地演示' : listing.query ? ' · 来自当前页面' : '');
    el('number').textContent = '第 ' + number + ' 页';
    el('prev').hidden = number <= 1;
    el('next').hidden = !more;
    for (const book of books) {
      const row = document.createElement('li');
      row.innerHTML = '<div><span class="badge"></span><h3 dir="auto"></h3><p></p></div><button></button>';
      row.querySelector('span').textContent = book.format || '未知格式';
      row.querySelector('h3').textContent = book.title;
      row.querySelector('p').textContent = describe(book);
      const button = row.querySelector('button');
      const available = ['EPUB', 'PDF', 'TXT'].includes(book.format);
      button.hidden = !available;
      button.textContent = fileId === book.id ? '传书' : '下载';
      button.onclick = () => fileId === book.id ? view(true) : review(book);
      items.append(row);
    }
    review();
    panel.scrollTop = 0;
  }
  function search(number = 1) {
    editing = true;
    const params = { query: el('query').value.trim(), format: el('format').value, language: el('language').value, number };
    el('query').blur();
    listing = null;
    renderResults();
    review();
    el('hint').textContent = '正在搜索…';
    panel.scrollTop = 0;
    return run(async signal => {
      try {
        const result = await catalog.search(params, signal);
        signal.throwIfAborted();
        listing = { ...result, number };
        renderResults();
      } finally { if (!listing) el('hint').textContent = ''; }
    }, 30000);
  }
  el('query-form').onsubmit = e => { e.preventDefault(); if (!pending) void search(); };
  for (const id of ['query', 'format', 'language']) {
    el(id).oninput = () => {
      editing = true;
      if (!listing) return;
      listing = null;
      renderResults();
      review();
      el('hint').textContent = '点「搜索」查看新结果。';
    };
  }
  el('next').onclick = () => search(listing.number + 1);
  el('prev').onclick = () => search(listing.number - 1);
  function clearFile() {
    if (fileUrl) URL.revokeObjectURL(fileUrl);
    fileUrl = fileId = undefined;
    el('save').removeAttribute('href');
    el('save').removeAttribute('download');
    el('filename').textContent = el('size').textContent = el('count').textContent = '';
    el('empty').hidden = false;
    el('finished').hidden = true;
    delivery.clear();
  }
  el('clear').onclick = () => { clearFile(); renderResults(); };
  async function showFile(file, id) {
    const url = URL.createObjectURL(file);
    clearFile();
    fileUrl = url;
    fileId = id;
    el('filename').textContent = file.name;
    el('size').textContent = size(file.size) + ' · ' + file.name.split('.').pop().toUpperCase() +
      (id === 'sample' || demo ? ' · 内置样书' : '');
    el('save').href = url;
    el('save').download = file.name;
    el('finished').hidden = false;
    el('empty').hidden = true;
    el('count').textContent = '1';
    renderResults();
    view(true);
    await delivery.select(file);
  }
  el('sample').onclick = event => {
    if (!event.isTrusted || fileUrl || pending) return;
    const bytes = Uint8Array.from(atob(sample), c => c.charCodeAt(0));
    void showFile(new File([bytes], '岛上的两盏灯.epub', { type: 'application/epub+zip' }), 'sample');
  };
  el('confirm').onclick = event => {
    if (!event.isTrusted || !selected || pending) return;
    const book = selected;
    void run(async signal => {
      status('正在检查所选版本和下载权限…');
      const file = await catalog.download(book, signal, (count, total) => {
        status('正在下载 ' + size(count) + (total ? ' / ' + size(total) : ''));
        if (total) { progress.max = total; progress.value = count; }
      });
      signal.throwIfAborted();
      await showFile(file, book.id);
    }, 120000);
  };
  window.addEventListener('pagehide', event => {
    clearInterval(loginTimer);
    clearInterval(resultsTimer);
    pending?.abort();
    if (!event.persisted) clearFile();
  });

  el('launch').hidden = false;
  if (demo) {
    el('website').hidden = true;
    el('hint').textContent = '本地演示 · 只使用自制样书，点击搜索开始。';
    el('query').value = '岛上的两盏灯';
    open();
    return;
  }
  el('hint').textContent = '使用当前 Safari 会话。点「网站」去登录，或在「下载与传书」试传样书。';
  // Observe visible account navigation, never read credentials or cookie values.
  function loggedIn() {
    if (accessScreen(document.title, document.body.innerText.slice(0, 1600))) return false;
    if ([...document.querySelectorAll('input[type=password]')].some(field => field.getClientRects().length)) return false;
    return [...document.querySelectorAll('a[href], form[action]')].some(el => {
      try {
        const target = new URL(el.href || el.action, location.href);
        return target.origin === site && /\/(?:logout|signout)(?:\/|$)/i.test(target.pathname);
      } catch { return false; }
    });
  }
  function waitForLogin() {
    clearInterval(loginTimer);
    const deadline = Date.now() + 120000;
    // Login can finish inside a site modal after the user temporarily left this panel.
    loginTimer = setInterval(() => {
      if (panel.open || Date.now() > deadline) return clearInterval(loginTimer);
      if (!document.hidden && loggedIn()) open();
    }, 1200);
  }
  if (loggedIn()) open();
  else waitForLogin();
}
