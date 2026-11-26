import './ai-local.js';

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
  const response = await fetch('/api/ai' + action, options);
  const data = await response.json().catch(() => null);
  if (!response.ok || !data) throw new Error(data?.error || '无法读取 AI 服务，请稍后重试。');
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
    option.disabled = info?.available === false;
    const model = info?.model ? `（${info.model}）` : '';
    option.textContent = preferenceLabels.get(option.value) + model + (option.disabled ? ' · 暂不可用' : '');
  }
  preferenceSource.disabled = preferenceBusy || preference?.available !== true;
  preferenceSave.disabled = preferenceSource.disabled || !selected?.available || source === preference.source;
  if (!preference) return;
  if (!preference.available) {
    preferenceStatus.textContent = '当前运行环境暂无法处理 PDF。';
    return;
  }
  const label = preferenceLabels.get(source);
  const model = selected?.model ? ` · ${selected.model}` : '';
  const context = source === preference.source ? '已保存的默认方式' : '保存后新建任务将使用';
  const detail = selected?.available ? selected.location === 'remote'
    ? '分段所需的书页文字会发送给已配置的服务。' : '在本机处理。'
    : source === 'local' ? '请先导入离线模型，或选择其他方式。' : '请先配置自定义 API，或选择其他方式。';
  preferenceStatus.textContent = `${context}为${label}${model}。${detail}每次转换仍可单独选择。`;
}

async function refreshPreference() {
  if (preferenceBusy) return;
  const version = ++preferenceRequest;
  try {
    const latest = await request('/preference');
    if (version !== preferenceRequest) return;
    const draft = preference && preferenceSource.value !== preference.source ? preferenceSource.value : latest.source;
    preference = latest;
    preferenceSource.value = draft;
    syncPreference();
  } catch (error) {
    if (version === preferenceRequest) showPreferenceNotice(error.message, true);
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
  showPreferenceNotice('正在保存默认处理方式…');
  try {
    const latest = await request('/preference', { source: preferenceSource.value });
    if (version !== preferenceRequest) return;
    preference = latest;
    preferenceSource.value = preference.source;
    showPreferenceNotice('已保存。此设置适用于新建 PDF 任务。');
  } catch (error) {
    showPreferenceNotice(error.message, true);
  } finally {
    preferenceBusy = false;
    syncPreference();
  }
});
document.addEventListener('zlib:local-model-change', () => void refreshPreference());

function syncControls() {
  const changed = baseUrl.value.trim() !== saved?.baseUrl || model.value.trim() !== saved?.model
    || Boolean(apiKey.value) || clearApiKey.checked;
  controls.disabled = busy || saved?.available !== true;
  apiKey.disabled = clearApiKey.checked;
  test.disabled = busy || saved?.configured !== true || changed;
}

function renderSettings(settings) {
  saved = settings;
  document.querySelector('[data-summary="ai-api-title"]').textContent = saved.configured ? '已配置 · ' + saved.model : '未配置';
  baseUrl.value = saved.baseUrl ?? '';
  model.value = saved.model ?? '';
  apiKey.value = '';
  clearApiKey.checked = false;
  clearOption.hidden = !saved.hasApiKey;
  keyHelp.textContent = saved.hasApiKey
    ? '密钥已加密保存在本机。使用同一服务时，留空可保留已有密钥。'
    : '如果服务需要密钥，请填写 API Key。密钥会加密保存在本机。';
  syncControls();
}

async function run(pendingMessage, action) {
  if (busy) return;
  busy = true;
  syncControls();
  showNotice(pendingMessage);
  try {
    await action();
  } catch (error) {
    showNotice(error.message, true);
  } finally {
    busy = false;
    syncControls();
  }
}

document.querySelector('.nav[data-view="ai"]').addEventListener('click', () => {
  void refreshPreference();
  if (saved) return;
  void run('正在读取 API 配置…', async () => {
    renderSettings(await request());
    showNotice(saved.available ? '' : '当前运行模式无法保存 API 配置。');
  });
});

form.addEventListener('input', syncControls);
form.addEventListener('change', syncControls);
form.addEventListener('submit', event => {
  event.preventDefault();
  if (!saved?.available) return;
  const input = {
    baseUrl: baseUrl.value.trim(),
    model: model.value.trim(),
    apiKey: clearApiKey.checked ? '' : apiKey.value.trim(),
    clearApiKey: clearApiKey.checked,
  };
  void run('正在保存 API 配置…', async () => {
    renderSettings(await request('/settings', input));
    void refreshPreference();
    showNotice(saved.configured ? '已保存 API 配置，可以测试连接。' : '已保存 API 配置。填写服务要求的密钥后可测试连接。');
  });
});

test.addEventListener('click', () => {
  void run('正在测试 API 连接…', async () => {
    const response = await request('/test', {});
    if (response.ok !== true) throw new Error('API 连接测试失败。');
    showNotice('API 连接成功。');
  });
});
