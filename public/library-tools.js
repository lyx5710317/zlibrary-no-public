import { serviceText, tr } from './i18n.js';
import { openWebdavImport, uploadToWebdav } from './webdav.js';
import { openBatchTransfer } from './transfer.js';
import { sendCalibreBatch, supportsCalibreNoHandoff } from './calibreno-handoff.js';
import { batchConversionTargets, openConversion, invalidateExportDirectory, forgetRemovedBooks } from './conversion.js';

const bridge = window.desktopLibrary;
const el = id => document.getElementById('library-' + id);
const all = selector => [...document.querySelectorAll(selector)];
const selected = new Map();
const batch = el('batch');
const importDialog = el('import-dialog');
const actionDialog = el('action-dialog');
const list = document.getElementById('local-library-results');
const filters = all('[data-library-filter]');
let working = false, importing = false, action, selectionRequest, selectionRevision = 0;

async function post(route, data, signal) {
  const response = await fetch('/api/' + route, {
    signal, method: 'POST', headers: { 'content-type': 'application/json', 'x-local-client': '1' }, body: JSON.stringify(data),
  });
  const result = await response.json();
  if (!response.ok) throw new Error(serviceText(result.error) || tr('无法完成操作。'));
  return result;
}

function report(message, errors = []) {
  el('report').hidden = false;
  el('report-text').textContent = message;
  el('report-errors').replaceChildren(...errors.map(value => {
    const li = document.createElement('li');
    li.textContent = value;
    return li;
  }));
}
el('report-close').onclick = () => { el('report').hidden = true; };

export function libraryFilters() {
  const values = Object.fromEntries(filters.map(input => [input.dataset.libraryFilter, input.value]));
  const count = filters.filter(input => input.dataset.libraryFilter !== 'sort' && input.value).length;
  el('filters-toggle').querySelector('span').textContent = count ? tr('筛选 · ') + count : tr('筛选');
  return { ...values, direction: el('direction').value };
}

export function updateLanguages(languages = []) {
  const field = filters.find(input => input.dataset.libraryFilter === 'language');
  const current = field.value;
  if (current && !languages.includes(current)) languages.push(current);
  field.replaceChildren(new Option(tr('全部语言'), ''), ...languages.map(value => new Option(value === '未标注' ? tr('未标注') : value, value)));
  field.value = current;
}

function controls() {
  el('select').disabled = working;
  el('selected-count').textContent = tr('已选 ') + selected.size + tr(' 本');
  for (const item of all('[data-batch-book]')) {
    item.disabled = working || (!selected.size && !['page', 'all'].includes(item.dataset.batchBook));
  }
  for (const card of list.querySelectorAll('[data-library-id]')) {
    const check = card.querySelector('.library-choice input');
    if (!check) continue;
    check.disabled = working;
    check.checked = selected.has(card.dataset.libraryId);
    card.toggleAttribute('data-chosen', check.checked);
  }
}

export function cancelSelectionRequest() {
  selectionRevision++;
  selectionRequest?.abort();
}

export function clearSelection() {
  cancelSelectionRequest();
  selected.clear();
  controls();
}

export function renderChoices(books) {
  list.toggleAttribute('data-selecting', !batch.hidden);
  if (batch.hidden) return;
  const byId = new Map(books.map(book => [book.id, book]));
  for (const card of list.querySelectorAll('[data-library-id]')) {
    const book = byId.get(card.dataset.libraryId);
    const label = document.createElement('label');
    label.className = 'library-choice';
    const check = document.createElement('input');
    check.type = 'checkbox';
    check.setAttribute('aria-label', tr('选择《') + book.title + '》');
    check.onchange = () => {
      if (check.checked) selected.set(book.id, book);
      else selected.delete(book.id);
      controls();
    };
    label.append(check);
    card.prepend(label);
    const cover = card.querySelector('.library-cover-open');
    // A single native checkbox owns both the cover and its check mark.
    check.id = 'library-select-' + book.id;
    const hit = document.createElement('label');
    hit.className = cover.className;
    hit.htmlFor = check.id;
    hit.title = book.title;
    hit.append(...cover.childNodes);
    cover.replaceWith(hit);
  }
  controls();
}

let pendingBooks = [];
let conversionChoices;
function updateTargetCount() {
  const eligible = conversionChoices?.get(el('target').value)?.size || 0;
  el('target-count').textContent = tr('可转换') + ' ' + eligible + tr(' 本') + ' · ' +
    tr('跳过') + ' ' + (pendingBooks.length - eligible) + tr(' 本');
}
el('target').onchange = updateTargetCount;
el('trash').onchange = () => {
  el('action-go').textContent = el('trash').checked ? tr('移出并移至回收站…') : tr('仅移出书库');
};
export function removeBook(book) {
  if (!working) configureAction('remove', [book]);
}

function configureAction(kind, items, targets) {
  pendingBooks = items;
  action = kind;
  const converting = kind === 'convert', exporting = kind === 'export';
  el('action-heading').textContent = (converting ? tr('批量转换') : exporting ? tr('批量导出') : tr('移出书库')) + ' · ' + items.length + tr(' 本');
  el('action-description').textContent = converting
    ? tr('仅处理支持目标格式的书籍。PDF 使用本地规则和自动识别。')
    : exporting ? tr('支持 EPUB、TXT、FB2 和已有完整逐页结果的 PDF。每本书单独导出。')
      : (items.length === 1 ? '《' + items[0].title + '》\n' : '') + tr('默认只移出书库，保留磁盘文件、云端副本和下载记录。');
  el('target-wrap').hidden = !converting;
  el('target-count').hidden = !converting;
  el('export-formats').hidden = !exporting;
  el('trash-wrap').hidden = kind !== 'remove' || !bridge?.trashLibraryBooks || items.length > 50 || !items.every(book => book.canTrash);
  el('trash').checked = false;
  if (converting) {
    if (!targets.size) throw new Error(tr('所选文件暂不支持转换。'));
    conversionChoices = targets;
    el('target').replaceChildren(...[...targets.keys()].map(name => new Option(name, name)));
    updateTargetCount();
  }
  el('action-go').textContent = converting ? tr('开始转换') : exporting ? tr('选择导出目录…') : tr('仅移出书库');
  actionDialog.dataset.action = kind;
  actionDialog.showModal();
}

function setupImport(reload) {
  importDialog.querySelector('[data-import-kind="koreader"]').hidden = !bridge?.koreader;
  el('import').onclick = () => importDialog.showModal();
  el('import-close').onclick = () => {
    if (!importing) return importDialog.close();
    if (el('import-close').disabled) return;
    el('import-close').disabled = true;
    el('import-close').textContent = tr('正在停止…');
    void bridge.cancelLibraryImport().catch(() => {
      if (!importing) return;
      el('import-close').disabled = false;
      el('import-close').textContent = tr('停止导入');
    });
  };
  importDialog.oncancel = event => {
    if (!importing) return;
    event.preventDefault();
    el('import-close').click();
  };
  bridge?.onLibraryImportProgress?.(update => {
    el('import-progress').textContent = update.phase === 'scan' ? tr('正在扫描 · 找到 ') + update.total + tr(' 本')
      : update.phase === 'check' ? tr('正在检查书库中已有文件…')
        : tr('正在导入 ') + update.current + ' / ' + update.total + ' · ' + update.filename;
  });
  for (const button of all('[data-import-kind]')) button.onclick = async () => {
    const kind = button.dataset.importKind;
    if (kind === 'webdav') { importDialog.close(); await openWebdavImport(); return; }
    if (importing) return;
    importing = true;
    let cancelledPicker = false;
    el('import-options').hidden = true;
    el('import-progress').hidden = false;
    el('import-progress').textContent = tr('等待选择…');
    el('import-close').textContent = tr('停止导入');
    try {
      const mode = importDialog.querySelector('input:checked').value;
      const result = await bridge.importLibraryBooks(kind, mode);
      if (!result) { cancelledPicker = true; return; }
      const counts = [tr('新增 ') + result.added + tr(' 本'), tr('跳过重复 ') + result.duplicate + tr(' 本'), tr('失败 ') + result.failed + tr(' 项')];
      if (kind === 'koreader') counts.push(tr('读取 ') + (result.reading || 0) + tr(' 本的阅读记录'));
      if (result.related) counts.push(result.related + tr(' 本有相近版本，请在详情中核对'));
      report((result.cancelled ? tr('已停止 · ') : '') + counts.join(' · '),
        result.errors.map(item => item.filename + ' · ' + item.reason));
      await reload(1);
    } catch (error) { report(serviceText(error.message)); }
    finally {
      importing = false;
      el('import-close').disabled = false;
      el('import-close').textContent = tr('关闭');
      el('import-options').hidden = false;
      el('import-progress').hidden = true;
      if (cancelledPicker) button.focus();
      else importDialog.close();
    }
  };
}

export function installLibraryTools({ books, criteria, search, reload, render, closeDetails, reset }) {
  setupImport(reload);
  el('direction').onclick = () => {
    const button = el('direction');
    button.value = button.value === 'asc' ? 'desc' : 'asc';
    button.textContent = button.value === 'asc' ? tr('↑ 升序') : tr('↓ 降序');
    search();
  };
  for (const input of filters) input.onchange = search;
  el('filters-toggle').onclick = () => {
    el('filters').hidden = !el('filters').hidden;
    el('filters-toggle').setAttribute('aria-expanded', String(!el('filters').hidden));
  };
  el('reset').onclick = () => {
    for (const input of filters) if (input.dataset.libraryFilter !== 'sort') input.value = '';
    reset();
  };
  el('select').onclick = () => {
    closeDetails();
    batch.querySelector('[data-batch-book="transfer"]').hidden = !bridge?.koreader || !document.getElementById('demo-banner').hidden;
    batch.hidden = !batch.hidden;
    el('select').textContent = batch.hidden ? tr('多选') : tr('完成');
    el('select').setAttribute('aria-pressed', String(!batch.hidden));
    clearSelection();
    render();
  };
  actionDialog.addEventListener('close', () => { if (!actionDialog.open) pendingBooks = []; });
  el('action-back').onclick = () => actionDialog.close();
  el('action-go').onclick = () => { actionDialog.close(); void run(action, true, pendingBooks); };
  batch.onclick = event => {
    const button = event.target.closest('[data-batch-book]');
    if (button) void run(button.dataset.batchBook);
  };

  async function run(kind, confirmed = false, items = [...selected.values()]) {
    if (working) return;
    working = true;
    controls();
    const revision = selectionRevision;
    const ids = items.map(item => item.id);
    const progress = (book, n) => report(tr('正在发送 ') + n + ' / ' + items.length + ' · ' + book.title);
    try {
      if (kind === 'clear') return clearSelection();
      if (kind === 'page' || kind === 'all') {
        if (kind === 'all') selectionRequest = new AbortController();
        const sources = kind === 'page' ? books() : (await post('library/selection', criteria(),
          AbortSignal.any([selectionRequest.signal, AbortSignal.timeout(120_000)]))).items;
        if (revision === selectionRevision) for (const book of sources) selected.set(book.id, book);
        return;
      }
      if (!items.length) return;
      if (['convert', 'export'].includes(kind) && items.length > 20) throw new Error(tr('转换或导出每批最多选择 20 本。'));
      if (kind === 'webdav' && items.length > 50) throw new Error(tr('WebDAV 每批最多选择 50 本。'));
      if (['convert', 'export', 'remove'].includes(kind) && !confirmed) {
        const targets = kind === 'convert' ? await batchConversionTargets(items) : undefined;
        if (revision === selectionRevision) configureAction(kind, items, targets);
        return;
      }
      let results, description;
      if (kind === 'remove') {
        if (!el('trash-wrap').hidden && el('trash').checked) {
          const outcome = await bridge.trashLibraryBooks(ids);
          if (!outcome) return;
          forgetRemovedBooks(outcome.removed);
          for (const id of outcome.removed) selected.delete(id);
          report(tr('已移入回收站 ') + outcome.removed.length + tr(' 本 · 保留 ') + (ids.length - outcome.removed.length) + tr(' 本'));
        } else {
          const outcome = await post('library/remove', { ids });
          forgetRemovedBooks(ids);
          for (const id of ids) selected.delete(id);
          report(tr('已移出 ') + outcome.removed + tr(' 本，磁盘文件仍保留。'));
        }
        await reload();
        return;
      }
      if (kind === 'webdav') {
        ({ results } = await uploadToWebdav(ids));
        window.dispatchEvent(new Event('library:update'));
        description = tr('已提交 WebDAV 上传');
      } else if (kind === 'transfer') {
        if (ids.length > 50) throw new Error(tr('传书每批最多选择 50 本。'));
        results = await openBatchTransfer(ids);
        if (!results) return;
      } else if (kind === 'calibreno') {
        results = await sendCalibreBatch(items, progress);
        if (!results) return;
        description = tr('已交给 CalibreNo');
      } else {
        const options = { ids, format: el('target').value };
        if (kind === 'export') {
          const exportFormats = all('#library-export-formats input:checked').map(input => input.value);
          if (!exportFormats.length) throw new Error(tr('请至少选择一种导出格式。'));
          const destination = await bridge.chooseExportDirectory();
          if (!destination) return;
          invalidateExportDirectory();
          Object.assign(options, { format: 'EXPORT', destinationId: destination.selectionId, exportFormats });
        }
        const skipped = [];
        if (kind === 'convert') {
          const eligible = conversionChoices.get(options.format);
          options.ids = ids.filter(id => eligible.has(id));
          for (const item of items) if (!eligible.has(item.id)) {
            skipped.push({ id: item.id, error: item.format === options.format
              ? tr('已是目标格式') : tr('文件不可用或格式不支持') });
          }
        }
        ({ results } = await post('conversions/batch', options));
        results.push(...skipped);
        description = kind === 'export' ? tr('已提交导出') : tr('已提交转换');
      }
      const errors = [];
      for (const row of results) {
        if (row.error) errors.push((items.find(item => item.id === row.id)?.title || '') + ' · ' + serviceText(row.error));
        else selected.delete(row.id);
      }
      if (kind === 'transfer') {
        const skipped = results.filter(row => row.skipped).length;
        report(tr('KOReader · 已发送 ') + (results.length - errors.length - skipped) + tr(' 本 · 跳过重复 ') + skipped +
          tr(' 本 · 失败 ') + errors.length + tr(' 本'), errors);
      } else report(description + ' ' + (results.length - errors.length) + tr(' 本 · 未提交 ') + errors.length + tr(' 本'), errors);
      if (results.some(row => row.jobId) && !document.getElementById('view-library').hidden) {
        openConversion(null, 'jobs', undefined, errors);
      }
    } catch (error) {
      if (!selectionRequest?.signal.aborted) report(error.name === 'TimeoutError' ? tr('读取书库超时，请缩小筛选范围后重试。') : serviceText(error.message));
    } finally { selectionRequest = undefined; working = false; controls(); }
  }
  const available = () => {
    batch.querySelector('[data-batch-book="calibreno"]').hidden = !supportsCalibreNoHandoff('EPUB');
    batch.querySelector('[data-batch-book="export"]').hidden = !bridge?.chooseExportDirectory;
  };
  window.addEventListener('calibreno:availability', available);
  available();
}
