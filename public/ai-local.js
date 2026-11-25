const mcpStatus = document.querySelector('#mcp-status');
const mcpToggle = document.querySelector('#mcp-toggle');
const mcpTest = document.querySelector('#mcp-test');
const mcpSetup = document.querySelector('#mcp-setup');
const mcpType = document.querySelector('#mcp-config-type');
const mcpConfig = document.querySelector('#mcp-config');
const mcpClientHint = document.querySelector('#mcp-client-hint');
const mcpCopy = document.querySelector('#mcp-copy');
const modelStatus = document.querySelector('#local-model-status');
const modelImport = document.querySelector('#local-model-import');
const modelTest = document.querySelector('#local-model-test');
const modelRemove = document.querySelector('#local-model-remove');
const modelPicker = window.desktopLibrary?.installLocalModel;
const mib = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 1 });
const mcpClientHints = {
  codex: '将配置加入 ~/.codex/config.toml。同名服务已有配置时，请更新该段。保持 ZlibraryNo 运行，再在 Codex 中查看 MCP 连接。',
  'ollama-codex': '将配置加入 ~/.codex/config.toml，再运行 ollama launch codex。保持 ZlibraryNo 运行，Ollama 提供模型，Codex 连接书库工具。',
};
let mcp;
let model;
let testingMcp = false;
let testingModel = false;

async function request(url, payload) {
  const result = await fetch(url, payload === undefined ? {} : {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-local-client': '1' }, body: JSON.stringify(payload),
  });
  const data = await result.json().catch(() => null);
  if (!result.ok || !data) throw new Error(data?.error || '暂时无法连接本地服务。');
  return data;
}

function tomlString(value) {
  // JSON string escapes also work in TOML basic strings, with DEL explicitly escaped.
  return JSON.stringify(value).replace(/\x7f/g, '\\u007f');
}

function codexConfiguration({ command, args, env }) {
  const lines = [
    '[mcp_servers.zlibrary]',
    `command = ${tomlString(command)}`,
    `args = [${args.map(tomlString).join(', ')}]`,
  ];
  const variables = Object.entries(env || {});
  if (variables.length) {
    lines.push('', '[mcp_servers.zlibrary.env]');
    for (const [name, value] of variables) lines.push(`${tomlString(name)} = ${tomlString(value)}`);
  }
  return lines.join('\n');
}

function renderConfiguration() {
  const server = mcp?.configuration?.mcpServers?.zlibrary;
  const hint = server && mcpClientHints[mcpType.value];
  mcpClientHint.textContent = hint || '';
  mcpClientHint.hidden = !hint;
  if (!server) mcpConfig.value = '';
  else if (hint) mcpConfig.value = codexConfiguration(server);
  else mcpConfig.value = JSON.stringify(mcpType.value === 'servers'
    ? { servers: { zlibrary: { type: 'stdio', ...server } } }
    : { mcpServers: { zlibrary: server } }, null, 2);
}

function renderMcp(message) {
  mcpStatus.textContent = message || mcp?.error || (mcp?.ready
    ? '本地 MCP 已启用。连接时请保持本应用运行。'
    : mcp?.available ? '本机 Agent 可在启用后访问书库和转换任务。' : '本地 MCP 由桌面版提供。');
  mcpToggle.textContent = mcp?.enabled ? '关闭本地 MCP' : '启用本地 MCP';
  mcpToggle.disabled = testingMcp || !mcp?.available;
  mcpTest.disabled = testingMcp || !mcp?.ready;
  mcpSetup.hidden = !mcp?.ready;
  renderConfiguration();
}

function renderModel(message) {
  const ready = model?.configured;
  const size = model?.model ? ' · ' + mib.format(model.bytes / 1024 ** 2) + ' MB' : '';
  modelStatus.textContent = message || (ready
    ? model.model + size + (model.running ? ' · 运行中' : ' · 已导入')
    : model?.available ? '选择 GGUF 文件后，应用会保存一个模型副本。' : '内置的离线推理由 Windows x64 版提供。');
  const busy = testingModel || model?.busy;
  modelImport.disabled = Boolean(busy || !model?.available || !modelPicker);
  modelImport.textContent = ready ? '更换 GGUF' : '导入 GGUF';
  modelTest.disabled = Boolean(busy || !ready);
  modelRemove.disabled = Boolean(busy || !model?.model);
}

async function load() {
  await Promise.all([
    request('/api/mcp').then(result => {
      if (!testingMcp) { mcp = result; renderMcp(); }
    }).catch(error => { if (!testingMcp) renderMcp(error.message); }),
    request('/api/local-model').then(result => {
      if (!testingModel) { model = result; renderModel(); }
    }).catch(error => { if (!testingModel) renderModel(error.message); }),
  ]);
}

async function actMcp(message, action) {
  if (testingMcp) return;
  testingMcp = true;
  renderMcp(message);
  let nextMessage;
  try { nextMessage = await action(); }
  catch (error) { nextMessage = error.message; }
  finally { testingMcp = false; renderMcp(nextMessage); }
}

async function actModel(message, action) {
  if (testingModel) return;
  testingModel = true;
  renderModel(message);
  let nextMessage;
  try { nextMessage = await action(); }
  catch (error) { nextMessage = error.message.replace(/^Error invoking remote method '[^']+': Error: /, ''); }
  finally { testingModel = false; renderModel(nextMessage); }
}

document.querySelector('.nav[data-view="ai"]').addEventListener('click', () => void load());
mcpType.addEventListener('change', renderConfiguration);
mcpToggle.addEventListener('click', () => void actMcp('正在保存 MCP 设置…', async () => {
  mcp = await request('/api/mcp/settings', { enabled: !mcp.enabled });
}));
mcpTest.addEventListener('click', () => void actMcp('正在检查本地桥接和书库…', async () => {
  const result = await request('/api/mcp/test', {});
  return `连接成功，已发现 ${result.toolCount} 项工具并完成书库查询。`;
}));
mcpCopy.addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(mcpConfig.value);
    renderMcp('已复制 MCP 配置。');
  } catch {
    mcpConfig.focus();
    mcpConfig.select();
    mcpStatus.textContent = '已选中配置，可以直接复制。';
  }
});
modelImport.addEventListener('click', () => void actModel('请选择 GGUF 文件。导入期间请保持本应用运行。', async () => {
  const timer = setInterval(async () => {
    try {
      const { progress } = await request('/api/local-model');
      if (testingModel && progress?.total) modelStatus.textContent = `正在导入 GGUF，已复制 ${Math.floor(progress.copied / progress.total * 100)}%。`;
    } catch { /* The import itself reports failures. */ }
  }, 600);
  try {
    const result = await modelPicker();
    if (result) model = await request('/api/local-model');
  } finally { clearInterval(timer); }
}));
modelTest.addEventListener('click', () => void actModel('正在加载离线模型并测试推理…', async () => {
  await request('/api/local-model/test', {});
  model = await request('/api/local-model');
  return '离线模型测试成功。';
}));
modelRemove.addEventListener('click', () => void actModel('正在移除应用内的模型副本…', async () => {
  await request('/api/local-model/remove', {});
  model = await request('/api/local-model');
  return '已移除应用内模型副本。';
}));
