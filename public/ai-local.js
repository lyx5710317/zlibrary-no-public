import { openConversionTask } from './conversion.js';

const aiView = document.querySelector('#view-ai');
const mcpPanel = document.querySelector('#ai-mcp-title').parentElement;
const mcpStatus = document.querySelector('#mcp-status');
const mcpToggle = document.querySelector('#mcp-toggle');
const mcpTest = document.querySelector('#mcp-test');
const mcpRefresh = document.querySelector('#mcp-refresh');
const mcpActivity = document.querySelector('#mcp-activity');
const mcpBridgeCheck = document.querySelector('#mcp-bridge-check');
const mcpAgentCheck = document.querySelector('#mcp-agent-check');
const mcpAgentActivity = document.querySelector('#mcp-agent-activity');
const mcpAgentCalls = document.querySelector('#mcp-agent-calls');
const mcpPermissions = document.querySelector('#mcp-permissions');
const permissionInputs = [...mcpPermissions.querySelectorAll('input[type="checkbox"]')];
const mcpSavePermissions = document.querySelector('#mcp-save-permissions');
const mcpSetup = document.querySelector('#mcp-setup');
const mcpType = document.querySelector('#mcp-config-type');
const mcpConfig = document.querySelector('#mcp-config');
const mcpClientHint = document.querySelector('#mcp-client-hint');
const mcpClientDocs = document.querySelector('#mcp-client-docs');
const mcpCopy = document.querySelector('#mcp-copy');
const mcpSampleType = document.querySelector('#mcp-sample-type');
const mcpSample = document.querySelector('#mcp-sample');
const mcpCopySample = document.querySelector('#mcp-copy-sample');
const modelStatus = document.querySelector('#local-model-status');
const modelImport = document.querySelector('#local-model-import');
const modelTest = document.querySelector('#local-model-test');
const modelRemove = document.querySelector('#local-model-remove');
const modelPicker = window.desktopLibrary?.installLocalModel;
const mib = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 1 });
const mcpTime = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'medium' });
const mcpToolLabels = new Map([
  ['get_app_capabilities', '查看可用功能'], ['search_library', '查询书库'], ['get_library_book', '查看书籍详情'],
  ['preview_conversion', '提交试转'], ['submit_conversion', '提交转换'], ['cancel_conversion', '请求取消转换'],
  ['get_conversion_job', '查询转换任务'], ['list_conversion_jobs', '查找转换任务'],
  ['list_download_jobs', '查找下载任务'], ['get_download_job', '查询下载任务'],
  ['search_source_books', '联网找书'], ['get_source_search', '查看版本候选'], ['enqueue_download', '提交下载'],
  ['list_calibreno_handoffs', '查看发送记录'], ['get_calibreno_handoff', '查询发送或回执'], ['send_to_calibreno', '发送到 CalibreNo'],
]);
const mcpOutcomes = new Map([['succeeded', '调用成功'], ['failed', '调用失败'], ['denied', '权限不足']]);
const conversionStatuses = new Map([
  ['queued', '任务排队中'], ['running', '任务运行中'], ['completed', '任务已完成'],
  ['failed', '任务失败'], ['cancelled', '任务已取消'], ['interrupted', '任务已中断'],
]);
const handoffStatuses = new Map([
  ['sending', '正在发送'], ['published', '已送达待整理'], ['waiting', '待入库'], ['added', '已入库'],
  ['duplicate', '已存在'], ['review', '待复核'], ['failed', '处理失败'],
]);
const mcpClients = {
  qwenwork: { format: 'stdio', docs: 'https://qwenwork.cn/docs/features/connectors',
    hint: '在千问办公桌面端打开「连接器 → 添加 → 粘贴 JSON 配置」，导入后在「已安装」中启用 zlibrary。' },
  'qoder-cn': { docs: 'https://docs.qoder.cn/user-guide/guide-for-using-mcp',
    hint: '在 Qoder 中国版打开「设置 → MCP 服务 → 我的服务 → 添加」。将 zlibrary 条目合并到 ~/.qoder-cn/mcp.json 的 mcpServers 对象。' },
  'kimi-code': { docs: 'https://github.com/MoonshotAI/kimi-code/blob/main/docs/zh/customization/mcp.md',
    hint: '将 zlibrary 条目合并到 ~/.kimi-code/mcp.json 的 mcpServers 对象，开启新会话并用 /mcp 查看。' },
  zcode: { docs: 'https://zcode.z.ai/cn/docs/mcp-services',
    hint: '在智谱 ZCode 打开「设置 → MCP 服务器 → 新建 → JSON」。将配置粘贴到「完整配置」，保存后开启新会话。' },
  'trae-cn': { docs: 'https://docs.trae.cn/ide_add-mcp-servers',
    hint: '在 TRAE 中国版打开「设置 → MCP → 添加 → 手动添加」，选择本地并粘贴配置。' },
  codebuddy: { format: 'stdio', docs: 'https://www.tencentcloud.com/zh/document/product/1316/84438',
    hint: '将 zlibrary 条目合并到 ~/.codebuddy/.mcp.json 的 mcpServers 对象，再运行 codebuddy mcp get zlibrary 查看。' },
  'qwen-code': { docs: 'https://github.com/QwenLM/qwen-code/blob/main/docs/users/features/mcp.md',
    hint: '将 zlibrary 条目合并到 ~/.qwen/settings.json 的 mcpServers 对象，再在 Qwen Code 输入 /mcp 查看。' },
  servers: { format: 'servers', docs: 'https://code.visualstudio.com/docs/agents/reference/mcp-configuration',
    hint: '在 VS Code 的命令面板运行「MCP: Open User Configuration」。将 zlibrary 条目合并到 mcp.json 的 servers 对象。' },
  copilot: { format: 'stdio', extra: { tools: ['*'] }, docs: 'https://code.visualstudio.com/docs/agents/reference/mcp-configuration',
    hint: '将 zlibrary 条目合并到 ~/.copilot/mcp-config.json 的 mcpServers 对象。若已设置 COPILOT_HOME，则使用该目录下的 mcp-config.json。' },
  codex: { format: 'toml', docs: 'https://learn.chatgpt.com/docs/extend/mcp?surface=app',
    hint: '将配置加入 ~/.codex/config.toml。同名服务已有配置时，请更新该段。保持 ZlibraryNo 运行，再在 Codex 中查看 MCP 连接。' },
  'claude-code': { format: 'stdio', docs: 'https://code.claude.com/docs/en/mcp',
    hint: '在本机保存为 zlibrary-mcp.json，用 claude --mcp-config zlibrary-mcp.json 启动 Claude Code，再输入 /mcp 查看。' },
  'ollama-codex': { format: 'toml', docs: 'https://docs.ollama.com/integrations/codex',
    hint: '将配置加入 ~/.codex/config.toml，再运行 ollama launch codex。保持 ZlibraryNo 运行，Ollama 提供模型，Codex 连接书库工具。' },
};
let mcp;
let model;
let testingMcp = false;
let testingModel = false;
let permissionsEdited = false;
let mcpReadRequest;
let mcpReadPending = false;
let activitySignature = '';
let activityRefresh;

async function request(url, payload, signal) {
  const result = await fetch(url, payload === undefined ? {
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(12_000)]) : AbortSignal.timeout(12_000),
  } : {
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
  const type = mcpType.value;
  const client = server && mcpClients[type];
  mcpClientHint.textContent = (client?.hint || '') + (client && type === 'trae-cn' && /\s/u.test(server.command)
    ? ' TRAE 的本地命令路径要求无空格，请使用安装路径无空格的桌面版配置。' : '');
  mcpClientHint.hidden = !client;
  mcpClientDocs.hidden = !client;
  if (client) mcpClientDocs.href = client.docs;
  if (!server) mcpConfig.value = '';
  else if (client?.format === 'toml') mcpConfig.value = codexConfiguration(server);
  else {
    const typed = client?.format === 'stdio' || client?.format === 'servers';
    const root = client?.format === 'servers' ? 'servers' : 'mcpServers';
    mcpConfig.value = JSON.stringify({ [root]: { zlibrary: typed ? { type: 'stdio', ...server, ...client.extra } : server } }, null, 2);
  }
  mcpCopy.disabled = !server;
}

function renderSamples() {
  const { libraryRead, taskRead, previewText, conversionWrite, downloadRead, handoffRead, sourceSearch, downloadWrite, handoffWrite } = mcp?.permissions || {};
  const prompts = {
    capabilities: '请调用 ZlibraryNo 的 get_app_capabilities 工具，告诉我当前可以使用哪些书库和转换操作。',
    search: libraryRead && '请在我的 ZlibraryNo 书库查找《论语》，列出匹配的书名、作者和格式。',
    workflow: libraryRead && taskRead && conversionWrite && ('请在我的 ZlibraryNo 书库查找《论语》的 PDF。找到后按本地规则试转第 2 到 4 页，'
      + (previewText ? '读出试转摘要，' : '告诉我任务状态和桌面上的查看位置，') + '等我确认后再转全书。'),
    history: taskRead && '请找出 ZlibraryNo 最近的转换任务，告诉我书名、当前进度和桌面队列中的任务编号。任务完成后告诉我输出结果在哪里。',
    'delivery-status': (downloadRead || handoffRead) && ['请在 ZlibraryNo 查询', downloadRead ? '最近的下载任务' : '',
      downloadRead && handoffRead ? '和' : '', handoffRead ? 'CalibreNo 发送及入库回执' : '', '，告诉我当前状态。'].join(''),
    'delivery-workflow': sourceSearch && downloadRead && downloadWrite && handoffRead && handoffWrite
      && '请在 ZlibraryNo 查找《论语》的中文 EPUB，列出可用版本供我选择。等我选定后再下载并发送到 CalibreNo，回报发送和入库状态。',
  };
  for (const option of mcpSampleType.options) option.disabled = !prompts[option.value];
  if (!prompts[mcpSampleType.value]) mcpSampleType.value = 'capabilities';
  mcpSample.value = prompts[mcpSampleType.value];
}

function permissionsValue() {
  const values = Object.fromEntries(permissionInputs.map(input => [input.name, input.checked]));
  if (!values.taskRead) values.previewText = false;
  return values;
}

function renderPermissions() {
  mcpPermissions.hidden = !mcp?.available || !mcp.permissions;
  if (mcpPermissions.hidden) return;
  if (!permissionsEdited) for (const input of permissionInputs) input.checked = mcp.permissions[input.name] === true;
  const taskRead = permissionsValue().taskRead;
  for (const input of permissionInputs) {
    const needsTaskRead = input.name === 'previewText' && !taskRead;
    if (needsTaskRead) input.checked = false;
    input.disabled = testingMcp || needsTaskRead;
  }
  mcpSavePermissions.disabled = testingMcp || !permissionsEdited;
}

function checkedTime(value) {
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? ` · ${mcpTime.format(date)}` : '';
}

function renderMcpActivity() {
  const entries = mcp?.ready ? mcp.agentActivity ?? [] : [];
  mcpAgentCheck.hidden = entries.length > 0;
  mcpAgentActivity.hidden = !entries.length;
  const signature = entries.map(entry => entry.id).join(',');
  if (signature === activitySignature) return;
  activitySignature = signature;
  const focused = mcpAgentCalls.contains(document.activeElement) && document.activeElement.closest('li')?.dataset.activityId;
  mcpAgentCalls.replaceChildren(...entries.map(entry => {
    const row = document.createElement('li');
    row.dataset.activityId = entry.id;
    const details = document.createElement('div');
    const action = document.createElement('strong');
    action.textContent = `${mcpToolLabels.get(entry.tool) ?? entry.tool} · ${mcpOutcomes.get(entry.outcome)}`;
    const meta = document.createElement('p');
    meta.textContent = [
      `${entry.clientName || '未报告客户端名称'}${checkedTime(entry.at)}`, `${entry.durationMs} ms`,
      handoffStatuses.get(entry.handoffState) || conversionStatuses.get(entry.taskStatus),
    ].filter(Boolean).join(' · ');
    details.append(action, meta);
    row.append(details);
    if (entry.taskId || entry.downloadJobId || entry.handoffId || entry.handoffAttemptId) {
      const locate = document.createElement('button');
      locate.type = 'button';
      locate.className = 'button small';
      if (entry.taskId) {
        locate.textContent = '定位任务';
        locate.title = entry.taskId;
        locate.addEventListener('click', () => openConversionTask(entry.taskId));
      } else {
        const handoff = entry.handoffId || entry.handoffAttemptId;
        locate.textContent = handoff ? '发送记录' : '下载管理';
        locate.addEventListener('click', () => {
          document.querySelector('.nav[data-view="queue"]').click();
          if (handoff) document.querySelector('#calibreno-download-history').click();
        });
      }
      row.append(locate);
    }
    return row;
  }));
  if (focused) mcpAgentCalls.querySelector(`[data-activity-id="${CSS.escape(focused)}"] button`)?.focus({ preventScroll: true });
}

function renderMcp(message) {
  document.querySelector('[data-summary="ai-mcp-title"]').textContent = mcp?.ready ? '已启用' : mcp?.enabled ? '待连接' : '已关闭';
  mcpStatus.textContent = message || mcp?.error || (mcp?.ready
    ? '本地 MCP 已启用。使用 Agent 时请保持本应用运行。'
    : mcp?.available ? '启用后可让本机 Agent 使用已授权的书库和转换工具。' : '本地 MCP 由桌面版提供。');
  mcpToggle.textContent = mcp?.enabled ? '关闭本地 MCP' : '启用本地 MCP';
  mcpToggle.disabled = testingMcp || !mcp?.available;
  mcpTest.disabled = testingMcp || !mcp?.ready;
  mcpRefresh.disabled = testingMcp || !mcp?.ready;
  mcpActivity.hidden = !mcp?.ready;
  mcpSetup.hidden = !mcp?.ready;
  const bridge = mcp?.lastBridgeTest;
  mcpBridgeCheck.textContent = bridge
    ? `${bridge.ok ? `本机桥接测试通过 · ${bridge.toolCount} 项工具` : '本机桥接测试失败'}${checkedTime(bridge.at)}`
    : '本机桥接尚未测试。';
  const agent = mcp?.lastAgentCall;
  mcpAgentCheck.textContent = agent
    ? `最近 Agent 调用成功 · ${agent.clientName || '未报告客户端名称'} · ${agent.tool}${checkedTime(agent.at)}`
    : '本次启动尚未收到 Agent 调用。在客户端运行试用指令后可刷新查看。';
  renderMcpActivity();
  renderPermissions();
  renderConfiguration();
  renderSamples();
}

function renderModel(message) {
  const ready = model?.configured;
  document.querySelector('[data-summary="ai-local-model-title"]').textContent = ready ? model.model : '未导入';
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

async function refreshMcp() {
  if (testingMcp || mcpReadRequest) {
    mcpReadPending = true;
    return;
  }
  mcpReadPending = false;
  const read = new AbortController();
  mcpReadRequest = read;
  try {
    const result = await request('/api/mcp', undefined, read.signal);
    if (!read.signal.aborted) { mcp = result; renderMcp(); }
  } catch (error) {
    if (!read.signal.aborted) renderMcp(error.message);
  } finally {
    mcpReadRequest = null;
    if (mcpReadPending && !testingMcp && !aiView.hidden) void refreshMcp();
  }
}

async function load() {
  await Promise.all([refreshMcp(), request('/api/local-model').then(result => {
    if (!testingModel) { model = result; renderModel(); }
  }).catch(error => { if (!testingModel) renderModel(error.message); })]);
}

async function actMcp(message, action) {
  if (testingMcp) return;
  testingMcp = true;
  mcpReadRequest?.abort();
  renderMcp(message);
  let nextMessage;
  try { nextMessage = await action(); }
  catch (error) { nextMessage = error.message; }
  finally {
    testingMcp = false;
    renderMcp(nextMessage);
    if (mcpReadPending && !aiView.hidden) void refreshMcp();
  }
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
window.addEventListener('focus', () => {
  if (mcp?.ready && !aiView.hidden) void refreshMcp();
});
mcpPanel.addEventListener('toggle', () => { if (mcpPanel.open && !aiView.hidden) void refreshMcp(); });
window.addEventListener('mcp:activity', () => {
  if (activityRefresh || !mcp?.ready || aiView.hidden || !mcpPanel.open) return;
  activityRefresh = setTimeout(() => {
    activityRefresh = undefined;
    if (!aiView.hidden && mcpPanel.open) void refreshMcp();
  }, 250);
});
mcpType.addEventListener('change', renderConfiguration);
mcpSampleType.addEventListener('change', renderSamples);
mcpRefresh.addEventListener('click', () => void refreshMcp());
mcpToggle.addEventListener('click', () => void actMcp('正在保存 MCP 设置…', async () => {
  const enabled = !mcp.enabled;
  const withPermissions = enabled && permissionsEdited;
  mcp = await request('/api/mcp/settings', { enabled, ...(withPermissions && { permissions: permissionsValue() }) });
  if (withPermissions) permissionsEdited = false;
}));
mcpPermissions.addEventListener('change', () => {
  permissionsEdited = true;
  renderPermissions();
});
mcpPermissions.addEventListener('submit', event => {
  event.preventDefault();
  if (!permissionsEdited) return;
  void actMcp('正在保存 Agent 权限…', async () => {
    mcp = await request('/api/mcp/settings', { enabled: mcp.enabled, permissions: permissionsValue() });
    permissionsEdited = false;
    return '已保存 Agent 权限。需要时可在客户端刷新工具列表。';
  });
});
mcpTest.addEventListener('click', () => void actMcp('正在测试本机桥接…', async () => {
  try {
    const result = await request('/api/mcp/test', {});
    return `本机桥接连接成功，已发现 ${result.toolCount} 项工具。`;
  } finally { mcp = await request('/api/mcp').catch(() => mcp); }
}));
async function copyMcpText(field, label) {
  try {
    await navigator.clipboard.writeText(field.value);
    mcpStatus.textContent = `已复制${label}。`;
  } catch {
    field.focus();
    field.select();
    mcpStatus.textContent = `已选中${label}，可以直接复制。`;
  }
}
mcpCopy.addEventListener('click', () => void copyMcpText(mcpConfig, ' MCP 配置'));
mcpCopySample.addEventListener('click', () => void copyMcpText(mcpSample, '试用指令'));
modelImport.addEventListener('click', () => void actModel('请选择 GGUF 文件。导入期间请保持本应用运行。', async () => {
  const updates = new AbortController();
  let timer;
  async function pollProgress() {
    try {
      const { progress } = await request('/api/local-model', undefined, updates.signal);
      if (!updates.signal.aborted && progress?.total) modelStatus.textContent = `正在导入 GGUF，已复制 ${Math.floor(progress.copied / progress.total * 100)}%。`;
    } catch { /* The import itself reports failures. */ }
    finally { if (!updates.signal.aborted) timer = setTimeout(pollProgress, 600); }
  }
  timer = setTimeout(pollProgress, 600);
  try {
    const result = await modelPicker();
    if (result) {
      model = await request('/api/local-model');
      document.dispatchEvent(new Event('zlib:local-model-change'));
    }
  } finally {
    clearTimeout(timer);
    updates.abort();
  }
}));
modelTest.addEventListener('click', () => void actModel('正在加载离线模型并测试推理…', async () => {
  await request('/api/local-model/test', {});
  model = await request('/api/local-model');
  return '离线模型测试成功。';
}));
modelRemove.addEventListener('click', () => void actModel('正在移除应用内的模型副本…', async () => {
  await request('/api/local-model/remove', {});
  model = await request('/api/local-model');
  document.dispatchEvent(new Event('zlib:local-model-change'));
  return '已移除应用内模型副本。';
}));
