import { bindBookMenus, icon, moreButton } from './ui-controls.js';
import { conversionOutputFormat, openConversion, supportsBookExport } from './conversion.js';
import { sendToCalibreNo, supportsCalibreNoHandoff } from './calibreno-handoff.js';
import { uploadToWebdav } from './webdav.js';
import { removeBook, cancelSelectionRequest, clearSelection, installLibraryTools, libraryFilters, renderChoices, updateLanguages } from './library-tools.js';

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
const libraryDates = new Intl.DateTimeFormat('zh-CN', {
  year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});
const escapeHtml = value => String(value ?? '').replace(/[&<>"']/g, mark => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
})[mark]);
let request, updateTimer, refreshPending = false, page = 1, pageCount = 1, requestedPage = 1;
let criteria = { query: '', format: '' };
let items = [], layout = 'cover', savedLayout, layoutRevision = 0, layoutWrites = Promise.resolve();
let detailBook, detailTrigger;
const wideDetails = matchMedia('(min-width: 1160px)');
function adaptDetails() {
  if (!bookDialog.open || bookDialog.matches(':modal') === !wideDetails.matches) return;
  if (document.querySelector('dialog:modal:not(#library-book-dialog)')) return;
  bookDialog.close();
  if (wideDetails.matches) bookDialog.show();
  else bookDialog.showModal();
}
wideDetails.addEventListener('change', adaptDetails);
document.addEventListener('close', adaptDetails, true);
bookDialog.addEventListener('keydown', event => {
  if (event.key === 'Escape' && !bookDialog.matches(':modal')) bookDialog.close();
});

function notice(message, error = false, target = status) {
  delete target.dataset.webdav;
  target.textContent = message || '';
  target.hidden = !message;
  target.classList.toggle('danger', error);
}

function formatLabel(item) {
  const label = item.format === 'DEMO' ? '演示' : (item.format || '未知');
  if (item.source === 'webdav') return label + ' · WebDAV';
  return item.derivedFrom || item.converted ? label + ' · 转换版' : label;
}

function metadata(item) {
  return [item.author, item.year, item.languageLabel || languages[item.language] || item.language].filter(Boolean).map(escapeHtml).join(' · ');
}

function libraryInfo(item) {
  const origin = { local: item.mode === 'link' ? '本地关联' : '本地导入', download: '网站下载', webdav: 'WebDAV', conversion: '转换生成' };
  const size = item.bytes && (item.bytes < 1024 ? item.bytes + ' B' : item.bytes < 1048576
    ? Math.ceil(item.bytes / 1024) + ' KB' : (item.bytes / 1048576).toFixed(1) + ' MB');
  const state = { synced: '上次核对一致', changed: '本地有变化', pending: '同步队列中', failed: '同步失败' };
  return [origin[item.source], size, state[item.syncStatus]].filter(Boolean).join(' · ');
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

function bookActions(item) {
  const bridge = window.desktopLibrary;
  const actions = [{ action: 'details', label: '查看详情', icon: 'bookopen' }];
  if (item.availability === 'available') {
    actions.push(bridge?.openLibraryFile
      ? { action: 'open', label: '打开文件', icon: 'bookopen', compact: true }
      : { action: 'save', label: '保存副本', icon: 'download', compact: true });
    actions.push({ action: 'transfer', label: '发送到…', icon: 'send', compact: true });
    if (item.format !== 'DEMO') actions.push({ action: 'webdav', label: '上传到 WebDAV', icon: 'upload' });
    if (supportsCalibreNoHandoff(item.format)) actions.push({ action: 'calibreno', label: '送到 CalibreNo', icon: 'send' });
    if (conversionOutputFormat(item.format)) actions.push({ action: 'convert', label: '转换…', icon: 'replace' });
    if (supportsBookExport(item.format)) actions.push({ action: 'export', label: '导出…', icon: 'upload' });
    if (bridge?.revealLibraryFile) actions.push({ action: 'reveal', label: '打开所在目录', icon: 'folder' });
  } else if (item.canRelink && bridge?.relinkLibraryFile) {
    actions.push({ action: 'relink', label: '重新关联', icon: 'folder', compact: true });
  }
  actions.push({ action: 'remove', label: '移出书库', icon: 'trash' });
  return actions;
}

function fileActions(item, compact = false) {
  const actions = bookActions(item).filter(entry => compact ? entry.compact : entry.action !== 'details');
  const buttons = actions.map(({ action, label, icon: symbol }) => {
    if (action === 'save') return `<a class="button small" href="/api/library/files/${encodeURIComponent(item.id)}">${label}</a>`;
    const attribute = action === 'transfer' ? `data-transfer-library="${escapeHtml(item.id)}"` : `data-library-action="${action}"`;
    return `<button type="button" class="button small" ${attribute}>${compact ? '' : icon(symbol)}${label}</button>`;
  });
  return buttons.length ? '<div class="library-actions">' + buttons.join('') + '</div>' : '';
}

function bookMenu(item) {
  return moreButton('《' + escapeHtml(item.title) + '》的更多操作');
}

function availability(item) {
  const unavailable = labels[item.availability];
  return unavailable ? `<p class="library-unavailable">${unavailable}</p>` : '';
}

function bookHeading(item) {
  const title = escapeHtml(item.title);
  return `<h3 title="${title}">${title}</h3>`;
}

function bookTime(value, estimated = false) {
  const time = typeof value === 'string' ? Date.parse(value) : NaN;
  if (!Number.isFinite(time)) return '未记录';
  return `<time datetime="${new Date(time).toISOString()}">${libraryDates.format(time)}</time>${estimated ? '（约）' : ''}`;
}

function row(item) {
  const details = metadata(item);
  const filename = escapeHtml(item.filename);
  return `<article class="library-row" data-library-id="${escapeHtml(item.id)}">
    ${coverButton(item)}<div class="library-book">${bookHeading(item)}
    ${details ? `<p title="${details}">${details}</p>` : ''}<p title="${filename}">${filename}</p>
    <p>${escapeHtml(libraryInfo(item))}</p>
    <dl class="library-book-dates">
      <div><dt>添加时间</dt><dd>${bookTime(item.addedAt, item.addedAtEstimated)}</dd></div>
      <div><dt>下载时间</dt><dd>${bookTime(item.downloadedAt)}</dd></div>
    </dl>${availability(item)}</div>
    <span class="format-tag" data-format="${escapeHtml(item.format)}">${escapeHtml(formatLabel(item))}</span>${fileActions(item, true)}${bookMenu(item)}</article>`;
}

function gridCard(item) {
  const author = escapeHtml(item.author);
  return `<article class="library-grid-card" data-library-id="${escapeHtml(item.id)}">
    ${coverButton(item)}<div class="library-book">${bookHeading(item)}
    ${author ? `<p title="${author}">${author}</p>` : ''}${availability(item)}</div>
    <span class="format-tag" data-format="${escapeHtml(item.format)}">${escapeHtml(formatLabel(item))}</span>${fileActions(item, true)}${bookMenu(item)}</article>`;
}

function coverTile(item) {
  return `<div class="library-cover-tile" data-library-id="${escapeHtml(item.id)}">${coverButton(item)}${bookMenu(item)}</div>`;
}

const layouts = { cover: coverTile, grid: gridCard, list: row };

function renderBooks() {
  const emptyMessage = ['query', 'format', 'source', 'version', 'language', 'availability', 'syncStatus'].some(key => criteria[key])
    ? '没有符合条件的书籍' : '下载或导入的书籍会显示在这里';
  results.dataset.display = layout;
  results.innerHTML = items.length ? items.map(layouts[layout]).join('') : `<p class="empty-inline">${emptyMessage}</p>`;
  renderChoices(items);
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
    <p>${escapeHtml([item.publisher, item.isbn && 'ISBN ' + item.isbn].filter(Boolean).join(' · '))}</p>
    <p>${escapeHtml(libraryInfo(item))}</p>
    <p>添加时间 ${bookTime(item.addedAt, item.addedAtEstimated)}</p>
    ${item.downloadedAt ? '<p>下载时间 ' + bookTime(item.downloadedAt) + '</p>' : ''}
    ${item.openedAt ? '<p>最近打开 ' + bookTime(item.openedAt) + '</p>' : ''}
    <span class="format-tag" data-format="${escapeHtml(item.format)}">${escapeHtml(formatLabel(item))}</span>${availability(item)}</div></div>${fileActions(item)}`;
  if (item.editions?.length) {
    const editions = document.createElement('div');
    editions.className = 'library-editions';
    editions.textContent = item.moreEditions ? '关联或相近版本' : '关联或相近版本 · ' + item.editions.length + ' 本';
    const links = item.moreEditions ? [...item.editions, { id: item.id, filename: '查看全部版本…' }] : item.editions;
    for (const edition of links) {
      const button = document.createElement('button');
      button.className = 'text-button';
      button.type = 'button';
      button.textContent = [edition.filename, edition.publisher, edition.year].filter(Boolean).join(' · ');
      button.onclick = async () => {
        try {
          const response = await fetch('/api/library?' + new URLSearchParams({ bookId: edition.id }));
          const result = await response.json();
          if (!response.ok || result.items?.[0]?.id !== edition.id) throw new Error('找不到对应版本。');
          if (detailBook === item && bookDialog.open) renderDetails(result.items[0]);
        } catch (error) { notice(error.message, true, bookNotice); }
      };
      editions.append(button);
    }
    bookDetails.append(editions);
  }
}

async function loadLibrary(target = requestedPage, feedback = '') {
  clearTimeout(updateTimer);
  updateTimer = undefined;
  refreshPending = false;
  request?.abort();
  const current = new AbortController();
  request = current;
  requestedPage = target;
  results.setAttribute('aria-busy', 'true');
  refresh.disabled = previous.disabled = next.disabled = true;
  try {
    const search = new URLSearchParams({ ...criteria, page: target });
    const timeout = criteria.availability || criteria.syncStatus || criteria.sort === 'bytes' ? 120_000 : 12_000;
    const response = await fetch('/api/library?' + search, { signal: AbortSignal.any([current.signal, AbortSignal.timeout(timeout)]) });
    const data = await response.json();
    if (request !== current || current.signal.aborted) return;
    if (!response.ok || !Array.isArray(data.items)) throw new Error(data.error || '暂时无法读取本地书库');
    page = requestedPage = data.page;
    pageCount = data.pages;
    title.textContent = '· ' + data.total + ' 本';
    items = data.items;
    updateLanguages(data.languages);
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
      if (refreshPending && !libraryView.hidden) void loadLibrary();
    }
  }
}

function submitSearch() {
  const next = { query: queryField.value.trim(), format: formatField.value, ...libraryFilters() };
  if (Object.keys(next).some(key => !['sort', 'direction'].includes(key) && next[key] !== (criteria[key] || ''))) clearSelection();
  criteria = next;
  void loadLibrary(1);
}

installLibraryTools({
  books: () => items, criteria: () => criteria, search: submitSearch, reload: loadLibrary,
  render: renderBooks, closeDetails: () => bookDialog.close(),
  reset() { queryField.value = formatField.value = ''; submitSearch(); },
});

searchForm.addEventListener('submit', event => { event.preventDefault(); submitSearch(); });
formatField.addEventListener('change', submitSearch);
refresh.addEventListener('click', () => void loadLibrary());
previous.addEventListener('click', () => void loadLibrary(page - 1));
next.addEventListener('click', () => void loadLibrary(page + 1));
for (const button of layoutButtons) button.addEventListener('click', () => saveLayout(button.dataset.libraryLayout));
bookDialog.addEventListener('close', () => {
  if (bookDialog.open) return;
  detailBook = undefined;
  if (!libraryView.hidden && !document.querySelector('dialog:modal')) detailTrigger?.focus({ preventScroll: true });
});
void readLayout();

async function handleBookAction(event) {
  const button = event.target.closest('[data-library-action]');
  if (!button) return;
  const card = button.closest('[data-library-id]');
  const id = card.dataset.libraryId;
  const action = button.dataset.libraryAction;
  const insideDialog = bookDialog.contains(button);
  const book = insideDialog ? detailBook : items.find(item => item.id === id);
  if (book) await runBookAction(action, book, button, insideDialog);
}

async function runBookAction(action, book, button, insideDialog = false) {
  const id = book.id;
  if (action === 'remove') {
    if (bookDialog.open) bookDialog.close();
    return removeBook(book);
  }
  if (action === 'webdav') {
    const target = insideDialog ? bookNotice : status;
    button.disabled = true;
    notice('正在提交 WebDAV 上传任务…', false, target);
    target.dataset.webdav = id;
    try {
      await uploadToWebdav(id);
      if (target.dataset.webdav === id) target.textContent = '已加入 WebDAV 上传队列，可在「设置 → 同步」查看进度。';
    } catch (error) {
      if (target.dataset.webdav === id) notice(error.message, true, target);
    }
    finally { button.disabled = false; }
    return;
  }
  if (action === 'calibreno') {
    if (insideDialog && bookDialog.matches(':modal')) bookDialog.close();
    await sendToCalibreNo({ libraryId: id }, book.title);
    return;
  }
  if (action === 'details' || action === 'convert' || action === 'export') {
    if (action !== 'details') {
      if (book?.availability === 'available') {
        if (insideDialog && layout === 'list') bookDialog.close();
        openConversion(book, action);
      }
      return;
    }
    notice('', false, bookNotice);
    detailTrigger = button;
    renderDetails(book);
    if (!bookDialog.open) {
      if (wideDetails.matches) bookDialog.show();
      else bookDialog.showModal();
    }
    bookDialog.querySelector('form button').focus({ preventScroll: true });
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

bindBookMenus(results, '[data-library-id]', card => {
  if (results.hasAttribute('data-selecting')) return [];
  const book = items.find(item => item.id === card.dataset.libraryId);
  if (!book) return [];
  const trigger = card.querySelector('.book-menu-trigger');
  return bookActions(book).map(entry => ({ ...entry, run: async () => {
    if (entry.action === 'transfer') {
      const { openTransfer } = await import('./transfer.js');
      return openTransfer({ libraryId: book.id });
    }
    if (entry.action === 'save') {
      const link = document.createElement('a');
      link.href = '/api/library/files/' + encodeURIComponent(book.id);
      link.click();
      return;
    }
    return runBookAction(entry.action, book, trigger);
  } }));
});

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
    cancelSelectionRequest();
    clearTimeout(updateTimer);
    updateTimer = undefined;
    request?.abort();
  }
}).observe(libraryView, { attributes: true, attributeFilter: ['hidden'] });

window.addEventListener('library:update', () => {
  if (libraryView.hidden) return;
  // Background updates must not repeatedly abort a slow shelf query.
  if (request) { refreshPending = true; return; }
  if (updateTimer) return;
  updateTimer = setTimeout(() => {
    updateTimer = undefined;
    if (!libraryView.hidden) void loadLibrary();
  }, 150);
});

window.addEventListener('calibreno:availability', () => {
  if (bookDialog.open && detailBook) renderDetails(detailBook);
});

window.addEventListener('webdav:update', ({ detail: job }) => {
  if (criteria.syncStatus || layout === 'list' || bookDialog.open) window.dispatchEvent(new Event('library:update'));
  if (job.direction !== 'upload') return;
  for (const target of [status, bookNotice]) {
    if (target.dataset.webdav !== job.libraryId) continue;
    if (job.status === 'failed') notice(job.message, true, target);
    else if (job.status === 'paused' || job.status === 'cancelled') notice(job.status === 'paused' ? '已暂停上传。' : '已取消上传。', false, target);
    else if (target === bookNotice) notice((job.status === 'skipped' ? 'WebDAV 已有相同文件。' : '已上传到 WebDAV。') + (job.message || ''), false, target);
    else notice('');
  }
});
