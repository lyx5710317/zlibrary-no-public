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
  } catch (error) { notice(settingsStatus, error.message, true); }
  finally { koChoose.disabled = false; }
}
koPanel.ontoggle = () => { if (koPanel.open) void koFolder('folder'); };
koChoose.onclick = () => koFolder('choose');
const dialog = $('#transfer-dialog');
const targetField = $('#transfer-target');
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
  kindle: '通过发件邮箱发送。发信后请在 Kindle 联网时同步书库。',
  weread: '在专用浏览器的微信读书页面上传 EPUB。首次使用需要扫码登录。',
  boox: '请在同一网络上的设备中打开 BOOXDrop。跨网时可以使用云端上传。',
};
const manualLabels = { kindle: '打开 Kindle 网页传书', weread: '打开微信读书传书页', boox: '打开 Send2BOOX 云端传书' };
const labels = { kindle: 'Kindle', weread: '微信读书', boox: 'BOOX' };
const statuses = { sending: '正在传书', sent: '已发送', imported: '已导入', submitted: '已提交',
  unconfirmed: '待确认', failed: '失败', login_required: '等待登录', manual: '需要手动完成' };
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
  if (!response.ok) throw new Error(data.error || '传书请求失败');
  return data;
}

function renderHistory(history) {
  $('#transfer-history').replaceChildren(...(history.length ? history : [null]).map(item => {
    const row = document.createElement('li');
    if (!item) {
      row.textContent = '暂无传书记录';
      return row;
    }
    row.dataset.transferRecord = item.id;
    row.tabIndex = -1;
    row.textContent = `${labels[item.target]} · ${item.filename} · ${item.confirmedAt ? '已导入 · 手动确认' : statuses[item.status] || '待确认'}`;
    const detail = document.createElement('small');
    detail.textContent = item.confirmedAt
      ? `传书于 ${new Date(item.time).toLocaleString()} · 确认于 ${new Date(item.confirmedAt).toLocaleString()}`
      : `${new Date(item.time).toLocaleString()} · ${item.message}`;
    row.append(detail);
    if (item.target === 'weread' && item.status === 'unconfirmed') {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'button small transfer-confirm';
      button.textContent = '确认已导入';
      button.setAttribute('aria-label', `确认《${item.filename}》已导入微信读书`);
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
          notice(settingsStatus, `已确认《${record.filename}》导入微信读书`);
          $(`[data-transfer-record="${CSS.escape(record.id)}"]`)?.focus({ preventScroll: true });
        } catch (error) {
          notice(settingsStatus, error.message, true);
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
    ? '授权码保存在本机。编辑收件地址时，留空可保留已有授权码。'
    : '启动网页版前请设置环境变量 KINDLE_SMTP_SECRET，再保存收发件信息。';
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
    if (state.demo) notice(settingsStatus, '演示模式只模拟传书。');
  } catch (error) {
    if (!read.signal.aborted && revision === settingsRevision) notice(settingsStatus, error.message, true);
  } finally {
    if (settingsRead === read) settingsRead = undefined;
  }
}

async function settingsAction(button, action, input) {
  if (settingsBusy) return;
  settingsBusy = true;
  button.disabled = true;
  notice(settingsStatus, action === 'test' ? '正在检查连接…' : '正在保存…');
  try {
    const response = await api(action, input);
    if (action === 'settings') {
      settingsRevision++;
      renderSettings(response, input);
    }
    notice(settingsStatus, response.message || (input.remove ? '已清除传书设置' : '已保存传书设置'));
  } catch (error) {
    notice(settingsStatus, error.message, true);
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
  return selected?.targets?.find(target => target.id === targetField.value);
}

function compatible(target) {
  return selected?.demo || target?.formats.includes(selected?.book?.format);
}

function updateDialog() {
  const target = activeTarget();
  const ready = Boolean(target?.ready && compatible(target));
  targetField.disabled = !target || selected.busy;
  sendButton.disabled = !ready || selected.busy;
  sendButton.textContent = selected.busy ? '正在发送…' : selected.resend ? '确认重新发送' : '发送';
  setup.hidden = !target || target.ready;
  manual.hidden = !target || selected.demo || !compatible(target);
  if (!manual.hidden) {
    manual.href = target.manualUrl;
    manual.textContent = manualLabels[target.id];
  }
  booxPage.hidden = target?.id !== 'boox' || !target.settings?.url || selected.demo;
  fileLocation.hidden = !selected.book || !window.desktopLibrary?.revealLibraryFile || manual.hidden;
  saveCopy.hidden = !selected.book || Boolean(window.desktopLibrary?.revealLibraryFile) || manual.hidden;
  if (!saveCopy.hidden) saveCopy.href = `/api/library/files/${encodeURIComponent(selected.book.libraryId)}`;
  alternatives.hidden = manual.hidden && booxPage.hidden && fileLocation.hidden && saveCopy.hidden;
  $('#transfer-target-help').textContent = !target ? '' : selected.demo ? '本次操作使用演示文件。'
    : !compatible(target) ? `${target.label} 在程序中支持 ${target.formats.join('、')} 文件。`
      : !target.ready ? '请先在传书设置中配置此目标。' : targetHelp[target.id];
}

export async function openTransfer(input) {
  if (dialog.open) return;
  const current = selected = { busy: false, resend: false };
  alternatives.open = false;
  bookName.textContent = '';
  targetField.replaceChildren();
  updateDialog();
  notice(result, '正在读取本地书籍…');
  dialog.showModal();
  try {
    const [book, snapshot] = await Promise.all([api('book', input), api()]);
    if (selected !== current) return;
    Object.assign(current, { book, targets: snapshot.targets, demo: snapshot.demo });
    bookName.textContent = book.title || book.filename;
    for (const target of snapshot.targets) {
      const detail = !compatible(target) ? '（格式不支持）' : target.ready ? '' : '（待配置）';
      targetField.add(new Option(target.label + detail, target.id));
    }
    targetField.value = (snapshot.targets.find(target => target.ready && compatible(target))
      || snapshot.targets.find(compatible) || snapshot.targets[0]).id;
    notice(result, '');
    updateDialog();
    targetField.focus();
  } catch (error) {
    if (selected === current) notice(result, error.message, true);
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

$('#transfer-form').addEventListener('submit', async event => {
  event.preventDefault();
  if (sendButton.disabled) return;
  const current = selected;
  current.busy = true;
  updateDialog();
  notice(result, '正在传书…');
  try {
    const transfer = await api('send', { libraryId: current.book.libraryId, target: targetField.value, resend: current.resend });
    if (selected !== current) return;
    current.resend = transfer.duplicate === true;
    if (transfer.status === 'manual' || transfer.status === 'failed') alternatives.open = true;
    notice(result, transfer.duplicate ? `已有传书记录。${transfer.message} 如需再传，请确认重新发送。` : transfer.message, transfer.status === 'failed');
  } catch (error) {
    if (selected === current) notice(result, error.message, true);
  } finally {
    if (selected === current) {
      current.busy = false;
      updateDialog();
    }
  }
});

fileLocation.addEventListener('click', async () => {
  try {
    if (!await window.desktopLibrary.revealLibraryFile(selected.book.libraryId)) throw new Error('本地书籍已移动，请在书库重新关联');
  } catch (error) { notice(result, error.message, true); }
});

booxPage.addEventListener('click', async () => {
  try {
    if (!window.desktopLibrary?.openBooxTransferPage) {
      window.open(activeTarget().settings.url, '_blank', 'noopener,noreferrer');
    } else if (!await window.desktopLibrary.openBooxTransferPage()) throw new Error('请检查已保存的 BOOXDrop 地址');
  } catch (error) { notice(result, error.message, true); }
});

setup.addEventListener('click', () => {
  const target = activeTarget()?.id;
  dialog.close();
  $('.nav[data-view="settings"]').click();
  $('[data-settings="transfer-settings-title"]').click();
  const form = $(`#${target}-transfer-settings`);
  const panel = form?.closest('details') || settingsSection.querySelector('[data-transfer-test="weread"]').closest('details');
  panel.open = true;
  settingsSection.scrollIntoView({ block: 'start' });
  form?.querySelector('input:not([disabled])')?.focus();
});

$('#transfer-close').addEventListener('click', () => dialog.close());
dialog.addEventListener('close', () => { if (!dialog.open) selected = null; });
