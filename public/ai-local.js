import { serviceText, tr, locale } from './i18n.js';
import { mcpClients, configurationText } from './mcp-clients.js';
import { setupMcpLog } from './mcp-log.js';
import { openConversionTask } from './conversion.js';

const aiView = document.querySelector('#view-ai');
const mcpPanel = document.querySelector('#ai-mcp-pane');
const mcpStatus = document.querySelector('#mcp-status');
const mcpToggle = document.querySelector('#mcp-toggle');
const mcpTest = document.querySelector('#mcp-test');
const mcpRefresh = document.querySelector('#mcp-refresh');
const mcpActivity = document.querySelector('#mcp-activity');
const mcpBridgeCheck = document.querySelector('#mcp-bridge-check');
const mcpAgentCheck = document.querySelector('#mcp-agent-check');
const mcpAgentActivity = document.querySelector('#mcp-agent-activity');
const mcpAgentCalls = document.querySelector('#mcp-agent-calls');
const mcpActivityButton = document.querySelector('#mcp-activity-button');
const mcpShowActivity = document.querySelector('#mcp-show-activity');
const mcpSummary = document.querySelector('#mcp-summary');
const mcpActivityStatus = document.querySelector('#mcp-activity-status');
const mcpPopover = document.querySelector('#mcp-activity-popover');
const mcpPopoverStatus = document.querySelector('#mcp-popover-status');
const mcpPopoverAgentSection = document.querySelector('#mcp-popover-agent-section');
const mcpPopoverAgents = document.querySelector('#mcp-popover-agents');
const mcpPopoverCalls = document.querySelector('#mcp-popover-calls');
const mcpPopoverEmpty = document.querySelector('#mcp-popover-empty');
const mcpPopoverCopy = document.querySelector('#mcp-popover-copy');
const mcpPopoverClear = document.querySelector('#mcp-popover-clear');
const mcpPopoverFeedback = document.querySelector('#mcp-popover-feedback');
const mcpPopoverToggle = document.querySelector('#mcp-popover-toggle');
const mcpPopoverScope = document.querySelector('#mcp-popover-scope');
const mcpRunning = document.querySelector('#mcp-running');
const mcpAvatars = document.querySelector('#mcp-avatars');
const mcpPermissions = document.querySelector('#mcp-permissions');
const mcpPermissionDetails = document.querySelector('#mcp-permission-details');
const mcpPermissionSummary = document.querySelector('#mcp-permission-summary');
const mcpPermissionHelp = document.querySelector('#mcp-permissions-help');
const permissionInputs = [...mcpPermissions.querySelectorAll('input[type="checkbox"]')];
const mcpSavePermissions = document.querySelector('#mcp-save-permissions');
const mcpSetup = document.querySelector('#mcp-setup');
const mcpToolCount = document.querySelector('#mcp-tool-count');
const mcpToolGroups = document.querySelector('#mcp-tool-groups');
const mcpClientTable = document.querySelector('#mcp-client-table');
const mcpClientChoice = document.querySelector('#mcp-client-choice');
const mcpConfig = document.querySelector('#mcp-config');
const mcpClientHint = document.querySelector('#mcp-client-hint');
const mcpClientDocs = document.querySelector('#mcp-client-docs');
const mcpCopy = document.querySelector('#mcp-copy');
const mcpSampleType = document.querySelector('#mcp-sample-type');
const mcpSample = document.querySelector('#mcp-sample');
const mcpCopySample = document.querySelector('#mcp-copy-sample');
const modelPanel = document.querySelector('#ai-model-pane');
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
const megabytes = new Intl.NumberFormat(locale, { maximumFractionDigits: 1 });
const mcpTime = new Intl.DateTimeFormat(locale, { dateStyle: 'short', timeStyle: 'medium' });
const mcpToolLabels = new Map([
  ['get_app_capabilities', tr('查看可用功能')], ['search_library', tr('查询书库')], ['get_library_book', tr('查看书籍详情')],
  ['submit_conversion', tr('提交转换')], ['cancel_conversion', tr('请求取消转换')],
  ['get_conversion_job', tr('查询转换任务')], ['list_conversion_jobs', tr('查找转换任务')],
  ['get_pdf_workspace', tr('查看 PDF 工作区')], ['get_pdf_page_text', tr('读取 PDF 页文字')],
  ['rerun_pdf_pages', tr('重新识别 PDF 页')], ['apply_pdf_page_joins', tr('应用 PDF 合段')],
  ['rebuild_pdf_epub', tr('重新生成 EPUB')], ['enhance_pdf_pages_with_api', tr('用 API 整理 PDF')],
  ['list_download_jobs', tr('查找下载任务')], ['get_download_job', tr('查询下载任务')],
  ['search_source_books', tr('联网找书')], ['get_source_search', tr('查看版本候选')], ['enqueue_download', tr('提交下载')],
  ['list_calibreno_handoffs', tr('查看发送记录')], ['get_calibreno_handoff', tr('查询发送或回执')], ['send_to_calibreno', tr('发送到 CalibreNo')],
]);
const mcpOutcomes = new Map([['succeeded', tr('调用成功')], ['failed', tr('调用失败')], ['denied', tr('权限不足')]]);
const conversionStatuses = new Map([
  ['queued', tr('任务排队中')], ['running', tr('任务运行中')], ['completed', tr('任务已完成')],
  ['failed', tr('任务失败')], ['cancelled', tr('任务已取消')], ['interrupted', tr('任务已中断')],
  ['paused', tr('任务已暂停')],
]);
const handoffStatuses = new Map([
  ['sending', tr('正在发送')], ['published', tr('已送达待整理')], ['waiting', tr('待入库')], ['added', tr('已入库')],
  ['duplicate', tr('已存在')], ['review', tr('待复核')], ['failed', tr('处理失败')],
]);
const mcpGroupIcons = { library: 'bookopen', conversion: 'replace', download: 'download', handoff: 'send' };
const mcpAccessLabels = { available: tr('已授权'), permission: tr('未授权'), disabled: tr('暂不可用') };
let mcp;
let mcpClientType = 'mcpServers';
let jupiterModel, jupiterModelRead, jupiterModelTimer, jupiterModelAction;
let testingMcp = false;
let pendingMcpEnabled;
let permissionsEdited = false;
let mcpReadRequest;
let mcpReadPending = false;
let activityRefresh, mcpSettingsRefresh;
let activitySnapshot, activityRequest, activityAction, activityPending, activityUnavailable, mcpPopoverAnchor;
let catalogSignature, elapsedTimer;

async function request(url, payload, signal) {
  const timeout = AbortSignal.timeout(payload === undefined ? 12_000 : 45_000);
  const deadline = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const result = await fetch(url, payload === undefined ? {
    signal: deadline,
  } : {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-local-client': '1' }, body: JSON.stringify(payload), signal: deadline,
  });
  const data = await result.json().catch(() => null);
  if (!result.ok || !data) throw new Error(serviceText(data?.error) || tr('暂时无法连接本地服务。'));
  return data;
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
  mcpToolCount.textContent = catalog ? tr`Agent 可用 ${catalog.availableCount}/${catalog.totalCount}` : tr('等待工具目录');
  mcpToolGroups.replaceChildren();
  for (const group of catalog?.groups ?? []) {
    const title = document.createElement('h4');
    title.id = `mcp-tool-group-${group.id}`;
    title.textContent = tr(group.label);
    const shell = document.createElement('div');
    shell.className = 'mcp-table-shell';
    const table = document.createElement('table');
    table.className = 'mcp-table mcp-tool-table';
    table.setAttribute('aria-labelledby', title.id);
    const head = table.createTHead().insertRow();
    for (const title of [tr('工具名'), tr('用途'), tr('授权状态')]) tableCell(head, 'th', title).scope = 'col';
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
      tableCell(row, 'td', tr(tool.description));
      const access = tableCell(row, 'td');
      const status = document.createElement('span');
      status.className = 'mcp-access-status';
      status.textContent = mcpAccessLabels[tool.status] || tr('状态待确认');
      access.append(status);
      for (const option of tool.options ?? []) {
        const scope = document.createElement('small');
        scope.textContent = `${tr(option.label)} · ${mcpAccessLabels[option.status] || tr('状态待确认')}`;
        access.append(scope);
      }
    }
    shell.append(table);
    mcpToolGroups.append(title, shell);
  }
}

const mcpClientRows = Object.entries(mcpClients).map(([type, client]) => {
  mcpClientChoice.add(new Option(client.name, type));
  const row = mcpClientTable.tBodies[0].insertRow();
  row.dataset.mcpClient = type;
  tableCell(row, 'th', client.name).scope = 'row';
  tableCell(row, 'td', client.location);
  const actions = tableCell(row, 'td');
  const buttons = document.createElement('div');
  buttons.className = 'settings-actions mcp-client-actions';
  const configure = tableCell(buttons, 'button', tr('查看配置'));
  configure.type = 'button';
  configure.className = 'button small mcp-client-configure';
  configure.setAttribute('aria-controls', 'mcp-setup');
  configure.addEventListener('click', () => {
    mcpClientType = type;
    mcpSetup.open = true;
    renderConfiguration();
    mcpSetup.querySelector('summary').focus({ preventScroll: true });
    mcpSetup.scrollIntoView({ block: 'nearest' });
  });
  const copy = tableCell(buttons, 'button', tr('复制配置'));
  copy.type = 'button';
  copy.className = 'button small mcp-client-copy';
  copy.addEventListener('click', () => {
    mcpClientType = type;
    renderConfiguration();
    void copyMcpText(mcpConfig, tr` ${client.name} 配置`);
  });
  actions.append(buttons);
  return { type, configure, copy };
});

mcpClientChoice.addEventListener('change', () => {
  mcpClientType = mcpClientChoice.value;
  renderConfiguration();
});
mcpSetup.addEventListener('toggle', renderConfiguration);

function renderConfiguration() {
  const server = mcp?.ready && mcp.configuration?.mcpServers?.zlibrary;
  const client = mcpClients[mcpClientType];
  const hint = client.hint + (server && mcpClientType === 'trae-cn' && /\s/u.test(server.command)
    ? tr(' TRAE 的本地命令路径要求无空格，请使用安装路径无空格的桌面版配置。') : '');
  mcpClientChoice.value = mcpClientType;
  mcpClientHint.textContent = hint;
  mcpClientHint.hidden = !hint;
  mcpClientDocs.hidden = !client.docs;
  if (client.docs) mcpClientDocs.href = client.docs;
  else mcpClientDocs.removeAttribute('href');
  const config = server ? configurationText(server, client) : '';
  if (mcpConfig.value !== config) mcpConfig.value = config;
  mcpCopy.disabled = testingMcp || !server;
  for (const { type, configure, copy } of mcpClientRows) {
    configure.disabled = copy.disabled = testingMcp || !server;
    configure.setAttribute('aria-expanded', String(Boolean(server && mcpSetup.open && type === mcpClientType)));
  }
}

function renderSamples() {
  const { libraryRead, taskRead, conversionWrite, downloadRead, handoffRead, sourceSearch, downloadWrite, handoffWrite } = mcp?.permissions || {};
  const prompts = {
    capabilities: tr('请调用 ZlibraryNo 的 get_app_capabilities 工具，告诉我当前可以使用哪些书库和转换操作。'),
    search: libraryRead && tr('请在我的 ZlibraryNo 书库查找《论语》，列出匹配的书名、作者和格式。'),
    workflow: libraryRead && taskRead && conversionWrite && tr('请在书库查找《论语》的 PDF，确认版本后转为 EPUB，告诉我任务状态和文件位置。'),
    history: taskRead && tr('请找出 ZlibraryNo 最近的转换任务，告诉我书名、当前进度和桌面队列中的任务编号。任务完成后告诉我输出结果在哪里。'),
    'delivery-status': (downloadRead || handoffRead) && [tr('请在 ZlibraryNo 查询'), downloadRead ? tr('最近的下载任务') : '',
      downloadRead && handoffRead ? tr('和') : '', handoffRead ? tr('CalibreNo 发送及入库回执') : '', tr('，告诉我当前状态。')].join(''),
    'delivery-workflow': sourceSearch && downloadRead && downloadWrite && handoffRead && handoffWrite
      && tr('请在 ZlibraryNo 查找《论语》的中文 EPUB，列出可用版本供我选择。等我选定后再下载并发送到 CalibreNo，回报发送和入库状态。'),
  };
  for (const option of mcpSampleType.options) option.disabled = !prompts[option.value];
  if (!prompts[mcpSampleType.value]) mcpSampleType.value = 'capabilities';
  mcpSample.value = prompts[mcpSampleType.value];
}

function permissionsValue() {
  const values = Object.fromEntries(permissionInputs.map(input => [input.name, input.checked]));
  if (!values.taskRead) values.pdfText = false;
  return values;
}

function scopeLabel() {
  const granted = permissionInputs.filter(input => input.checked).map(input => input.labels[0].textContent.trim());
  return granted.join(' · ') || tr('未选择操作权限');
}

function renderPermissions() {
  mcpPermissions.hidden = !mcp?.available || !mcp.permissions;
  if (mcpPermissions.hidden) return;
  if (!permissionsEdited) for (const input of permissionInputs) input.checked = mcp.permissions[input.name] === true;
  const taskRead = permissionsValue().taskRead;
  for (const input of permissionInputs) {
    const needsTaskRead = input.name === 'pdfText' && !taskRead;
    if (needsTaskRead) input.checked = false;
    input.disabled = testingMcp || needsTaskRead;
  }
  permissionsEdited = permissionInputs.some(input => input.checked !== Boolean(mcp.permissions[input.name]));
  if (!permissionsEdited) mcpPermissions.dispatchEvent(new CustomEvent('draft:saved', { bubbles: true }));
  mcpPermissionSummary.textContent = (permissionsEdited ? tr('未保存') + ' · ' : '') + scopeLabel();
  mcpSavePermissions.disabled = testingMcp || !permissionsEdited;
  mcpToggle.textContent = mcp.enabled ? tr('关闭本地 MCP') : permissionsEdited ? tr('保存权限并启用') : tr('启用本地 MCP');
}

function checkedTime(value) {
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? ` · ${mcpTime.format(date)}` : '';
}

const agentName = entry => entry.clientName || tr('未识别客户端');
const taskState = entry => handoffStatuses.get(entry.handoffState) || conversionStatuses.get(entry.taskStatus);
const mcpLog = setupMcpLog({
  request, labels: mcpToolLabels, locate: locateMcpActivity, taskState,
  visible: () => isAiPaneVisible(mcpPanel),
  onTab: () => { if (isAiPaneVisible(mcpPanel) && !mcpLog.visible()) void refreshMcp(); },
});

function activityLabel(entry) {
  const tool = mcpToolLabels.get(entry.tool) ?? entry.tool;
  return entry.bookTitle ? `${tool}《${entry.bookTitle}》` : tool;
}

function activityOutcome(entry) {
  if (entry.outcome === 'succeeded') {
    if (entry.tool === 'enqueue_download' && entry.taskStatus === 'queued') return tr('已加入下载队列');
    if (entry.tool === 'submit_conversion' && entry.taskStatus === 'queued') return tr('已加入转换队列');
  }
  return mcpOutcomes.get(entry.outcome);
}

function locateMcpActivity(entry) {
  if (mcpPopover.matches(':popover-open')) mcpPopover.hidePopover();
  if (entry.taskId) openConversionTask(entry.taskId);
  else if (entry.handoffId || entry.handoffAttemptId) {
    document.dispatchEvent(new CustomEvent('zlib:locate-calibreno-handoff', { detail: { id: entry.handoffId, attemptId: entry.handoffAttemptId } }));
  } else document.dispatchEvent(new CustomEvent('zlib:locate-download', { detail: { id: entry.downloadJobId } }));
}

function renderMcpCallList(list, entries, compact = false) {
  const signature = entries.map(entry => `${entry.id}:${entry.at}`).join(',');
  if (signature === list.dataset.signature) return;
  list.dataset.signature = signature;
  const focused = list.contains(document.activeElement) && document.activeElement.closest('li')?.dataset.activityId;
  list.replaceChildren(...entries.map(entry => {
    const row = document.createElement('li');
    row.dataset.activityId = entry.id;
    row.dataset.result = entry.outcome;
    const details = document.createElement('div');
    const action = document.createElement('strong');
    action.textContent = `${activityLabel(entry)} · ${activityOutcome(entry)}`;
    const meta = document.createElement('p');
    meta.textContent = [
      `${agentName(entry)}${checkedTime(entry.at)}`, !compact && `${entry.durationMs} ms`,
      handoffStatuses.get(entry.handoffState) || (!compact && conversionStatuses.get(entry.taskStatus)),
    ].filter(Boolean).join(' · ');
    details.append(action, meta);
    row.append(details);
    if (entry.taskId || entry.downloadJobId || entry.handoffId || entry.handoffAttemptId) {
      const locate = document.createElement('button');
      locate.type = 'button';
      locate.className = 'button small';
      locate.textContent = entry.taskId ? tr('定位任务') : entry.handoffId || entry.handoffAttemptId ? tr('查看回执') : tr('定位下载');
      locate.addEventListener('click', () => locateMcpActivity(entry));
      row.append(locate);
    }
    return row;
  }));
  if (focused) list.querySelector(`[data-activity-id="${CSS.escape(focused)}"] button`)?.focus({ preventScroll: true });
}

function avatar(name) {
  const badge = document.createElement('span');
  badge.className = 'mcp-avatar';
  badge.textContent = Array.from(name)[0].toUpperCase();
  badge.setAttribute('aria-hidden', 'true');
  return badge;
}

function updateElapsed() {
  for (const label of mcpRunning.querySelectorAll('time')) {
    const seconds = Math.max(0, Math.floor((Date.now() - Date.parse(label.dateTime)) / 1000));
    label.textContent = tr('已用 ') + seconds + tr(' 秒');
  }
}

function renderMcpActivity() {
  const activity = activitySnapshot ?? mcp;
  const entries = activity?.ready ? activity.agentActivity ?? [] : [];
  mcpAgentCheck.hidden = entries.length > 0;
  mcpAgentActivity.hidden = !entries.length;
  if (isAiPaneVisible(mcpPanel) && !mcpLog.visible()) renderMcpCallList(mcpAgentCalls, entries.slice(0, 8));

  const activeCalls = !activityUnavailable && activity?.ready ? activity.activeCalls ?? [] : [];
  const agents = !activityUnavailable && activity?.ready ? activity.agents ?? [] : [];
  const busy = activeCalls.length > 0;
  const names = [...new Set(busy ? activeCalls.map(agentName) : agents.filter(agent => agent.connected).map(agentName))];
  const who = names.length === 1 ? names[0] : names.length + tr(' 个 Agent');
  const error = activityUnavailable || serviceText(activity?.error) || (activity?.enabled && !activity.ready);
  const state = error ? 'error' : busy ? 'working' : names.length ? 'connected' : activity?.ready ? 'waiting' : 'off';
  const status = { error: tr('MCP 连接异常'), working: who + tr(' 正在操作'), connected: who + tr(' 已连接'),
    waiting: tr('MCP 等待连接'), off: tr('MCP 已关闭') }[state];
  mcpActivityButton.hidden = !activity?.available;
  mcpShowActivity.disabled = !(activity?.available || mcp?.available);
  mcpActivityButton.dataset.active = String(busy);
  mcpActivityButton.dataset.state = state;
  mcpActivityButton.title = status;
  mcpActivityButton.setAttribute('aria-label', status);
  const visibleAgents = state === 'connected' || state === 'working' ? names : [];
  const signature = JSON.stringify([status, ...visibleAgents.slice(0, 2)]);
  if (mcpSummary.dataset.signature !== signature) {
    mcpSummary.dataset.signature = signature;
    mcpSummary.textContent = visibleAgents.length > 1 ? String(visibleAgents.length) : visibleAgents[0] || 'MCP';
    mcpActivityStatus.textContent = status;
    mcpAvatars.replaceChildren(...visibleAgents.slice(0, 2).map(avatar));
  }
  mcpPopover.dataset.active = String(busy);
  if (!mcpPopover.matches(':popover-open')) return;
  const catalog = mcp?.ready && mcp.toolCatalog;
  const summary = !error && activity?.ready && catalog
    ? tr('运行中 · 已授权 ') + catalog.availableCount + '/' + catalog.totalCount + tr(' 个工具') : status;
  if (mcpPopoverStatus.textContent !== summary) mcpPopoverStatus.textContent = summary;
  // Keep the requested position while saving, then reconcile with the server on success or failure.
  mcpPopoverToggle.checked = pendingMcpEnabled ?? Boolean(activity?.enabled);
  mcpPopoverToggle.disabled = !activity?.available || testingMcp || Boolean(activityAction) || activityUnavailable ||
    (!activity?.enabled && !mcp?.permissions);
  mcpPopoverScope.hidden = !!activity?.enabled || !mcp?.permissions;
  if (!mcpPopoverScope.hidden) {
    mcpPopoverScope.textContent = (permissionsEdited ? tr('保存权限并启用') : tr('Agent 操作权限')) +
      ' · ' + scopeLabel() + '\n' + mcpPermissionHelp.textContent;
  }
  mcpPopoverCopy.disabled = !activity?.ready || testingMcp || Boolean(activityAction) || activityUnavailable;
  mcpPopoverClear.disabled = !entries.length || testingMcp || Boolean(activityAction);
  mcpPopoverEmpty.hidden = Boolean(entries.length);
  const live = agents.filter(agent => agent.connected || agent.active);
  mcpPopoverAgentSection.hidden = !live.length;
  mcpPopoverAgents.replaceChildren(...live.map(agent => {
    const row = document.createElement('li');
    row.dataset.active = String(agent.active > 0);
    row.dataset.state = agent.active ? 'working' : 'connected';
    row.append(avatar(agentName(agent)));
    const text = tableCell(row, 'div');
    tableCell(text, 'strong', agentName(agent));
    const description = tableCell(text, 'p', (agent.active ? tr('正在工作') : tr('已连接')) + ' · ' + (agent.sessionCalls ?? agent.total) + tr(' 次调用'));
    if (agent.connectedAt) description.title = tr('连接时间') + checkedTime(agent.connectedAt);
    tableCell(row, 'span').className = 'mcp-dot';
    return row;
  }));
  mcpRunning.parentElement.hidden = !busy;
  mcpRunning.replaceChildren(...activeCalls.map(call => {
    const row = document.createElement('li');
    const details = tableCell(row, 'div');
    tableCell(details, 'strong', activityLabel(call));
    const meta = tableCell(details, 'p', agentName(call) + ' · ');
    tableCell(meta, 'time').dateTime = call.at;
    return row;
  }));
  clearInterval(elapsedTimer);
  if (busy) { updateElapsed(); elapsedTimer = setInterval(updateElapsed, 1000); }
  renderMcpCallList(mcpPopoverCalls, entries.slice(0, 8), true);
  positionMcpActivity();
}

function renderMcp(message) {
  document.querySelector('#mcp-tabs').hidden = !mcp?.available;
  mcpStatus.textContent = message || serviceText(mcp?.error) || (mcp?.ready
    ? tr('本地 MCP 已启用。使用 Agent 时请保持本应用运行。')
    : mcp?.available ? tr('启用后可让本机 Agent 使用已授权的书库和转换工具。') : tr('本地 MCP 由桌面版提供。'));
  mcpToggle.classList.toggle('primary', !mcp?.enabled);
  mcpToggle.disabled = testingMcp || !mcp?.available;
  mcpTest.disabled = testingMcp || !mcp?.ready;
  mcpRefresh.disabled = testingMcp;
  mcpActivity.hidden = !mcp?.ready;
  mcpSetup.hidden = !mcp?.ready;
  const bridge = mcp?.lastBridgeTest;
  mcpBridgeCheck.textContent = bridge
    ? `${bridge.ok ? tr`本机桥接测试通过 · ${bridge.toolCount} 项工具` : tr('本机桥接测试失败')}${checkedTime(bridge.at)}`
    : tr('本机桥接尚未测试。');
  const agent = mcp?.lastAgentCall;
  mcpAgentCheck.textContent = agent
    ? tr`最近 Agent 调用成功 · ${agent.clientName || tr('未报告客户端名称')} · ${agent.tool}${checkedTime(agent.at)}`
    : tr('本次启动尚未收到 Agent 调用。');
  renderPermissions();
  renderMcpActivity();
  renderToolCatalog();
  renderConfiguration();
  renderSamples();
}

function isAiPaneVisible(panel) {
  return !aiView.hidden && !panel.hidden && !document.hidden;
}

function positionMcpActivity() {
  if (!mcpPopoverAnchor || !mcpPopover.matches(':popover-open')) return;
  const box = mcpPopoverAnchor.getBoundingClientRect();
  const inToolbar = mcpPopoverAnchor === mcpActivityButton;
  const above = !inToolbar && box.top > innerHeight / 2;
  const edge = inToolbar ? box.right - mcpPopover.offsetWidth : box.left;
  const left = Math.max(8, Math.min(edge, document.documentElement.clientWidth - mcpPopover.offsetWidth - 8));
  mcpPopover.style.left = `${left}px`;
  mcpPopover.style.top = above ? 'auto' : `${box.bottom + 6}px`;
  mcpPopover.style.bottom = above ? `${innerHeight - box.top + 6}px` : 'auto';
  mcpPopover.style.maxHeight = `${(above ? box.top : innerHeight - box.bottom) - 14}px`;
}

function popoverFeedback(message, error = false) {
  mcpPopoverFeedback.hidden = !message;
  mcpPopoverFeedback.textContent = message;
  mcpPopoverFeedback.dataset.error = String(error);
}

for (const button of [mcpActivityButton, mcpShowActivity]) {
  button.addEventListener('click', () => {
    if (mcpPopover.matches(':popover-open')) {
      mcpPopover.hidePopover();
      return;
    }
    mcpPopoverAnchor = button;
    popoverFeedback('');
    mcpPopover.showPopover({ source: button });
    renderMcpActivity();
    void refreshMcp();
    document.querySelector('#mcp-popover-title').focus({ preventScroll: true });
    scheduleMcpActivity();
  });
}
mcpPopover.addEventListener('beforetoggle', event => {
  const open = event.newState === 'open';
  if (!open) clearInterval(elapsedTimer);
  for (const button of [mcpActivityButton, mcpShowActivity]) {
    button.setAttribute('aria-expanded', String(open && button === mcpPopoverAnchor));
  }
});
window.addEventListener('resize', positionMcpActivity);
window.addEventListener('scroll', positionMcpActivity, { capture: true, passive: true });
function openMcpPane(log) {
  mcpPopover.hidePopover();
  document.dispatchEvent(new CustomEvent('zlib:open-ai-settings', { detail: { section: 'mcp' } }));
  mcpLog.show(log, true);
}
document.querySelector('#mcp-popover-settings').addEventListener('click', () => openMcpPane(false));
document.querySelector('#mcp-open-log').addEventListener('click', () => openMcpPane(true));
function toggleMcp(enabled) {
  if (testingMcp) return;
  // Both surfaces submit the same reviewed draft. Cancel keeps the draft and the saved state.
  const permissions = enabled && permissionsEdited ? permissionsValue() : undefined;
  if (permissions) {
    mcpPermissionDetails.open = true;
    if (!confirm([tr('保存以下权限并启用本地 MCP？'), scopeLabel(), mcpPermissionHelp.textContent].join('\n\n'))) {
      renderMcpActivity();
      return;
    }
  }
  popoverFeedback('');
  activityRequest?.abort();
  pendingMcpEnabled = enabled;
  void actMcp(tr('正在保存 MCP 设置…'), async () => {
    try {
      mcp = await request('/api/mcp/settings', { enabled, permissions });
      activitySnapshot = mcp;
      if (permissions) permissionsEdited = false;
    } catch (error) {
      popoverFeedback(serviceText(error.message), true);
      throw error;
    } finally {
      pendingMcpEnabled = undefined;
      scheduleMcpActivity();
    }
  });
}
mcpPopoverToggle.addEventListener('change', () => toggleMcp(mcpPopoverToggle.checked));

function scheduleMcpActivity() {
  if (document.hidden || activityRefresh) return;
  activityRefresh = setTimeout(() => {
    activityRefresh = undefined;
    void refreshMcpActivity();
  }, 80);
}

async function refreshMcpActivity() {
  if (document.hidden || pendingMcpEnabled !== undefined) return;
  if (activityRequest || activityAction === 'clear') {
    activityPending = true;
    return;
  }
  const read = new AbortController();
  activityRequest = read;
  activityPending = false;
  try {
    const snapshot = await request('/api/mcp/activity', undefined, read.signal);
    if (!read.signal.aborted) {
      activitySnapshot = snapshot;
      activityUnavailable = false;
      renderMcpActivity();
    }
  } catch {
    if (!read.signal.aborted) {
      activityUnavailable = true;
      renderMcpActivity();
    }
  } finally {
    activityRequest = null;
    if (activityPending) scheduleMcpActivity();
  }
}

mcpPopoverClear.addEventListener('click', async () => {
  if (activityAction) return;
  activityAction = 'clear';
  activityRequest?.abort();
  popoverFeedback('');
  renderMcpActivity();
  try {
    activitySnapshot = await request('/api/mcp/activity/clear', {});
    activityUnavailable = false;
    popoverFeedback(tr('已清除活动。'));
  } catch (error) { popoverFeedback(serviceText(error.message), true); }
  finally {
    activityAction = undefined;
    renderMcpActivity();
    if (activityPending) scheduleMcpActivity();
  }
});

mcpPopoverCopy.addEventListener('click', async () => {
  if (activityAction) return;
  activityAction = 'copy';
  popoverFeedback('');
  renderMcpActivity();
  try {
    const snapshot = await request('/api/mcp');
    const server = snapshot.configuration?.mcpServers?.zlibrary;
    if (!snapshot.ready || !server) throw new Error(tr('请先启用本地 MCP。'));
    await navigator.clipboard.writeText(configurationText(server, mcpClients[mcpClientType]));
    popoverFeedback(tr`已复制 ${mcpClients[mcpClientType].name} 配置。`);
  } catch (error) {
    popoverFeedback(error.name === 'NotAllowedError' ? tr('请前往 MCP 设置复制配置。') : serviceText(error.message), true);
  } finally {
    activityAction = undefined;
    renderMcpActivity();
  }
});

function renderJupiterModel(message, error = false) {
  const { state, version, bytes, enabled = false, receivedBytes = 0 } = jupiterModel || {};
  const downloading = state === 'downloading';
  const installed = state === 'installed';
  const size = bytes > 0 && `${megabytes.format(bytes / 1_000_000)} MB`;
  const received = `${megabytes.format(receivedBytes / 1_000_000)} MB`;
  const downloadSize = bytes > 0 && tr`下载约 ${megabytes.format(Math.round(bytes / 1_000_000))} MB`;
  const description = [downloadSize, version && tr`版本 ${version}`].filter(Boolean).join(' · ');
  if (jupiterModelDetails.textContent !== description) jupiterModelDetails.textContent = description;
  jupiterModelDetails.hidden = !description;
  const stateLabel = {
    available: tr('尚未安装'), installed: tr`已安装 · ${enabled ? tr('已启用') : tr('未启用')}`,
    downloading: tr('下载中'), paused: tr('已暂停'), unavailable: tr('暂不可用'), failed: tr('下载失败'),
  }[state] || tr('读取状态…');
  if (jupiterModelState.textContent !== stateLabel) jupiterModelState.textContent = stateLabel;
  jupiterModelEnabled.checked = Boolean(installed && enabled);
  jupiterModelEnabled.disabled = Boolean(jupiterModelAction || !installed || !jupiterModel?.available);
  jupiterModelEnabled.title = installed ? (enabled ? tr('关闭 PDF 注释识别') : tr('启用 PDF 注释识别')) : tr('安装模型后可启用');

  const status = {
    downloading: tr`已下载 ${received}${size ? ` / ${size}` : ''}`, paused: tr`已暂停 · 已下载 ${received}`,
    unavailable: serviceText(jupiterModel?.error) || tr('当前构建暂未提供此模型下载。'),
    failed: serviceText(jupiterModel?.error) || tr('模型下载失败，可以重试。'),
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
  jupiterModelDownloadLabel.textContent = state === 'paused' ? tr('继续下载') : state === 'failed' ? tr('重试下载') : tr('下载模型');
  jupiterModelPause.hidden = !downloading;
  jupiterModelPause.disabled = Boolean(jupiterModelAction);
  jupiterModelRemove.hidden = !installed && !(receivedBytes > 0 && ['paused', 'failed'].includes(state));
  jupiterModelRemove.disabled = Boolean(jupiterModelAction);
  jupiterModelRemove.textContent = installed ? tr('移除已下载模型') : tr('清除下载进度');
  jupiterModelActions.hidden = jupiterModelRemove.hidden;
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
  if (jupiterModel?.state === 'downloading' && isAiPaneVisible(modelPanel)) {
    jupiterModelTimer = setTimeout(() => void refreshJupiterModel(), 900);
  }
}

async function refreshJupiterModel() {
  if (jupiterModelRead || jupiterModelAction || !isAiPaneVisible(modelPanel)) return;
  const read = new AbortController();
  jupiterModelRead = read;
  try {
    const result = await request('/api/jupiter/model', undefined, read.signal);
    if (!read.signal.aborted) { updateJupiterModel(result); renderJupiterModel(); }
  } catch (error) {
    if (!read.signal.aborted) renderJupiterModel(serviceText(error.message), true);
  } finally {
    if (jupiterModelRead === read) {
      jupiterModelRead = undefined;
      scheduleJupiterModelRefresh();
    }
  }
}

async function actJupiterModel(action, message, payload = {}) {
  if (jupiterModelAction) return;
  jupiterModelAction = action;
  jupiterModelRead?.abort();
  clearTimeout(jupiterModelTimer);
  renderJupiterModel(message);
  let error;
  try { updateJupiterModel(await request(`/api/jupiter/model/${action}`, payload)); }
  catch (failure) {
    error = serviceText(failure.message);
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
  if (!isAiPaneVisible(mcpPanel) && !mcpPopover.matches(':popover-open')) return;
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
    if (!read.signal.aborted) renderMcp(serviceText(error.message));
  } finally {
    if (mcpReadRequest === read) {
      mcpReadRequest = null;
      if (mcpReadPending && !testingMcp) void refreshMcp();
    }
  }
}

async function actMcp(message, action) {
  if (testingMcp) return;
  testingMcp = true;
  mcpReadRequest?.abort();
  renderMcp(message);
  let nextMessage;
  try { nextMessage = await action(); }
  catch (error) { nextMessage = serviceText(error.message); }
  finally {
    testingMcp = false;
    renderMcp(nextMessage);
    if (mcpReadPending) void refreshMcp();
  }
}

function refreshVisibleAiPane() {
  scheduleMcpActivity();
  mcpLog.refresh(true);
  if (isAiPaneVisible(modelPanel)) void refreshJupiterModel();
  else {
    clearTimeout(jupiterModelTimer);
    jupiterModelRead?.abort();
    jupiterModelRead = undefined;
  }
  if (isAiPaneVisible(mcpPanel) && !mcpLog.visible()) void refreshMcp();
  else {
    clearTimeout(mcpSettingsRefresh);
    mcpSettingsRefresh = undefined;
    mcpReadPending = false;
    mcpReadRequest?.abort();
    mcpReadRequest = null;
  }
}

document.addEventListener('zlib:ai-settings-change', refreshVisibleAiPane);
window.addEventListener('focus', refreshVisibleAiPane);
document.addEventListener('visibilitychange', refreshVisibleAiPane);
jupiterModelEnabled.addEventListener('change', () => {
  if (jupiterModelEnabled.disabled) return;
  const enabled = jupiterModelEnabled.checked;
  void actJupiterModel('enabled', tr('正在保存启用状态…'), { enabled });
});
jupiterModelDownload.addEventListener('click', () => void actJupiterModel('download', tr('正在开始下载模型…')));
jupiterModelPause.addEventListener('click', () => void actJupiterModel('pause', tr('正在暂停下载…')));
jupiterModelRemove.addEventListener('click', () => {
  if (jupiterModel?.state === 'installed' && !confirm(tr`移除已下载的 ${jupiterModelName}？再次使用需要重新下载。`)) return;
  void actJupiterModel('remove', tr('正在移除模型…'));
});
window.addEventListener('mcp:activity', () => {
  scheduleMcpActivity();
  if (mcpLog.visible()) { mcpLog.refresh(); return; }
  if (!mcpSettingsRefresh && isAiPaneVisible(mcpPanel)) {
    mcpSettingsRefresh = setTimeout(() => {
      mcpSettingsRefresh = undefined;
      void refreshMcp();
    }, 250);
  }
});
mcpActivityButton.addEventListener('focus', scheduleMcpActivity);
scheduleMcpActivity();
mcpSampleType.addEventListener('change', renderSamples);
mcpRefresh.addEventListener('click', () => void refreshMcp());
mcpToggle.addEventListener('click', () => toggleMcp(!mcp.enabled));
mcpPermissions.addEventListener('change', () => {
  permissionsEdited = true;
  mcpPermissionDetails.open = true;
  renderPermissions();
});
mcpPermissions.addEventListener('submit', event => {
  event.preventDefault();
  if (!permissionsEdited) return;
  void actMcp(tr('正在保存 Agent 权限…'), async () => {
    mcp = await request('/api/mcp/settings', { enabled: mcp.enabled, permissions: permissionsValue() });
    permissionsEdited = false;
    return tr('已保存 Agent 权限。需要时可在客户端刷新工具列表。');
  });
});
mcpTest.addEventListener('click', () => void actMcp(tr('正在测试本机桥接…'), async () => {
  try {
    const result = await request('/api/mcp/test', {});
    return tr`本机桥接连接成功，已发现 ${result.toolCount} 项工具。`;
  } finally { mcp = await request('/api/mcp').catch(() => mcp); }
}));
async function copyMcpText(field, label) {
  try {
    await navigator.clipboard.writeText(field.value);
    mcpStatus.textContent = tr`已复制${label}。`;
  } catch {
    mcpSetup.open = true;
    field.focus();
    field.select();
    mcpStatus.textContent = tr`已选中${label}，可以直接复制。`;
  }
}
mcpCopy.addEventListener('click', () => void copyMcpText(mcpConfig, tr(' MCP 配置')));
mcpCopySample.addEventListener('click', () => void copyMcpText(mcpSample, tr('试用指令')));
