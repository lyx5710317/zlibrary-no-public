import { serviceText, tr, locale } from './i18n.js';
import { hasConversionDraft, openConversion } from './conversion.js';
import { installTextBooklist } from './text-booklist.js';
import { queueStatusCount, queueControlState, batchStatus, queueResumeState, batchResumeLabel, queuedJobMessage } from './queue-view.js';

import { bindBookMenus, icon, moreButton, openMenu } from './ui-controls.js';
import { sendToCalibreNo, supportsCalibreNoHandoff } from './calibreno-handoff.js';

const $ = selector => document.querySelector(selector);
const $$ = selector => [...document.querySelectorAll(selector)];
const escapeHtml = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
let nextSearchTabId = 0;
function makeSearchTab() {
  return {
    id: String(++nextSearchTabId), draft: { query: '', filters: {} }, filtersOpen: false, scrollY: 0,
    appliedFilters: null,
    revision: 0, requestController: null, lastAttempt: null, searching: false,
    search: null, books: [], selected: new Map(), page: 1, hasNext: false, pageUrls: new Map(),
    editionGroups: new Map(), comparedEdition: null, warning: '', error: '', recovery: null, ready: null,
    addingSelection: false,
  };
}
const searchTabs = [makeSearchTab()];
let currentSearchTab = searchTabs[0];
function activeSearchTab() { return currentSearchTab; }
const state = {
  get books() { return activeSearchTab().books; },
  get selected() { return activeSearchTab().selected; },
  get editionGroups() { return activeSearchTab().editionGroups; },
  get comparedEdition() { return activeSearchTab().comparedEdition; },
  queueSelected: new Set(), batchSelected: new Set(), batchExpanded: new Set(),
  app: null,
};
Object.assign(state, { websiteId: null, websiteSelected: new Set(), websiteSelectNew: true, websitePage: 1 });
let websiteSignature = '', eventsConnected = false;
let linkRevision = 0, linkStale = false;
let queueRevision = 0, websiteRevision = 0, matchingRevision = 0;
const pendingButtons = new WeakSet();
const pendingQueueActions = new Set();
const searchLayouts = ['cover', 'grid', 'list'];
const searchLayoutButtons = $$('#results-toolbar [data-layout]');
const searchLayoutKey = 'zlibrary.resultLayout';
let legacySearchLayout;
try {
  const saved = localStorage.getItem(searchLayoutKey);
  if (searchLayouts.includes(saved)) legacySearchLayout = saved;
  else if (saved === 'cards') legacySearchLayout = 'grid';
} catch {}
state.layout = legacySearchLayout || 'grid';
let searchLayoutRevision = 0, searchLayoutWrites = Promise.resolve();
let toastTimer, queueSignature = '';
const languages = { chinese: tr('中文'), english: tr('英文'), japanese: tr('日文'), french: tr('法文'), german: tr('德文'), spanish: tr('西班牙文') };
const statuses = { queued: tr('等待下载'), running: tr('下载中'), completed: tr('已完成'), failed: tr('失败'), cancelled: tr('已取消'), pending: tr('等待匹配'), searching: tr('匹配中'), matched: tr('待确认'), missing: tr('未找到') };

function toast(message, error = false) {
  $('#toast').textContent = message; $('#toast').className = error ? 'error' : ''; $('#toast').hidden = false;
  clearTimeout(toastTimer); toastTimer = setTimeout(() => $('#toast').hidden = true, error ? 9000 : 5000);
}
function notice(id, message, error = false) { const el = $(id); el.textContent = message || ''; el.hidden = !message; el.classList.toggle('danger', error); }
async function api(route, input, signal) {
  const options = input === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Local-Client': '1' }, body: JSON.stringify(input) };
  const deadline = signal ?? AbortSignal.timeout(input === undefined || route === 'library/known' ? 12_000 : 120_000);
  const response = await fetch(`/api/${route}`, { ...options, signal: deadline });
  const data = await response.json();
  if (!response.ok) throw Object.assign(new Error(serviceText(data.error) || tr('请求失败')), {
    needsUser: data.needsUser === true, code: data.code, noticeId: data.noticeId,
  });
  return data;
}
async function task(button, fn) {
  if (pendingButtons.has(button)) return;
  pendingButtons.add(button);
  button.disabled = true;
  try { await fn(); } catch (e) { toast(serviceText(e.message), true); } finally { pendingButtons.delete(button); button.disabled = false; syncControls(); }
}
function setDisabled(selector, disabled) {
  const button = $(selector);
  button.disabled = disabled || pendingButtons.has(button);
}
function syncControls() {
  textBooklist.syncControls();
  syncSettingsButtons();
  setDisabled('#delete-selected-batches', !state.batchSelected.size);
  setDisabled('#clear-selected-queue', !state.queueSelected.size);
  if (state.app) { setDisabled('#pause-queue', state.app.queue.paused && !queueStatusCount(state.app.queue, 'running') && !(state.app.queue.autoPause?.kind === 'quota' && !state.app.queue.autoPause.manual && state.app.queue.quotaRecovery?.enabled)); setDisabled('#resume-queue', queueResumeState(state.app.queue).disabled); }
  selection();
  websiteControls();
  updateQueueClearButtons();
}
const aiSettingsView = $('#view-ai');
const aiSettingsButtons = $$('#view-ai [data-ai-settings]');

function notifyAiSettings() {
  const active = aiSettingsView.hidden ? null : aiSettingsButtons.find(button => button.getAttribute('aria-pressed') === 'true');
  if (active) aiSettingsView.querySelector('.settings-content').scrollTo(0, 0);
  document.dispatchEvent(new CustomEvent('zlib:ai-settings-change', { detail: { section: active?.dataset.aiSettings ?? null } }));
}

document.addEventListener('zlib:show-conversion', () => view('conversion'));
$('#conversion-reselect').addEventListener('click', () => view('library'));

const viewScroll = new Map();
const workspacePath = $('#workspace-path');
function syncWorkspacePath() {
  const active = $('.nav.active');
  const name = active.dataset.view;
  const group = ['settings', 'ai', 'conversion'].includes(name) ? $('#view-' + name) : null;
  workspacePath.hidden = !group;
  if (!group) return;
  const section = group.querySelector('.settings-navigation button[aria-pressed="true"]');
  workspacePath.querySelector('strong').textContent = active.textContent.trim();
  workspacePath.querySelector('span').textContent = section?.textContent.trim() || '';
}
const pathChanges = new MutationObserver(syncWorkspacePath);
for (const group of $$('.settings-navigation')) {
  pathChanges.observe(group, { attributes: true, subtree: true, attributeFilter: ['aria-pressed'] });
}

function view(name) {
  const previous = $('.nav.active')?.dataset.view;
  const aiWasVisible = !aiSettingsView.hidden;
  const searchWasVisible = !$('#view-search').hidden;
  if (searchWasVisible && name !== 'search') saveSearchTabView();
  if (!searchWasVisible && previous && previous !== name) viewScroll.set(previous, window.scrollY);
  for (const el of $$('.view')) {
    const hidden = el.id !== `view-${name}`;
    if (el.hidden !== hidden) el.hidden = hidden;
  }
  for (const tools of $$('[data-page-tools]')) {
    tools.hidden = tools.dataset.pageTools !== name;
  }
  $$('.nav').forEach(el => {
    const current = el.classList.toggle('active', el.dataset.view === name);
    if (current) el.setAttribute('aria-current', 'page');
    else el.removeAttribute('aria-current');
  });
  if (previous !== name && (name === 'conversion' || previous === 'conversion')) {
    document.dispatchEvent(new Event(name === 'conversion' ? 'zlib:conversion-enter' : 'zlib:conversion-leave'));
  }
  syncWorkspacePath();
  if (name === 'queue' && state.app) renderQueue(state.app.queue);
  if (name === 'booklist' && state.app) {
    textBooklist.renderMatching(state.app.matching);
    renderWebsiteBooklist(state.app.websiteBooklist);
  }
  if (name === 'ai' || aiWasVisible) notifyAiSettings();
  if (previous !== name) window.scrollTo(0, name === 'search' ? activeSearchTab().scrollY : viewScroll.get(name) ?? 0);
}
$$('[data-view]').forEach(button => button.addEventListener('click', () => view(button.dataset.view)));

function selectSection(buttons, current) {
  for (const button of buttons) {
    const active = current === button;
    document.getElementById(button.getAttribute('aria-controls')).hidden = !active;
    button.setAttribute('aria-pressed', String(active));
  }
}
for (const selector of ['[data-settings]', '[data-source]']) {
  const buttons = $$(selector);
  for (const button of buttons) button.onclick = () => {
    selectSection(buttons, button);
    if (button.hasAttribute('data-settings')) $('#view-settings .settings-content')?.scrollTo(0, 0);
  };
}
for (const button of aiSettingsButtons) button.addEventListener('click', () => {
  selectSection(aiSettingsButtons, button);
  notifyAiSettings();
});
document.addEventListener('zlib:open-ai-settings', event => {
  const button = aiSettingsButtons.find(item => item.dataset.aiSettings === event.detail?.section);
  if (!button) return;
  selectSection(aiSettingsButtons, button);
  view('ai');
  button.focus();
});

const desktop = window.desktopLibrary;
$('.brand').addEventListener('click', event => {
  event.preventDefault();
  view('search');
});
const windowControls = navigator.windowControlsOverlay;
if (desktop && windowControls) {
  const updateWindowChrome = () => {
    document.documentElement.toggleAttribute('data-window-controls', windowControls.visible);
  };
  updateWindowChrome();
  windowControls.addEventListener('geometrychange', updateWindowChrome);
}

if (desktop?.menuItems) {
  const trigger = $('#app-menu');
  const icons = { booklist: 'upload', convert: 'replace', folder: 'folder', settings: 'settings', quit: 'logout' };
  desktop.menuItems().then(items => {
    if (!items.length) return;
    trigger.hidden = false;
    trigger.onclick = () => openMenu(trigger, items.map(item => item && { ...item, icon: icons[item.id],
      run: () => desktop.runMenuItem(item.id).catch(error => toast(serviceText(error.message), true)) }));
  }).catch(error => toast(serviceText(error.message), true));
}
if (desktop?.importLegacy) $('#import-legacy').onclick = () => desktop.importLegacy();
desktop?.onMenuCommand?.(async command => {
  if (document.querySelector('dialog:modal')) return;
  if (command === 'settings') {
    view('settings');
    $('[data-settings][aria-pressed="true"]').focus();
  }
  if (command === 'booklist') {
    view('booklist');
    $('[data-source="text"]').click();
    const text = $('#booklist-text');
    text.focus();
    await textBooklist.importText(() => desktop.chooseBooklistText());
  }
  if (command === 'convert') {
    try {
      const file = await desktop.chooseConversionFile();
      if (!file) return;
      view('library');
      openConversion(file);
    } catch (error) { toast(serviceText(error.message), true); }
  }
});

const themeOptions = $$('input[name="appearance-theme"]');
const isTheme = theme => themeOptions.some(option => option.value === theme);
let savedTheme = document.documentElement.dataset.theme;
let themeWrite = Promise.resolve();
let themeRevision = 0;

function applyTheme(theme) {
  document.documentElement.dataset.theme = theme;
  for (const option of themeOptions) option.checked = option.value === theme;
}

applyTheme(savedTheme);
$('#appearance-options').addEventListener('change', event => {
  if (!themeOptions.includes(event.target)) return;
  const { value: theme } = event.target;
  const revision = ++themeRevision;
  applyTheme(theme);
  themeWrite = themeWrite.then(async () => {
    try {
      const saved = await api('appearance', { theme });
      savedTheme = saved.theme;
      if (themeRevision === revision) applyTheme(savedTheme);
    } catch (error) {
      if (themeRevision === revision) {
        applyTheme(savedTheme);
        toast(tr`外观设置未保存：${serviceText(error.message)}`, true);
      }
    }
  });
});

const languageOptions = $('#language-options');
const currentLanguage = document.documentElement.lang;
function restoreLanguage() {
  for (const option of languageOptions.querySelectorAll('input')) {
    option.checked = option.value === currentLanguage;
    option.disabled = false;
  }
}
restoreLanguage();
// Compare saved settings at reload time. Site and folder pickers change
// values programmatically, so relying on input events alone loses drafts.
const savedForms = new Map();
function settingsSnapshot(form, overrides) {
  return JSON.stringify(Array.from(form.querySelectorAll('input, select, textarea'),
    field => overrides?.get(field) ?? (field.type === 'checkbox' || field.type === 'radio' ? field.checked : field.value)));
}
function rememberSettings(form) {
  savedForms.set(form, settingsSnapshot(form));
}
// Each editor publishes its baseline after loading or successfully saving.
// A temporary edit restored to that value must not block a language change.
document.addEventListener('draft:saved', event => {
  if (event.target instanceof HTMLFormElement) rememberSettings(event.target);
});
function hasDraft() {
  if (hasConversionDraft()) return true;
  if ([...savedForms].some(([form, saved]) => settingsSnapshot(form) !== saved)) return true;
  const website = state.app?.websiteBooklist;
  if (textBooklist.hasDraft() || $('#website-booklist-url').value.trim() !== (website?.url || '')) return true;
  if (website && state.websiteId === website.id && !state.websiteSelectNew &&
      (website.running || state.websiteSelected.size !== website.books.length)) return true;
  return searchTabs.some(tab => {
    const request = tab.lastAttempt?.request;
    return tab.selected.size || tab.draft.query.trim() !== (request?.query || '') ||
      Object.entries(tab.draft.filters).some(([name, value]) => value !== (request?.filters[name] || ''));
  });
}
languageOptions.addEventListener('change', async event => {
  const language = event.target.value;
  if (language === currentLanguage) return;
  if (hasDraft() && !confirm(tr('切换语言并重新加载？未保存的输入将丢失。'))) return restoreLanguage();
  for (const option of languageOptions.querySelectorAll('input')) option.disabled = true;
  try {
    await themeWrite;
    await api('language', { language });
    history.replaceState(null, '', '/#general');
    location.reload();
  } catch (error) {
    restoreLanguage();
    toast(tr('语言设置未保存') + ' · ' + serviceText(error.message), true);
  }
});

const listFilters = $('#search-filters').cloneNode(true);
listFilters.querySelector('#reset-filters').remove();
$('#list-filters').replaceChildren(...listFilters.children);
function filters(container) { return Object.fromEntries([...$(container).querySelectorAll('[name]')].map(el => [el.name, el.value])); }
const searchFilters = $('#search-filters');
const filterToggle = $('#toggle-filters');
filterToggle.onclick = () => {
  searchFilters.hidden = !searchFilters.hidden;
  filterToggle.setAttribute('aria-expanded', String(!searchFilters.hidden));
};
function updateSearchDraft() {
  const tab = activeSearchTab();
  const applied = tab.search || tab.lastAttempt?.request;
  const changed = applied && [...searchFilters.querySelectorAll('[name]')]
    .some(field => field.value !== (applied.filters[field.name] || ''));
  const note = $('#search-draft-note');
  const message = changed ? tr('筛选已更改，搜索后生效。')
    : applied && searchQuery.value.trim() !== applied.query ? tr('关键词已更改，搜索后生效。') : '';
  if (note.textContent !== message) note.textContent = message;
  note.hidden = !message;
}
function summarizeFilters() {
  const summary = $('#filter-summary');
  const buttons = [...searchFilters.querySelectorAll('[name]')].filter(el => el.value).map(el => {
    const button = document.createElement('button');
    const prefix = { yearFrom: tr('从 '), yearTo: tr('至 ') }[el.name] || '';
    const label = prefix + (el.selectedOptions?.[0]?.text || el.value);
    button.type = 'button';
    button.textContent = label + ' ×';
    button.setAttribute('aria-label', tr('清除筛选 ') + label);
    button.onclick = () => { el.value = ''; summarizeFilters(); filterToggle.focus(); };
    return button;
  });
  summary.replaceChildren(...buttons);
  summary.hidden = !buttons.length;
  updateSearchDraft();
}
searchFilters.addEventListener('input', event => {
  const applied = activeSearchTab().appliedFilters;
  if (applied) delete applied[event.target.name];
  summarizeFilters();
});
searchFilters.addEventListener('change', summarizeFilters);
searchFilters.addEventListener('invalid', () => {
  searchFilters.hidden = false;
  filterToggle.setAttribute('aria-expanded', 'true');
}, true);
function clearSearchFilters() {
  for (const field of searchFilters.querySelectorAll('[name]')) field.value = '';
  summarizeFilters();
}
$('#reset-filters').onclick = clearSearchFilters;

const knownLibraryBooks = new Map();
const pendingKnownBooks = new Map();
let checkingKnownBooks = false;
let knownCheckRetryAt = 0, knownRevision = 0, knownRefreshTimer;
const editionKey = book => JSON.stringify([book.url, book.format || '']);
const isKnownEdition = book => Boolean(book && knownLibraryBooks.get(editionKey(book))?.known);

function localEditionBadge(book) {
  return tr`<span class="local-edition" data-known-edition="${escapeHtml(editionKey(book))}" ${isKnownEdition(book) ? '' : 'hidden'}>本地已有</span>`;
}

async function checkKnownEditions(books) {
  if (Date.now() < knownCheckRetryAt) return;
  for (const book of books) {
    if (typeof book?.url !== 'string') continue;
    const key = editionKey(book);
    if ((knownLibraryBooks.get(key)?.expires || 0) <= Date.now()) {
      pendingKnownBooks.set(key, { url: book.url, format: book.format || '' });
    }
  }
  if (checkingKnownBooks) return;
  checkingKnownBooks = true;
  try {
    while (pendingKnownBooks.size) {
      const batch = [...pendingKnownBooks].slice(0, 200);
      const revision = knownRevision;
      const result = await api('library/known', { books: batch.map(([, book]) => book) });
      if (revision !== knownRevision) continue;
      const known = new Set((result.books || []).map(editionKey));
      for (const [key] of batch) {
        knownLibraryBooks.set(key, { known: known.has(key), expires: Date.now() + 30000 });
        pendingKnownBooks.delete(key);
      }
      $$('[data-known-edition]').forEach(badge => {
        badge.hidden = !knownLibraryBooks.get(badge.dataset.knownEdition)?.known;
      });
      textBooklist.updateKnown();
      if (state.app?.websiteBooklist) updateWebsiteSummary(state.app.websiteBooklist);
      if (knownLibraryBooks.size > 4000) {
        for (const [key, value] of knownLibraryBooks) if (value.expires < Date.now()) knownLibraryBooks.delete(key);
      }
    }
  } catch {
    // Searching and importing remain usable while the local copy check is unavailable.
    pendingKnownBooks.clear();
    knownCheckRetryAt = Date.now() + 10000;
  } finally {
    checkingKnownBooks = false;
  }
}

function workflowResultText(target, { added, reused = 0, skipped = 0, failedUrls = [] }) {
  const duplicates = Math.max(0, skipped - reused - failedUrls.length);
  const addedMessage = target === 'search-ready'
    ? added && tr`已加入下载队列 · ${added} 本`
    : tr`已加入 ${added} 本`;
  const message = [addedMessage, reused && tr`本地已有 ${reused} 本，已复用`, duplicates && tr`${duplicates} 本已有任务或记录`,
    failedUrls.length && (target === 'text-ready' ? tr('未加入，保留勾选') : tr('未加入，请稍后重试')) +
      ' ' + tr`${failedUrls.length} 本`].filter(Boolean).join(' · ');
  return added && state.app?.queue?.paused ? message + tr(' · 总队列已暂停') : message;
}

function showWorkflowResult(target, result) {
  $(`#${target}-text`).textContent = workflowResultText(target, result);
  $(`#${target}`).hidden = false;
}

function editionMetadata(book) {
  return [book.format, languages[book.language] || book.language, book.year, book.edition, book.size].filter(Boolean).join(' · ') || tr('版本信息未标注');
}

const unknownAuthor = /^(?:作者未知|未知作者|作者不详|未知|佚名|不详|匿名|unknown(?: author)?|anonymous|n\/a|[—–-])$/i;

function authorSearchButton(value) {
  const author = String(value || '').trim();
  const label = escapeHtml(author || tr('作者未知'));
  if (!author || author.length > 300 || unknownAuthor.test(author.normalize('NFKC'))) return label;
  return tr`<button class="search-author-link" type="button" data-author-query="${label}" title="搜索作者 ${label}">${label}</button>`;
}

function titleAuthorKey(book) {
  const normalize = value => String(value || '').normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();
  const title = normalize(book.title);
  const author = normalize(book.author);
  return title && author && !unknownAuthor.test(author) ? JSON.stringify([title, author]) : '';
}

function selection() {
  $('#download-selected').hidden = !state.selected.size;
  $('#selected-count').textContent = state.selected.size;
  setDisabled('#download-selected', !state.selected.size || activeSearchTab().addingSelection);
  const checked = state.books.filter(b => state.selected.has(b.id)).length;
  $('#select-all').checked = !!state.books.length && checked === state.books.length;
  $('#select-all').indeterminate = checked > 0 && checked < state.books.length;
  $('#select-all').disabled = !state.books.length;
  $$('#edition-comparison [data-edition-index]').forEach(input => {
    input.checked = state.selected.has(state.books[Number(input.dataset.editionIndex)]?.id);
  });
}
function coverUrl(value) {
  try { const url = new URL(value, location.origin); return value && !url.username && !url.password && (url.protocol === 'https:' || url.origin === location.origin) ? url.href : ''; } catch { return ''; }
}
const searchCoverCache = new Map();
const searchCoverCacheLimit = 64;

function renderSearchCovers(grid) {
  const eagerCount = state.layout === 'list' ? 3 : 6;
  const highPriorityCount = state.layout === 'list' ? 2 : 3;
  for (const [index, book] of state.books.entries()) {
    const src = coverUrl(book.cover);
    if (!src) continue;
    const key = JSON.stringify([book.id, src]);
    let image = searchCoverCache.get(key);
    const reuse = image && !image.isConnected;
    if (!reuse) {
      image = document.createElement('img');
      image.className = 'book-cover-image';
      image.decoding = 'async';
      image.referrerPolicy = 'no-referrer';
      image.addEventListener('load', () => image.parentElement?.classList.add('has-image'), { once: true });
      image.addEventListener('error', () => {
        if (searchCoverCache.get(key) === image) searchCoverCache.delete(key);
        image.remove();
      }, { once: true });
    }
    image.alt = tr`${book.title} 的封面`;
    image.loading = index < eagerCount ? 'eager' : 'lazy';
    image.fetchPriority = index < highPriorityCount ? 'high' : 'auto';
    const link = grid.children[index].querySelector('.book-cover-link');
    link.before(image);
    if (reuse) link.parentElement.classList.toggle('has-image', image.complete && image.naturalWidth > 0);
    else image.src = src;
    searchCoverCache.delete(key);
    searchCoverCache.set(key, image);
  }
  while (searchCoverCache.size > searchCoverCacheLimit) searchCoverCache.delete(searchCoverCache.keys().next().value);
}

function applyLayout() {
  const grid = $('#book-grid');
  grid.classList.toggle('grid-view', state.layout === 'grid');
  grid.classList.toggle('cover-view', state.layout === 'cover');
  grid.classList.toggle('list-view', state.layout === 'list');
  for (const button of searchLayoutButtons) {
    button.setAttribute('aria-pressed', String(button.dataset.layout === state.layout));
  }
}

function saveSearchLayout(layout) {
  const revision = ++searchLayoutRevision;
  state.layout = layout;
  applyLayout();
  try { localStorage.setItem(searchLayoutKey, layout); } catch {}
  searchLayoutWrites = searchLayoutWrites
    .then(() => api('search/layout', { layout }))
    .catch(error => {
      if (revision === searchLayoutRevision) toast(tr`搜索视图未保存：${serviceText(error.message)}`, true);
    });
}

async function restoreSearchLayout() {
  const revision = searchLayoutRevision;
  try {
    const { layout } = await api('search/layout');
    if (revision !== searchLayoutRevision) return;
    if (searchLayouts.includes(layout)) {
      state.layout = layout;
      applyLayout();
    } else if (legacySearchLayout) {
      saveSearchLayout(legacySearchLayout);
    }
  } catch {}
}

for (const button of searchLayoutButtons) button.onclick = () => saveSearchLayout(button.dataset.layout);
void restoreSearchLayout();

function renderBooks() {
  const grid = $('#book-grid');
  // Cached images should not retain the detached book cards after a redraw.
  for (const image of grid.querySelectorAll('.book-cover-image')) image.remove();
  grid.innerHTML = state.books.map((book, index) => {
    const { id, author, language, year, edition, size, format } = book;
    const title = escapeHtml(book.title);
    const authorLabel = escapeHtml(author || tr('作者未知'));
    const selected = state.selected.has(id);
    const metadata = [year, languages[language] || language, edition, size].filter(Boolean).map(escapeHtml).join(' · ') || tr('元数据待核对');
    const compare = state.editionGroups.get(titleAuthorKey(book))?.length > 1
      ? tr`<button class="text-button" type="button" data-edition-group="${index}" aria-controls="edition-comparison" aria-expanded="${state.comparedEdition === index}">比较版本</button>`
      : '';
    return tr`<article role="listitem" data-result-index="${index}" class="book-card tone-${index % 4}${selected ? ' selected' : ''}">
      <div class="cover">
        ${moreButton('《' + title + tr('》的更多操作'))}
        <input type="checkbox" class="cover-check" data-book-index="${index}" aria-label="选择 ${title}" ${selected ? 'checked' : ''}>
        <div class="cover-book" aria-hidden="true"><strong>${title}</strong></div>
        <button class="book-cover-link" type="button" data-search-book-index="${index}" aria-label="查看《${title}》详情" title="${title}"></button>
      </div>
      <div class="book-content">
        <h3 title="${title}"><button class="search-book-title-link" type="button" data-search-book-index="${index}">${title}</button></h3>
        <div class="book-author" title="${authorLabel}">${authorSearchButton(author)}</div>
        <div class="book-meta" title="${metadata}">${metadata}</div>
        <div class="book-bottom">
          <div class="book-badges"><span class="format-tag" data-format="${escapeHtml(format)}">${escapeHtml(format || tr('未知格式'))}</span>${localEditionBadge(book)}
            <button class="text-button save-later" type="button" data-later-index="${index}">${icon('heart')}</button>
          </div>
          ${compare}
          <button class="text-button" type="button" data-download-index="${index}">${icon('download')}下载</button>
        </div>
      </div>
    </article>`;
  }).join('');
  applyLayout();
  renderSearchCovers(grid);
  refreshSavedBooks();
  renderComparison(); selection();
}
function renderComparison(moveFocus = false) {
  const { comparedEdition, editionGroups } = activeSearchTab();
  const book = state.books[comparedEdition];
  const group = book && editionGroups.get(titleAuthorKey(book));
  $('#edition-comparison').hidden = !group;
  $$('[data-edition-group]').forEach(button => button.setAttribute('aria-expanded', String(Number(button.dataset.editionGroup) === comparedEdition)));
  if (!group) return;
  $('#edition-comparison-title').textContent = book.title + tr(' · 版本比较');
  $('#edition-comparison-author').innerHTML = authorSearchButton(book.author);
  $('#edition-comparison-rows').innerHTML = group.map(index => {
    const version = state.books[index];
    return `<label class="edition-option"><input type="checkbox" data-edition-index="${index}" ${state.selected.has(version.id) ? 'checked' : ''}><span>${escapeHtml(editionMetadata(version))}</span>${localEditionBadge(version)}</label>`;
  }).join('');
  if (moveFocus) $('#edition-comparison-rows input')?.focus();
}
function setEditionSelected(book, checked) {
  // A check made after submission is a new selection, even for the same book.
  if (!checked) state.selected.delete(book.id);
  else if (!state.selected.has(book.id)) state.selected.set(book.id, { ...book });
}
function selectEdition(index, checked) {
  const book = state.books[index];
  if (!book) return;
  setEditionSelected(book, checked);
  const cardCheckbox = $(`#book-grid [data-book-index="${index}"]`);
  cardCheckbox.checked = checked;
  cardCheckbox.closest('.book-card').classList.toggle('selected', checked);
  selection();
}
$('#book-grid').addEventListener('change', event => {
  if (event.target.dataset.bookIndex !== undefined) selectEdition(Number(event.target.dataset.bookIndex), event.target.checked);
});
$('#edition-comparison-rows').addEventListener('change', event => {
  if (event.target.dataset.editionIndex !== undefined) selectEdition(Number(event.target.dataset.editionIndex), event.target.checked);
});
$('#close-edition-comparison').onclick = () => {
  const previous = state.comparedEdition;
  activeSearchTab().comparedEdition = null;
  renderComparison();
  $(`[data-edition-group="${previous}"]`)?.focus();
};
$('#book-grid').addEventListener('click', event => {
  const later = event.target.closest('[data-later-index]');
  if (later) {
    const book = state.books[Number(later.dataset.laterIndex)];
    if (book) task(later, () => updateSavedSearch(isSavedForLater(book)
      ? { action: 'remove', url: book.url.split(/[?#]/)[0], format: book.format || '' }
      : { action: 'save', book }));
    return;
  }
  const details = event.target.closest('[data-search-book-index]');
  if (details) {
    showSearchBookDetails(state.books[Number(details.dataset.searchBookIndex)]);
    return;
  }
  const compare = event.target.closest('[data-edition-group]');
  if (compare) {
    activeSearchTab().comparedEdition = Number(compare.dataset.editionGroup);
    renderComparison(true);
    return;
  }
  const button = event.target.closest('[data-download-index]');
  if (button) task(button, async () => {
    await addBooks([state.books[Number(button.dataset.downloadIndex)]]);
    await refresh();
  });
});
bindBookMenus($('#book-grid'), '[data-result-index]', card => {
  const download = card.querySelector('[data-download-index]');
  const compare = card.querySelector('[data-edition-group]');
  return [
    { label: tr('下载'), icon: 'download', disabled: download.disabled, run: () => download.click() },
    { label: tr('查看详情'), icon: 'bookopen', run: () => card.querySelector('.book-cover-link').click() },
    { label: isSavedForLater(state.books[Number(card.dataset.resultIndex)]) ? tr('取消收藏') : tr('稍后下载'),
      icon: 'layers', run: () => card.querySelector('[data-later-index]').click() },
    ...(compare ? [{ label: tr('比较版本'), icon: 'layers', run: () => compare.click() }] : []),
  ];
});

const searchBookDialog = $('#search-book-dialog');
let searchBookDetail;

function closeSearchBookDetails() {
  searchBookDetail?.request?.abort();
  searchBookDetail = undefined;
  if (searchBookDialog.open) searchBookDialog.close();
}

function showSearchBookDetails(book) {
  if (!book || searchBookDialog.open) return;
  closeSearchBookDetails();
  const tab = activeSearchTab();
  searchBookDetail = { book, tab, revision: tab.revision, scrollY: window.scrollY };
  const cover = coverUrl(book.cover);
  const format = escapeHtml(book.format || tr('未知格式'));
  const metadata = [languages[book.language] || book.language, book.year, book.size].filter(Boolean).map(escapeHtml).join(' · ');
  $('#search-book-details').innerHTML = tr`<div class="library-book-summary">
    <div class="library-cover-art"><span class="library-cover-placeholder">暂无封面</span>
      ${cover ? `<img class="library-cover-image" src="${escapeHtml(cover)}" alt="" referrerpolicy="no-referrer">` : ''}
    </div>
    <div class="library-book">
      <h2 id="search-book-title">${escapeHtml(book.title)}</h2>
      <p id="search-book-author">${authorSearchButton(book.author)}</p>
      ${metadata ? `<p>${metadata}</p>` : ''}
      <p id="search-book-publisher" hidden></p><p id="search-book-isbn" hidden></p>
      <span class="format-tag" data-format="${format}">${format}</span>${localEditionBadge(book)}
    </div>
  </div>`;
  const image = $('#search-book-details img');
  if (image) {
    const loaded = () => image.classList.add('loaded');
    image.addEventListener('load', loaded, { once: true });
    if (image.complete && image.naturalWidth) loaded();
  }
  const source = $('#search-book-source');
  const url = coverUrl(book.url);
  source.hidden = !url;
  if (url) source.href = url; else source.removeAttribute('href');
  $('#search-book-description').hidden = true;
  notice('#search-book-download-status', '');
  searchBookDialog.showModal();
  void loadSearchBookDetails();
}

function isCurrentSearchBookDetail(detail) {
  return searchBookDialog.open && searchBookDetail === detail && activeSearchTab() === detail.tab && detail.tab.revision === detail.revision;
}

async function loadSearchBookDetails() {
  const detail = searchBookDetail;
  if (!detail || detail.request) return;
  const request = new AbortController();
  detail.request = request;
  $('#search-book-retry').hidden = true;
  notice('#search-book-request-status', tr('正在读取书籍资料…'));
  try {
    const { details } = await api('search/book-details', { url: detail.book.url }, AbortSignal.any([request.signal, AbortSignal.timeout(45_000)]));
    if (!isCurrentSearchBookDetail(detail)) return;
    if (details.authors?.length && (details.authors.length > 1 || details.authors[0] !== detail.book.author)) {
      const author = $('#search-book-author');
      const focused = author.contains(document.activeElement);
      author.innerHTML = details.authors.map(authorSearchButton).join('、');
      if (focused) author.querySelector('button')?.focus({ preventScroll: true });
    }
    const publisher = $('#search-book-publisher');
    const isbn = $('#search-book-isbn');
    publisher.textContent = details.publisher ? tr`出版社 ${details.publisher}` : '';
    isbn.textContent = details.isbn ? `ISBN ${details.isbn}` : '';
    publisher.hidden = !details.publisher;
    isbn.hidden = !details.isbn;
    $('#search-book-description p').textContent = details.description || '';
    $('#search-book-description').hidden = !details.description;
    notice('#search-book-request-status', '');
  } catch {
    if (!isCurrentSearchBookDetail(detail)) return;
    notice('#search-book-request-status', tr('暂时无法读取补充资料。'), true);
    $('#search-book-retry').hidden = false;
  } finally {
    detail.request = undefined;
  }
}

searchBookDialog.addEventListener('close', () => {
  if (searchBookDialog.open) return;
  const detail = searchBookDetail;
  closeSearchBookDetails();
  // The queue notice above the results may have appeared while the dialog was open.
  if (detail && detail.tab === activeSearchTab() && detail.revision === detail.tab.revision)
    window.scrollTo(0, detail.scrollY);
});
$('#search-book-retry').onclick = loadSearchBookDetails;
$('#search-book-download').onclick = event => {
  const detail = searchBookDetail;
  if (!detail) return;
  void task(event.currentTarget, async () => {
    try {
      await addBooks([detail.book], result => {
        if (isCurrentSearchBookDetail(detail)) notice('#search-book-download-status', workflowResultText('search-ready', result));
      });
      await refresh();
    } catch (error) {
      if (!isCurrentSearchBookDetail(detail)) throw error;
      notice('#search-book-download-status', serviceText(error.message), true);
    }
  });
};
$('#view-search').addEventListener('click', event => {
  const author = event.target.closest('[data-author-query]');
  if (!author) return;
  closeSearchBookDetails();
  openSearchTab(author.dataset.authorQuery);
});

$('#select-all').onchange = event => {
  const checked = event.target.checked;
  state.books.forEach(book => setEditionSelected(book, checked));
  $$('#book-grid [data-book-index]').forEach(input => {
    input.checked = checked;
    input.closest('.book-card').classList.toggle('selected', checked);
  });
  selection();
};
const searchTabList = $('#search-tabs');
const searchTabPanel = $('#search-tab-panel');
const searchQuery = $('#query');
// Clear inherited choices when editing the keyword, before the user picks new filters.
// The submitted request remains unchanged for pagination and retries.
searchQuery.addEventListener('input', () => {
  const tab = activeSearchTab();
  if (!tab.appliedFilters || searchQuery.value.trim() === tab.lastAttempt?.request.query) return updateSearchDraft();
  for (const field of searchFilters.querySelectorAll('[name]')) {
    if (Object.hasOwn(tab.appliedFilters, field.name)) field.value = '';
  }
  tab.appliedFilters = null;
  summarizeFilters();
});
let savedSearch = { later: [], history: [] };
let savedWrites = Promise.resolve();
function isSavedForLater(book) {
  const url = book.url.split(/[?#]/)[0];
  return savedSearch.later.some(b => b.url === url && b.format === (book.format || ''));
}
function refreshSavedBooks() {
  for (const button of $$('[data-later-index]')) {
    const book = state.books[Number(button.dataset.laterIndex)];
    if (!book) continue;
    const saved = isSavedForLater(book);
    button.title = saved ? tr('取消收藏') : tr('稍后下载');
    button.setAttribute('aria-label', button.title + ' · ' + book.title);
    button.setAttribute('aria-pressed', String(saved));
  }
  $('#show-later').textContent = tr('稍后下载') + (savedSearch.later.length ? ' · ' + savedSearch.later.length : '');
}
function renderSavedSearch() {
  refreshSavedBooks();
  const history = $('#recent-searches');
  history.hidden = !savedSearch.history.length || !!activeSearchTab().search;
  history.replaceChildren();
  for (const term of savedSearch.history) {
    const pill = document.createElement('span');
    const run = document.createElement('button'), forget = document.createElement('button');
    run.type = forget.type = 'button';
    run.className = forget.className = 'text-button';
    run.textContent = run.title = term;
    run.onclick = () => { searchQuery.value = term; $('#search-form').requestSubmit(); };
    forget.textContent = '×';
    forget.setAttribute('aria-label', tr('删除搜索记录') + ' · ' + term);
    forget.onclick = () => task(forget, () => updateSavedSearch({ action: 'forget', term }));
    pill.append(run, forget);
    history.append(pill);
  }
  if (savedSearch.history.length) {
    const clear = document.createElement('button');
    clear.className = 'text-button';
    clear.textContent = tr('清除历史');
    clear.onclick = () => task(clear, () => updateSavedSearch({ action: 'clear' }));
    history.append(clear);
  }
  if ($('#later-dialog').open) renderLater();
}
function updateSavedSearch(change) {
  const save = savedWrites.then(async () => {
    savedSearch = await api('search/shelf', change);
    renderSavedSearch();
  });
  savedWrites = save.catch(() => {});
  return save;
}
function renderLater() {
  const list = $('#later-list');
  list.replaceChildren();
  if (!savedSearch.later.length) list.textContent = tr('点击搜索结果中的爱心，收藏到这里。');
  for (const book of savedSearch.later) {
    const row = document.createElement('div'), info = document.createElement('div'), meta = document.createElement('small');
    row.className = 'later-row';
    info.textContent = book.title;
    meta.textContent = [book.author, book.format, book.year, book.size].filter(Boolean).join(' · ');
    const badge = document.createElement('span');
    badge.dataset.knownEdition = editionKey(book);
    badge.hidden = !isKnownEdition(book);
    badge.textContent = (meta.textContent ? ' · ' : '') + tr('本地已有');
    meta.append(badge);
    info.append(meta);
    const open = document.createElement('button'), remove = document.createElement('button');
    open.className = remove.className = 'text-button';
    const same = new URL(book.url).origin === state.app?.settings.site;
    open.textContent = same ? tr('查看详情') : tr('按书名重新查找');
    open.onclick = () => {
      $('#later-dialog').close();
      if (same) showSearchBookDetails(book); else openSearchTab(book.title.slice(0, 300));
    };
    remove.textContent = tr('取消收藏');
    remove.onclick = () => task(remove, () => updateSavedSearch({ action: 'remove', url: book.url, format: book.format }));
    row.append(info, open, remove);
    list.append(row);
  }
}
$('#show-later').onclick = async () => {
  await savedWrites;
  renderLater();
  if (!$('#later-dialog').open) $('#later-dialog').showModal();
  await checkKnownEditions(savedSearch.later);
};
$('#close-later').onclick = () => $('#later-dialog').close();
savedWrites = api('search/shelf').then(data => {
  savedSearch = data;
  renderSavedSearch();
}).catch(error => toast(error.message, true));

function saveSearchTabView() {
  const tab = activeSearchTab();
  tab.draft = { query: searchQuery.value, filters: filters('#search-filters') };
  tab.filtersOpen = !searchFilters.hidden;
  tab.scrollY = window.scrollY;
}

function renderSearchTabs(focus = false) {
  const active = activeSearchTab();
  searchTabList.innerHTML = searchTabs.map(tab => {
    const selected = tab === active;
    const title = escapeHtml(tab.lastAttempt?.request.query || tab.draft.query.trim() || tr('新搜索'));
    return tr`<div class="search-tab-item" role="presentation">
      <button type="button" class="search-tab" id="search-tab-${tab.id}" role="tab" aria-selected="${selected}" aria-controls="search-tab-panel" tabindex="${selected ? 0 : -1}" data-search-tab="${tab.id}" title="${title}">${title}</button>
      <button type="button" class="search-tab-close" data-close-search-tab="${tab.id}" tabindex="-1" aria-label="关闭搜索页签：${title}" title="关闭页签">×</button>
    </div>`;
  }).join('');
  const button = $(`#search-tab-${active.id}`);
  searchTabPanel.setAttribute('aria-labelledby', button.id);
  if (focus) button.focus({ preventScroll: true });
  const bounds = searchTabList.getBoundingClientRect();
  const item = button.parentElement.getBoundingClientRect();
  if (item.left < bounds.left) searchTabList.scrollLeft += item.left - bounds.left;
  else if (item.right > bounds.right) searchTabList.scrollLeft += item.right - bounds.right;
}

function renderSearchStatus(tab) {
  const { search: request, searching, books, selected, page, hasNext, error, warning, ready } = tab;
  $('#results-toolbar').hidden = !request;
  $('#results-toolbar .result-actions').hidden = !books.length && !selected.size;
  $('#results-title').textContent = request ? tr`“${request.query}” 的搜索结果` : tr('搜索结果');
  const applied = request?.filters;
  $('#results-meta').textContent = request ? [tr`本页 ${books.length} 个版本`, applied.format || tr('全部格式'),
    languages[applied.language], applied.yearFrom && tr('从 ') + applied.yearFrom,
    applied.yearTo && tr('至 ') + applied.yearTo].filter(Boolean).join(' · ') : '';
  updateSearchDraft();
  $('#recent-searches').hidden = !!request || !savedSearch.history.length;
  $('#search-empty').hidden = !request || searching || !!error || !!books.length;
  $('#pagination').hidden = !request || (!books.length && page === 1 && !hasNext);
  $('#page-number').textContent = request ? tr`第 ${page} 页` : '';
  $('#search-submit').disabled = searching;
  $('#search-submit').textContent = searching ? tr('正在搜索…') : tr('搜索');
  $('#prev-page').disabled = searching || page <= 1;
  $('#next-page').disabled = searching || !hasNext;
  $('#search-recovery').hidden = searching || !(error || warning);
  $('#search-open-login').hidden = !tab.recovery?.login;
  $('#search-show-notice').hidden = !tab.recovery?.noticeId;
  $('#search-local').hidden = !tab.recovery?.restricted;
  $('#retry-search').hidden = !!tab.recovery?.restricted;
  const progress = state.app?.demo ? tr('正在查找示例书籍…') : tr('正在查找书籍…');
  notice('#search-message', searching ? progress : error || warning, !!error);
  if (ready) showWorkflowResult('search-ready', ready);
  else $('#search-ready').hidden = true;
}

function renderSearchTab(tab) {
  searchQuery.value = tab.draft.query;
  for (const field of searchFilters.querySelectorAll('[name]')) field.value = tab.draft.filters[field.name] ?? '';
  searchFilters.hidden = !tab.filtersOpen;
  filterToggle.setAttribute('aria-expanded', String(tab.filtersOpen));
  summarizeFilters();
  renderBooks();
  renderSearchStatus(tab);
  if (tab.books.length) void checkKnownEditions(tab.books);
}

function activateSearchTab(tab, focus = false) {
  if (tab !== activeSearchTab()) {
    if (!$('#view-search').hidden) saveSearchTabView();
    currentSearchTab = tab;
    renderSearchTab(tab);
    if (!$('#view-search').hidden) window.scrollTo(0, tab.scrollY);
  }
  renderSearchTabs(focus);
}

function openSearchTab(query = '') {
  view('search');
  const keyword = String(query).trim();
  const active = activeSearchTab();
  const reuse = keyword && searchTabs.length === 1 && !active.lastAttempt
    && !searchQuery.value.trim() && !Object.values(filters('#search-filters')).some(Boolean);
  const tab = reuse ? active : makeSearchTab();
  if (!reuse) searchTabs.push(tab);
  activateSearchTab(tab);
  searchQuery.value = keyword;
  searchQuery.focus({ preventScroll: true });
  if (keyword) void search(1, true);
  return tab;
}

function cancelSearch(tab) {
  tab.revision++;
  tab.requestController?.abort();
  tab.requestController = null;
  tab.searching = false;
  syncMirrorButtons();
}

function closeSearchTab(tab) {
  const index = searchTabs.indexOf(tab);
  searchTabs.splice(index, 1);
  cancelSearch(tab);
  if (!searchTabs.length) searchTabs.push(makeSearchTab());
  const next = tab === activeSearchTab() ? searchTabs[index] || searchTabs.at(-1) : activeSearchTab();
  activateSearchTab(next, true);
}

searchTabList.onclick = event => {
  const close = event.target.closest('[data-close-search-tab]');
  if (close) {
    closeSearchTab(searchTabs.find(tab => tab.id === close.dataset.closeSearchTab));
    return;
  }
  const button = event.target.closest('[data-search-tab]');
  if (button) activateSearchTab(searchTabs.find(tab => tab.id === button.dataset.searchTab), true);
};
searchTabList.onkeydown = event => {
  const tab = searchTabs.find(item => item.id === event.target.dataset.searchTab);
  if (!tab) return;
  if (event.key === 'Delete') {
    event.preventDefault();
    closeSearchTab(tab);
    return;
  }
  const index = searchTabs.indexOf(tab);
  const destination = { ArrowLeft: index - 1, ArrowRight: index + 1, Home: 0, End: searchTabs.length - 1 }[event.key];
  if (destination === undefined) return;
  event.preventDefault();
  activateSearchTab(searchTabs[(destination + searchTabs.length) % searchTabs.length], true);
};
$('#new-search-tab').onclick = () => openSearchTab();
renderSearchTabs();

function resetSearchResults(tab) {
  cancelSearch(tab);
  tab.search = null;
  tab.books = [];
  tab.selected.clear();
  tab.page = 1;
  tab.hasNext = false;
  tab.pageUrls.clear();
  tab.comparedEdition = null;
  tab.editionGroups.clear();
  tab.lastAttempt = null;
  tab.appliedFilters = null;
  tab.warning = '';
  tab.error = '';
  tab.recovery = null;
  tab.ready = null;
  tab.addingSelection = false;
}

function resetAllSearchResults() {
  searchCoverCache.clear();
  for (const tab of searchTabs) {
    resetSearchResults(tab);
    tab.scrollY = 0;
  }
  closeSearchBookDetails();
  const tab = activeSearchTab();
  renderSearchTabs();
  renderBooks();
  renderSearchStatus(tab);
}

async function search(page = 1, fresh = false, previousRequest) {
  const tab = activeSearchTab();
  if (tab.searching) return;
  const request = previousRequest || (fresh ? { query: searchQuery.value.trim(), filters: filters('#search-filters') } : tab.search);
  if (!request?.query) return;
  if (fresh) {
    resetSearchResults(tab);
    tab.appliedFilters = { ...request.filters };
  }
  const pageUrl = tab.pageUrls.get(page);
  const revision = tab.revision;
  const controller = new AbortController();
  tab.requestController = controller;
  tab.searching = true;
  syncMirrorButtons();
  tab.lastAttempt = { request, page, fresh };
  tab.comparedEdition = null;
  tab.error = '';
  tab.recovery = null;
  if (fresh) {
    renderSearchTabs();
    renderBooks();
  } else renderComparison();
  renderSearchStatus(tab);
  let booksUpdated = false;
  try {
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(120_000)]);
    const result = await api('search', { ...request, page, pageUrl }, signal);
    if (tab.revision !== revision) return;
    if (fresh && page === 1) void updateSavedSearch({ action: 'search', term: request.query })
      .catch(error => toast(error.message, true));
    tab.search = request;
    tab.books = result.books;
    tab.page = result.page;
    tab.hasNext = result.hasNext;
    if (result.previousPageUrl && tab.page > 1) tab.pageUrls.set(tab.page - 1, result.previousPageUrl);
    if (result.nextPageUrl) tab.pageUrls.set(tab.page + 1, result.nextPageUrl);
    else tab.pageUrls.delete(tab.page + 1);
    tab.warning = serviceText(result.warning) || '';
    tab.editionGroups.clear();
    tab.books.forEach((book, index) => {
      const key = titleAuthorKey(book);
      if (!key) return;
      if (!tab.editionGroups.has(key)) tab.editionGroups.set(key, []);
      tab.editionGroups.get(key).push(index);
    });
    booksUpdated = true;
  } catch (error) {
    if (tab.revision === revision) {
      tab.error = serviceText(error.message);
      const restricted = error.code === 'SITE_ACCESS_DENIED' || error.code === 'SITE_RATE_LIMITED';
      tab.recovery = restricted ? { restricted, noticeId: error.noticeId } : { login: error.needsUser === true };
    }
  } finally {
    if (tab.revision === revision) {
      tab.searching = false;
      syncMirrorButtons();
      tab.requestController = null;
      if (tab.recovery?.restricted || (booksUpdated && state.app?.browserSession?.searchAccess)) checkOnReturn();
      if (tab === activeSearchTab()) {
        if (booksUpdated) {
          renderBooks();
          void checkKnownEditions(tab.books);
        }
        renderSearchStatus(tab);
      }
    }
  }
}
$('#search-form').onsubmit = event => { event.preventDefault(); void search(1, true); };
$('#retry-search').onclick = () => {
  const tab = activeSearchTab();
  const attempt = tab.lastAttempt;
  if (attempt) void search(attempt.page, attempt.fresh && !tab.search, attempt.request);
};
$('#search-open-login').onclick = () => void openLoginBrowser();
$('#search-show-notice').onclick = () => {
  const tab = activeSearchTab();
  const recovery = tab.recovery;
  if (!recovery?.noticeId) return;
  void task($('#search-show-notice'), async () => {
    const { shown } = await api('browser/search-notice', { noticeId: recovery.noticeId });
    if (!shown && tab.recovery === recovery) {
      recovery.noticeId = null;
      if (tab === activeSearchTab()) {
        renderSearchStatus(tab);
        toast(tr('原提示页已关闭或发生变化。未重新提交搜索。'), true);
      }
    }
  });
};
$('#search-local').onclick = () => {
  const tab = activeSearchTab();
  if (!tab.recovery?.restricted || !tab.lastAttempt) return;
  view('library');
  $('#local-library-query').value = tab.lastAttempt.request.query;
  $('#local-library-search').requestSubmit();
  $('#local-library-query').focus();
};
$('#prev-page').onclick = () => search(activeSearchTab().page - 1);
$('#next-page').onclick = () => search(activeSearchTab().page + 1);

async function addBooks(books, onResult) {
  const tab = activeSearchTab();
  const revision = tab.revision;
  const result = await api('queue/add', { books });
  onResult?.(result);
  if (tab.revision !== revision) return false;
  tab.ready = result;
  if (tab === activeSearchTab()) showWorkflowResult('search-ready', result);
  return result;
}

$('#download-selected').onclick = async () => {
  const tab = activeSearchTab();
  const submitted = [...tab.selected.values()];
  if (tab.addingSelection || !submitted.length) return;
  const revision = tab.revision;
  tab.addingSelection = true;
  selection();
  try {
    const result = await addBooks(submitted);
    if (result) {
      const failed = new Set(result.failedUrls);
      for (const book of submitted) {
        if (tab.selected.get(book.id) === book && !failed.has(book.url)) tab.selected.delete(book.id);
      }
      if (tab === activeSearchTab()) {
        renderBooks();
        renderSearchStatus(tab);
      }
    }
    await refresh();
  } catch (error) {
    if (tab === activeSearchTab() && tab.revision === revision) toast(serviceText(error.message), true);
  } finally {
    if (tab.revision === revision) {
      tab.addingSelection = false;
      if (tab === activeSearchTab()) selection();
    }
  }
};
const sidebarStatus = $('#sidebar-status');
const sidebarStatusText = $('#sidebar-status-text');
const loginButtons = [$('#login'), $('#settings-login')];
const [loginButton] = loginButtons;
const checkSessionButtons = [$('#settings-recheck')];
const settingsAccountStatus = $('#settings-account-status');
const sessionLabels = {
  checking: { label: tr('正在检查账号'), tone: 'neutral', detail: tr('正在检查已保存的登录会话。') },
  saved: { label: tr('上次已登录'), tone: 'neutral', detail: tr('浏览器已关闭。点「检查登录状态」重新核验。') },
  unreachable: { label: tr('连接检查失败'), tone: 'attention', detail: tr('登录页暂时无法打开。请检查网络，或到「诊断」检查站点连接。'), reconnect: true },
  'logged-in': { label: tr('正常运行'), tone: 'ok', detail: tr('本地服务已连接，账号已确认登录。') },
  'search-denied': { label: tr('搜索被拒绝'), tone: 'attention', detail: tr('账号页显示已登录，但站点拒绝了上次搜索。请保留参考编号和发生时间，联系站点复核。') },
  'search-limited': { label: tr('搜索频率受限'), tone: 'attention', detail: tr('账号页显示已登录，但站点限制了搜索频率。请稍后再试。') },
  'login-required': { label: tr('请登录账号'), tone: 'login', detail: tr('点击打开专用浏览器并登录账号。'), action: 'login' },
  verification: { label: tr('请完成验证'), tone: 'attention', detail: tr('点击打开专用浏览器，按网站提示完成验证。'), action: 'login' },
  denied: { label: tr('站点拒绝访问'), tone: 'attention', detail: tr('请用普通浏览器打开同一站点首页对照。若能打开，稍后点「重新连接」。若仍被拒，请保留页面参考编号并联系站点。'), reconnect: true },
  'rate-limited': { label: tr('访问频率受限'), tone: 'attention', detail: tr('站点返回 HTTP 429。请稍后再连接，避免连续刷新。'), reconnect: true },
  'not-open': { label: tr('待检查账号'), tone: 'neutral', detail: tr('请先打开专用浏览器，完成登录后返回这里。') },
  busy: { label: tr('待检查账号'), tone: 'neutral', detail: tr('专用浏览器正在处理任务，稍后会重新检查。') },
  unconfirmed: { label: tr('待检查账号'), tone: 'neutral', detail: tr('在专用浏览器中登录后返回应用，可在账号设置中检查登录状态。') },
  'site-unverified': { label: tr('站点待核验'), tone: 'attention', detail: tr('请在「账号」核对当前地址。') },
  demo: { label: tr('演示模式'), tone: 'neutral', detail: tr('演示模式可直接体验界面。') },
  disconnected: { label: tr('服务连接异常'), tone: 'error', detail: tr('无法连接本地服务，请重新打开应用。') },
};
let serviceConnected;
let sessionStatus = 'unconfirmed';
let sessionRevision = 0;
let lastSessionCheck = 0;
let sessionCheck;

function sessionLabel(key) {
  const access = key === 'logged-in' && state.app?.browserSession?.searchAccess;
  if (access === 'denied') return sessionLabels['search-denied'];
  if (access === 'rate-limited') return sessionLabels['search-limited'];
  return sessionLabels[key];
}

function renderSidebarStatus() {
  const siteUnverified = state.app?.siteTrust && !['verified', 'demo'].includes(state.app.siteTrust.status);
  const key = serviceConnected === false ? 'disconnected' : state.app?.demo ? 'demo' : siteUnverified ? 'site-unverified' : sessionStatus;
  const { label, tone, detail, action, reconnect } = sessionLabel(key);
  if (sidebarStatusText.textContent !== label) sidebarStatusText.textContent = label;
  sidebarStatus.dataset.tone = tone;
  if (action) sidebarStatus.dataset.action = action;
  else delete sidebarStatus.dataset.action;
  const needsLogin = reconnect || action === 'login' || key === 'not-open' || key === 'unconfirmed';
  loginButton.hidden = !needsLogin;
  if (!pendingButtons.has(loginButton)) {
    const prompt = reconnect ? tr('重新连接') : key === 'verification' ? tr('前往验证') : '';
    loginButton.textContent = prompt || tr('登录账号');
    $('#settings-login').textContent = prompt || tr('打开登录浏览器 ↗');
  }
  sidebarStatus.title = detail + tr(' 查看账号');
  const accountLabel = key === 'logged-in' ? tr('已登录') : label;
  const accountText = tr`账号状态 · ${accountLabel}`;
  if (settingsAccountStatus.textContent !== accountText) settingsAccountStatus.textContent = accountText;
  settingsAccountStatus.dataset.tone = tone;
  const browser = state.app?.browserSession;
  const browserState = browser && ['saved', 'not-open', 'unconfirmed'].includes(key)
    ? `${browser.browser || tr('浏览器')} · ${browser.open ? tr('已打开') : tr('未打开')}${locale === 'en' ? '. ' : '。'}` : '';
  $('#browser-session').textContent = browserState + detail;
  $('#account-diagnostics').hidden = !reconnect;
  setDisabled('#settings-login', key === 'site-unverified' || pendingButtons.has(loginButton));
  setDisabled('#settings-recheck', pendingButtons.has(loginButton));
}

function invalidateSessionStatus() {
  sessionRevision++;
  lastSessionCheck = 0;
  sessionStatus = 'unconfirmed';
  renderSidebarStatus();
}

function previouslyLoggedIn(status) {
  return status === 'logged-in' || status === 'saved';
}

function checkAccount({ force = false, manual = false } = {}) {
  if (!serviceConnected || !state.app || state.app.demo || pendingButtons.has(loginButton)) return;
  if (!manual && !state.app.browserSession?.open) return;
  if (sessionCheck?.revision === sessionRevision) return sessionCheck.promise;
  if (!force && Date.now() - lastSessionCheck < 15_000) return;
  lastSessionCheck = Date.now();
  const revision = sessionRevision;
  const previous = sessionStatus;
  if (manual) {
    sessionStatus = 'checking';
    renderSidebarStatus();
  }
  const promise = api('browser/session', undefined, AbortSignal.timeout(5000))
    .then(result => manual && ['not-open', 'no-page', 'unreachable'].includes(result.status) && revision === sessionRevision
      ? api('browser/session', {}, AbortSignal.timeout(30000)) : result)
    .then(({ status }) => {
      if (revision !== sessionRevision) return;
      const account = Object.hasOwn(sessionLabels, status) && status !== 'demo' && status !== 'disconnected' ? status : 'unconfirmed';
      // An in-flight browser task is inconclusive. Preserve the last verified result.
      const justClosed = account === 'not-open' && previouslyLoggedIn(previous) &&
        state.app.siteTrust?.status === 'verified';
      sessionStatus = account === 'busy' ? previous : justClosed ? 'saved' : account;
      renderSidebarStatus();
      return sessionLabel(justClosed ? 'saved' : account);
    })
    .catch(() => {
      if (revision !== sessionRevision) return;
      sessionStatus = 'unconfirmed';
      renderSidebarStatus();
      return sessionLabels.unconfirmed;
    })
    .finally(() => { if (sessionCheck?.promise === promise) sessionCheck = null; });
  sessionCheck = { revision, promise };
  return promise;
}

for (const button of checkSessionButtons) {
  button.onclick = () => task(button, async () => {
    if (!serviceConnected) await refresh();
    const result = await checkAccount({ force: true, manual: true });
    if (result) toast(result.detail, result.tone === 'attention' || result.tone === 'login');
  });
}

async function openLoginBrowser() {
  if (pendingButtons.has(loginButton)) return;
  await task(loginButton, async () => {
    syncMirrorButtons();
    const previousStatus = sessionStatus;
    invalidateSessionStatus();
    const revision = sessionRevision;
    for (const button of loginButtons) {
      button.textContent = tr('正在打开…');
      button.disabled = true;
    }
    try {
      const result = await api('login', {});
      toast(serviceText(result.message), !!sessionLabels[result.status]?.reconnect);
      await refresh();
      if (sessionStatus === 'unconfirmed' && Object.hasOwn(sessionLabels, result.status)) sessionStatus = result.status;
    } catch (error) {
      if (revision === sessionRevision && serviceConnected) {
        sessionStatus = previousStatus;
        renderSidebarStatus();
      }
      throw error;
    }
  });
  renderSidebarStatus();
  void checkAccount({ force: true });
}

for (const button of loginButtons) button.onclick = () => void openLoginBrowser();
$('#account-diagnostics').onclick = () => {
  $('[data-settings="diagnostics-title"]').click();
  $('#check-environment').focus();
};
sidebarStatus.onclick = () => {
  if (sidebarStatus.dataset.action === 'login') void openLoginBrowser();
  else {
    view('settings');
    $('[data-settings="site-settings-title"]').click();
    $('#settings-recheck').focus();
  }
};
$('#check-browser').onclick = () => task($('#check-browser'), async () => { const result = await api('browser/check', {}); toast(serviceText(result.message)); await refresh(); });

const textBooklist = installTextBooklist({
  current: () => state.app?.matching,
  commit(result) {
    if (!state.app) return;
    matchingRevision++;
    state.app.matching = result;
  },
  showWorkflowResult, refresh, api, task, setDisabled, notice, toast, filters, escapeHtml,
  editionKey, isKnownEdition, checkKnownEditions, editionMetadata, localEditionBadge, statuses,
});

function bytes(value) {
  if (value >= 1024 ** 3) return (value / 1024 ** 3).toFixed(2) + ' GB';
  if (value >= 1024 ** 2) return (value / 1024 ** 2).toFixed(2) + ' MB';
  if (value >= 1024) return (value / 1024).toFixed(1) + ' KB';
  return Math.round(value) + ' B';
}
function remainingTime(seconds) {
  const minutes = Math.floor(seconds / 60);
  if (!minutes) return seconds + ' ' + tr('秒');
  if (minutes < 60) return minutes + ' ' + tr('分钟') + (seconds % 60 ? ' ' + seconds % 60 + ' ' + tr('秒') : '');
  return Math.floor(minutes / 60) + ' ' + tr('小时') + (minutes % 60 ? ' ' + minutes % 60 + ' ' + tr('分钟') : '');
}
function transferSpeed(job) {
  const p = job.progress;
  return job.status === 'running' && Number.isFinite(p?.speed) && p.speed > 0 && (!p.totalBytes || p.receivedBytes < p.totalBytes)
    ? p.speed : 0;
}
function fileProgress(job) {
  const p = job.progress;
  const running = job.status === 'running';
  const retained = !running && ['queued', 'failed'].includes(job.status) && p?.receivedBytes > 0 && p.saved === true;
  if (!running && !retained) return '';
  const received = Number.isFinite(p?.receivedBytes) ? Math.max(0, p.receivedBytes) : 0;
  const total = Number.isFinite(p?.totalBytes) && p.totalBytes > 0 ? p.totalBytes : 0;
  const percent = total && Number.isFinite(p?.percent) ? Math.max(0, Math.min(100, p.percent)) : null;
  const transfer = p?.transfer === 'internal' ? 'internal' : p?.transfer === 'browser' ? 'browser' : '';
  const mode = retained ? tr('已保留进度') : transfer === 'internal' ? tr('内置下载') : transfer === 'browser' ? tr('浏览器传输') : '';
  const size = received || total ? bytes(received) + (total ? ' / ' + bytes(total) : tr(' · 总大小未知'))
    : p?.transferStarted ? tr('文件传输已开始，正在等待进度…') : tr('等待文件传输…');
  const speed = transferSpeed(job);
  const eta = speed && total ? tr('约剩') + ' ' + remainingTime(Math.ceil((total - received) / speed)) : '';
  const value = size + (percent === null ? '' : ' · ' + percent + '%');
  const metrics = [mode, value, speed && bytes(speed) + '/s', eta].filter(Boolean);
  return `<div class="file-progress" data-transfer="${transfer}"${retained ? ' data-retained' : ''}>
    <progress max="100" ${percent === null ? '' : `value="${percent}"`} aria-label="${escapeHtml(tr('当前文件下载进度') + ' · ' + job.book.title)}" aria-valuetext="${escapeHtml(metrics.join(' · '))}"></progress>
    <span>${mode ? `<b class="file-method">${mode}</b>` : ''}<b class="file-size">${escapeHtml(size)}${percent === null ? '' : `<strong> · ${percent}%</strong>`}</b>${speed ? `<b class="file-rate">${bytes(speed)}/s</b>` : ''}${eta ? `<b>${eta}</b>` : ''}</span>
  </div>`;
}
function overallProgress(summary, title) {
  if (!summary?.total) return '';
  return tr`<div class="progress-panel"><div class="progress-heading"><strong>${escapeHtml(title)}</strong><span>已处理 ${summary.finished} / ${summary.total} · ${summary.percent}%</span></div><progress max="${summary.total}" value="${summary.finished}" aria-label="${escapeHtml(title)}处理进度"></progress><p>成功 ${summary.completed} · 失败 ${summary.failed} · 等待 ${summary.queued} · 正在下载 ${summary.running}${summary.cancelled ? tr` · 已取消 ${summary.cancelled}` : ''}</p></div>`;
}
function websiteControls() {
  const job = state.app?.websiteBooklist;
  $('#website-results').hidden = !job || linkStale;
  const queue = state.app?.queue;
  const batch = queue?.batches?.find(item => item.id === job?.id);
  const pending = (batch?.queued || 0) + (batch?.running || 0);
  setDisabled('#import-website-booklist', !state.app || !!job?.running);
  $('#stop-website-booklist').hidden = !job?.running;
  $('#pause-website-downloads').hidden = !pending || batch?.state !== 'active';
  $('#resume-website-downloads').hidden = batch?.state !== 'paused';
  $('#resume-website-downloads').textContent = queue ? batchResumeLabel(queue) : tr('继续本书单');
  $('#website-download-gate').hidden = !queue?.paused || !pending;
  $('#website-download-gate span').textContent = queue?.autoPause
    ? queueControlState(queue).title : tr('总队列已暂停，请在下载管理中继续。');
  $('#cancel-website-downloads').hidden = !pending || batch?.state === 'cancelled';
  setDisabled('#download-website-selected', linkStale || !state.websiteSelected.size || !!job?.running);
  $('#download-website-selected').textContent = tr`下载所选（${state.websiteSelected.size}）`;
  $('#website-booklist-select-all').disabled = !job?.books.length;
  $('#website-booklist-select-all').checked = !!job?.books.length && state.websiteSelected.size === job.books.length;
  $('#website-booklist-select-all').indeterminate = !!state.websiteSelected.size && state.websiteSelected.size < (job?.books.length || 0);
}
function updateWebsiteSummary(job) {
  const start = (state.websitePage - 1) * 50;
  const known = job.books.slice(start, start + 50).filter(isKnownEdition).length;
  const label = job.running ? tr('正在读取') : job.complete ? tr('读取完成') : job.books.length ? tr('已保留部分结果') : tr('未读到书籍');
  $('#website-booklist-meta').textContent = [label, tr`${job.books.length} 本`, tr`已加载 ${job.pages} 批`, known && tr`本页 ${known} 本本地已有`].filter(Boolean).join(' · ');
}
function renderWebsiteBooklist(job) {
  if ($('#view-booklist').hidden) return;
  if (linkStale || !job) { websiteControls(); return; }
  if (job.id !== state.websiteId) {
    state.websiteId = job.id; state.websiteSelected.clear(); state.websiteSelectNew = true; state.websitePage = 1;
    $('#website-ready').hidden = true;
  }
  if (state.websiteSelectNew && job.books.length !== state.websiteSelected.size) {
    state.websiteSelected = new Set(job.books.map(book => book.id));
  }
  $('#website-booklist-title').textContent = job.title;
  const recovery = !job.running && !job.complete && job.books.length ? tr('可以确认已读取的书籍。') : '';
  notice('#website-booklist-message', [serviceText(job.error) || serviceText(job.warning) || (job.running ? serviceText(job.message) : ''), recovery].filter(Boolean).join(' '), !!job.error);
  const pages = Math.max(1, Math.ceil(job.books.length / 50));
  state.websitePage = Math.min(state.websitePage, pages);
  updateWebsiteSummary(job);
  const current = job.books.slice((state.websitePage - 1) * 50, state.websitePage * 50);
  const queue = state.app?.queue;
  const batch = queue?.batches?.find(batch => batch.id === job.id);
  const jobs = queue?.jobs || [];
  const relevant = new Map();
  for (const item of jobs) if (item.sources?.some(source => source.id === job.id)) relevant.set(item.book.url, item);
  const signature = JSON.stringify([job.id, queue?.paused, batch?.state, state.websitePage, current.map(book => {
    const item = relevant.get(book.url);
    return [book, state.websiteSelected.has(book.id), item?.id, item?.status, item?.paused, serviceText(item?.message), item?.progress];
  })]);
  if (signature !== websiteSignature) {
    websiteSignature = signature;
    const focusedBook = document.activeElement?.dataset.websiteBook;
    $('#website-booklist-books').innerHTML = current.length ? current.map((book, i) => {
      const task = relevant.get(book.url);
      return tr`<article class="website-book-row"${task ? ` data-queue-job="${escapeHtml(task.id)}"` : ''}><input type="checkbox" data-website-book="${escapeHtml(book.id)}" aria-label="选择 ${escapeHtml(book.title)}" ${state.websiteSelected.has(book.id) ? 'checked' : ''}><span class="row-number">${(state.websitePage - 1) * 50 + i + 1}</span><div class="row-body"><h3><a href="${escapeHtml(book.url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(book.title)}</a></h3><p>${escapeHtml([book.author, editionMetadata(book)].filter(Boolean).join(' · '))}</p>${localEditionBadge(book)}${task ? `<div class="queue-transfer">${websiteTaskDetails(task, batch, queue)}</div>` : ''}</div><span class="status-pill status-${task?.paused ? 'paused' : task?.status || 'pending'}">${task ? jobStatus(task, batch, queue) : tr('未加入队列')}</span></article>`;
    }).join('') : tr('<div class="empty-inline">尚未读取到书籍</div>');
    if (focusedBook) $('#website-booklist-books [data-website-book="' + CSS.escape(focusedBook) + '"]')?.focus({ preventScroll: true });
  }
  $('#website-booklist-progress').innerHTML = overallProgress(batch, tr('本书单下载进度'));
  $('#website-booklist-pagination').hidden = pages <= 1;
  $('#website-booklist-page').textContent = tr`${state.websitePage} / ${pages} 页`;
  $('#website-booklist-prev').disabled = state.websitePage <= 1; $('#website-booklist-next').disabled = state.websitePage >= pages;
  websiteControls();
  void checkKnownEditions(current);
}
let requestedLink;
function acceptWebsiteLink(job) {
  $('#website-booklist-url').value = job.url;
  linkStale = false;
  $('#website-changed').hidden = true;
}
function acceptWebsiteBooklist(job) {
  // An updated list may arrive over the event stream before the POST returns.
  if (requestedLink && job.url === requestedLink) acceptWebsiteLink(job);
  websiteRevision++;
  state.app.websiteBooklist = job;
  renderWebsiteBooklist(job);
}
$('#website-booklist-url').addEventListener('input', () => {
  linkRevision++;
  requestedLink = undefined;
  linkStale = true;
  state.websiteSelected.clear();
  state.websiteSelectNew = true;
  $('#website-changed').hidden = !state.app?.websiteBooklist;
  websiteControls();
});
$('#website-booklist-form').onsubmit = event => { event.preventDefault(); task($('#import-website-booklist'), async () => {
  if (!state.app) return;
  const draft = linkRevision;
  const revision = websiteRevision;
  const url = new URL($('#website-booklist-url').value.trim());
  url.search = ''; url.hash = '';
  requestedLink = url.href;
  try {
    const job = await api('booklist/import', { url: requestedLink });
    if (draft !== linkRevision) return;
    acceptWebsiteLink(job);
    if (revision === websiteRevision || state.app.websiteBooklist?.id !== job.id) acceptWebsiteBooklist(job);
    else renderWebsiteBooklist(state.app.websiteBooklist);
  } finally {
    if (draft === linkRevision) requestedLink = undefined;
  }
}); };
$('#stop-website-booklist').onclick = () => task($('#stop-website-booklist'), async () => { const result = await api('booklist/import-stop', {}); toast(serviceText(result.message)); });
$('#website-booklist-books').onchange = event => {
  const id = event.target.dataset.websiteBook; if (!id) return;
  websiteSignature = '';
  state.websiteSelectNew = false;
  if (event.target.checked) state.websiteSelected.add(id); else state.websiteSelected.delete(id);
  websiteControls();
};
$('#website-booklist-select-all').onchange = event => {
  state.websiteSelectNew = event.target.checked;
  state.websiteSelected = new Set(event.target.checked ? state.app.websiteBooklist.books.map(book => book.id) : []);
  renderWebsiteBooklist(state.app.websiteBooklist);
};
for (const [id, delta] of [['#website-booklist-prev', -1], ['#website-booklist-next', 1]]) $(id).onclick = () => { state.websitePage += delta; renderWebsiteBooklist(state.app.websiteBooklist); $('#website-booklist-title').scrollIntoView({ block: 'start' }); };
async function downloadWebsiteBooks() {
  if (linkStale) return;
  websiteControls();
  const job = state.app.websiteBooklist;
  const ids = [...state.websiteSelected];
  const result = await api('booklist/download', { booklistId: job.id, ids });
  if (state.app.websiteBooklist?.id === job.id) showWorkflowResult('website-ready', result);
  await refresh();
}
$('#download-website-selected').onclick = () => task($('#download-website-selected'), downloadWebsiteBooks);
$('#pause-website-downloads').onclick = () => task($('#pause-website-downloads'), async () => { await queueAction('batch-pause', state.app.websiteBooklist.id); toast(batchActionMessage('batch-pause')); });
$('#resume-website-downloads').onclick = () => task($('#resume-website-downloads'), async () => { await queueAction('batch-resume', state.app.websiteBooklist.id); toast(batchActionMessage('batch-resume')); });
$('#cancel-website-downloads').onclick = () => task($('#cancel-website-downloads'), async () => { await queueAction('batch-cancel', state.app.websiteBooklist.id); toast(tr('已取消当前书单，下载记录仍保留')); });

$('#go-download-controls').onclick = () => { view('queue'); $('#queue-control-panel').scrollIntoView({ block: 'start' }); };

function batchActionMessage(action) {
  if (action === 'batch-resume') return state.app.queue.paused ? tr('已解除本书单暂停。总队列仍暂停，请点击顶部“继续全部下载”。') : tr('已继续本书单，其他暂停书单不受影响。');
  if (action === 'batch-pause') return tr('仅本书单已暂停，其他书单状态不变。');
  return tr('书单状态已更新');
}
const queuePageSize = 100;
const queuePages = new Map();
let queueFilter = 'all';
let queueJobsById = new Map();
let runningJobs = [];
let completionReviewBatch = null;
let pendingCompletion = null;
let completionSignature = '';

function queuePage(jobs, key, renderRow, filter = queueFilter) {
  const filtered = filter === 'all' ? jobs : jobs.filter(job =>
    filter === 'paused' ? job.status === 'queued' && job.paused : job.status === filter);
  if (!filtered.length) return tr('<div class="empty-inline">没有符合当前条件的任务</div>');
  const total = Math.ceil(filtered.length / queuePageSize);
  const page = Math.min(queuePages.get(key) || 1, total);
  const start = (page - 1) * queuePageSize;
  const rows = filtered.slice(start, start + queuePageSize).map((job, index) => renderRow(job, start + index)).join('');
  if (total <= 1) return rows;
  const pageKey = escapeHtml(key);
  return rows + tr`<div class="queue-pagination">
    <button type="button" class="button" data-queue-page="${pageKey}" data-page="${page - 1}" ${page === 1 ? 'disabled' : ''}>上一页</button>
    <span>第 ${page} / ${total} 页 · ${filtered.length} 本</span>
    <button type="button" class="button" data-queue-page="${pageKey}" data-page="${page + 1}" ${page === total ? 'disabled' : ''}>下一页</button>
  </div>`;
}

function transferDetails(job, batch, queue, compact = false) {
  if (compact) return `<p>${escapeHtml(queuedJobMessage(job, batch, queue, true))}</p>${fileProgress(job)}`;
  const metadata = batch
    ? [job.book.author, job.book.year, queuedJobMessage(job, batch, queue), job.filename]
    : [queuedJobMessage(job, null, queue), job.bytes && bytes(job.bytes), job.filename];
  return `<p>${escapeHtml(metadata.filter(Boolean).join(' · '))}</p>${fileProgress(job)}`;
}

function websiteTaskDetails(job, batch, queue) {
  return `<p class="task-detail">${escapeHtml(queuedJobMessage(job, batch, queue))}</p>${fileProgress(job)}`;
}

const renderedTransferDetails = new WeakMap();
function updateTransferRows(job, queue, websiteBooklist, queueVisible, booklistVisible) {
  for (const row of $$('[data-queue-job="' + CSS.escape(job.id) + '"]')) {
    const isWebsiteRow = row.classList.contains('website-book-row');
    if (isWebsiteRow ? !booklistVisible : !queueVisible) continue;
    const transfer = row.querySelector('.queue-transfer');
    if (!transfer) continue;
    const batchId = isWebsiteRow ? websiteBooklist?.id : row.dataset.attentionBatch || row.closest('[data-batch-details]')?.dataset.batchDetails;
    const batch = batchId ? queue.batches?.find(item => item.id === batchId) : null;
    const details = isWebsiteRow ? websiteTaskDetails(job, batch, queue)
      : transferDetails(job, batch, queue, row.classList.contains('download-current-row'));
    if (renderedTransferDetails.get(transfer) === details) continue;
    transfer.innerHTML = details;
    renderedTransferDetails.set(transfer, details);
  }
}

function renderProgress(updates) {
  const { queue, websiteBooklist } = state.app;
  const queueVisible = !$('#view-queue').hidden;
  const booklistVisible = !$('#view-booklist').hidden;
  for (const { id, message, progress } of updates) {
    const job = queueJobsById.get(id);
    if (!job || job.status !== 'running') continue;
    Object.assign(job, { message, progress });
    if (queueVisible || booklistVisible) updateTransferRows(job, queue, websiteBooklist, queueVisible, booklistVisible);
  }
  if (queueVisible) renderQueueMetrics();
}

function bookFraction(job) {
  const p = job.progress;
  return p?.totalBytes > 0 && p.receivedBytes > 0 ? Math.min(0.99, p.receivedBytes / p.totalBytes) : 0;
}

function renderQueueMetrics() {
  // Count each book once. Incremental updates only need the active jobs.
  const meter = $('#queue-progress progress');
  if (meter) meter.value = runningJobs.reduce((value, job) => value + bookFraction(job), Number(meter.dataset.base));
  const element = $('#queue-speed');
  element.hidden = !runningJobs.length;
  if (element.hidden) return;
  const speed = runningJobs.reduce((sum, job) => sum + transferSpeed(job), 0);
  const text = speed ? bytes(speed) + '/s' : '—';
  const label = element.querySelector('strong');
  if (label.textContent !== text) label.textContent = text;
}

function jobStatus(job, batch, queue) {
  if (job.status !== 'queued') return statuses[job.status];
  if (job.paused) return tr('已暂停');
  return batch ? batchStatus({ ...batch, running: 0, queued: 1 }, queue) : statuses.queued;
}

function queueJobButton(job, action, label) {
  const disabled = pendingQueueActions.has(job.id) ? ' disabled' : '';
  const symbol = { retry: 'refresh', 'job-pause': 'pause', 'job-resume': 'play' }[action];
  return `<button type="button" class="text-button" data-action="${action}" data-id="${escapeHtml(job.id)}"${disabled}>${symbol ? icon(symbol) : ''}${label}</button>`;
}

function jobControls(job, batch) {
  if (job.status === 'completed' && job.foreignDownloadRoot) return tr('<span>文件保存在原系统</span>');
  if (job.status === 'completed') {
    const reveal = window.desktopLibrary?.revealDownloadedFile
      ? queueJobButton(job, 'reveal-file', tr('在文件夹中显示'))
      : '';
    const handoff = supportsCalibreNoHandoff(job.book.format)
      ? tr`<button type="button" class="text-button" data-calibreno-job="${escapeHtml(job.id)}">送到 CalibreNo</button>`
      : '';
    return tr`<a class="text-button" href="/api/files/${job.id}">另存文件 ↗</a>${reveal}<button type="button" class="text-button" data-transfer-job="${escapeHtml(job.id)}">发送到…</button>${handoff}`;
  }
  if (['queued', 'running'].includes(job.status)) {
    const blocked = state.app.queue.paused || batch.state !== 'active';
    const toggle = job.paused ? queueJobButton(job, 'job-resume', blocked ? tr('解除本书暂停') : tr('继续本书'))
      : job.status === 'running' || batch.state === 'active' ? queueJobButton(job, 'job-pause', tr('暂停本书')) : '';
    return toggle + queueJobButton(job, 'cancel', tr('取消本书'));
  }
  const retry = batch.state === 'active' ? queueJobButton(job, 'retry', tr('重试')) : '';
  return tr`<a class="text-button" href="${escapeHtml(job.book.url)}" target="_blank" rel="noopener noreferrer">查看原页面 ↗</a><button class="text-button" data-search-title="${escapeHtml(job.book.title)}">搜索同名</button>${retry}`;
}

window.addEventListener('calibreno:availability', () => {
  if (!state.app?.queue) return;
  queueSignature = '';
  renderQueue(state.app.queue);
});

$('#view-queue').addEventListener('click', event => {
  const button = event.target.closest('[data-calibreno-job]');
  const job = button && queueJobsById.get(button.dataset.calibrenoJob);
  if (job?.status === 'completed') void sendToCalibreNo({ jobId: job.id }, job.book.title);
});

function renderDownloadOverview(queue, batchesById, summary) {
  const current = $('#queue-attention');
  const focused = document.activeElement.closest('.download-current-row');
  const focusedAction = document.activeElement.dataset.action;
  const attention = { running: [], failed: [], queued: [] };
  for (const job of queue.jobs) {
    const list = attention[job.status];
    if (!list || list.length >= 5) continue;
    const batch = job.sources?.map(source => batchesById.get(source.id)).find(item => item?.state === 'active') ||
      batchesById.get(job.sources?.[0]?.id);
    if (job.status === 'failed' && job.sources?.length &&
        !job.sources.some(source => {
          const item = batchesById.get(source.id);
          return item?.queued || item?.running;
        })) continue;
    list.push({ job, batch });
  }
  const rows = [...attention.running, ...attention.failed.slice(0, 2), ...attention.queued].slice(0, 5);
  const remaining = summary.queued - rows.filter(({ job }) => job.status === 'queued').length;
  const processed = summary.completed + summary.failed + summary.cancelled;
  const base = queue.jobs.reduce((sum, job) => job.status === 'queued' && job.progress?.saved ? sum + bookFraction(job) : sum, processed);
  $('#queue-progress').innerHTML = summary.total
    ? tr`<div class="download-overall"><span>已处理 <strong>${processed}</strong> / ${tr`${summary.total} 本`}</span><span>成功 ${summary.completed} · 失败 ${summary.failed} · 已取消 ${summary.cancelled}</span></div><progress class="download-overall-meter" max="${summary.total}" data-base="${base}" value="${base}" aria-label="${tr('下载总进度')}"></progress>`
    : '';
  $('#queue-stats').innerHTML = [['running', tr('下载中')], ['queued', tr('排队或暂停')], ['failed', tr('失败')]].map(([status, label]) =>
    `<span class="download-stat" data-job-status="${status}"><strong>${summary[status]}</strong> ${label}</span>`).join('');
  current.innerHTML = rows.length
    ? `<ul class="download-current-list">${rows.map(({ job, batch }) => `<li class="download-current-row" data-queue-job="${escapeHtml(job.id)}" data-attention-batch="${escapeHtml(batch?.id)}" data-job-status="${job.status}"><span class="format-tag" data-format="${escapeHtml(job.book.format)}">${escapeHtml(job.book.format || 'FILE')}</span><div class="row-body"><h3>${escapeHtml(job.book.title)}</h3>${batch ? `<p class="download-job-source">${escapeHtml(batch.title)}</p>` : ''}<div class="queue-transfer">${transferDetails(job, batch, queue, true)}</div></div><div class="queue-controls">${jobControls(job, batch || { state: 'active' })}</div></li>`).join('')}</ul>${remaining > 0 ? tr`<p class="download-more">另有 ${remaining} 本等待，可在下方查看完整列表。</p>` : ''}`
    : tr('<p class="download-current-empty">暂无排队或下载中的任务</p>');
  if (focused && !focused.isConnected) {
    const row = current.querySelector('[data-queue-job="' + CSS.escape(focused.dataset.queueJob) + '"]');
    const action = focusedAction && row?.querySelector('[data-action="' + CSS.escape(focusedAction) + '"]');
    (action || $('#queue-work-title')).focus({ preventScroll: true });
  }
}

function renderCompletionNotices(queue) {
  const completions = queue.completions;
  const records = completions?.records || [];
  const batches = queue.batches || [];
  const signature = JSON.stringify([completions, batches.map(batch => [batch.id, batch.failed])]);
  if (signature === completionSignature) return;
  completionSignature = signature;
  const focused = document.activeElement.closest('[data-completion-id]');
  const focusScope = focused?.closest('#queue-recent, #completion-notice-list');
  const unread = records.filter(record => record.unread).length;
  $('#completion-unread').textContent = unread;
  $('#completion-unread').hidden = unread === 0;
  $('#completion-notices-button').setAttribute('aria-label', unread ? tr`书单提醒，${unread} 条未读` : tr('书单提醒'));
  $('#completion-system-setting').hidden = !completions || typeof window.desktopLibrary?.onShowCompletion !== 'function';
  $('#completion-system-enabled').checked = completions?.systemEnabled === true;
  const batchById = new Map(batches.map(batch => [batch.id, batch]));
  const card = (record, compact = false) => {
    const counts = [['completed', tr('成功')], ['failed', tr('失败')], ['cancelled', tr('已取消')], ['existing', tr('其中复用')]];
    const totals = { ...record, completed: record.completed + record.existing };
    const time = new Date(record.finishedAt);
    const formattedTime = Number.isFinite(time.getTime()) ? time.toLocaleString(locale, { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '';
    const batch = batchById.get(record.batchId);
    const action = batch?.failed > 0 ? tr`查看 ${batch.failed} 个失败项` : tr('查看处理详情');
    return tr`<article class="completion-card${compact ? ' completion-card-compact' : ''}"><div class="completion-card-meta"><span>${record.unread ? tr('<span class="completion-dot" aria-label="未读"></span>') : ''}${icon('checkcircle')} 书单已结束 · 已处理 ${record.total} / ${record.total}</span>${formattedTime ? `<time datetime="${escapeHtml(record.finishedAt)}">${escapeHtml(formattedTime)}</time>` : ''}</div><h3>${escapeHtml(record.title)}</h3><dl class="completion-counts">${counts.map(([key, label]) => `<div data-summary-count="${key}"><dt>${label}</dt><dd>${escapeHtml(totals[key] ?? 0)}</dd></div>`).join('')}</dl>${batch ? `<button type="button" class="button small" data-completion-id="${escapeHtml(record.id)}">${action}</button>` : record.unread ? tr`<button type="button" class="button small" data-completion-id="${escapeHtml(record.id)}">标为已读</button>` : ''}</article>`;
  };
  $('#queue-recent').innerHTML = records.length ? card(records[0]) : '';
  $('#completion-notice-list').innerHTML = records.length ? records.map(record => card(record, true)).join('') : tr('<p>暂无书单提醒</p>');
  if (focusScope) {
    const selector = '[data-completion-id="' + CSS.escape(focused.dataset.completionId) + '"]';
    (focusScope.querySelector(selector) || $('#completion-notices-button')).focus({ preventScroll: true });
  }
  if (pendingCompletion && records.some(record => record.id === pendingCompletion)) {
    const id = pendingCompletion;
    pendingCompletion = null;
    queueMicrotask(() => openCompletion(id));
  }
}

function updateCompletionNotices(completions) {
  if (!state.app) return;
  queueRevision++;
  state.app.queue.completions = completions;
  renderQueue(state.app.queue);
}

function positionCompletionPanel() {
  const anchor = $('#completion-notices-button').getBoundingClientRect();
  const panel = $('#completion-notices');
  panel.style.left = Math.max(8, Math.min(anchor.left, innerWidth - 348)) + 'px';
  if (anchor.top > innerHeight / 2) {
    panel.style.top = 'auto';
    panel.style.bottom = (innerHeight - anchor.top + 6) + 'px';
  } else {
    panel.style.bottom = 'auto';
    panel.style.top = (Math.max(0, anchor.bottom) + 6) + 'px';
  }
}
window.addEventListener('resize', () => { if (!$('#completion-notices').hidden) positionCompletionPanel(); });
function toggleCompletionPanel(open) {
  if (open) positionCompletionPanel();
  $('#completion-notices').hidden = !open;
  $('#completion-notices-button').setAttribute('aria-expanded', String(open));
  if (open) $('#completion-notices-title').focus({ preventScroll: true });
}

function openCompletion(id) {
  const record = state.app?.queue.completions?.records.find(entry => entry.id === id);
  if (!record) return;
  const batch = state.app.queue.batches?.find(item => item.id === record.batchId);
  if (batch) showBatchResult(batch);
  if (record.unread) void api('booklist/completion/read', { id }).then(updateCompletionNotices).catch(error => toast(serviceText(error.message), true));
}

function showBatchResult(batch) {
  view('queue');
  toggleCompletionPanel(false);
  state.batchExpanded.add(batch.id);
  completionReviewBatch = batch.failed > 0 ? batch.id : null;
  queueFilter = 'all';
  $('#queue-status-filter').value = 'all';
  queuePages.clear();
  queueSignature = '';
  renderQueue(state.app.queue);
  const target = $('[data-batch-details="' + CSS.escape(batch.id) + '"]');
  target?.querySelector('summary').focus({ preventScroll: true });
  target?.scrollIntoView({ block: 'nearest' });
}

document.addEventListener('zlib:locate-download', async event => {
  const id = event.detail?.id;
  if (typeof id !== 'string' || !id) return;
  const queueView = $('#view-queue');
  if (!queueJobsById.has(id)) {
    view('queue');
    await refresh(false);
    if (queueView.hidden) return;
  }
  const queue = state.app?.queue;
  const job = queueJobsById.get(id);
  if (!job) {
    toast(tr('找不到这条下载记录。'));
    return;
  }
  const batchId = job.sources?.find(source => queue.batches?.some(batch => batch.id === source.id))?.id;
  const group = batchId
    ? queue.jobs.filter(item => item.sources?.some(source => source.id === batchId))
    : queue.jobs.filter(item => !item.sources?.length).reverse();
  const index = group.findIndex(item => item.id === id);
  toggleCompletionPanel(false);
  completionReviewBatch = null;
  queueFilter = 'all';
  $('#queue-status-filter').value = 'all';
  if (batchId) state.batchExpanded.add(batchId);
  if (index >= 0) queuePages.set(batchId ? `batch:${batchId}` : 'standalone', Math.floor(index / queuePageSize) + 1);
  queueSignature = '';
  view('queue');
  const scope = batchId ? $(`[data-batch-details="${CSS.escape(batchId)}"]`) : $('#queue-list');
  const selector = `[data-queue-job="${CSS.escape(id)}"]`;
  const row = scope?.querySelector(selector) || queueView.querySelector(selector);
  if (!row) {
    toast(tr('找不到这条下载记录。'));
    return;
  }
  row.tabIndex = -1;
  row.focus({ preventScroll: true });
  row.scrollIntoView({ block: 'nearest' });
});

function renderBatchBooks(batch, queue, jobs) {
  const reviewing = completionReviewBatch === batch.id;
  const rows = queuePage(jobs, `batch:${batch.id}`, (job, index) => `<div class="batch-book-row" data-queue-job="${escapeHtml(job.id)}"><span class="row-number">${index + 1}</span><span class="format-tag" data-format="${escapeHtml(job.book.format)}">${escapeHtml(job.book.format || 'FILE')}</span><div class="row-body"><h3>${escapeHtml(job.book.title)}</h3><div class="queue-transfer">${transferDetails(job, batch, queue)}</div></div><div class="queue-controls"><span class="status-pill status-${job.paused ? 'paused' : job.status}">${jobStatus(job, batch, queue)}</span>${jobControls(job, batch)}</div></div>`, reviewing ? 'failed' : queueFilter);
  return (reviewing ? tr('<div class="completion-review"><strong>仅显示失败项</strong><button type="button" class="button small" data-completion-review-clear>查看全部任务</button></div>') : '') + rows;
}

function updateBatchSelection() {
  const selected = state.batchSelected;
  const batches = state.app?.queue.batches || [];
  const active = batches.some(batch => selected.has(batch.id) && (batch.queued || batch.running));
  $('#batch-delete-label').textContent = active ? tr('取消并移除所选') : tr('清除所选记录');
  $('#batch-selected-count').textContent = selected.size;
  setDisabled('#delete-selected-batches', !selected.size);
  $('#select-all-batches').disabled = !batches.length;
  $('#select-all-batches').checked = !!batches.length && selected.size === batches.length;
  $('#select-all-batches').indeterminate = !!selected.size && selected.size < batches.length;
}

// The queue can broadcast its new state before both journal files are durable.
// Keep settings submissions out of that window, including across page changes.
let pendingQueueWrites = 0;
function syncSettingsButtons() {
  syncMirrorButtons();
  for (const selector of ['#settings-form', '#download-settings-form']) {
    const form = $(selector);
    const invalid = selector === '#settings-form' && (!['verified', 'demo'].includes(lastSiteCheck?.status)
      || !savedForms.has(form) || savedForms.get(form) === settingsSnapshot(form));
    setDisabled(selector + ' button[type="submit"]', pendingQueueWrites > 0 || invalid);
  }
}

async function saveQueueAction(input) {
  pendingQueueWrites++;
  syncSettingsButtons();
  try { await api('queue/action', input); }
  finally { pendingQueueWrites--; syncSettingsButtons(); }
}

async function removeBatches(ids) {
  const selected = new Set(ids);
  const pending = state.app.queue.jobs.filter(job => ['queued', 'running'].includes(job.status)
    && job.sources?.some(source => selected.has(source.id))).length;
  if (pending && !confirm(tr('移除 ') + ids.length + tr(' 个书单，其中有 ') + pending + tr(' 本未完成。没有其他有效来源的任务将取消，已下载文件会保留。确认继续？'))) return;
  await saveQueueAction({ action: pending ? 'batch-cancel-delete' : 'batch-delete-selected', ids });
  for (const id of ids) state.batchSelected.delete(id);
  await refresh();
  toast(tr('已移除 ') + ids.length + tr(' 条书单记录，已下载文件仍保留'));
}

function renderBatch(batch, queue, jobs, individuallyPaused = 0) {
  const pending = batch.queued + batch.running;
  const allHeld = pending > 0 && pending === individuallyPaused && batch.state === 'active';
  const actions = [
    batch.state === 'active' && pending ? tr`<button class="text-button" data-batch-action="batch-pause" data-batch-id="${batch.id}">暂停本书单</button>` : '',
    batch.state === 'paused' ? `<button class="text-button" data-batch-action="batch-resume" data-batch-id="${batch.id}">${batchResumeLabel(queue)}</button>` : '',
    batch.state !== 'cancelled' && pending ? tr`<button class="text-button danger-text" data-batch-action="batch-cancel" data-batch-id="${batch.id}">取消本书单</button>` : '',
    `<button class="text-button danger-text" data-batch-action="batch-delete" data-batch-id="${batch.id}">${pending ? tr('取消并移除') : tr('删除记录')}</button>`,
  ].join('');
  const expanded = state.batchExpanded.has(batch.id);
  return tr`<details class="batch-record" data-batch-details="${escapeHtml(batch.id)}" ${expanded ? 'open' : ''}><summary><input type="checkbox" data-batch-select="${escapeHtml(batch.id)}" aria-label="选择书单 ${escapeHtml(batch.title)}" ${state.batchSelected.has(batch.id) ? 'checked' : ''}><div class="batch-summary-main"><strong>${escapeHtml(batch.title)}</strong><span>已处理 ${batch.finished} / ${batch.total} · 成功 ${batch.completed}${batch.cancelled ? tr` · 已取消 ${batch.cancelled}` : ''}${batch.failed ? tr` · <button type="button" class="inline-failure" data-review-failures="${escapeHtml(batch.id)}" aria-label="查看 ${batch.failed} 个失败项">失败 ${batch.failed}</button>` : ''}</span>${!allHeld && pending && queue.paused && batch.state === 'active' ? tr('<span class="batch-scope-hint">本书单已就绪，请在顶部开启总队列。</span>') : ''}</div><span class="status-pill batch-state-${allHeld ? 'paused' : batch.state}">${allHeld ? tr('书籍已单独暂停') : batchStatus(batch, queue)}</span><div class="batch-actions">${actions}</div></summary><div class="batch-progress"><progress max="${batch.total}" value="${batch.finished}" aria-label="${escapeHtml(batch.title)}处理进度"></progress></div><div class="batch-books">${expanded ? renderBatchBooks(batch, queue, jobs) : ''}</div></details>`;
}
function renderQueue(queue) {
  queueJobsById = new Map(queue.jobs.map(job => [job.id, job]));
  renderCompletionNotices(queue);
  const count = status => queueStatusCount(queue, status);
  const activeCount = count('queued') + count('running');
  if ($('#queue-count').textContent !== String(activeCount)) $('#queue-count').textContent = activeCount;
  $('#queue-count').hidden = activeCount === 0;
  const recovery = queue.quotaRecovery;
  const recoveryStatus = recovery ? serviceText(recovery.message) + (recovery.nextCheckAt ? tr(' · 下次检查：') + new Date(recovery.nextCheckAt).toLocaleString(locale) : '') : tr('新功能需要重启服务后生效');
  if ($('#quota-recovery-status').textContent !== recoveryStatus) $('#quota-recovery-status').textContent = recoveryStatus;
  if ($('#view-queue').hidden) return;
  const batches = queue.batches || [];
  const batchesById = new Map(batches.map(batch => [batch.id, batch]));
  for (const id of state.batchSelected) if (!batchesById.has(id)) state.batchSelected.delete(id);
  for (const id of state.batchExpanded) if (!batchesById.has(id)) state.batchExpanded.delete(id);
  if (!batchesById.has(completionReviewBatch)) completionReviewBatch = null;
  updateBatchSelection();
  const standalone = queue.jobs.filter(job => !job.sources?.length);
  const clearable = new Set(standalone.filter(job => ['completed', 'failed', 'cancelled'].includes(job.status)).map(job => job.id));
  for (const id of state.queueSelected) if (!clearable.has(id)) state.queueSelected.delete(id);
  $('#queue-selected-count').textContent = state.queueSelected.size;
  setDisabled('#clear-selected-queue', !state.queueSelected.size);
  const { completions, jobs, ...queueListState } = queue;
  const hasJobs = queue.jobs.length > 0;
  const needsControl = Boolean(queue.manualPause || queue.error || queue.recovery || queue.autoPause);
  $('#queue-empty').hidden = hasJobs || batches.length > 0 || needsControl;
  $('#queue-control-panel').hidden = !hasJobs && !needsControl;
  $('.download-work').hidden = !hasJobs;
  const hasRecent = Boolean(queue.completions?.records?.length);
  $('.download-recent').hidden = !hasRecent;
  $('.download-overview').hidden = !hasJobs && !hasRecent;
  $('.queue-filter').hidden = !hasJobs;
  $('#batch-toolbar').hidden = $('#booklist-queue-list').hidden = !batches.length;
  $('#single-toolbar').hidden = $('#queue-list').hidden = !standalone.length;
  // Snapshots also carry current progress. Update those rows without recreating the history.
  runningJobs = [];
  const signature = JSON.stringify([queueListState, jobs.map(job => {
    if (job.status !== 'running') return job;
    runningJobs.push(job);
    const { message, progress, ...entry } = job;
    return entry;
  })]);
  if (signature === queueSignature) {
    renderQueueMetrics();
    for (const job of runningJobs) updateTransferRows(job, queue, null, true, false);
    return;
  }
  queueSignature = signature;
  const controls = queueControlState(queue);
  const canHold = queue.autoPause?.kind === 'quota' && !queue.autoPause.manual && recovery?.enabled;
  $('#queue-control-title').textContent = controls.title;
  $('#queue-control-description').textContent = controls.description;
  const panel = $('#queue-control-panel');
  panel.dataset.paused = queue.paused;
  panel.dataset.tone = queue.autoPause || queue.recovery || serviceText(queue.error) ? 'attention' : queue.paused ? 'paused' : controls.pending ? 'active' : 'idle';
  const checkQuota = queue.autoPause?.kind === 'quota';
  $('#check-queue-quota').hidden = !checkQuota;
  $('#resume-queue').classList.toggle('primary', !checkQuota);
  if (!checkQuota) notice('#queue-quota-result', '');
  const resume = queueResumeState(queue);
  $('#resume-queue').hidden = !queue.paused || checkQuota;
  $('#resume-queue span').textContent = resume.label;
  $('#pause-queue').hidden = checkQuota || queue.paused && !count('running');
  $('#pause-queue span').textContent = queue.paused && count('running') ? tr('暂停剩余传输') : tr('暂停全部下载');
  $('#queue-control-more').hidden = !checkQuota || (resume.disabled && !canHold && !count('running'));
  $('#queue-meta').textContent = tr`${standalone.length} 个单本任务`;
  setDisabled('#pause-queue', queue.paused && !count('running') && !canHold);
  setDisabled('#resume-queue', resume.disabled);
  notice('#queue-error', queue.error && !queue.autoPause && queue.error !== queue.recovery?.message ? serviceText(queue.error) : '', true);
  renderDownloadOverview(queue, batchesById, {
    total: queue.jobs.length, running: count('running'), queued: count('queued'), failed: count('failed'), completed: count('completed'), cancelled: count('cancelled'),
  });
  renderQueueMetrics();
  const jobsByBatch = new Map([...state.batchExpanded].map(id => [id, []]));
  const heldByBatch = new Map();
  for (const job of queue.jobs) {
    if (!jobsByBatch.size && !job.paused) continue;
    for (const { id } of job.sources || []) {
      jobsByBatch.get(id)?.push(job);
      if (job.paused && job.status === 'queued') heldByBatch.set(id, (heldByBatch.get(id) || 0) + 1);
    }
  }
  $('#booklist-queue-list').innerHTML = batches.length ? [...batches].reverse().map(batch => renderBatch(batch, queue, jobsByBatch.get(batch.id), heldByBatch.get(batch.id))).join('') : '';
  $('#queue-list').innerHTML = standalone.length ? queuePage(standalone.reverse(), 'standalone', job => `<div class="queue-row" data-queue-job="${escapeHtml(job.id)}">${clearable.has(job.id) ? tr`<input class="queue-history-check" type="checkbox" data-queue-select="${escapeHtml(job.id)}" aria-label="选择 ${escapeHtml(job.book.title)}" ${state.queueSelected.has(job.id) ? 'checked' : ''}>` : '<span class="queue-history-check-spacer"></span>'}<span class="format-tag" data-format="${escapeHtml(job.book.format)}">${escapeHtml(job.book.format || 'FILE')}</span><div class="row-body"><h3>${escapeHtml(job.book.title)}</h3><div class="queue-transfer">${transferDetails(job, null, queue)}</div></div><div class="queue-controls"><span class="status-pill status-${job.paused ? 'paused' : job.status}">${jobStatus(job, null, queue)}</span>${jobControls(job, { state: 'active' })}</div></div>`) : '';
  updateQueueClearButtons(clearable.size);
}

function visibleFinishedIds() {
  return $$('#queue-list [data-queue-select]').map(input => input.dataset.queueSelect);
}
function finishedSingleIds() {
  return (state.app?.queue.jobs || []).filter(job => !job.sources?.length &&
    ['completed', 'failed', 'cancelled'].includes(job.status)).map(job => job.id);
}
function updateQueueClearButtons(total) {
  if ($('#view-queue').hidden) return;
  const count = visibleFinishedIds().length;
  const label = { failed: tr('清除本页失败记录'), completed: tr('清除本页已完成记录'),
    cancelled: tr('清除本页已取消记录') }[queueFilter] || tr('清除本页已结束记录');
  $('#clear-queue').textContent = label + ' · ' + count;
  $('#clear-queue').hidden = ['running', 'queued', 'paused'].includes(queueFilter);
  $('#queue-clear-more').hidden = (total ?? finishedSingleIds().length) <= count;
  setDisabled('#clear-queue', !count);
}
$('#queue-status-filter').onchange = event => {
  queueFilter = event.target.value;
  state.queueSelected.clear();
  completionReviewBatch = null;
  queuePages.clear();
  if (!state.app) return;
  queueSignature = '';
  renderQueue(state.app.queue);
};
$('#view-queue').addEventListener('click', event => {
  const failed = event.target.closest('[data-review-failures]');
  if (failed) {
    event.preventDefault();
    const batch = state.app?.queue.batches.find(item => item.id === failed.dataset.reviewFailures);
    if (batch) showBatchResult(batch);
    return;
  }
  const clearReview = event.target.closest('[data-completion-review-clear]');
  if (clearReview && state.app) {
    const details = clearReview.closest('[data-batch-details]');
    completionReviewBatch = null;
    queuePages.delete('batch:' + details.dataset.batchDetails);
    queueSignature = '';
    renderQueue(state.app.queue);
    $('[data-batch-details="' + CSS.escape(details.dataset.batchDetails) + '"] summary')?.focus();
    return;
  }
  const button = event.target.closest('[data-queue-page]');
  if (!button || !state.app) return;
  queuePages.set(button.dataset.queuePage, Number(button.dataset.page));
  queueSignature = '';
  renderQueue(state.app.queue);
  const peers = $$('[data-queue-page="' + CSS.escape(button.dataset.queuePage) + '"]:not(:disabled)');
  peers.find(peer => peer.textContent === button.textContent)?.focus({ preventScroll: true });
  if (peers.length === 1) peers[0].focus({ preventScroll: true });
});
$('#completion-notices-button').onclick = () => toggleCompletionPanel($('#completion-notices').hidden);
for (const selector of ['#queue-recent', '#completion-notice-list']) {
  $(selector).onclick = event => {
    const button = event.target.closest('[data-completion-id]');
    if (button) openCompletion(button.dataset.completionId);
  };
}
$('#completion-system-enabled').onchange = event => task(event.target, async () => {
  const enabled = event.target.checked;
  try {
    updateCompletionNotices(await api('booklist/completion/settings', { enabled }));
  } catch (error) {
    event.target.checked = state.app?.queue.completions?.systemEnabled === true;
    throw error;
  }
});
document.addEventListener('click', event => {
  if (!event.target.closest('#completion-notices, #completion-notices-button')) toggleCompletionPanel(false);
});
document.addEventListener('keydown', event => {
  if (event.key !== 'Escape' || $('#completion-notices').hidden) return;
  toggleCompletionPanel(false);
  $('#completion-notices-button').focus();
});
if (typeof window.desktopLibrary?.onShowCompletion === 'function') {
  window.desktopLibrary.onShowCompletion(id => {
    if (state.app?.queue.completions?.records.some(record => record.id === id)) openCompletion(id);
    else { pendingCompletion = id; void refresh(); }
  });
}
async function queueAction(action, id) {
  if (action === 'reveal-file') {
    if (!await window.desktopLibrary?.revealDownloadedFile(id)) throw new Error(tr('无法找到此下载文件，请检查文件是否已移动。'));
    return;
  }
  await saveQueueAction({ action, id });
  await refresh();
}
async function runQueueJobAction(button) {
  const { action, id } = button.dataset;
  if (pendingQueueActions.has(id)) return;
  const selector = `#view-queue button[data-action][data-id="${CSS.escape(id)}"]`;
  const keyboardToggle = button.matches(':focus-visible') && ['job-pause', 'job-resume'].includes(action);
  const scope = button.closest('[data-batch-details], #queue-attention, #queue-list');
  pendingQueueActions.add(id);
  for (const control of $$(selector)) control.disabled = true;
  try {
    await task(button, async () => {
      await queueAction(action, id);
      if (action === 'job-resume') {
        const job = queueJobsById.get(id);
        if (job?.status === 'queued' && !job.paused) {
          if (state.app.queue.paused) toast(tr('本书已解除暂停，总队列仍暂停。'));
          else if (job.sources?.length && !job.sources.some(source => source.state === 'active')) toast(tr('本书已解除暂停，所属书单仍暂停。'));
        }
      }
    });
  } finally {
    pendingQueueActions.delete(id);
    for (const control of $$(selector)) control.disabled = false;
    if (keyboardToggle && scope && document.activeElement === document.body) {
      const section = scope.id ? scope : $('[data-batch-details="' + CSS.escape(scope.dataset.batchDetails) + '"]');
      const next = section?.querySelector(selector + ':is([data-action="job-pause"],[data-action="job-resume"])');
      (next || $('#queue-work-title')).focus({ preventScroll: true });
    }
  }
}
$('#queue-attention').onclick = event => {
  const searchButton = event.target.closest('[data-search-title]');
  if (searchButton) {
    openSearchTab(searchButton.dataset.searchTitle);
    return;
  }
  const button = event.target.closest('[data-action]');
  if (button) void runQueueJobAction(button);
};
$('#queue-list').onclick = event => { const searchButton = event.target.closest('[data-search-title]'); if (searchButton) { openSearchTab(searchButton.dataset.searchTitle); return; } const button = event.target.closest('[data-action]'); if (button) void runQueueJobAction(button); };
$('#queue-list').onchange = event => { const checkbox = event.target.closest('[data-queue-select]'); if (!checkbox) return; if (checkbox.checked) state.queueSelected.add(checkbox.dataset.queueSelect); else state.queueSelected.delete(checkbox.dataset.queueSelect); $('#queue-selected-count').textContent = state.queueSelected.size; setDisabled('#clear-selected-queue', !state.queueSelected.size); };
$('#booklist-queue-list').addEventListener('toggle', event => {
  const details = event.target;
  if (!details.matches('[data-batch-details]')) return;
  const id = details.dataset.batchDetails;
  if (details.open === state.batchExpanded.has(id)) return;
  const books = details.querySelector('.batch-books');
  if (details.open) {
    state.batchExpanded.add(id);
    const queue = state.app.queue;
    const batch = queue.batches.find(item => item.id === id);
    if (batch) books.innerHTML = renderBatchBooks(batch, queue, queue.jobs.filter(job => job.sources?.some(source => source.id === id)));
  } else {
    state.batchExpanded.delete(id);
    books.replaceChildren();
  }
}, true);
$('#booklist-queue-list').onclick = event => {
  const selection = event.target.closest('[data-batch-select]'); if (selection) { event.stopPropagation(); return; }
  const searchButton = event.target.closest('[data-search-title]'); if (searchButton) { event.preventDefault(); openSearchTab(searchButton.dataset.searchTitle); return; }
  const batchButton = event.target.closest('[data-batch-action]');
  if (batchButton) {
    event.preventDefault(); event.stopPropagation();
    const { batchAction, batchId } = batchButton.dataset;
    void task(batchButton, async () => {
      if (batchAction === 'batch-delete') return removeBatches([batchId]);
      await queueAction(batchAction, batchId);
      toast(batchActionMessage(batchAction));
    });
    return;
  }
  const button = event.target.closest('[data-action]'); if (button) void runQueueJobAction(button);
};
$('#booklist-queue-list').onchange = event => { const checkbox = event.target.closest('[data-batch-select]'); if (!checkbox) return; if (checkbox.checked) state.batchSelected.add(checkbox.dataset.batchSelect); else state.batchSelected.delete(checkbox.dataset.batchSelect); updateBatchSelection(); };
$('#select-all-batches').onchange = event => {
  const checked = event.target.checked;
  state.batchSelected = new Set(checked ? (state.app.queue.batches || []).map(batch => batch.id) : []);
  $$('[data-batch-select]').forEach(control => { control.checked = checked; });
  updateBatchSelection();
};
$('#delete-selected-batches').onclick = () => task($('#delete-selected-batches'), () => removeBatches([...state.batchSelected]));
$('#pause-queue').onclick = () => task($('#pause-queue'), async () => { await queueAction('pause'); toast(tr('总队列已暂停；可在下载管理中继续全部下载。')); });
$('#queue-control-more').onclick = event => {
  const queue = state.app.queue;
  const running = queueStatusCount(queue, 'running');
  const auto = queue.quotaRecovery?.enabled && !queue.autoPause?.manual;
  const pauseLabel = auto ? running ? tr('暂停剩余传输，本次不自动恢复') : tr('本次不自动恢复') : tr('暂停剩余传输');
  const actions = [[$('#resume-queue'), $('#resume-queue span').textContent, 'play']];
  if (auto || running) actions.push([$('#pause-queue'), pauseLabel, 'pause']);
  openMenu(event.currentTarget, actions.map(([button, label, icon]) => ({
    label, icon, disabled: button.disabled,
    run() {
      if (state.app.queue.autoPause?.kind === 'quota' && state.app.queue.paused) button.click();
    },
  })));
};
$('#resume-queue').onclick = () => {
  if (state.app.queue.autoPause && !confirm(tr('队列因下载额度或网站请求限制自动暂停。请先确认网站额度已恢复或限制已解除。\n\n现在继续下载吗？若仍受限制，会再次自动暂停。'))) return;
  task($('#resume-queue'), async () => { await queueAction('resume'); toast(tr('总队列已开启。单独暂停的书籍和书单仍保持暂停。')); });
};
function clearSingleRecords(button, ids) {
  if (!ids.length) return;
  void task(button, async () => {
    // Clear exactly the snapshot named by the action, even if other jobs finish meanwhile.
    for (let start = 0; start < ids.length; start += 5000) {
      await saveQueueAction({ action: 'clear-selected', ids: ids.slice(start, start + 5000) });
    }
    for (const id of ids) state.queueSelected.delete(id);
    await refresh();
    toast(tr`已清理 ${ids.length} 条所选单本记录，本地文件仍保留`);
  });
}
$('#clear-selected-queue').onclick = event => clearSingleRecords(event.currentTarget, [...state.queueSelected]);
$('#clear-queue').onclick = event => clearSingleRecords(event.currentTarget, visibleFinishedIds());
$('#queue-clear-more').onclick = event => {
  const trigger = event.currentTarget;
  const ids = finishedSingleIds();
  const label = tr('清除全部已结束的单本记录') + ' · ' + ids.length;
  openMenu(trigger, [{ label, icon: 'trash', run() {
    if (confirm(label + '\n' + tr('包括其他页面和筛选外的记录。书单记录和本地文件会保留。确认清除？'))) clearSingleRecords(trigger, ids);
  } }]);
};
function searchResetWarning() {
  return searchTabs.some(tab => tab.lastAttempt)
    ? tr('切换后将清除各页签的搜索结果和勾选。') : '';
}

function bindSettingsForm(selector, readValues, applySaved, message) {
  const form = $(selector);
  const button = form.querySelector('button[type="submit"]');
  const account = selector === '#settings-form';
  if (account) {
    button.disabled = true;
    form.addEventListener('input', syncSettingsButtons);
    form.addEventListener('change', syncSettingsButtons);
  }
  form.onsubmit = event => {
    event.preventDefault();
    if (button.disabled) return;
    void task(button, async () => {
      if (pendingQueueWrites) throw new Error(tr('正在保存下载记录，请稍后重试。'));
      const values = readValues();
      const snapshot = settingsSnapshot(form);
      const prior = state.app.settings;
      if (account) {
        const current = await api('site/check', { site: values.site });
        if (settingsSnapshot(form) !== snapshot) return;
        showSiteCheck(current);
        if (!['verified', 'demo'].includes(current.status)) return;
        values.site = current.origin || values.site;
        const siteChange = values.site !== prior.site;
        const browserChange = values.browser !== prior.browser;
        const warning = searchResetWarning();
        if ((siteChange || browserChange) && (warning || previouslyLoggedIn(sessionStatus))) {
          const change = siteChange ? tr('切换到 ') + values.site : tr('切换登录浏览器');
          if (!confirm([change, warning, tr('可能需要重新登录。确认切换？')].filter(Boolean).join('\n'))) return;
        }
      }
      const { settings } = await api('settings', values);
      if (settings.site !== prior.site || settings.browser !== prior.browser) {
        resetAllSearchResults();
        invalidateSessionStatus();
      } else if (settings.browserMode !== prior.browserMode) invalidateSessionStatus();
      // Keep edits made while either the account or download save was in flight.
      const draft = settingsSnapshot(form) !== snapshot ? readValues() : null;
      applySaved(settings);
      rememberSettings(form);
      if (draft) {
        applySaved(draft);
        if (account) checkDraft();
      }
      clearDiagnostics();
      toast(message);
      await refresh();
    });
  };
}

const siteInput = $('#site-url');
const siteRegistryRefresh = $('#site-registry-refresh');
const siteProbe = $('#site-probe');
const siteSwitch = $('#site-switch');
const mirrorNotice = $('#mirror-notice');
let ignoredMirror;

function syncMirrorButtons() {
  // A blocked request can signal its redirect before login/search releases the settings lock.
  const busy = pendingButtons.has(loginButton) || searchTabs.some(tab => tab.searching) ||
    pendingButtons.has($('#mirror-switch')) || pendingButtons.has($('#site-switch'));
  setDisabled('#mirror-switch', busy);
  setDisabled('#site-switch', busy);
}

function probeLabel(result) {
  const status = serviceText(result?.network);
  return result?.redirectOrigin ? tr('跳转目标 ') + result.redirectOrigin + ' · ' + status : status;
}

function showMirrorNotice(offer) {
  mirrorNotice.hidden = !offer || ignoredMirror === offer.id;
  if (!mirrorNotice.hidden) mirrorNotice.querySelector('span').textContent =
    tr('已拦截跨站跳转，两个站点均已核验。') + ' ' + offer.from + ' → ' + offer.target;
}
$('#mirror-ignore').onclick = () => {
  ignoredMirror = state.app.browserSession?.mirror?.id;
  mirrorNotice.hidden = true;
};

function switchMirror(button, offer) {
  if (!offer) return;
  const { from, target, version } = offer;
  const active = state.app.settings.site;
  const current = active === from ? '' : tr('当前站点 ') + active + '\n';
  if (!confirm(current + from + ' → ' + target + '\n\n' + [searchResetWarning(), tr('确认切换到目标首页？各站点使用独立的登录会话，可能需要重新登录。不会重发原请求。')].filter(Boolean).join('\n'))) return;
  void task(button, async () => {
    syncMirrorButtons();
    if (pendingQueueWrites) throw new Error(tr('正在保存下载记录，请稍后重试。'));
    const draft = siteInput.value;
    const { settings } = await api('settings', { site: target, mirror: { active, from, version } });
    invalidateSessionStatus();
    resetAllSearchResults();
    clearDiagnostics();
    // Commit only the site. Keep other unsaved account choices and concurrent edits.
    const form = siteInput.form;
    const saved = JSON.parse(savedForms.get(form));
    saved[Array.from(form.querySelectorAll('input, select, textarea')).indexOf(siteInput)] = settings.site;
    savedForms.set(form, JSON.stringify(saved));
    if (siteInput.value === draft && (button === siteSwitch || draft === active)) siteInput.value = settings.site;
    checkDraft();
    showMirrorNotice();
    toast(tr('已切换到 ') + settings.site);
    await refresh();
  });
}
$('#mirror-switch').onclick = event => switchMirror(event.currentTarget, state.app.browserSession?.mirror);
siteSwitch.onclick = () => switchMirror(siteSwitch, lastSiteCheck?.mirror);
const siteChoice = $('#site-choice');
let lastSiteCheck;
let siteCheckRevision = 0;
const sitePicker = $('#site-picker');
const siteToggle = $('#site-toggle');
const siteMenu = $('#site-menu');
const siteBatch = $('#site-batch');
let directoryKey, batchRunning = false;
function directoryKind(kind) {
  return ({mirror:tr('镜像站'),redirect:tr('跳转入口'),primary:tr('主站')})[kind] || tr('待分类');
}
function renderDirectory(result) {
  const entries = result.directory || {};
  const rank = url => ({mirror:0,redirect:1,primary:2})[entries[url]?.kind] ?? 3;
  const choices = [...(result.alternatives || [])].sort((a,b)=>rank(a)-rank(b));
  const active = state.app?.settings.site;
  const key = JSON.stringify([active, result.version, choices, entries, locale]);
  if (directoryKey !== key) {
    directoryKey = key;
    siteChoice.replaceChildren();
    choices.forEach((url, i) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.dataset.url = url;
      const label = document.createElement('span');
      label.textContent = url;
      const tags = document.createElement('small');
      const entry = entries[url] || {};
      tags.textContent = [directoryKind(entry.kind), url === active && tr('✓ 当前'),
        entry.priority === 'preferred' && tr('推荐'), entry.priority === 'backup' && tr('备用')].filter(Boolean).join(' · ');
      const note = document.createElement('small');
      note.className = 'site-result';
      note.hidden = true;
      button.append(label, tags, note);
      button.onclick = () => {
        siteInput.value = url;
        closeDirectory();
        siteInput.focus({ preventScroll: true });
        checkDraft(0, true, button.probe);
      };
      siteChoice.append(button);
    });
    if (!choices.length) siteChoice.textContent = tr('暂无可选地址，请更新名单');
  }
  for (const row of siteChoice.querySelectorAll('button')) {
    row.setAttribute('aria-pressed', String(row.dataset.url === result.origin));
  }
  siteBatch.disabled = batchRunning || !choices.length;
}

function positionDirectory() {
  const field = sitePicker.getBoundingClientRect();
  const above = field.top - 12;
  const below = innerHeight - field.bottom - 12;
  const flip = below < Math.min(330, siteMenu.scrollHeight + 2) && above > below;
  Object.assign(siteMenu.style, {
    left: field.left + 'px',
    width: field.width + 'px',
    maxHeight: Math.max(0, flip ? above : below) + 'px',
    top: flip ? 'auto' : field.bottom + 5 + 'px',
    bottom: flip ? innerHeight - field.top + 5 + 'px' : 'auto',
  });
}
function focusDirectoryItem(item) {
  item.focus({ preventScroll: true });
  if (!siteChoice.contains(item)) return;
  const row = item.getBoundingClientRect();
  const list = siteChoice.getBoundingClientRect();
  if (row.top < list.top) siteChoice.scrollTop -= list.top - row.top;
  else if (row.bottom > list.bottom) siteChoice.scrollTop += row.bottom - list.bottom;
}
function closeDirectory() {
  if (siteMenu.hidden) return;
  siteMenu.hidePopover?.();
  siteMenu.hidden = true;
  siteToggle.setAttribute('aria-expanded', 'false');
}
function openDirectory() {
  siteMenu.hidden = false;
  siteMenu.showPopover?.();
  positionDirectory();
  siteToggle.setAttribute('aria-expanded', 'true');
  const selected = siteChoice.querySelector('[aria-pressed=true]') || siteChoice.querySelector('button');
  focusDirectoryItem(selected || $('#site-custom'));
}
window.addEventListener('resize', () => { if (!siteMenu.hidden) positionDirectory(); });
document.addEventListener('scroll', event => {
  if (!siteMenu.hidden && !siteMenu.contains(event.target)) closeDirectory();
}, true);
siteToggle.onclick = () => siteMenu.hidden ? openDirectory() : closeDirectory();
$('#site-custom').onclick = () => {
  closeDirectory();
  siteInput.focus();
  siteInput.select();
};
sitePicker.addEventListener('keydown', event => {
  if (event.isComposing) return;
  if (event.key === 'Escape' && !siteMenu.hidden) {
    event.preventDefault();
    event.stopPropagation();
    closeDirectory();
    siteToggle.focus({ preventScroll: true });
  } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    event.preventDefault();
    if (siteMenu.hidden) return openDirectory();
    const buttons = [...siteMenu.querySelectorAll('button:enabled')];
    const index = buttons.indexOf(document.activeElement);
    focusDirectoryItem(buttons[(index + buttons.length + (event.key === 'ArrowDown' ? 1 : -1)) % buttons.length]);
  }
});
document.addEventListener('pointerdown', event => {
  if (!sitePicker.contains(event.target) || event.target === siteInput) closeDirectory();
});
sitePicker.addEventListener('focusout', event => {
  if (event.relatedTarget && !sitePicker.contains(event.relatedTarget)) closeDirectory();
});

siteBatch.onclick = async () => {
  if (batchRunning) return;
  const key = directoryKey;
  const rows = [...siteChoice.querySelectorAll('button')];
  batchRunning = siteBatch.disabled = true;
  siteBatch.textContent = tr('检测中…');
  for (const note of siteChoice.querySelectorAll('.site-result')) {
    note.parentElement.probe = undefined;
    note.hidden = false;
    note.dataset.ok = 'false';
    note.textContent = tr('等待检测');
  }
  try {
    // Each probe is checked against the active signed list again by the local service.
    while (rows.length && key === directoryKey) {
      await Promise.all(rows.splice(0, 3).map(async row => {
        const note = row.querySelector('.site-result');
        note.textContent = tr('检测中…');
        try {
          const result = await api('site/probe', { site: row.dataset.url });
          row.probe = result;
          note.textContent = probeLabel(result) || serviceText(result.message);
          note.dataset.ok = String(result.networkOk === true);
        } catch { note.textContent = tr('检测失败，请稍后重试'); }
      }));
    }
  } finally {
    batchRunning = false;
    siteBatch.disabled = !siteChoice.querySelector('button');
    siteBatch.textContent = tr('检测全部站点');
  }
};
let lastDirectoryAttempt = 0;
$('[data-settings="site-settings-title"]').addEventListener('click', () => {
  const now = Date.now();
  if (state.app?.settings.autoUpdateSites && !state.app.demo &&
      now - (state.app.siteTrust?.checkedAt || 0) >= 86400000 && now - lastDirectoryAttempt > 60000) {
    lastDirectoryAttempt = now;
    siteRegistryRefresh.click();
  }
});


function showSiteCheck(result) {
  lastSiteCheck = result;
  syncSettingsButtons();
  siteProbe.style.visibility = '';
  siteProbe.hidden = result?.status !== 'verified';
  siteSwitch.hidden = !result?.mirror || result.mirror.target === state.app?.settings.site;
  $('#site-network').textContent = probeLabel(result) || (result?.status === 'verified' ? tr('网络连接未检测') : '');
  if (result?.directory?.[result.origin]) {
    $('#site-network').prepend(directoryKind(result.directory[result.origin].kind) + ' · ');
  }
  if (result) {
    const nearExpiry = Date.parse(result.expiresAt) - Date.now() <= 14 * 86400000;
    $('#site-version').textContent = result.version && result.status !== 'demo'
      ? [tr('名单更新于 ') + result.updatedAt, result.checkedAt && tr('上次核对 ') + new Date(result.checkedAt).toLocaleString(locale),
        nearExpiry && tr('到期日 ') + result.expiresAt + tr(' UTC，请更新名单')].filter(Boolean).join(' · ') : '';
    renderDirectory(result);
  }
  const review = $('#site-review');
  review.hidden = result?.status !== 'unknown';
  $('#site-application').hidden = review.hidden;
  review.removeAttribute('href');
  if (!review.hidden) {
    const query = new URLSearchParams({ template: 'site-review.md', title: tr('申请核验站点 ') + result.origin,
      body: tr('站点首页 ') + result.origin + tr('\n\n公开公告链接（选填）。此内容将公开，请勿填写账号、密码或私人链接。') });
    review.href = 'https://github.com/lyx5710317/zlibraryno-sites/issues/new?' + query;
  }
  const status = $('#site-check-result');
  status.dataset.status = result?.status || '';
  const normalizedOrigin = result?.status === 'suspicious' ? result.origin : '';
  status.textContent = [serviceText(result?.message), normalizedOrigin].filter(Boolean).join(' · ');
}

let siteDebounce;
function checkDraft(delay = 0, selecting = false, probe) {
  siteSwitch.hidden = true;
  const revision = ++siteCheckRevision;
  clearTimeout(siteDebounce);
  if (selecting && lastSiteCheck?.status === 'verified') {
    lastSiteCheck = null;
    syncSettingsButtons();
    // Keep the layout stable without showing the previous site's trust or probe action.
    siteProbe.style.visibility = 'hidden';
    $('#site-check-result').dataset.status = '';
    $('#site-check-result').textContent = tr('正在核对站点…');
    $('#site-network').textContent = tr('网络连接未检测');
  } else showSiteCheck();
  if (!siteInput.value.trim()) return;
  siteDebounce = setTimeout(async () => {
    if (revision !== siteCheckRevision) return;
    try {
      const result = await api('site/check', { site: siteInput.value.trim() });
      if (revision === siteCheckRevision) showSiteCheck(probe?.origin === result.origin && result.status === 'verified' &&
        probe?.version === result.version ? { ...probe, ...result } : result);
    } catch {
      if (revision === siteCheckRevision) {
        showSiteCheck();
        $('#site-check-result').textContent = tr('暂时无法核验，请检查本地服务');
      }
    }
  }, delay);
}
siteInput.oninput = () => { closeDirectory(); checkDraft(300); };
for (const [button, route] of [[siteRegistryRefresh, 'site/refresh'], [siteProbe, 'site/probe']]) {
  button.onclick = () => task(button, async () => {
    siteSwitch.hidden = true;
    const revision = ++siteCheckRevision;
    let response;
    try {
      response = await api(route, { site: siteInput.value });
    } catch (error) {
      if (revision === siteCheckRevision) { $('#site-network').textContent = serviceText(error.message); if (!lastSiteCheck) checkDraft(); }
      throw error;
    }
    if (revision === siteCheckRevision) showSiteCheck(response.result || response);
    if (response.active) {
      invalidateSessionStatus();
      await refresh();
      toast(tr('已检查站点名单 · ') + response.active.updatedAt);
    }
  });
}

bindSettingsForm('#settings-form', () => ({
  site: siteInput.value,
  autoUpdateSites: $('#site-auto').checked,
  browser: $('#browser-choice').value,
  browserMode: $('#browser-mode').value,
  restoreSessionOnStart: $('#restore-session-on-start').value === 'on',
}), settings => {
  siteInput.value = settings.site;
  $('#site-auto').checked = !!settings.autoUpdateSites;
  showSiteCheck();
  siteCheckRevision++;
  $('#browser-choice').value = settings.browser;
  $('#browser-mode').value = settings.browserMode;
  $('#restore-session-on-start').value = settings.restoreSessionOnStart ? 'on' : 'off';
}, tr('账号设置已保存'));

bindSettingsForm('#download-settings-form', () => ({
  downloadDirectory: $('#download-directory-input').value,
  downloadConcurrency: Number($('#download-concurrency').value),
}), settings => {
  $('#download-directory-input').value = settings.downloadDirectory;
  $('#download-concurrency').value = settings.downloadConcurrency;
}, tr('下载设置已保存'));

const directoryPicker = $('#choose-download-directory');
if (typeof window.desktopLibrary?.chooseDownloadDirectory === 'function') {
  directoryPicker.hidden = false;
  directoryPicker.onclick = () => task(directoryPicker, async () => {
    const field = $('#download-directory-input');
    const directory = await window.desktopLibrary.chooseDownloadDirectory(field.value);
    if (directory) field.value = directory;
  });
}

let diagnosticsRun = 0;
function clearDiagnostics() {
  diagnosticsRun++;
  $('#diagnostics-checks').hidden = true;
  $('#diagnostics-status').hidden = true;
  $('#diagnostics-report').value = '';
  $('#diagnostics-report').hidden = true;
  $('#copy-diagnostics').hidden = true;
}

const checkEnvironmentButton = $('#check-environment');
checkEnvironmentButton.onclick = () => task(checkEnvironmentButton, async () => {
  clearDiagnostics();
  const run = diagnosticsRun;
  const status = $('#diagnostics-status');
  status.textContent = tr('正在检查运行环境…');
  status.hidden = false;
  try {
    const { checks, report } = await api('diagnostics', {});
    if (run !== diagnosticsRun) return;
    const list = $('#diagnostics-checks');
    list.replaceChildren(...checks.map(check => {
      const item = document.createElement('li');
      const label = document.createElement('strong');
      label.textContent = tr(check.label);
      const badge = document.createElement('span');
      badge.className = 'diagnostics-status';
      badge.dataset.status = check.status;
      badge.textContent = tr(check.statusLabel);
      const detail = document.createElement('p');
      detail.textContent = [check.detail, check.action].filter(Boolean).map(serviceText).join(' ');
      item.append(label, badge, detail);
      return item;
    }));
    list.hidden = false;
    $('#diagnostics-report').value = locale === 'en'
      ? report.split('\n').map(line => line.split(' · ').map(part => part.split('、').map(serviceText).join(', ')).join(' · ')).join('\n')
      : report;
    $('#copy-diagnostics').hidden = false;
    status.textContent = tr('运行环境检查已完成。');
  } catch (error) {
    if (run !== diagnosticsRun) return;
    status.textContent = tr('运行环境检查失败，请重试。');
    throw error;
  }
});

$('#copy-diagnostics').onclick = async () => {
  const report = $('#diagnostics-report');
  if (!report.value) return;
  try {
    await navigator.clipboard.writeText(report.value);
    toast(tr('已复制脱敏诊断信息'));
  } catch {
    report.hidden = false;
    report.focus();
    report.select();
    toast(tr('已选中脱敏诊断信息，可使用系统复制快捷键'));
  }
};

async function saveQuotaSettings(wait) {
  const form = $('#quota-recovery-form');
  const enabled = $('#quota-auto-resume'), minutes = $('#quota-check-minutes');
  const submitted = new Map([[enabled, enabled.value], [minutes, minutes.value]]);
  const input = { quotaCheckMinutes: Number(minutes.value) };
  if (!wait) input.quotaAutoResume = enabled.value === 'on';
  const { settings } = await api(wait ? 'quota-recovery/wait' : 'quota-recovery', input);
  const saved = new Map([[enabled, settings.quotaAutoResume ? 'on' : 'off'], [minutes, String(settings.quotaCheckMinutes)]]);
  // The quota check can take a while. Retain edits made during the request.
  for (const [field, value] of saved) if (field.value === submitted.get(field)) field.value = value;
  savedForms.set(form, settingsSnapshot(form, saved));
  await refresh();
  toast(wait ? tr('当前队列已等待额度恢复，定时检查已开启') : tr('额度自动恢复设置已保存；手动暂停不会被自动解除'));
}
$('#quota-recovery-form').onsubmit = event => {
  event.preventDefault();
  task($('#quota-recovery-form button'), () => saveQuotaSettings(false));
};
async function checkQueueQuota(resultSelector) {
  const result = await api('quota/check', {});
  const count = result.quota ? tr`已用 ${result.quota.used} / 每日限额 ${result.quota.limit}。` : '';
  notice(resultSelector, tr`${count}${serviceText(result.message)}。本次检查保留当前队列状态。`);
}
$('#quota-check-now').onclick = () => task($('#quota-check-now'), () => checkQueueQuota('#quota-check-result'));
$('#check-queue-quota').onclick = () => task($('#check-queue-quota'), () => checkQueueQuota('#queue-quota-result'));
$('#quota-wait-current').onclick = () => {
  if (!confirm(tr('确认将当前队列设为等待额度恢复，并开启定时检查？\n\n读取到每日额度恢复后会自动继续；单独暂停的书单不变。'))) return;
  task($('#quota-wait-current'), () => saveQuotaSettings(true));
};

async function readState() {
  const queueAtStart = queueRevision, websiteAtStart = websiteRevision, matchingAtStart = matchingRevision;
  try {
    const data = await api('state', undefined, AbortSignal.timeout(5000));
    const previous = state.app;
    if (previous && queueAtStart !== queueRevision) data.queue = previous.queue;
    if (previous && websiteAtStart !== websiteRevision) data.websiteBooklist = previous.websiteBooklist;
    if (previous && matchingAtStart !== matchingRevision) data.matching = previous.matching;
    const first = !previous; state.app = data;
    $('#app-version-panel').hidden = !data.version;
    $('#app-version').textContent = data.version ? tr`当前版本 ${data.version}` : '';
    $('#import-legacy').hidden = !desktop?.importLegacy || data.demo;
    $('#library-import').hidden = !desktop?.importLibraryBooks || data.demo;
    if (first && themeRevision === 0 && isTheme(data.appearance?.theme)) {
      savedTheme = data.appearance.theme;
      applyTheme(savedTheme);
    }
    notice('#connection-error', '');
    showMirrorNotice(data.browserSession?.mirror);
    $('#demo-banner').hidden = !data.demo;
    for (const button of checkSessionButtons) button.hidden = !!data.demo;
    const sessionChanged = previous && (previous.demo !== data.demo || previous.settings.site !== data.settings.site
      || previous.settings.browser !== data.settings.browser || previous.browserSession?.open !== data.browserSession?.open
      || previous.siteTrust?.status !== data.siteTrust?.status);
    const wasConnected = serviceConnected;
    serviceConnected = true;
    if (!wasConnected || sessionChanged) {
      const closedAfterLogin = wasConnected && previous?.browserSession?.open && !data.browserSession?.open
        && previous.settings.site === data.settings.site && previous.settings.browser === data.settings.browser
        && previouslyLoggedIn(sessionStatus) && previous.siteTrust?.status === 'verified'
        && data.siteTrust?.status === 'verified' && previous.demo === data.demo;
      invalidateSessionStatus();
      if (closedAfterLogin) { sessionStatus = 'saved'; renderSidebarStatus(); }
    }
    if (first) { $('#site-url').value = data.settings.site; $('#browser-choice').value = data.settings.browser || 'chrome'; $('#browser-mode').value = data.settings.browserMode || 'background'; $('#restore-session-on-start').value = data.settings.restoreSessionOnStart ? 'on' : 'off'; $('#download-directory-input').value = data.settings.downloadDirectory || data.directory; $('#download-concurrency').value = data.settings.downloadConcurrency || 2; }
    if (first) {
      $('#site-auto').checked = !!data.settings.autoUpdateSites;
      rememberSettings($('#settings-form'));
      rememberSettings($('#download-settings-form'));
    }
    // The draft check can finish before the state refresh, while the old site is still marked current.
    const directoryChanged = data.siteTrust && (previous?.settings.site !== data.settings.site ||
      previous?.siteTrust?.version !== data.siteTrust.version ||
      previous?.siteTrust?.alternatives?.length !== data.siteTrust.alternatives?.length);
    if (directoryChanged) renderDirectory(data.siteTrust);
    if (siteInput.value === data.settings.site && (!lastSiteCheck || lastSiteCheck.origin !== data.siteTrust?.origin ||
        lastSiteCheck.checkedAt !== data.siteTrust?.checkedAt || lastSiteCheck.version !== data.siteTrust?.version || lastSiteCheck.status !== data.siteTrust?.status)) showSiteCheck(data.siteTrust);
    else if (lastSiteCheck && data.siteTrust?.version && (lastSiteCheck.version !== data.siteTrust.version ||
        lastSiteCheck.alternatives?.length !== data.siteTrust.alternatives?.length)) {
      checkDraft();
    }
    if (first) { $('#quota-auto-resume').value = data.settings.quotaAutoResume ? 'on' : 'off'; $('#quota-check-minutes').value = data.settings.quotaCheckMinutes || 30; rememberSettings($('#quota-recovery-form')); }
    $('#download-directory').textContent = data.directory;
    if (first && !linkStale && data.websiteBooklist) $('#website-booklist-url').value = data.websiteBooklist.url;
    renderSidebarStatus();
    renderQueue(data.queue); textBooklist.renderMatching(data.matching); renderWebsiteBooklist(data.websiteBooklist);
    void checkAccount();
    // A Mac update waits until the initial state has rendered successfully.
    if (desktop && data.version) document.documentElement.dataset.readyVersion = data.version;
  } catch (e) {
    delete document.documentElement.dataset.readyVersion;
    if (serviceConnected !== false) {
      serviceConnected = false;
      invalidateSessionStatus();
    }
    notice('#connection-error', tr`无法连接本地服务：${serviceText(e.message)}。请确认服务仍在运行，或重新打开 ZlibraryNo。`, true);
  }
}

let refreshRequest, refreshAgain = false;
function refresh(queueFollowUp = true) {
  if (refreshRequest) {
    if (queueFollowUp) refreshAgain = true;
    return refreshRequest;
  }
  refreshRequest = (async () => {
    do {
      refreshAgain = false;
      await readState();
    } while (refreshAgain);
  })().finally(() => { refreshRequest = null; });
  return refreshRequest;
}
applyLayout(); selection(); await refresh();
const events = new EventSource('/api/events?progress=delta');
events.onopen = () => {
  eventsConnected = true;
  if (!serviceConnected) void refresh();
  window.dispatchEvent(new Event('mcp:activity'));
};
events.onerror = () => {
  eventsConnected = false;
  if (!document.hidden) {
    void refresh(false);
    window.dispatchEvent(new Event('mcp:activity'));
  }
};
events.addEventListener('queue', event => { if (!state.app) return; queueRevision++; state.app.queue = JSON.parse(event.data); renderQueue(state.app.queue); renderWebsiteBooklist(state.app.websiteBooklist); });
events.addEventListener('queue-progress', event => { if (state.app) { queueRevision++; renderProgress(JSON.parse(event.data)); } });
events.addEventListener('completions', event => updateCompletionNotices(JSON.parse(event.data)));
events.addEventListener('library', () => {
  window.dispatchEvent(new Event('library:update'));
  // Invalidate both positive and negative results, including lookups still in flight.
  knownRevision++;
  pendingKnownBooks.clear();
  for (const entry of knownLibraryBooks.values()) entry.expires = 0;
  clearTimeout(knownRefreshTimer);
  knownRefreshTimer = setTimeout(() => {
    const books = $$('[data-known-edition]').map(badge => {
      const [url, format] = JSON.parse(badge.dataset.knownEdition);
      return { url, format };
    });
    void checkKnownEditions(books);
  }, 200);
});
events.addEventListener('webdav', event => {
  const job = JSON.parse(event.data);
  window.dispatchEvent(new CustomEvent('webdav:update', { detail: job }));
  if (job.direction === 'upload' && ['failed', 'skipped', 'completed'].includes(job.status)) {
    const result = job.status === 'failed' ? serviceText(job.message) : [job.status === 'skipped' ? tr('相同文件已跳过') : tr('上传完成'), serviceText(job.message)].filter(Boolean).join(' · ');
    toast('WebDAV · ' + job.name + ' · ' + result, job.status === 'failed');
  }
});
events.addEventListener('mcp-activity', () => window.dispatchEvent(new Event('mcp:activity')));
events.addEventListener('booklist', event => { if (state.app) acceptWebsiteBooklist(JSON.parse(event.data)); });
let returnTimer;
function checkOnReturn() {
  // Windows can emit both visibilitychange and focus for the same activation.
  clearTimeout(returnTimer);
  returnTimer = setTimeout(() => {
    if (!document.hidden) void refresh(false).then(() => checkAccount({ force: true }));
  }, 100);
}
window.addEventListener('focus', checkOnReturn);
events.addEventListener('account-session', checkOnReturn);
document.addEventListener('visibilitychange', () => { if (!document.hidden) checkOnReturn(); });
if (location.hash === '#general') {
  history.replaceState(null, '', '/');
  view('settings');
  $('[data-settings="appearance-title"]').click();
  languageOptions.querySelector(':checked').focus();
}
let refreshTicks = 0;
setInterval(() => {
  if (!document.hidden && (!eventsConnected || ++refreshTicks % 7 === 0)) void refresh(false);
}, 1500);
