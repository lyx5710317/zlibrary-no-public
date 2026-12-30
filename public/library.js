import { serviceText, tr, locale } from './i18n.js';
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
const layoutButtons = [...document.querySelectorAll('[data-library-layout]')];
const bookDialog = document.querySelector('#library-book-dialog');
const bookDetails = document.querySelector('#library-book-details');
const bookNotice = document.querySelector('#library-book-notice');

const labels = {
  missing: tr('文件未找到'),
  unreadable: tr('暂时无法读取'),
  invalid: tr('文件格式待核对'),
};
const languages = { chinese: tr('中文'), english: tr('英语'), japanese: tr('日语'), french: tr('法语'), german: tr('德语'), spanish: tr('西班牙语') };
const libraryDates = new Intl.DateTimeFormat(locale, {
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
  if (event.key !== 'Escape') return;
  const expanded = bookDetails.querySelector('.library-more[open]');
  if (expanded) {
    event.preventDefault();
    expanded.open = false;
    expanded.querySelector('summary').focus();
  } else if (!bookDialog.matches(':modal')) bookDialog.close();
});

function notice(message, error = false, target = status) {
  delete target.dataset.webdav;
  target.textContent = message || '';
  target.hidden = !message;
  target.classList.toggle('danger', error);
}

function formatLabel(item) {
  const label = item.format === 'DEMO' ? tr('演示') : (item.format || tr('未知'));
  if (item.source === 'webdav') return label + ' · WebDAV';
  return item.derivedFrom || item.converted ? label + tr(' · 转换版') : label;
}

function metadata(item) {
  return [item.author, item.year, item.languageLabel || languages[item.language] || item.language].filter(Boolean).map(escapeHtml).join(' · ');
}

function libraryInfo(item) {
  const origin = { local: item.mode === 'link' ? tr('本地关联') : tr('本地导入'), download: tr('网站下载'), webdav: 'WebDAV', conversion: tr('转换生成') };
  const size = item.bytes && (item.bytes < 1024 ? item.bytes + ' B' : item.bytes < 1048576
    ? Math.ceil(item.bytes / 1024) + ' KB' : (item.bytes / 1048576).toFixed(1) + ' MB');
  const state = { synced: tr('上次核对一致'), changed: tr('本地有变化'), pending: tr('同步队列中'), failed: tr('同步失败') };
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
  return tr`<button type="button" class="library-cover-open" data-library-action="details"
    aria-label="查看《${title}》" title="${title}">${coverArt(item)}</button>`;
}

function bookActions(item) {
  const bridge = window.desktopLibrary;
  const actions = [{ action: 'details', label: tr('查看详情'), icon: 'bookopen' }];
  if (item.availability === 'available') {
    actions.push(bridge?.openLibraryFile
      ? { action: 'open', label: tr('打开文件'), icon: 'bookopen', compact: true }
      : { action: 'save', label: tr('保存副本'), icon: 'download', compact: true });
    const ko = bridge?.koreader && item.format !== 'DEMO';
    if (ko) actions.push({ action: 'ko-open', label: tr('用 KOReader 打开…'), icon: 'bookopen' });
    actions.push({ action: 'transfer', label: tr('发送到…'), icon: 'send', compact: true });
    if (item.format !== 'DEMO') actions.push({ action: 'webdav', label: tr('上传到 WebDAV'), icon: 'upload' });
    if (supportsCalibreNoHandoff(item.format)) actions.push({ action: 'calibreno', label: tr('送到 CalibreNo'), icon: 'send' });
    if (ko) actions.push({ action: 'ko-records', label: tr('KOReader 阅读记录'), icon: 'bookopen' });
    if (conversionOutputFormat(item.format)) actions.push({ action: 'convert', label: tr('转换…'), icon: 'replace' });
    if (supportsBookExport(item.format)) actions.push({ action: 'export', label: tr('导出…'), icon: 'upload' });
    if (bridge?.revealLibraryFile) actions.push({ action: 'reveal', label: tr('打开所在目录'), icon: 'folder' });
  } else if (item.canRelink && bridge?.relinkLibraryFile) {
    actions.push({ action: 'relink', label: tr('重新关联'), icon: 'folder', compact: true });
  }
  actions.push({ action: 'remove', label: tr('移出书库'), icon: 'trash' });
  return actions;
}

const actionGroups = [
  ['details', 'open', 'save', 'ko-open', 'ko-records', 'relink'],
  ['transfer', 'webdav', 'calibreno'],
  ['convert', 'export', 'reveal'],
  ['remove'],
];

function groupActions(actions) {
  return actionGroups.map(keys => actions.filter(entry => keys.includes(entry.action)))
    .filter(group => group.length);
}

function fileActions(item, compact = false) {
  const actions = bookActions(item).filter(entry => compact ? entry.compact : entry.action !== 'details');
  const renderAction = ({ action, label, icon: symbol }) => {
    if (action === 'save') return `<a class="button small" href="/api/library/files/${encodeURIComponent(item.id)}">${label}</a>`;
    const attribute = action === 'transfer' ? `data-transfer-library="${escapeHtml(item.id)}"` : `data-library-action="${action}"`;
    return `<button type="button" class="button small" ${attribute}>${compact ? '' : icon(symbol)}${label}</button>`;
  };
  const primary = actions.filter(entry => entry.compact);
  const groups = groupActions(actions.filter(entry => !entry.compact));
  const more = groups.length ? '<details class="library-more"><summary class="button small">' +
    icon('more') + tr('更多') + '</summary><div class="library-more-groups">' +
    groups.map(group => '<div>' + group.map(renderAction).join('') + '</div>').join('') +
    '</div></details>' : '';
  return primary.length || more ? '<div class="library-actions">' + primary.map(renderAction).join('') + more + '</div>' : '';
}

function bookMenu(item) {
  return moreButton('《' + escapeHtml(item.title) + tr('》的更多操作'));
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
  if (!Number.isFinite(time)) return tr('未记录');
  return `<time datetime="${new Date(time).toISOString()}">${libraryDates.format(time)}</time>${estimated ? tr('（约）') : ''}`;
}

function row(item) {
  const details = metadata(item);
  return tr`<article class="library-row" data-library-id="${escapeHtml(item.id)}">
    ${coverButton(item)}<div class="library-book">${bookHeading(item)}
    <p>${[details, escapeHtml(libraryInfo(item))].filter(Boolean).join(' · ')}</p>
    <dl class="library-book-dates">${item.addedAt ? tr`<div><dt>添加时间</dt><dd>${bookTime(item.addedAt, item.addedAtEstimated)}</dd></div>` : ''}${item.downloadedAt ? tr`<div><dt>下载时间</dt><dd>${bookTime(item.downloadedAt)}</dd></div>` : ''}</dl>${availability(item)}</div>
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
    ? tr('没有符合条件的书籍') : tr('下载或导入的书籍会显示在这里');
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
    if (!response.ok) throw new Error(tr('暂时无法保存书库显示方式'));
    savedLayout = nextLayout;
  }).catch(() => {
    if (revision === layoutRevision) notice(tr('暂时无法保存书库显示方式。'), true);
  });
}

function renderDetails(item) {
  detailBook = item;
  const details = metadata(item);
  bookDetails.dataset.libraryId = item.id;
  bookDetails.innerHTML = tr`<div class="library-book-summary">${coverArt(item)}<div class="library-book">
    <h2 id="library-book-title">${escapeHtml(item.title)}</h2>
    ${details ? `<p>${details}</p>` : ''}<p>${escapeHtml(item.filename)}</p>
    <p>${escapeHtml([item.publisher, item.isbn && 'ISBN ' + item.isbn].filter(Boolean).join(' · '))}</p>
    <p>${escapeHtml(libraryInfo(item))}</p>
    <p>添加时间 ${bookTime(item.addedAt, item.addedAtEstimated)}</p>
    ${item.downloadedAt ? tr('<p>下载时间 ') + bookTime(item.downloadedAt) + '</p>' : ''}
    ${item.openedAt ? tr('<p>最近打开 ') + bookTime(item.openedAt) + '</p>' : ''}
    <span class="format-tag" data-format="${escapeHtml(item.format)}">${escapeHtml(formatLabel(item))}</span>${availability(item)}</div></div>${fileActions(item)}`;
  if (item.editions?.length) {
    const editions = document.createElement('div');
    editions.className = 'library-editions';
    editions.textContent = item.moreEditions ? tr('关联或相近版本') : tr('关联或相近版本 · ') + item.editions.length + tr(' 本');
    const links = item.moreEditions ? [...item.editions, { id: item.id, filename: tr('查看全部版本…') }] : item.editions;
    for (const edition of links) {
      const button = document.createElement('button');
      button.className = 'text-button';
      button.type = 'button';
      button.textContent = [edition.filename, edition.publisher, edition.year].filter(Boolean).join(' · ');
      button.onclick = async () => {
        try {
          const response = await fetch('/api/library?' + new URLSearchParams({ bookId: edition.id }));
          const result = await response.json();
          if (!response.ok || result.items?.[0]?.id !== edition.id) throw new Error(tr('找不到对应版本。'));
          if (detailBook === item && bookDialog.open) renderDetails(result.items[0]);
        } catch (error) { notice(serviceText(error.message), true, bookNotice); }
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
    if (!response.ok || !Array.isArray(data.items)) throw new Error(serviceText(data.error) || tr('暂时无法读取本地书库'));
    page = requestedPage = data.page;
    pageCount = data.pages;
    title.textContent = tr`${data.total} 本`;
    updateLanguages(data.languages);
    // Replacing an unchanged shelf detaches the trigger of an open context menu
    // and resets keyboard focus. Empty results still depend on the current filters.
    if (!data.items.length || JSON.stringify(items) !== JSON.stringify(data.items)) {
      items = data.items;
      renderBooks();
      const openBook = bookDialog.open && items.find(item => item.id === bookDetails.dataset.libraryId);
      if (openBook) renderDetails(openBook);
    }
    pagination.hidden = pageCount <= 1;
    pageLabel.textContent = tr`第 ${page} / ${pageCount} 页`;
    notice([feedback, serviceText(data.warning)].filter(Boolean).join(' '));
  } catch (error) {
    if (request === current && !current.signal.aborted) notice(serviceText(error.message), true);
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

function showKORecords(book) {
  const panel = document.getElementById('ko-records');
  const load = panel.querySelector('#ko-import');
  const reload = panel.querySelector('#ko-refresh');
  const save = panel.querySelector('#ko-export');
  const summary = panel.querySelector('#ko-summary');
  const notes = panel.querySelector('#ko-notes');
  const sync = panel.querySelector('#ko-sync-panel');
  const feedback = panel.querySelector('#ko-feedback');
  function message(text = '', error = false) {
    feedback.textContent = text;
    feedback.classList.toggle('danger-text', error);
  }
  const percent = panel.querySelector('#ko-percent');
  const auto = panel.querySelector('#ko-auto');
  const current = panel.querySelector('#ko-current');
  const publishRow = panel.querySelector('#ko-publish-row');
  const publish = panel.querySelector('#ko-publish');
  function updatePublish() {
    publish.disabled = !compared || !percent.options.length || Number(percent.value) === compared.point?.percent;
  }
  percent.onchange = updatePublish;
  let scope, digest, compared;
  function point(value) {
    compared = value;
    const p = value?.point;
    current.textContent = value ? tr('网盘续读 · ') + (p ? [p.percent + '%', p.label].filter(Boolean).join(' · ') : tr('未设置')) : '';
    publishRow.hidden = !value || !percent.options.length;
    updatePublish();
  }
  let canExport = false;
  function busy(value) {
    load.disabled = reload.disabled = sync.disabled = value;
    save.disabled = value || !canExport;
  }
  reload.hidden = true;
  reload.onclick = () => refresh('records');
  save.onclick = async () => {
    busy(true);
    try {
      const saved = await window.desktopLibrary.koreader('export-markdown', book.id, { digest });
      if (saved && load.onclick === choose) message(tr('已导出 Markdown。'));
    } catch (error) { if (load.onclick === choose) message(serviceText(error.message), true); }
    finally { if (load.onclick === choose) busy(false); }
  };
  async function exchange(action, extra = {}) {
    busy(true);
    message(tr('正在同步…'));
    try {
      const result = await window.desktopLibrary.koreader('exchange', book.id, { scope, digest, action, ...extra });
      if (load.onclick !== choose || !panel.open || !result) return;
      if (action === 'auto') {
        auto.checked = result.auto;
        message(result.auto ? tr('已开启自动合并。') : tr('已关闭自动合并。'));
        if (result.auto) await exchange('sync', { automatic: true });
        return;
      }
      if (result.data) render(result.data);
      point(result.position);
      message(action === 'publish' ? tr('网盘进度已更新。') : action === 'read'
        ? tr('已读取，未上传。') : result.sent ? tr('已双向合并。') : tr('记录已一致。'));
    } catch (error) {
      if (load.onclick !== choose) return;
      if (action === 'auto') auto.checked = !extra.enabled;
      point(null);
      message(serviceText(error.message), true);
    } finally { if (load.onclick === choose) busy(false); }
  }
  sync.hidden = true;
  message();
  summary.textContent = '';
  percent.replaceChildren();
  point(null);
  panel.querySelector('#ko-read').onclick = () => exchange('read');
  panel.querySelector('#ko-sync').onclick = () => exchange('sync');
  auto.onchange = () => exchange('auto', { enabled: auto.checked });
  publish.onclick = () => {
    const value = Number(percent.value);
    if (!compared || !percent.options.length) return;
    if (compared.point?.percent === value) return;
    if (confirm(tr('将网盘续读位置') + (compared.point ? tr('从 ') + compared.point.percent + '% ' : '') +
      tr('设为 ') + value + tr('%？采用后按百分比定位。'))) {
      void exchange('publish', { percent: value, compared });
    }
  };
  panel.querySelector('#ko-title-book').textContent = book.title;
  notes.replaceChildren();
  panel.showModal();
  async function refresh(action) {
    const previous = summary.textContent;
    summary.textContent = tr('正在核对原书…');
    message();
    busy(true);
    try {
      const result = await window.desktopLibrary.koreader(action, book.id);
      if (!panel.open || load.onclick !== choose) return;
      if (!result) { summary.textContent = previous; return; }
      digest = result.digest;
      scope = result.target?.key;
      sync.hidden = !scope;
      panel.querySelector('#ko-server').textContent = result.target?.label || '';
      auto.checked = result.auto;
      if (action === 'records') reload.hidden = !result.linked;
      message(serviceText(result.message), result.failed);
      render(result.data);
      point(null);
      if (scope && result.auto && !result.failed) await exchange('sync', { automatic: true });
    } catch (error) {
      if (load.onclick === choose) {
        summary.textContent = previous;
        message(serviceText(error.message), true);
      }
    }
    finally { if (load.onclick === choose) busy(false); }
  }
  function render(data) {
      canExport = !!(data.notes.length || data.progress.length);
      const selected = percent.value;
      percent.replaceChildren(...data.progress.map(p => new Option(p + '%', p)));
      if (selected && data.progress.includes(Number(selected))) percent.value = selected;
      summary.textContent = data.notes.length + tr(' 条记录');
      if (data.progress.length) {
        const history = data.progress.map(p => p + '%').join(' / ');
        if (data.progress.length <= 3) summary.append(tr(' · 进度 ') + history);
        else {
          const details = document.createElement('details');
          const heading = document.createElement('summary');
          heading.textContent = tr('历史进度 ') + data.progress.length + tr(' 项');
          details.append(heading, history);
          summary.append(details);
        }
      }
      notes.replaceChildren();
      let index = 0;
      function more() {
        for (const item of data.notes.slice(index, index + 50)) {
          const row = document.createElement('div');
          row.setAttribute('role', 'listitem');
          const line = document.createElement('div');
          line.className = 'ko-location';
          const kind = document.createElement('span');
          kind.textContent = item.kind;
          line.append(kind, [item.chapter, item.page && tr('页 ') + item.page, item.time].filter(Boolean).join(' · '));
          row.append(line);
          if (item.text) {
            const quote = document.createElement('div');
            quote.textContent = item.text;
            row.append(quote);
          }
          if (item.note) {
            const note = document.createElement('div');
            note.className = 'ko-comment';
            note.textContent = tr('笔记 · ') + item.note;
            row.append(note);
          }
          notes.append(row);
        }
        index += 50;
        if (index < data.notes.length) {
          const button = document.createElement('button');
          button.className = 'text-button';
          button.textContent = tr('显示更多');
          button.onclick = () => { button.remove(); more(); };
          notes.append(button);
        }
      }
      more();
  }
  const choose = () => refresh('import-records');
  load.onclick = choose;
  void refresh('records');
}

async function runBookAction(action, book, button, insideDialog = false) {
  const id = book.id;
  if (action === 'remove') {
    if (bookDialog.open) bookDialog.close();
    return removeBook(book);
  }
  if (action === 'ko-records') return showKORecords(book);
  if (action === 'ko-open') {
    const target = insideDialog ? bookNotice : status;
    button.disabled = true;
    try {
      await window.desktopLibrary.koreader('open', id);
    } catch (error) { notice(serviceText(error.message), true, target); }
    finally { button.disabled = false; }
    return;
  }
  if (action === 'webdav') {
    const target = insideDialog ? bookNotice : status;
    button.disabled = true;
    notice(tr('正在提交 WebDAV 上传任务…'), false, target);
    target.dataset.webdav = id;
    try {
      await uploadToWebdav(id);
      if (target.dataset.webdav === id) target.textContent = tr('已加入 WebDAV 上传队列，可在「设置 → 同步」查看进度。');
    } catch (error) {
      if (target.dataset.webdav === id) notice(serviceText(error.message), true, target);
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
        await loadLibrary(undefined, insideDialog ? '' : tr('已重新关联文件'));
        if (insideDialog && bookDialog.open) {
          notice(tr('已重新关联文件'), false, bookNotice);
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
      notice(tr('无法打开此文件，请确认文件仍在原位置。'), true, messageTarget);
    }
  } catch (error) {
    notice(serviceText(error.message) || tr('无法完成文件操作'), true, messageTarget);
  } finally {
    button.disabled = false;
  }
}

bindBookMenus(results, '[data-library-id]', card => {
  if (results.hasAttribute('data-selecting')) return [];
  const book = items.find(item => item.id === card.dataset.libraryId);
  if (!book) return [];
  const trigger = card.querySelector('.book-menu-trigger');
  return groupActions(bookActions(book)).flatMap((group, i) => [
    ...(i ? [null] : []), ...group.map(entry => ({ ...entry, run: async () => {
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
  } }))]);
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
    if (job.status === 'failed') notice(serviceText(job.message), true, target);
    else if (job.status === 'paused' || job.status === 'cancelled') notice(job.status === 'paused' ? tr('已暂停上传。') : tr('已取消上传。'), false, target);
    else if (target === bookNotice) notice((job.status === 'skipped' ? tr('WebDAV 已有相同文件。') : tr('已上传到 WebDAV。')) + (serviceText(job.message) || ''), false, target);
    else notice('');
  }
});
