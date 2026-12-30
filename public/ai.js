import { serviceText, tr } from './i18n.js';
import './ai-local.js';
import { unavailablePdfModelReason } from './conversion.js';

const form = document.querySelector('#ai-api-form');
const controls = document.querySelector('#ai-api-controls');
const notice = document.querySelector('#ai-api-notice');
const test = document.querySelector('#ai-api-test');
const keyHelp = document.querySelector('#ai-key-help');
const clearOption = document.querySelector('#ai-clear-key');
const { baseUrl, model, apiKey, clearApiKey } = form.elements;
const preferenceForm = document.querySelector('#ai-preference-form');
const preferenceSource = preferenceForm.querySelector('#ai-preference-source');
const preferenceStatus = preferenceForm.querySelector('#ai-preference-status');
const preferenceSave = preferenceForm.querySelector('#ai-preference-save');
const preferenceNotice = preferenceForm.querySelector('#ai-preference-notice');
const preferenceLinks = preferenceForm.querySelector('#ai-preference-links');
const setupModel = preferenceForm.querySelector('#ai-preference-model');
const setupApi = preferenceForm.querySelector('#ai-preference-api');
for (const [button, section] of [[setupModel, 'model'], [setupApi, 'api']]) {
  button.addEventListener('click', () => {
    document.dispatchEvent(new CustomEvent('zlib:open-ai-settings', { detail: { section } }));
  });
}
const preferenceLabels = new Map(Array.from(preferenceSource.options, option => [option.value, option.textContent]));

let saved;
let busy = false;
let preference;
let preferenceBusy = false;
let preferenceRequest = 0;

function showNotice(message, error = false) {
  notice.textContent = message;
  notice.hidden = !message;
  notice.classList.toggle('danger', error);
}

async function request(action = '', input) {
  const options = input === undefined ? {} : {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Local-Client': '1' },
    body: JSON.stringify(input),
  };
  // Leave time for the server to report a cold local model's two-minute timeout.
  const signal = AbortSignal.timeout(action === '/test' ? 135_000 : input === undefined ? 12_000 : 75_000);
  const response = await fetch('/api/ai' + action, { ...options, signal });
  const data = await response.json().catch(() => null);
  if (!response.ok || !data) throw new Error(serviceText(data?.error) || tr('无法读取 AI 服务，请稍后重试。'));
  return data;
}

function showPreferenceNotice(message, error = false) {
  preferenceNotice.textContent = message;
  preferenceNotice.hidden = !message;
  preferenceNotice.classList.toggle('danger', error);
}

function syncPreference() {
  const source = preferenceSource.value;
  const selected = preference?.sources[source];
  for (const option of preferenceSource.options) {
    const info = preference?.sources[option.value];
    option.disabled = option.value !== 'rules' && !info?.available;
    const model = info?.model ? `（${info.model}）` : '';
    const reason = option.value === 'model' ? unavailablePdfModelReason(info) : tr('暂不可用');
    option.textContent = preferenceLabels.get(option.value) + model + (option.disabled ? ` · ${reason}` : '');
  }
  preferenceSource.disabled = preferenceBusy || preference?.available !== true;
  preferenceSave.disabled = preferenceSource.disabled || !selected?.available || source === preference.source;
  if (!preference) return;
  if (source === preference.source) preferenceForm.dispatchEvent(new CustomEvent('draft:saved', { bubbles: true }));
  const local = preference.sources.model;
  setupModel.hidden = !preference.available || !!local?.available || !local?.state || local.state === 'unavailable';
  setupModel.textContent = local?.state === 'available' ? tr('安装模型') : tr('查看模型设置');
  setupApi.hidden = !preference.available || !!preference.sources.api?.available;
  preferenceLinks.hidden = setupModel.hidden && setupApi.hidden;
  if (!preference.available) {
    preferenceStatus.textContent = tr('当前运行环境暂无法处理 PDF。');
    return;
  }
  const label = preferenceLabels.get(source);
  const model = selected?.model ? ` · ${selected.model}` : '';
  const context = source === preference.source ? tr('已保存的默认方式') : tr('保存后新建任务将使用');
  let detail;
  if (source === 'model') {
    detail = selected?.available ? tr('在本机识别横排扫描 PDF 的脚注、尾注及引用。')
      : tr`本地模型${unavailablePdfModelReason(selected)}。`;
  } else {
    detail = selected?.available ? (selected.location === 'remote'
      ? tr('分段所需的书页文字会发送给已配置的服务。') : tr('在本机处理。'))
      : tr('请先配置自定义 API，或选择本地规则。');
  }
  preferenceStatus.textContent = tr`${context}为${label}${model}。${detail}每次转换仍可单独选择。`;
}

async function refreshPreference() {
  if (preferenceBusy || preferenceForm.closest('[hidden]')) return;
  const version = ++preferenceRequest;
  try {
    const latest = await request('/preference');
    if (version !== preferenceRequest) return;
    const source = preferenceLabels.has(latest.source) ? latest.source : 'rules';
    const draft = preference && preferenceSource.value !== preference.source ? preferenceSource.value : source;
    preference = { ...latest, source };
    preferenceSource.value = draft;
    syncPreference();
  } catch (error) {
    if (version === preferenceRequest) showPreferenceNotice(serviceText(error.message), true);
  }
}

preferenceSource.addEventListener('change', () => {
  syncPreference();
  showPreferenceNotice('');
});
preferenceForm.addEventListener('submit', async event => {
  event.preventDefault();
  if (preferenceSave.disabled) return;
  const version = ++preferenceRequest;
  preferenceBusy = true;
  syncPreference();
  showPreferenceNotice(tr('正在保存默认处理方式…'));
  try {
    const latest = await request('/preference', { source: preferenceSource.value });
    if (version !== preferenceRequest) return;
    preference = latest;
    preferenceSource.value = preference.source;
    showPreferenceNotice(tr('已保存。此设置适用于新建 PDF 任务。'));
  } catch (error) {
    showPreferenceNotice(serviceText(error.message), true);
  } finally {
    preferenceBusy = false;
    syncPreference();
  }
});
function hasDraft() {
  return baseUrl.value.trim() !== saved?.baseUrl || model.value.trim() !== saved?.model
    || Boolean(apiKey.value) || clearApiKey.checked;
}

function syncControls() {
  controls.disabled = busy || saved?.available !== true;
  apiKey.disabled = clearApiKey.checked;
  test.disabled = busy || !saved?.available || !baseUrl.value.trim() || !model.value.trim();
  const changedService = baseUrl.value.trim() !== saved?.baseUrl;
  keyHelp.textContent = saved?.hasApiKey && !changedService
    ? tr('密钥已加密保存在本机。使用同一服务时，留空可保留已有密钥。')
    : tr('如需密钥，请填写 API Key。更换服务地址不会沿用原密钥。');
}

function renderSettings(settings) {
  saved = settings;
  document.querySelector('[data-summary="ai-api-title"]').textContent = saved.configured ? tr('已配置 · ') + saved.model : tr('未配置');
  baseUrl.value = saved.baseUrl ?? '';
  model.value = saved.model ?? '';
  apiKey.value = '';
  clearApiKey.checked = false;
  clearOption.hidden = !saved.hasApiKey;
  syncControls();
  form.dispatchEvent(new CustomEvent('draft:saved', { bubbles: true }));
}

async function run(pendingMessage, action) {
  if (busy) return;
  busy = true;
  syncControls();
  showNotice(pendingMessage);
  try {
    await action();
  } catch (error) {
    showNotice(serviceText(error.message), true);
  } finally {
    busy = false;
    syncControls();
  }
}

document.addEventListener('zlib:ai-settings-change', ({ detail: { section } }) => {
  if (section === 'preference') void refreshPreference();
  if (section !== 'api' || saved) return;
  void run(tr('正在读取 API 配置…'), async () => {
    renderSettings(await request());
    showNotice(saved.available ? '' : tr('当前运行模式无法保存 API 配置。'));
  });
});
document.addEventListener('zlib:jupiter-model-change', () => void refreshPreference());

form.addEventListener('input', event => {
  if (event.target === baseUrl) apiKey.value = '';
  showNotice('');
  syncControls();
});
form.addEventListener('change', syncControls);
function draftSettings() {
  return {
    baseUrl: baseUrl.value.trim(),
    model: model.value.trim(),
    apiKey: clearApiKey.checked ? '' : apiKey.value.trim(),
    clearApiKey: clearApiKey.checked,
  };
}
form.addEventListener('submit', event => {
  event.preventDefault();
  if (!saved?.available) return;
  const input = draftSettings();
  void run(tr('正在保存 API 配置…'), async () => {
    renderSettings(await request('/settings', input));
    void refreshPreference();
    showNotice(saved.configured ? tr('已保存 API 配置，可以测试连接。') : tr('已保存 API 配置。填写服务要求的密钥后可测试连接。'));
  });
});

test.addEventListener('click', () => {
  if (test.disabled || !form.reportValidity()) return;
  const draft = draftSettings();
  const changed = hasDraft();
  void run(tr('正在测试 API 连接…'), async () => {
    const response = await request('/test', { draft });
    if (response.ok !== true) throw new Error(tr('API 连接测试失败。'));
    showNotice(changed ? tr('测试通过。当前配置尚未保存。') : tr('API 连接成功。'));
  });
});
