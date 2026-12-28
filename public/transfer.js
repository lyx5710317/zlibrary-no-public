import { serviceText, tr, locale } from './i18n.js';
const $ = selector => document.querySelector(selector);
const settingsView = $('#view-settings');
const settingsSection = $('#transfer-settings');
const settingsStatus = $('#transfer-settings-status');
const koChoose = $('#ko-choose');
const koPanel = koChoose.closest('details');
koPanel.hidden = !window.desktopLibrary?.koreader;
async function koFolder(action) {
  koChoose.disabled = true;
  try {
    const dir = await window.desktopLibrary.koreader(action);
    if (dir) $('#ko-folder').textContent = dir;
  } catch (error) { notice(settingsStatus, serviceText(error.message), true); }
  finally { koChoose.disabled = false; }
}
koPanel.ontoggle = () => { if (koPanel.open) void koFolder('folder'); };
koChoose.onclick = () => koFolder('choose');
const dialog = $('#transfer-dialog');
const targetField = $('#transfer-target');
const koDestination = $('#transfer-ko');
const chooseDirectory = $('#transfer-ko-choose');
const closeButton = $('#transfer-close');
const sendButton = $('#transfer-send');
const result = $('#transfer-result');
const bookName = $('#transfer-book-name');
const manual = $('#transfer-manual');
const booxPage = $('#transfer-boox-page');
const fileLocation = $('#transfer-file-location');
const saveCopy = $('#transfer-save-copy');
const setup = $('#transfer-setup');
const alternatives = $('#transfer-alternatives');
const targetHelp = {
  kindle: tr('通过发件邮箱发送。发信后请在 Kindle 联网时同步书库。'),
  weread: tr('在专用浏览器的微信读书页面上传 EPUB。首次使用需要扫码登录。'),
  boox: tr('请在同一网络上的设备中打开 BOOXDrop。跨网时可以使用云端上传。'),
  koreader: tr('同名同内容跳过，内容不同另存。保留原有阅读记录。'),
};
const methods = { kindle: tr('邮件传书'), weread: tr('网页传书'), boox: tr('局域网传书'), koreader: tr('目录传书') };
const manualLabels = { kindle: tr('打开 Kindle 网页传书'), weread: tr('打开微信读书传书页'), boox: tr('打开 Send2BOOX 云端传书') };
const labels = { kindle: 'Kindle', weread: tr('微信读书'), boox: 'BOOX', koreader: 'KOReader' };
const statuses = { sending: tr('正在传书'), sent: tr('已发送'), imported: tr('已导入'), submitted: tr('已提交'),
  skipped: tr('已存在'), interrupted: tr('已中断'),
  unconfirmed: tr('待确认'), failed: tr('失败'), login_required: tr('等待登录'), manual: tr('需要手动完成') };
let state;
let selected;
let settingsBusy = false;
let settingsRevision = 0, settingsRead;
const editedFields = new WeakSet();
const pendingConfirmations = new Set();

function notice(node, message, error = false) {
  node.textContent = message;
  node.hidden = !message;
  node.classList.toggle('danger', error);
}

async function api(action = '', input, signal) {
  const timeout = AbortSignal.timeout(action === 'send' ? 660_000 : input === undefined ? 12_000 : 75_000);
  const deadline = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const response = await fetch(`/api/transfers${action ? `/${action}` : ''}`, input === undefined ? { signal: deadline } : {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Local-Client': '1' }, body: JSON.stringify(input),
    signal: deadline,
  });
  const data = await response.json();
  if (!response.ok) throw new Error(serviceText(data.error) || tr('传书请求失败'));
  return data;
}

function renderHistory(history) {
  $('#transfer-history').replaceChildren(...(history.length ? history : [null]).map(item => {
    const row = document.createElement('li');
    if (!item) {
      row.textContent = tr('暂无传书记录');
      return row;
    }
    row.dataset.transferRecord = item.id;
    row.tabIndex = -1;
    row.textContent = `${labels[item.target]} · ${item.filename} · ${item.confirmedAt ? tr('已导入 · 手动确认') : statuses[item.status] || tr('待确认')}`;
    const detail = document.createElement('small');
    detail.textContent = item.confirmedAt
      ? tr`传书于 ${new Date(item.time).toLocaleString(locale)} · 确认于 ${new Date(item.confirmedAt).toLocaleString(locale)}`
      : `${new Date(item.time).toLocaleString(locale)} · ${serviceText(item.message)}`;
    row.append(detail);
    if (item.target === 'weread' && item.status === 'unconfirmed') {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'button small transfer-confirm';
      button.textContent = tr('确认已导入');
      button.setAttribute('aria-label', tr`确认《${item.filename}》已导入微信读书`);
      button.disabled = pendingConfirmations.has(item.id);
      button.addEventListener('click', async () => {
        if (pendingConfirmations.has(item.id)) return;
        pendingConfirmations.add(item.id);
        button.disabled = true;
        try {
          const { record } = await api('confirm', { id: item.id });
          settingsRevision++;
          state.history = state.history.map(entry => entry.id === record.id ? record : entry);
          renderHistory(state.history);
          notice(settingsStatus, tr`已确认《${record.filename}》导入微信读书`);
          $(`[data-transfer-record="${CSS.escape(record.id)}"]`)?.focus({ preventScroll: true });
        } catch (error) {
          notice(settingsStatus, serviceText(error.message), true);
        } finally {
          pendingConfirmations.delete(item.id);
          const currentButton = $(`[data-transfer-record="${CSS.escape(item.id)}"] .transfer-confirm`);
          if (currentButton) currentButton.disabled = false;
        }
      });
      row.append(button);
    }
    return row;
  }));
}

function renderSettings(next, saved) {
  state = next;
  const desktopCredentials = state.credentials === 'system';
  $('#kindle-secret-field').hidden = !desktopCredentials;
  $('#kindle-secret-help').textContent = desktopCredentials
    ? tr('授权码保存在本机。编辑收件地址时，留空可保留已有授权码。')
    : tr('启动网页版前请设置环境变量 KINDLE_SMTP_SECRET，再保存收发件信息。');
  for (const target of state.targets) {
    const form = $(`#${target.id}-transfer-settings`);
    if (!form) continue;
    for (const input of form.querySelectorAll('input, select')) {
      const submitted = saved?.target === target.id && (saved.remove || input.value === saved[input.name]);
      if (submitted || !editedFields.has(input)) {
        input.value = target.settings?.[input.name] ?? (input.name === 'port' ? '465' : '');
        editedFields.delete(input);
      }
      input.disabled = state.demo || (input.name === 'secret' && !desktopCredentials);
    }
    if (target.id === 'kindle' && saved?.target === 'kindle') delete form.elements.host.dataset.suggested;
    form.querySelector('[type="submit"]').disabled = state.demo;
    form.querySelector('[data-transfer-test]').disabled = !target.ready;
    form.querySelector('[data-transfer-remove]').hidden = !target.settings || state.demo;
  }
  renderHistory(state.history);
}

async function refreshSettings() {
  settingsRead?.abort();
  const read = new AbortController();
  settingsRead = read;
  const revision = ++settingsRevision;
  try {
    const snapshot = await api('', undefined, read.signal);
    if (read.signal.aborted || revision !== settingsRevision) return;
    renderSettings(snapshot);
    if (state.demo) notice(settingsStatus, tr('演示模式只模拟传书。'));
  } catch (error) {
    if (!read.signal.aborted && revision === settingsRevision) notice(settingsStatus, serviceText(error.message), true);
  } finally {
    if (settingsRead === read) settingsRead = undefined;
  }
}

async function settingsAction(button, action, input) {
  if (settingsBusy) return;
  settingsBusy = true;
  button.disabled = true;
  notice(settingsStatus, action === 'test' ? tr('正在检查连接…') : tr('正在保存…'));
  try {
    const response = await api(action, input);
    if (action === 'settings') {
      settingsRevision++;
      renderSettings(response, input);
    }
    notice(settingsStatus, serviceText(response.message) || (input.remove ? tr('已清除传书设置') : tr('已保存传书设置')));
  } catch (error) {
    notice(settingsStatus, serviceText(error.message), true);
  } finally {
    settingsBusy = false;
    button.disabled = false;
  }
}

settingsSection.addEventListener('input', event => {
  if (event.target.matches('[data-transfer-target] :is(input, select)')) editedFields.add(event.target);
});

const kindleFields = $('#kindle-transfer-settings').elements;
kindleFields.sender.addEventListener('input', () => {
  const gmail = /@(gmail|googlemail)\.com$/i.test(kindleFields.sender.value.trim());
  const host = kindleFields.host;
  if (gmail && !host.value) {
    host.value = 'smtp.gmail.com';
    host.dataset.suggested = 'true';
    editedFields.add(host);
  } else if (!gmail && host.dataset.suggested) {
    host.value = '';
    delete host.dataset.suggested;
  }
});
kindleFields.host.addEventListener('input', () => { delete kindleFields.host.dataset.suggested; });
$('#kindle-advanced').addEventListener('invalid', () => { $('#kindle-advanced').open = true; }, true);

settingsSection.addEventListener('submit', event => {
  const form = event.target.closest('[data-transfer-target]');
  if (!form) return;
  event.preventDefault();
  const values = Object.fromEntries(new FormData(form));
  void settingsAction(event.submitter || form.querySelector('[type="submit"]'), 'settings', { ...values, target: form.dataset.transferTarget });
});

settingsSection.addEventListener('click', event => {
  const button = event.target.closest('[data-transfer-test], [data-transfer-remove]');
  if (!button) return;
  if (button.dataset.transferTest) void settingsAction(button, 'test', { target: button.dataset.transferTest });
  else void settingsAction(button, 'settings', { target: button.dataset.transferRemove, remove: true });
});

const settingsObserver = new MutationObserver(() => {
  if (settingsView.hidden || settingsSection.hidden) settingsRead?.abort();
  else if (!settingsBusy) void refreshSettings();
});
for (const panel of [settingsView, settingsSection]) {
  settingsObserver.observe(panel, { attributes: true, attributeFilter: ['hidden'] });
}

function activeTarget() {
  const id = targetField.querySelector('input:checked')?.value;
  return selected?.targets?.find(target => target.id === id);
}

function compatible(target) {
  return selected?.demo || target?.id === 'koreader' || target?.formats?.includes(selected?.book?.format);
}

function updateDialog() {
  const target = activeTarget();
  const ko = target?.id === 'koreader';
  const ready = Boolean(target?.ready && compatible(target));
  targetField.disabled = !target || selected.busy;
  sendButton.disabled = !ready || selected.busy;
  closeButton.disabled = ko && selected.busy;
  chooseDirectory.disabled = selected.busy;
  koDestination.hidden = !ko;
  $('#transfer-ko-path').textContent = ko ? selected.folder || tr('首次发送时选择目录') : '';
  chooseDirectory.hidden = !selected.folder;
  chooseDirectory.textContent = tr('更换目录…');
  sendButton.textContent = selected.busy ? tr('处理中…') : selected.resend ? tr('确认重新发送')
    : ko && !selected.folder ? tr('选择目录并发送…') : tr('发送');
  setup.hidden = !target || target.ready;
  manual.hidden = !target?.manualUrl || selected.demo || !compatible(target);
  if (!manual.hidden) {
    manual.href = target.manualUrl;
    manual.textContent = manualLabels[target.id];
  }
  booxPage.hidden = target?.id !== 'boox' || !target.settings?.url || selected.demo;
  fileLocation.hidden = !selected.book || !window.desktopLibrary?.revealLibraryFile || manual.hidden;
  saveCopy.hidden = !selected.book || Boolean(window.desktopLibrary?.revealLibraryFile) || manual.hidden;
  if (!saveCopy.hidden) saveCopy.href = `/api/library/files/${encodeURIComponent(selected.book.libraryId)}`;
  alternatives.hidden = manual.hidden && booxPage.hidden && fileLocation.hidden && saveCopy.hidden;
  $('#transfer-target-help').textContent = !target ? '' : selected.demo ? tr('本次操作使用演示文件。')
    : !compatible(target) ? tr`${tr(target.label)} 在程序中支持 ${target.formats.join('、')} 文件。`
      : !target.ready ? tr('请先在传书设置中配置此目标。') : targetHelp[target.id];
}

function showTarget(target, checked) {
  const label = document.createElement('label');
  const radio = document.createElement('input');
  radio.type = 'radio';
  radio.name = 'target';
  radio.value = target.id;
  radio.checked = checked;
  const detail = document.createElement('span');
  detail.textContent = !compatible(target) ? tr('格式不支持') : !target.ready ? tr('待配置') : methods[target.id];
  label.append(radio, tr(target.label), detail);
  targetField.append(label);
}

export function openBatchTransfer(ids) {
  if (dialog.open) return;
  const batch = { ids };
  const completed = new Promise(resolve => {
    dialog.addEventListener('close', () => resolve(batch.results), { once: true });
  });
  void openTransfer(null, batch);
  return completed;
}

export async function openTransfer(input, batch) {
  if (dialog.open) return;
  const current = selected = { busy: false, resend: false, batch };
  alternatives.open = false;
  bookName.textContent = '';
  $('#transfer-book-info').textContent = '';
  targetField.replaceChildren();
  updateDialog();
  notice(result, tr('正在读取本地书籍…'));
  dialog.showModal();
  try {
    const [book, snapshot] = await Promise.all([batch ? null : api('book', input), api()]);
    if (selected !== current) return;
    const targets = batch ? [] : snapshot.targets;
    if (!snapshot.demo && window.desktopLibrary?.koreader) {
      current.folder = await window.desktopLibrary.koreader('folder').catch(() => '');
      if (selected !== current) return;
      targets.push({ id: 'koreader', label: labels.koreader, ready: true });
    }
    if (!targets.length) throw new Error(tr('当前环境不支持批量传书。'));
    Object.assign(current, { book, targets, demo: snapshot.demo });
    bookName.textContent = batch ? tr('已选 ') + batch.ids.length + tr(' 本') : book.title || book.filename;
    $('#transfer-book-info').textContent = batch ? tr('批量传书') : book.format + ' · ' +
      (book.bytes < 1048576 ? Math.ceil(book.bytes / 1024) + ' KB' : (book.bytes / 1048576).toFixed(1) + ' MB');
    const first = targets.find(target => target.ready && compatible(target)) || targets.find(compatible) || targets[0];
    for (const target of targets) showTarget(target, target === first);
    notice(result, '');
    updateDialog();
    targetField.querySelector('input:checked').focus();
  } catch (error) {
    if (selected === current) notice(result, serviceText(error.message), true);
  }
}

document.addEventListener('click', event => {
  const button = event.target.closest('[data-transfer-library], [data-transfer-job]');
  if (!button) return;
  void openTransfer(button.dataset.transferLibrary ? { libraryId: button.dataset.transferLibrary } : { jobId: button.dataset.transferJob });
});

targetField.addEventListener('change', () => {
  alternatives.open = false;
  selected.resend = false;
  notice(result, '');
  updateDialog();
});

chooseDirectory.addEventListener('click', async () => {
  const current = selected;
  if (!current || current.busy) return;
  current.busy = true;
  updateDialog();
  try {
    const folder = await window.desktopLibrary.koreader('choose');
    if (folder && selected === current) {
      current.folder = folder;
      $('#ko-folder').textContent = folder;
      notice(result, '');
    }
  } catch (error) {
    if (selected === current) notice(result, serviceText(error.message), true);
  } finally {
    current.busy = false;
    if (selected === current) updateDialog();
  }
});

$('#transfer-form').addEventListener('submit', async event => {
  event.preventDefault();
  if (sendButton.disabled) return;
  const current = selected;
  current.busy = true;
  updateDialog();
  notice(result, tr('正在传书…'));
  try {
    const target = activeTarget().id;
    if (target === 'koreader') {
      const rows = await window.desktopLibrary.koreader('send', current.batch?.ids || [current.book.libraryId]);
      if (selected !== current) return;
      if (!rows?.length) return notice(result, tr('已取消发送'));
      current.folder = await window.desktopLibrary.koreader('folder').catch(() => current.folder);
      if (current.folder) $('#ko-folder').textContent = current.folder;
      if (current.batch) {
        current.batch.results = rows;
        dialog.close();
      } else {
        const row = rows[0];
        notice(result, serviceText(row.error) || row.filename + ' · ' + serviceText(row.message), !!row.error);
      }
      return;
    }
    const transfer = await api('send', { libraryId: current.book.libraryId, target, resend: current.resend });
    if (selected !== current) return;
    current.resend = transfer.duplicate === true;
    if (transfer.status === 'manual' || transfer.status === 'failed') alternatives.open = true;
    notice(result, transfer.duplicate ? tr`已有传书记录。${serviceText(transfer.message)} 如需再传，请确认重新发送。` : serviceText(transfer.message), transfer.status === 'failed');
  } catch (error) {
    if (selected === current) notice(result, serviceText(error.message), true);
  } finally {
    if (selected === current) {
      current.busy = false;
      updateDialog();
    }
  }
});

fileLocation.addEventListener('click', async () => {
  try {
    if (!await window.desktopLibrary.revealLibraryFile(selected.book.libraryId)) throw new Error(tr('本地书籍已移动，请在书库重新关联'));
  } catch (error) { notice(result, serviceText(error.message), true); }
});

booxPage.addEventListener('click', async () => {
  try {
    if (!window.desktopLibrary?.openBooxTransferPage) {
      window.open(activeTarget().settings.url, '_blank', 'noopener,noreferrer');
    } else if (!await window.desktopLibrary.openBooxTransferPage()) throw new Error(tr('请检查已保存的 BOOXDrop 地址'));
  } catch (error) { notice(result, serviceText(error.message), true); }
});

setup.addEventListener('click', () => {
  const target = activeTarget()?.id;
  dialog.close();
  $('#library-book-dialog')?.close();
  $('.nav[data-view="settings"]').click();
  $('[data-settings="transfer-settings-title"]').click();
  const form = $(`#${target}-transfer-settings`);
  const panel = form?.closest('details') || settingsSection.querySelector('[data-transfer-test="weread"]').closest('details');
  panel.open = true;
  settingsSection.scrollIntoView({ block: 'start' });
  form?.querySelector('input:not([disabled])')?.focus();
});

dialog.addEventListener('cancel', event => { if (closeButton.disabled) event.preventDefault(); });
closeButton.addEventListener('click', () => dialog.close());
dialog.addEventListener('close', () => { if (!dialog.open) selected = null; });
