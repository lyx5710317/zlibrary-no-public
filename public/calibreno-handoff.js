import { serviceText, tr } from './i18n.js';
const $ = selector => document.querySelector(selector);
const bridge = window.desktopLibrary;
const dialog = $('#calibreno-handoff-dialog');
const historyButtons = document.querySelectorAll('[data-calibreno-history]');
const sendStatuses = document.querySelectorAll('[data-calibreno-send-status]');
const selectedDirectory = $('#calibreno-handoff-directory');
const notice = $('#calibreno-handoff-status');
const list = $('#calibreno-handoff-list');
const choose = $('#calibreno-handoff-choose');
const refresh = $('#calibreno-handoff-refresh');
const receive = $('#calibreno-handoff-receive');
const folder = $('#calibreno-handoff-open-inbox');
const details = $('#calibreno-handoff-help');
const labels = { waiting: tr('待入库'), added: tr('已入库'), duplicate: tr('已存在'), review: tr('待复核'), failed: tr('入库失败') };
let formats = new Set();
let current;
let sending = false;
let statusRecordId;

async function api(action = '', input) {
  const response = await fetch('/api/calibreno-handoff' + action, input === undefined ? {} : {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Local-Client': '1' }, body: JSON.stringify(input),
  });
  const data = await response.json();
  if (!response.ok) throw new Error(serviceText(data.error) || tr('无法访问 CalibreNo 发送记录。'));
  return data;
}

function showNotice(message, error = false) {
  notice.textContent = message;
  notice.hidden = !message;
  notice.classList.toggle('danger', error);
}

function showSendStatus(message, error = false) {
  for (const status of sendStatuses) {
    status.textContent = message;
    status.hidden = !message;
    status.classList.toggle('danger', error);
  }
}

function setAvailability(snapshot) {
  formats = new Set(snapshot.available && Array.isArray(snapshot.formats) ? snapshot.formats : []);
  for (const button of historyButtons) button.hidden = !formats.size;
  window.dispatchEvent(new Event('calibreno:availability'));
}

export function supportsCalibreNoHandoff(format) {
  return formats.has(format);
}

function recordLabel(item) {
  return item.retryable ? tr('发送失败') : labels[item.state] || labels.waiting;
}

function showRecordStatus(item, title = item.title) {
  statusRecordId = item.id;
  showSendStatus(`${item.filename || title} · ${recordLabel(item)}`, item.state === 'failed');
}

function recordRow(item, directory, busy) {
  const row = document.createElement('li');
  row.dataset.calibrenoHandoff = item.id;
  row.tabIndex = -1;
  const previousFolder = (item.state === 'waiting' || item.retryable) && item.directory && item.directory !== directory;
  const summary = document.createElement('p');
  const bookLabel = item.filename ? [item.filename] : [item.title, item.format];
  summary.textContent = [...bookLabel, recordLabel(item)].filter(Boolean).join(' · ');
  row.append(summary);
  if (previousFolder) {
    const location = document.createElement('p');
    location.className = 'calibreno-handoff-directory';
    location.textContent = item.directory;
    row.append(location);
  }
  if (item.retryable && !previousFolder) {
    const retry = document.createElement('button');
    retry.type = 'button';
    retry.className = 'button small';
    retry.textContent = tr('重试发送');
    retry.disabled = busy || sending;
    retry.addEventListener('click', () => void sendToCalibreNo({ libraryId: item.libraryId }, item.title));
    row.append(retry);
    return row;
  }
  let label, action, failure;
  if (['added', 'duplicate'].includes(item.state) && typeof item.targetLibraryId === 'string'
      && Number.isSafeInteger(item.targetBookId) && item.targetBookId > 0 && bridge?.openCalibreNoBook) {
    label = tr('在 CalibreNo 中查看');
    action = () => bridge.openCalibreNoBook(item.targetLibraryId, item.targetBookId);
    failure = tr('无法打开书籍。');
  } else if (previousFolder && bridge?.openCalibreNoInbox) {
    label = tr('打开文件夹');
    action = () => bridge.openCalibreNoInbox(item.id);
    failure = tr('无法打开文件夹。');
  }
  if (action) {
    const button = document.createElement('button');
    button.className = 'button small';
    button.type = 'button';
    if (!previousFolder) button.setAttribute('data-calibreno-open-book', '');
    button.textContent = label;
    button.addEventListener('click', () => void openInDesktop(action, failure));
    row.append(button);
  }
  return row;
}

function render(view) {
  const focusedId = document.activeElement?.dataset.calibrenoHandoff;
  const { available, items, busy, directory } = view;
  const currentItems = items.filter(item => !item.directory || item.directory === directory);
  const waiting = currentItems.some(item => item.state === 'waiting');
  const processing = items.some(item => item.state === 'review' || (item.state === 'failed' && !item.retryable));
  selectedDirectory.textContent = directory || '';
  selectedDirectory.hidden = !directory;
  choose.textContent = directory ? tr('更换文件夹') : tr('选择文件夹');
  choose.classList.toggle('primary', !directory);
  choose.hidden = !available || !bridge?.chooseCalibreNoInbox;
  choose.disabled = busy || sending;
  refresh.hidden = !available && !notice.classList.contains('danger');
  refresh.disabled = busy || sending;
  receive.hidden = !available || !directory || !waiting || !bridge?.receiveWithCalibreNo;
  receive.disabled = busy;
  folder.hidden = !available || !directory || !waiting;
  folder.disabled = busy;
  details.textContent = !directory ? tr('选择待整理文件夹。') : processing ? tr('到 CalibreNo「待整理」处理。') : '';
  details.hidden = !available || !details.textContent;
  let rows = items.map(item => recordRow(item, directory, busy));
  if (available && !rows.length && !busy) {
    const empty = document.createElement('li');
    empty.textContent = tr('暂无发送记录。');
    rows = [empty];
  }
  list.replaceChildren(...rows);
  list.hidden = !rows.length;
  if (focusedId) list.querySelector(`[data-calibreno-handoff="${CSS.escape(focusedId)}"]`)?.focus({ preventScroll: true });
}

async function loadRecords(view, chooseDirectory = false) {
  if (!view) return;
  if (view.busy) {
    view.refreshAgain = true;
    return;
  }
  view.busy = true;
  showNotice(chooseDirectory ? '' : tr('正在读取…'));
  render(view);
  const location = view.location;
  let focusId;
  try {
    if (chooseDirectory) {
      const result = await bridge.chooseCalibreNoInbox();
      if (!result || current !== view) return;
      view.directory = result.directory;
    }
    const params = new URLSearchParams();
    if (location?.id) params.set('focusId', location.id);
    if (location?.attemptId) params.set('focusAttemptId', location.attemptId);
    const snapshot = await api(params.size ? '?' + params : '');
    if (current !== view) return;
    Object.assign(view, {
      available: snapshot.available,
      directory: snapshot.configured && typeof snapshot.directory === 'string' ? snapshot.directory : null,
      items: Array.isArray(snapshot.items) ? snapshot.items : [],
    });
    const latest = statusRecordId && view.items.find(item => item.id === statusRecordId);
    if (latest) showRecordStatus(latest);
    if (!view.available) showNotice(tr('CalibreNo 发送记录暂不可用。'), true);
    else if (!location || view.location !== location) showNotice('');
    else if (snapshot.focus?.id) {
      if (!location.located) focusId = snapshot.focus.id;
      showNotice('');
    } else if (snapshot.focus?.state === 'sending') showNotice(tr('正在发送，稍后可刷新查看结果。'));
    else if (snapshot.focus?.state === 'failed') showNotice(serviceText(snapshot.focus.error) || tr('发送失败。'), true);
    else showNotice(tr('找不到这条 CalibreNo 发送记录。'));
  } catch (error) {
    if (current === view) showNotice(serviceText(error.message), true);
  } finally {
    view.busy = false;
    if (current === view) {
      render(view);
      if (focusId) {
        const row = list.querySelector(`[data-calibreno-handoff="${CSS.escape(focusId)}"]`);
        if (row) {
          location.located = true;
          row.focus({ preventScroll: true });
          row.scrollIntoView({ block: 'nearest' });
        }
      }
      if (view.refreshAgain) {
        view.refreshAgain = false;
        void loadRecords(view);
      }
    }
  }
}

export async function sendCalibreBatch(books, progress) {
  if (sending) throw new Error(tr('正在发送其他书籍，请稍后再试。'));
  sending = true;
  try {
    const snapshot = await api();
    if (!snapshot.available) throw new Error(tr('CalibreNo 发送暂不可用。'));
    if (!snapshot.configured && !(await bridge?.chooseCalibreNoInbox?.())?.directory) return null;
    const results = [];
    for (const book of books) {
      progress(book, results.length + 1);
      try {
        const { item } = await api('/send', { libraryId: book.id });
        if (!item || item.state === 'failed') throw new Error(tr('未能发送到待整理目录。'));
        results.push({ id: book.id });
      } catch (error) { results.push({ id: book.id, error: serviceText(error.message) }); }
    }
    return results;
  } finally { sending = false; }
}

export async function sendToCalibreNo(source, title) {
  if (!formats.size) return;
  if (sending) {
    showSendStatus(tr('另一册正在发送，请稍候。'));
    return;
  }
  sending = true;
  statusRecordId = undefined;
  let failure;
  showSendStatus(tr`${title} · 正在发送…`);
  if (current) {
    showNotice(tr('正在发送…'));
    render(current);
  }
  try {
    const snapshot = await api('?' + new URLSearchParams(source));
    if (!snapshot.available) throw new Error(tr('CalibreNo 发送暂不可用。'));
    if (!snapshot.configured) {
      if (!bridge?.chooseCalibreNoInbox) throw new Error(tr('请在桌面版选择待整理文件夹。'));
      showSendStatus(tr`${title} · 选择待整理文件夹`);
      const selection = await bridge.chooseCalibreNoInbox();
      if (!selection?.directory) {
        showSendStatus(tr`${title} · 已取消发送`);
        return;
      }
      showSendStatus(tr`${title} · 正在发送…`);
    }
    const { item } = await api('/send', source);
    if (!item) throw new Error(tr('无法读取发送结果。'));
    showRecordStatus(item, title);
  } catch (error) {
    failure = serviceText(error.message);
    showSendStatus(`${title} · ${failure}`, true);
  } finally {
    sending = false;
    if (current) {
      if (failure) {
        showNotice(failure, true);
        render(current);
      } else {
        void loadRecords(current);
      }
    }
  }
}

async function openInDesktop(action, fallback) {
  const view = current;
  try {
    if (await action() === false) throw new Error();
  } catch {
    if (current === view) showNotice(fallback, true);
  }
}

function openHistory(location) {
  if (!location && (!formats.size || dialog.open)) return;
  if (!dialog.open) {
    current = { available: true, directory: null, items: [], busy: false };
    dialog.showModal();
  }
  current.location = location;
  void loadRecords(current);
}

for (const button of historyButtons) button.addEventListener('click', () => openHistory());
document.addEventListener('zlib:locate-calibreno-handoff', event => {
  const id = typeof event.detail?.id === 'string' ? event.detail.id : '';
  const attemptId = typeof event.detail?.attemptId === 'string' ? event.detail.attemptId : '';
  if (id || attemptId) openHistory({ id, attemptId, located: false });
});
choose.addEventListener('click', () => void loadRecords(current, true));
refresh.addEventListener('click', () => void loadRecords(current));
receive.addEventListener('click', () => void openInDesktop(() => bridge.receiveWithCalibreNo(),
  tr('在 CalibreNo「待整理」添加文件夹。')));
folder.addEventListener('click', () => void openInDesktop(() => bridge.openCalibreNoInbox(), tr('无法打开文件夹。')));
dialog.addEventListener('close', () => { if (!dialog.open) current = undefined; });

if (bridge?.openCalibreNoInbox) void api('?capability=1').then(setAvailability).catch(() => {});
