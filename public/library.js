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

function notice(message, error = false) {
  status.textContent = message || '';
  status.hidden = !message;
  status.classList.toggle('danger', error);
}

function row(item) {
  const bridge = window.desktopLibrary;
  const id = escapeHtml(item.id);
  const format = item.format === 'DEMO' ? '演示' : (item.format || '未知');
  const metadata = [item.author, item.year, languages[item.language] || item.language].filter(Boolean).map(escapeHtml).join(' · ');
  let actions = '';
  if (item.availability === 'available') {
    const saveLink = '<a class="button small" href="/api/library/files/' + encodeURIComponent(item.id) + '">保存副本</a>';
    actions = bridge?.openLibraryFile
      ? '<button type="button" class="button small" data-library-action="open">打开文件</button>'
      : saveLink;
    if (bridge?.revealLibraryFile) actions += '<button type="button" class="button small" data-library-action="reveal">打开所在目录</button>';
  } else if (item.canRelink && bridge?.relinkLibraryFile) {
    actions = '<button type="button" class="button small" data-library-action="relink">重新关联</button>';
  }
  const unavailable = labels[item.availability];
  return '<article class="library-row" data-library-id="' + id + '">'
    + '<span class="format-tag">' + escapeHtml(format) + '</span>'
    + '<div class="library-book"><h3>' + escapeHtml(item.title) + '</h3>'
    + (metadata ? '<p>' + metadata + '</p>' : '') + '<p>' + escapeHtml(item.filename) + '</p>'
    + (unavailable ? '<p class="library-unavailable">' + unavailable + '</p>' : '') + '</div>'
    + (actions ? '<div class="library-actions">' + actions + '</div>' : '') + '</article>';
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
    title.textContent = '已保存的书籍 · ' + data.total + ' 本';
    const emptyMessage = criteria.query || criteria.format ? '没有符合条件的书籍' : '下载完成的书籍会显示在这里';
    results.innerHTML = data.items.length ? data.items.map(row).join('') : '<p class="empty-inline">' + emptyMessage + '</p>';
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

results.addEventListener('click', async event => {
  const button = event.target.closest('[data-library-action]');
  if (!button) return;
  const card = button.closest('[data-library-id]');
  const id = card.dataset.libraryId;
  const bridge = window.desktopLibrary;
  button.disabled = true;
  try {
    if (button.dataset.libraryAction === 'relink') {
      if (await bridge.relinkLibraryFile(id)) {
        await loadLibrary(undefined, '已重新关联文件');
        results.querySelector('[data-library-id="' + CSS.escape(id) + '"] button')?.focus();
      }
      return;
    }
    const opened = button.dataset.libraryAction === 'open'
      ? await bridge.openLibraryFile(id) : await bridge.revealLibraryFile(id);
    if (!opened) {
      await loadLibrary();
      notice('无法打开此文件，请确认文件仍在原位置。', true);
    }
  } catch (error) {
    notice(error.message || '无法完成文件操作', true);
  } finally {
    button.disabled = false;
  }
});

new MutationObserver(() => {
  if (!libraryView.hidden) void loadLibrary();
  else request?.abort();
}).observe(libraryView, { attributes: true, attributeFilter: ['hidden'] });

window.addEventListener('library:update', () => {
  if (libraryView.hidden) return;
  clearTimeout(updateTimer);
  updateTimer = setTimeout(() => {
    if (!libraryView.hidden) void loadLibrary();
  }, 150);
});
