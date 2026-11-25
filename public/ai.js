import './ai-local.js';

const form = document.querySelector('#ai-api-form');
const controls = document.querySelector('#ai-api-controls');
const notice = document.querySelector('#ai-api-notice');
const test = document.querySelector('#ai-api-test');
const keyHelp = document.querySelector('#ai-key-help');
const clearOption = document.querySelector('#ai-clear-key');
const { baseUrl, model, apiKey, clearApiKey } = form.elements;

let saved;
let busy = false;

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

function syncControls() {
  const changed = baseUrl.value.trim() !== saved?.baseUrl || model.value.trim() !== saved?.model
    || Boolean(apiKey.value) || clearApiKey.checked;
  controls.disabled = busy || saved?.available !== true;
  apiKey.disabled = clearApiKey.checked;
  test.disabled = busy || saved?.configured !== true || changed;
}

function renderSettings(settings) {
  saved = settings;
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
