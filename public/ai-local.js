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
const mcpToolCount = document.querySelector('#mcp-tool-count');
const mcpToolGroups = document.querySelector('#mcp-tool-groups');
const mcpClientTable = document.querySelector('#mcp-client-table');
const mcpClientConfigTitle = document.querySelector('#mcp-client-config-title');
const mcpConfig = document.querySelector('#mcp-config');
const mcpClientHint = document.querySelector('#mcp-client-hint');
const mcpClientDocs = document.querySelector('#mcp-client-docs');
const mcpCopy = document.querySelector('#mcp-copy');
const mcpSampleType = document.querySelector('#mcp-sample-type');
const mcpSample = document.querySelector('#mcp-sample');
const mcpCopySample = document.querySelector('#mcp-copy-sample');
const modelPanel = document.querySelector('#ai-local-model-title').parentElement;
const modelSummary = modelPanel.querySelector('[data-summary="ai-local-model-title"]');
const jupiterModelName = modelPanel.querySelector('#jupiter-model-name').textContent;
const jupiterModelEnabled = modelPanel.querySelector('#jupiter-model-enabled');
const jupiterModelState = modelPanel.querySelector('#jupiter-model-state');
const jupiterModelDetails = modelPanel.querySelector('#jupiter-model-details');
const jupiterModelStatus = modelPanel.querySelector('#jupiter-model-status');
const jupiterModelProgress = modelPanel.querySelector('#jupiter-model-progress');
const jupiterModelDownload = modelPanel.querySelector('#jupiter-model-download');
const jupiterModelDownloadLabel = jupiterModelDownload.querySelector('span');
const jupiterModelActions = modelPanel.querySelector('#jupiter-model-actions');
const jupiterModelPause = modelPanel.querySelector('#jupiter-model-pause');
const jupiterModelRemove = modelPanel.querySelector('#jupiter-model-remove');
const megabytes = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 1 });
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
  mcpServers: { name: '通用 JSON', location: '客户端的 MCP 配置文件',
    hint: '将 zlibrary 条目合并到客户端配置文件的 mcpServers 对象。' },
  qwenwork: { name: '千问办公', location: '连接器 → 添加', format: 'stdio', docs: 'https://qwenwork.cn/docs/features/connectors',
    hint: '在千问办公桌面端打开「连接器 → 添加 → 粘贴 JSON 配置」，导入后在「已安装」中启用 zlibrary。' },
  'qoder-cn': { name: 'Qoder', location: '设置 → MCP 服务', docs: 'https://docs.qoder.cn/user-guide/guide-for-using-mcp',
    hint: '在 Qoder 打开「设置 → MCP 服务 → 我的服务 → 添加」。将 zlibrary 条目合并到 ~/.qoder-cn/mcp.json 的 mcpServers 对象。' },
  'kimi-code': { name: 'Kimi Code CLI', location: '~/.kimi-code/mcp.json', docs: 'https://github.com/MoonshotAI/kimi-code/blob/main/docs/zh/customization/mcp.md',
    hint: '将 zlibrary 条目合并到 ~/.kimi-code/mcp.json 的 mcpServers 对象，开启新会话并用 /mcp 查看。' },
  zcode: { name: '智谱 ZCode', location: '设置 → MCP 服务器', docs: 'https://zcode.z.ai/cn/docs/mcp-services',
    hint: '在智谱 ZCode 打开「设置 → MCP 服务器 → 新建 → JSON」。将配置粘贴到「完整配置」，保存后开启新会话。' },
  'trae-cn': { name: 'TRAE 中国版', location: '设置 → MCP', docs: 'https://docs.trae.cn/ide_add-mcp-servers',
    hint: '在 TRAE 中国版打开「设置 → MCP → 添加 → 手动添加」，选择本地并粘贴配置。' },
  codebuddy: { name: '腾讯 CodeBuddy CLI', location: '~/.codebuddy/.mcp.json', format: 'stdio', docs: 'https://www.tencentcloud.com/zh/document/product/1316/84438',
    hint: '将 zlibrary 条目合并到 ~/.codebuddy/.mcp.json 的 mcpServers 对象，再运行 codebuddy mcp get zlibrary 查看。' },
  'qwen-code': { name: 'Qwen Code', location: '~/.qwen/settings.json', docs: 'https://github.com/QwenLM/qwen-code/blob/main/docs/users/features/mcp.md',
    hint: '将 zlibrary 条目合并到 ~/.qwen/settings.json 的 mcpServers 对象，再在 Qwen Code 输入 /mcp 查看。' },
  servers: { name: 'VS Code（编辑器）', location: 'MCP: Open User Configuration', format: 'servers', docs: 'https://code.visualstudio.com/docs/agents/reference/mcp-configuration',
    hint: '在 VS Code 的命令面板运行「MCP: Open User Configuration」。将 zlibrary 条目合并到 mcp.json 的 servers 对象。' },
  copilot: { name: 'VS Code Copilot', location: '~/.copilot/mcp-config.json', format: 'stdio', extra: { tools: ['*'] }, docs: 'https://code.visualstudio.com/docs/agents/reference/mcp-configuration',
    hint: '将 zlibrary 条目合并到 ~/.copilot/mcp-config.json 的 mcpServers 对象。若已设置 COPILOT_HOME，则使用该目录下的 mcp-config.json。' },
  codex: { name: 'Codex（TOML）', location: '~/.codex/config.toml', format: 'toml', docs: 'https://learn.chatgpt.com/docs/extend/mcp?surface=app',
    hint: '将配置加入 ~/.codex/config.toml。同名服务已有配置时，请更新该段。保持 ZlibraryNo 运行，再在 Codex 中查看 MCP 连接。' },
  'claude-code': { name: 'Claude Code', location: '--mcp-config', format: 'stdio', docs: 'https://code.claude.com/docs/en/mcp',
    hint: '在本机保存为 zlibrary-mcp.json，用 claude --mcp-config zlibrary-mcp.json 启动 Claude Code，再输入 /mcp 查看。' },
  'ollama-codex': { name: 'Ollama + Codex', location: '~/.codex/config.toml', format: 'toml', docs: 'https://docs.ollama.com/integrations/codex',
    hint: '将配置加入 ~/.codex/config.toml，再运行 ollama launch codex。保持 ZlibraryNo 运行，Ollama 提供模型，Codex 连接书库工具。' },
};
const mcpGroupIcons = { library: 'bookopen', conversion: 'replace', download: 'download', handoff: 'send' };
const mcpAccessLabels = { available: '已授权', permission: '未授权', disabled: '暂不可用' };
let mcp;
let mcpClientType = 'mcpServers';
let jupiterModel, jupiterModelRead, jupiterModelTimer, jupiterModelAction;
let testingMcp = false;
let permissionsEdited = false;
let mcpReadRequest;
let mcpReadPending = false;
let activitySignature = '';
let activityRefresh;
let catalogSignature;

async function request(url, payload, signal) {
  const result = await fetch(url, payload === undefined ? {
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(12_000)]) : AbortSignal.timeout(12_000),
  } : {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-local-client': '1' }, body: JSON.stringify(payload), signal,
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

function tableCell(row, tag, value) {
  const element = document.createElement(tag);
  if (value !== undefined) element.textContent = value;
  row.append(element);
  return element;
}

function renderToolCatalog() {
  const catalog = mcp?.toolCatalog;
  const signature = JSON.stringify(catalog ?? null);
  if (signature === catalogSignature) return;
  catalogSignature = signature;
  mcpToolCount.textContent = catalog ? `Agent 可用 ${catalog.availableCount}/${catalog.totalCount}` : '等待工具目录';
  mcpToolGroups.replaceChildren();
  for (const group of catalog?.groups ?? []) {
    const title = document.createElement('h4');
    title.id = `mcp-tool-group-${group.id}`;
    title.textContent = group.label;
    const shell = document.createElement('div');
    shell.className = 'mcp-table-shell';
    const table = document.createElement('table');
    table.className = 'mcp-table mcp-tool-table';
    table.setAttribute('aria-labelledby', title.id);
    const head = table.createTHead().insertRow();
    for (const title of ['工具名', '用途', '授权状态']) tableCell(head, 'th', title).scope = 'col';
    const body = table.createTBody();
    for (const tool of group.tools) {
      const row = body.insertRow();
      row.dataset.mcpTool = tool.name;
      row.dataset.mcpToolStatus = tool.status;
      const name = tableCell(row, 'th');
      name.scope = 'row';
      const icon = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      icon.setAttribute('class', 'ui-icon');
      icon.setAttribute('aria-hidden', 'true');
      icon.setAttribute('focusable', 'false');
      const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
      use.setAttribute('href', `/icons.svg#${mcpGroupIcons[group.id] || 'file'}`);
      icon.append(use);
      const code = document.createElement('code');
      code.textContent = tool.name;
      name.append(icon, code);
      tableCell(row, 'td', tool.description);
      const access = tableCell(row, 'td');
      const status = document.createElement('span');
      status.className = 'mcp-access-status';
      status.textContent = mcpAccessLabels[tool.status] || '状态待确认';
      access.append(status);
      for (const option of tool.options ?? []) {
        const scope = document.createElement('small');
        scope.textContent = `${option.label} · ${mcpAccessLabels[option.status] || '状态待确认'}`;
        access.append(scope);
      }
    }
    shell.append(table);
    mcpToolGroups.append(title, shell);
  }
}

function configurationText(server, client) {
  if (client.format === 'toml') return codexConfiguration(server);
  const typed = client.format === 'stdio' || client.format === 'servers';
  const root = client.format === 'servers' ? 'servers' : 'mcpServers';
  return JSON.stringify({ [root]: { zlibrary: typed ? { type: 'stdio', ...server, ...client.extra } : server } }, null, 2);
}

const mcpClientRows = Object.entries(mcpClients).map(([type, client]) => {
  const row = mcpClientTable.tBodies[0].insertRow();
  row.dataset.mcpClient = type;
  tableCell(row, 'th', client.name).scope = 'row';
  tableCell(row, 'td', client.location);
  const actions = tableCell(row, 'td');
  const buttons = document.createElement('div');
  buttons.className = 'settings-actions mcp-client-actions';
  const configure = tableCell(buttons, 'button', '查看配置');
  configure.type = 'button';
  configure.className = 'button small mcp-client-configure';
  configure.setAttribute('aria-controls', 'mcp-setup');
  configure.addEventListener('click', () => {
    mcpClientType = type;
    renderConfiguration();
    mcpSetup.scrollIntoView({ block: 'nearest' });
  });
  const copy = tableCell(buttons, 'button', '复制配置');
  copy.type = 'button';
  copy.className = 'button small mcp-client-copy';
  copy.addEventListener('click', () => {
    mcpClientType = type;
    renderConfiguration();
    void copyMcpText(mcpConfig, ` ${client.name} 配置`);
  });
  actions.append(buttons);
  return { type, configure, copy };
});

function renderConfiguration() {
  const server = mcp?.ready && mcp.configuration?.mcpServers?.zlibrary;
  const client = mcpClients[mcpClientType];
  const hint = client.hint + (server && mcpClientType === 'trae-cn' && /\s/u.test(server.command)
    ? ' TRAE 的本地命令路径要求无空格，请使用安装路径无空格的桌面版配置。' : '');
  mcpClientConfigTitle.textContent = client.name;
  mcpClientHint.textContent = hint;
  mcpClientHint.hidden = !hint;
  mcpClientDocs.hidden = !client.docs;
  if (client.docs) mcpClientDocs.href = client.docs;
  else mcpClientDocs.removeAttribute('href');
  const config = server ? configurationText(server, client) : '';
  if (mcpConfig.value !== config) mcpConfig.value = config;
  mcpCopy.disabled = !server;
  for (const { type, configure, copy } of mcpClientRows) {
    configure.disabled = copy.disabled = testingMcp || !server;
    configure.setAttribute('aria-expanded', String(Boolean(server && type === mcpClientType)));
  }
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
  renderToolCatalog();
  renderConfiguration();
  renderSamples();
}

function isJupiterModelVisible() {
  return !aiView.hidden && modelPanel.open && !document.hidden;
}

function renderJupiterModel(message, error = false) {
  const { state, version, bytes, enabled = false, receivedBytes = 0 } = jupiterModel || {};
  const downloading = state === 'downloading';
  const installed = state === 'installed';
  const size = bytes > 0 && `${megabytes.format(bytes / 1_000_000)} MB`;
  const received = `${megabytes.format(receivedBytes / 1_000_000)} MB`;
  const description = [size, version && `版本 ${version}`].filter(Boolean).join(' · ');
  if (jupiterModelDetails.textContent !== description) jupiterModelDetails.textContent = description;
  jupiterModelDetails.hidden = !description;
  const stateLabel = {
    available: '尚未安装', installed: `已安装 · ${enabled ? '已启用' : '未启用'}`,
    downloading: '下载中', paused: '已暂停', unavailable: '暂不可用', failed: '下载失败',
  }[state] || '读取状态…';
  if (jupiterModelState.textContent !== stateLabel) jupiterModelState.textContent = stateLabel;
  jupiterModelEnabled.checked = Boolean(installed && enabled);
  jupiterModelEnabled.disabled = Boolean(jupiterModelAction || !installed || !jupiterModel?.available);
  jupiterModelEnabled.title = installed ? (enabled ? '关闭 PDF 注释识别' : '启用 PDF 注释识别') : '安装模型后可启用';

  const status = {
    downloading: `已下载 ${received}${size ? ` / ${size}` : ''}`, paused: `已暂停 · 已下载 ${received}`,
    unavailable: jupiterModel?.error || '当前构建暂未提供此模型下载。',
    failed: jupiterModel?.error || '模型下载失败，可以重试。',
  }[state] || '';
  jupiterModelStatus.hidden = !(message || status);
  if (jupiterModelStatus.textContent !== (message || status)) jupiterModelStatus.textContent = message || status;
  jupiterModelStatus.classList.toggle('danger-text', error || state === 'failed');
  jupiterModelProgress.hidden = !downloading && state !== 'paused';
  if (size) {
    jupiterModelProgress.max = bytes;
    jupiterModelProgress.value = Math.min(bytes, receivedBytes);
  } else jupiterModelProgress.removeAttribute('value');

  jupiterModelDownload.hidden = installed || downloading;
  jupiterModelDownload.disabled = Boolean(jupiterModelAction || !jupiterModel?.available || !['available', 'paused', 'failed'].includes(state));
  jupiterModelDownloadLabel.textContent = state === 'paused' ? '继续下载' : state === 'failed' ? '重试下载' : '下载模型';
  jupiterModelPause.hidden = !downloading;
  jupiterModelPause.disabled = Boolean(jupiterModelAction);
  jupiterModelRemove.hidden = !installed && !(receivedBytes > 0 && ['paused', 'failed'].includes(state));
  jupiterModelRemove.disabled = Boolean(jupiterModelAction);
  jupiterModelRemove.textContent = installed ? '移除已下载模型' : '清除下载进度';
  jupiterModelActions.hidden = jupiterModelRemove.hidden;
  modelSummary.textContent = installed ? jupiterModelName : stateLabel;
}

function updateJupiterModel(snapshot) {
  const before = jupiterModel;
  jupiterModel = snapshot;
  if (before?.state !== snapshot.state || before?.enabled !== snapshot.enabled) {
    const { state, enabled } = snapshot;
    document.dispatchEvent(new CustomEvent('zlib:jupiter-model-change', { detail: { state, enabled } }));
  }
}

function scheduleJupiterModelRefresh() {
  clearTimeout(jupiterModelTimer);
  if (jupiterModel?.state === 'downloading' && isJupiterModelVisible()) {
    jupiterModelTimer = setTimeout(() => void refreshJupiterModel(), 900);
  }
}

async function refreshJupiterModel() {
  if (jupiterModelRead || jupiterModelAction || !isJupiterModelVisible()) return;
  const read = new AbortController();
  jupiterModelRead = read;
  try {
    const result = await request('/api/jupiter/model', undefined, read.signal);
    if (!read.signal.aborted) { updateJupiterModel(result); renderJupiterModel(); }
  } catch (error) {
    if (!read.signal.aborted) renderJupiterModel(error.message, true);
  } finally {
    jupiterModelRead = undefined;
    scheduleJupiterModelRefresh();
  }
}

async function actJupiterModel(action, message, payload = {}) {
  if (jupiterModelAction) return;
  jupiterModelAction = action;
  jupiterModelRead?.abort();
  clearTimeout(jupiterModelTimer);
  renderJupiterModel(message);
  let error;
  try { updateJupiterModel(await request(`/api/jupiter/model/${action}`, payload, AbortSignal.timeout(45_000))); }
  catch (failure) {
    error = failure.message;
    if (action === 'enabled') {
      const saved = await request('/api/jupiter/model').catch(() => null);
      if (saved) {
        updateJupiterModel(saved);
        if (saved.enabled === payload.enabled) error = undefined;
      }
    }
  } finally {
    jupiterModelAction = undefined;
    renderJupiterModel(error, Boolean(error));
    scheduleJupiterModelRefresh();
  }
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

document.querySelector('.nav[data-view="ai"]').addEventListener('click', () => {
  void refreshMcp();
  void refreshJupiterModel();
});
window.addEventListener('focus', () => {
  if (mcp?.ready && !aiView.hidden) void refreshMcp();
  void refreshJupiterModel();
});
modelPanel.addEventListener('toggle', () => {
  if (modelPanel.open) void refreshJupiterModel();
  else clearTimeout(jupiterModelTimer);
});
document.addEventListener('visibilitychange', () => void refreshJupiterModel());
jupiterModelEnabled.addEventListener('change', () => {
  if (jupiterModelEnabled.disabled) return;
  const enabled = jupiterModelEnabled.checked;
  void actJupiterModel('enabled', '正在保存启用状态…', { enabled });
});
jupiterModelDownload.addEventListener('click', () => void actJupiterModel('download', '正在开始下载模型…'));
jupiterModelPause.addEventListener('click', () => void actJupiterModel('pause', '正在暂停下载…'));
jupiterModelRemove.addEventListener('click', () => {
  if (jupiterModel?.state === 'installed' && !confirm(`移除已下载的 ${jupiterModelName}？再次使用需要重新下载。`)) return;
  void actJupiterModel('remove', '正在移除模型…');
});
mcpPanel.addEventListener('toggle', () => { if (mcpPanel.open && !aiView.hidden) void refreshMcp(); });
window.addEventListener('mcp:activity', () => {
  if (activityRefresh || !mcp?.ready || aiView.hidden || !mcpPanel.open) return;
  activityRefresh = setTimeout(() => {
    activityRefresh = undefined;
    if (!aiView.hidden && mcpPanel.open) void refreshMcp();
  }, 250);
});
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
