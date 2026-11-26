import { conversionOutputFormat, openConversion, supportsBookExport } from './conversion.js';

const libraryView = document.querySelector('#view-library');
const searchForm = document.querySelector('#local-library-search');
const queryField = document.querySelector('#local-library-query');
const formatField = document.querySelector('#local-library-format');
const status = document.querySelector('#local-library-notice');
const results = document.querySelector('#local-library-results');
const title = document.querySelector('#local-library-count');
const pagination = document.querySelector('#local-library-pagination');
const pageLabel = document.querySelector('#local-library-page');
const previous = document.querySelector('#local-library-previous');
const next = document.querySelector('#local-library-next');
const refresh = document.querySelector('#local-library-refresh');
const layoutButtons = [...libraryView.querySelectorAll('[data-library-layout]')];
const bookDialog = document.querySelector('#library-book-dialog');
const bookDetails = document.querySelector('#library-book-details');
const bookNotice = document.querySelector('#library-book-notice');

const labels = {
  missing: '文件未找到',
  unreadable: '暂时无法读取',
  invalid: '文件格式待核对',
};
const languages = { chinese: '中文', english: '英语', japanese: '日语', french: '法语', german: '德语', spanish: '西班牙语' };
const escapeHtml = value => String(value ?? '').replace(/[&<>"']/g, mark => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
})[mark]);
let request, updateTimer, page = 1, pageCount = 1, requestedPage = 1;
let criteria = { query: '', format: '' };
let items = [], layout = 'cover', savedLayout, layoutRevision = 0, layoutWrites = Promise.resolve();
let detailBook;

function notice(message, error = false, target = status) {
  target.textContent = message || '';
  target.hidden = !message;
  target.classList.toggle('danger', error);
}

function formatLabel(item) {
  const label = item.format === 'DEMO' ? '演示' : (item.format || '未知');
  return item.derivedFrom || item.converted ? label + ' · 转换版' : label;
}

function metadata(item) {
  return [item.author, item.year, languages[item.language] || item.language].filter(Boolean).map(escapeHtml).join(' · ');
}

function coverArt(item) {
  const endpoint = '/api/library/covers/' + encodeURIComponent(item.id);
  const cover = typeof item.cover === 'string' && (item.cover === endpoint || item.cover.startsWith(endpoint + '?'))
    ? `<img class="library-cover-image" src="${escapeHtml(item.cover)}" alt="" loading="lazy" decoding="async">` : '';
  const tone = [...item.id].reduce((sum, letter) => sum + letter.charCodeAt(0), 0) % 4;
  return `<span class="library-cover-art library-cover-tone-${tone}" aria-hidden="true">
    <span class="library-cover-placeholder">${escapeHtml(item.title)}</span>${cover}</span>`;
}

function coverButton(item) {
  const title = escapeHtml(item.title);
  return `<button type="button" class="library-cover-open" data-library-action="details"
    aria-label="查看《${title}》" title="${title}">${coverArt(item)}</button>`;
}

function fileActions(item, compact = false) {
  const bridge = window.desktopLibrary;
  const id = escapeHtml(item.id);
  let actions = '';
  if (item.availability === 'available') {
    const saveLink = '<a class="button small" href="/api/library/files/' + encodeURIComponent(item.id) + '">保存副本</a>';
    actions = bridge?.openLibraryFile
      ? '<button type="button" class="button small" data-library-action="open">打开文件</button>'
      : saveLink;
    if (!compact && bridge?.revealLibraryFile) actions += '<button type="button" class="button small" data-library-action="reveal">打开所在目录</button>';
    actions += '<button type="button" class="button small" data-transfer-library="' + id + '">发送到…</button>';
    if (!compact && conversionOutputFormat(item.format)) actions += '<button type="button" class="button small" data-library-action="convert">转换…</button>';
    if (!compact && supportsBookExport(item.format)) actions += '<button type="button" class="button small" data-library-action="export">导出…</button>';
  } else if (item.canRelink && bridge?.relinkLibraryFile) {
    actions = '<button type="button" class="button small" data-library-action="relink">重新关联</button>';
  }
  return actions ? '<div class="library-actions">' + actions + '</div>' : '';
}

function availability(item) {
  const unavailable = labels[item.availability];
  return unavailable ? `<p class="library-unavailable">${unavailable}</p>` : '';
}

function bookHeading(item) {
  const title = escapeHtml(item.title);
  return `<h3 title="${title}">${title}</h3>`;
}

function row(item) {
  const details = metadata(item);
  const filename = escapeHtml(item.filename);
  return `<article class="library-row" data-library-id="${escapeHtml(item.id)}">
    ${coverArt(item)}<div class="library-book">${bookHeading(item)}
    ${details ? `<p title="${details}">${details}</p>` : ''}<p title="${filename}">${filename}</p>${availability(item)}</div>
    <span class="format-tag">${escapeHtml(formatLabel(item))}</span>${fileActions(item, true)}<button type="button" class="text-button" data-library-action="details" aria-label="查看《${escapeHtml(item.title)}》详情">更多</button></article>`;
}

function gridCard(item) {
  const author = escapeHtml(item.author);
  return `<article class="library-grid-card" data-library-id="${escapeHtml(item.id)}">
    ${coverButton(item)}<div class="library-book">${bookHeading(item)}
    ${author ? `<p title="${author}">${author}</p>` : ''}${availability(item)}</div>
    <span class="format-tag">${escapeHtml(formatLabel(item))}</span>${fileActions(item, true)}</article>`;
}

function coverTile(item) {
  return `<div class="library-cover-tile" data-library-id="${escapeHtml(item.id)}">${coverButton(item)}</div>`;
}

const layouts = { cover: coverTile, grid: gridCard, list: row };

function renderBooks() {
  const emptyMessage = criteria.query || criteria.format ? '没有符合条件的书籍' : '下载完成的书籍会显示在这里';
  results.dataset.display = layout;
  results.innerHTML = items.length ? items.map(layouts[layout]).join('') : `<p class="empty-inline">${emptyMessage}</p>`;
}

function renderLayout(nextLayout) {
  layout = nextLayout;
  for (const button of layoutButtons) button.setAttribute('aria-pressed', String(button.dataset.libraryLayout === layout));
  renderBooks();
}

async function readLayout() {
  const revision = layoutRevision;
  try {
    const response = await fetch('/api/library/layout');
    const data = await response.json();
    if (response.ok && Object.hasOwn(layouts, data.layout) && revision === layoutRevision) {
      savedLayout = data.layout;
      renderLayout(data.layout);
    }
  } catch { /* The book view can still use its default layout. */ }
}

function saveLayout(nextLayout) {
  if (layout === nextLayout && savedLayout === nextLayout) return;
  const revision = ++layoutRevision;
  renderLayout(nextLayout);
  layoutWrites = layoutWrites.then(async () => {
    const response = await fetch('/api/library/layout', {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-local-client': '1' },
      body: JSON.stringify({ layout: nextLayout }),
    });
    if (!response.ok) throw new Error('暂时无法保存书库显示方式');
    savedLayout = nextLayout;
  }).catch(() => {
    if (revision === layoutRevision) notice('暂时无法保存书库显示方式。', true);
  });
}

function renderDetails(item) {
  detailBook = item;
  const details = metadata(item);
  bookDetails.dataset.libraryId = item.id;
  bookDetails.innerHTML = `<div class="library-book-summary">${coverArt(item)}<div class="library-book">
    <h2 id="library-book-title">${escapeHtml(item.title)}</h2>
    ${details ? `<p>${details}</p>` : ''}<p>${escapeHtml(item.filename)}</p>
    <span class="format-tag">${escapeHtml(formatLabel(item))}</span>${availability(item)}</div></div>${fileActions(item)}`;
}

async function loadLibrary(target = requestedPage, feedback = '') {
  request?.abort();
  const current = new AbortController();
  request = current;
  requestedPage = target;
  results.setAttribute('aria-busy', 'true');
  refresh.disabled = previous.disabled = next.disabled = true;
  try {
    const search = new URLSearchParams({ ...criteria, page: target });
    const response = await fetch('/api/library?' + search, { signal: current.signal });
    const data = await response.json();
    if (request !== current || current.signal.aborted) return;
    if (!response.ok || !Array.isArray(data.items)) throw new Error(data.error || '暂时无法读取本地书库');
    page = requestedPage = data.page;
    pageCount = data.pages;
    title.textContent = '· ' + data.total + ' 本';
    items = data.items;
    renderBooks();
    const openBook = bookDialog.open && items.find(item => item.id === bookDetails.dataset.libraryId);
    if (openBook) renderDetails(openBook);
    pagination.hidden = pageCount <= 1;
    pageLabel.textContent = '第 ' + page + ' / ' + pageCount + ' 页';
    notice([feedback, data.warning].filter(Boolean).join(' '));
  } catch (error) {
    if (request === current && !current.signal.aborted) notice(error.message, true);
  } finally {
    if (request === current) {
      results.removeAttribute('aria-busy');
      refresh.disabled = false;
      previous.disabled = page <= 1;
      next.disabled = page >= pageCount;
      request = null;
    }
  }
}

function submitSearch() {
  criteria = { query: queryField.value.trim(), format: formatField.value };
  void loadLibrary(1);
}

searchForm.addEventListener('submit', event => { event.preventDefault(); submitSearch(); });
formatField.addEventListener('change', submitSearch);
refresh.addEventListener('click', () => void loadLibrary());
previous.addEventListener('click', () => void loadLibrary(page - 1));
next.addEventListener('click', () => void loadLibrary(page + 1));
for (const button of layoutButtons) button.addEventListener('click', () => saveLayout(button.dataset.libraryLayout));
bookDialog.addEventListener('close', () => {
  if (!bookDialog.open) detailBook = undefined;
});
void readLayout();

async function handleBookAction(event) {
  const button = event.target.closest('[data-library-action]');
  if (!button) return;
  const card = button.closest('[data-library-id]');
  const id = card.dataset.libraryId;
  const action = button.dataset.libraryAction;
  const insideDialog = bookDialog.contains(button);
  if (action === 'details' || action === 'convert' || action === 'export') {
    const book = insideDialog ? detailBook : items.find(item => item.id === id);
    if (action !== 'details') {
      if (book?.availability === 'available') {
        if (insideDialog && layout === 'list') bookDialog.close();
        openConversion(book, action);
      }
      return;
    }
    if (!book || bookDialog.open) return;
    notice('', false, bookNotice);
    renderDetails(book);
    bookDialog.showModal();
    return;
  }
  const bridge = window.desktopLibrary;
  const messageTarget = insideDialog ? bookNotice : status;
  button.disabled = true;
  try {
    if (action === 'relink') {
      if (await bridge.relinkLibraryFile(id)) {
        await loadLibrary(undefined, insideDialog ? '' : '已重新关联文件');
        if (insideDialog && bookDialog.open) {
          notice('已重新关联文件', false, bookNotice);
          bookDetails.querySelector('button')?.focus();
        } else {
          results.querySelector('[data-library-id="' + CSS.escape(id) + '"] button')?.focus();
        }
      }
      return;
    }
    const opened = action === 'open'
      ? await bridge.openLibraryFile(id) : await bridge.revealLibraryFile(id);
    if (!opened) {
      await loadLibrary();
      notice('无法打开此文件，请确认文件仍在原位置。', true, messageTarget);
    }
  } catch (error) {
    notice(error.message || '无法完成文件操作', true, messageTarget);
  } finally {
    button.disabled = false;
  }
}

for (const container of [results, bookDetails]) {
  container.addEventListener('click', handleBookAction);
  container.addEventListener('load', event => {
    if (event.target.matches('.library-cover-image')) event.target.classList.add('loaded');
  }, true);
  container.addEventListener('error', event => {
    if (event.target.matches('.library-cover-image')) event.target.remove();
  }, true);
}

new MutationObserver(() => {
  if (!libraryView.hidden) void loadLibrary();
  else {
    if (bookDialog.open) bookDialog.close();
    request?.abort();
  }
}).observe(libraryView, { attributes: true, attributeFilter: ['hidden'] });

window.addEventListener('library:update', () => {
  if (libraryView.hidden) return;
  clearTimeout(updateTimer);
  updateTimer = setTimeout(() => {
    if (!libraryView.hidden) void loadLibrary();
  }, 150);
});
