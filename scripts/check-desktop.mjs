import assert from 'node:assert/strict';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { _electron as electron } from 'playwright-core';
import { mcpToolCatalog } from '../src/mcp-stdio.js';
import { defaultMcpPermissions } from '../src/mcp-tool-access.js';

const projectRoot = path.resolve(fileURLToPath(new URL('../', import.meta.url)));
const packagedExecutable = process.argv[2] && path.resolve(process.argv[2]);
const temp = await realpath(tmpdir());
const dataRoot = await mkdtemp(path.join(temp, 'zlib-desktop-smoke-'));
const args = [
  ...(packagedExecutable ? [] : [projectRoot]),
  '--demo',
  `--user-data-dir=${dataRoot}`,
];
let application;

async function openDemo() {
  application = await electron.launch({ args, executablePath: packagedExecutable });
  const page = await application.firstWindow();
  await page.locator('#demo-banner:not([hidden])').waitFor();
  return page;
}

try {
  const demoData = path.join(dataRoot, 'demo');
  await mkdir(demoData);
  await writeFile(path.join(demoData, 'transfers.json'), JSON.stringify({ version: 1, settings: {}, history: [{
    id: 'weread-demo-history', target: 'weread', filename: 'Pride and Prejudice.epub', status: 'unconfirmed',
    time: '2026-11-24T01:00:00.000Z', message: '请检查目标书架',
  }] }));
  const page = await openDemo();
  assert.equal(await page.locator('#breadcrumb').count(), 0);
  assert.equal(await page.locator('#exit-app').count(), 0);
  const brandImage = page.locator('.brand img');
  assert.equal(await brandImage.getAttribute('alt'), 'ZlibraryNo');
  assert.equal(await page.title(), 'ZlibraryNo');
  assert.equal(await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].getTitle()), 'ZlibraryNo');
  assert.equal((await page.locator('.page-footer').textContent()).trim(), '@ZlibraryNo');
  await brandImage.evaluate(image => image.decode());
  const tagline = await page.locator('.brand small em').innerText();
  assert.equal(tagline, '通往知识和文化的门户\n每个人都可以使用');
  const initialUrl = page.url();
  assert.match(initialUrl, /^http:\/\/127\.0\.0\.1:\d+\/$/);
  const launcher = {
    command: String.raw`C:\程序 目录\Z-Library.exe`,
    args: [String.raw`D:\书库 目录\mcp-stdio.js`, '--registration', String.raw`D:\账号 配置\mcp-connection.json`],
    env: { ELECTRON_RUN_AS_NODE: '1' },
  };
  const mcpSnapshot = {
    available: true, enabled: true, ready: true, configuration: { mcpServers: { zlibrary: launcher } },
    permissions: { ...defaultMcpPermissions },
  };
  const mcpActivitySnapshot = {
    available: true, enabled: true, ready: true, activeCalls: [], agentActivity: [], agents: [],
  };
  mcpSnapshot.toolCatalog = mcpToolCatalog(mcpSnapshot.permissions, true);
  let blockedMcpRead;
  let mcpReadsDuringBurst = 0;
  let blockedActivityRead;
  let activityReadsDuringBurst = 0;
  let activityClears = 0;
  const dispatchMcpActivity = () => page.evaluate(() => window.dispatchEvent(new Event('mcp:activity')));
  await page.route('**/api/mcp', async route => {
    if (blockedMcpRead) {
      mcpReadsDuringBurst++;
      await blockedMcpRead;
    }
    return route.fulfill({ json: mcpSnapshot });
  });
  await page.route('**/api/mcp/activity', async route => {
    assert.equal(route.request().method(), 'GET');
    if (blockedActivityRead) {
      activityReadsDuringBurst++;
      await blockedActivityRead;
    }
    return route.fulfill({ json: mcpActivitySnapshot });
  });
  await page.route('**/api/mcp/activity/clear', route => {
    assert.equal(route.request().method(), 'POST');
    activityClears++;
    mcpActivitySnapshot.agentActivity = [];
    mcpSnapshot.agentActivity = [];
    delete mcpSnapshot.lastAgentCall;
    return route.fulfill({ json: mcpActivitySnapshot });
  });
  await page.route('**/api/mcp/settings', route => {
    const { permissions } = route.request().postDataJSON();
    mcpSnapshot.permissions = permissions;
    mcpSnapshot.toolCatalog = mcpToolCatalog(permissions, true);
    return route.fulfill({ json: mcpSnapshot });
  });
  await page.route('**/api/mcp/test', route => {
    const toolCount = mcpSnapshot.toolCatalog.availableCount;
    mcpSnapshot.lastBridgeTest = { ok: true, toolCount, at: '2026-11-26T00:00:00.000Z' };
    return route.fulfill({ json: { ok: true, toolCount } });
  });
  await page.getByRole('button', { name: 'AI 配置', exact: true }).click();
  await page.getByRole('region', { name: 'AI 配置', exact: true }).waitFor();
  await page.locator('#ai-preference-pane').waitFor();
  assert.equal(await page.locator('[data-ai-settings="preference"]').getAttribute('aria-pressed'), 'true');
  await page.locator('[data-ai-settings="mcp"]').click();
  const clients = page.locator('#mcp-client-table');
  const clientRow = key => clients.locator(`[data-mcp-client="${key}"]`);
  const chooseClient = key => clientRow(key).locator('.mcp-client-configure').click();
  const clientConfig = page.locator('#mcp-config');
  const clientHint = page.locator('#mcp-client-hint');
  const toolCatalog = page.locator('#mcp-tool-catalog');
  const toolCount = page.locator('#mcp-tool-count');
  const toolRow = name => toolCatalog.locator(`[data-mcp-tool="${name}"]`);
  await toolCount.filter({ hasText: /10\s*\/\s*21/ }).waitFor();
  assert.equal(await clients.isVisible(), false);
  assert.equal(await page.locator('#mcp-client-choice').isVisible(), true);
  await page.locator('#mcp-permission-details > summary').click();
  await page.locator('#mcp-all-clients > summary').click();
  await toolCatalog.locator('summary').click();
  assert.equal(await toolCatalog.locator('[data-mcp-tool]').count(), 21);
  for (const name of ['查询与读取', '转换与整理', '联网与交接']) {
    assert.equal(await page.getByRole('group', { name, exact: true }).count(), 1);
  }
  await toolRow('submit_conversion').getByText('未授权', { exact: true }).waitFor();
  await clients.waitFor();
  await chooseClient('mcpServers');
  assert.deepEqual(JSON.parse(await clientConfig.inputValue()), { mcpServers: { zlibrary: launcher } });
  await chooseClient('codex');
  const codexConfig = await clientConfig.inputValue();
  assert.ok(codexConfig.startsWith('[mcp_servers.zlibrary]\n'));
  assert.ok(codexConfig.includes('command = ' + JSON.stringify(launcher.command)));
  assert.ok(codexConfig.includes('args = [' + launcher.args.map(value => JSON.stringify(value)).join(', ') + ']'));
  assert.match(codexConfig, /\[mcp_servers\.zlibrary\.env\]\n"ELECTRON_RUN_AS_NODE" = "1"/);
  assert.match(await clientHint.textContent(), /\.codex\/config\.toml/);
  await chooseClient('ollama-codex');
  assert.equal(await clientConfig.inputValue(), codexConfig);
  assert.match(await clientHint.textContent(), /ollama launch codex/);
  await chooseClient('servers');
  assert.deepEqual(JSON.parse(await clientConfig.inputValue()), { servers: { zlibrary: { type: 'stdio', ...launcher } } });
  assert.match(await clientHint.textContent(), /MCP: Open User Configuration/);
  await chooseClient('copilot');
  assert.deepEqual(JSON.parse(await clientConfig.inputValue()), {
    mcpServers: { zlibrary: { type: 'stdio', ...launcher, tools: ['*'] } },
  });
  assert.match(await clientHint.textContent(), /\.copilot\/mcp-config\.json/);
  await chooseClient('qwenwork');
  assert.deepEqual(JSON.parse(await clientConfig.inputValue()), { mcpServers: { zlibrary: { type: 'stdio', ...launcher } } });
  assert.match(await clientHint.textContent(), /粘贴 JSON 配置/);
  await clientRow('qoder-cn').getByText('Qoder', { exact: true }).waitFor();
  await chooseClient('qoder-cn');
  assert.deepEqual(JSON.parse(await clientConfig.inputValue()), { mcpServers: { zlibrary: launcher } });
  assert.match(await clientHint.textContent(), /\.qoder-cn\/mcp\.json/);
  await page.evaluate(() => {
    Object.defineProperty(navigator.clipboard, 'writeText', { configurable: true, value: async text => {
      window.copiedMcpFixture = text;
    } });
  });
  await clientRow('qoder-cn').locator('.mcp-client-copy').click();
  assert.deepEqual(JSON.parse(await page.evaluate(() => window.copiedMcpFixture)), { mcpServers: { zlibrary: launcher } });
  await chooseClient('kimi-code');
  assert.match(await clientHint.textContent(), /\.kimi-code\/mcp\.json/);
  await chooseClient('zcode');
  assert.match(await clientHint.textContent(), /完整配置/);
  const agentCheck = page.locator('#mcp-agent-check');
  const bridgeCheck = page.locator('#mcp-bridge-check');
  const sampleType = page.locator('#mcp-sample-type');
  const sample = page.locator('#mcp-sample');
  assert.match(await sample.inputValue(), /get_app_capabilities/);
  assert.ok(await sampleType.locator('[value="workflow"]').isDisabled());
  assert.ok(await sampleType.locator('[value="delivery-workflow"]').isDisabled());
  await sampleType.selectOption('delivery-status');
  assert.match(await sample.inputValue(), /下载任务和CalibreNo 发送及入库回执/);
  await page.locator('#mcp-test').click();
  await bridgeCheck.filter({ hasText: '本机桥接测试通过' }).waitFor();
  assert.match(await agentCheck.innerText(), /尚未收到 Agent 调用/);
  mcpSnapshot.lastAgentCall = { tool: 'get_app_capabilities', clientName: 'Windows 验收会话', at: '2026-11-26T00:01:00.000Z' };
  let releaseMcpRead;
  blockedMcpRead = new Promise(resolve => { releaseMcpRead = resolve; });
  try {
    await Promise.all([page.waitForRequest('**/api/mcp'), page.locator('#mcp-refresh').click()]);
    await page.evaluate(() => {
      for (let index = 0; index < 5; index++) {
        document.querySelector('#mcp-refresh').click();
        window.dispatchEvent(new Event('mcp:activity'));
      }
    });
    await setTimeout(400);
    assert.equal(mcpReadsDuringBurst, 1);
  } finally {
    blockedMcpRead = undefined;
    releaseMcpRead();
  }
  await agentCheck.filter({ hasText: 'Windows 验收会话' }).waitFor();
  const agentTask = '9c5b0755-7b85-4b28-9aa6-4584f450e764';
  const agentCall = { at: '2026-11-26T00:01:00.000Z', clientName: 'Windows 验收会话', durationMs: 6 };
  mcpSnapshot.agentActivity = [
    { ...agentCall, id: 3, tool: 'get_conversion_job', outcome: 'succeeded', taskId: agentTask, taskStatus: 'completed' },
    { ...agentCall, id: 2, tool: 'get_conversion_job', outcome: 'failed' },
    { ...agentCall, id: 1, tool: 'submit_conversion', outcome: 'denied' },
  ];
  mcpActivitySnapshot.agentActivity = mcpSnapshot.agentActivity;
  await dispatchMcpActivity();
  const calls = page.locator('#mcp-agent-calls');
  await calls.getByText('查询转换任务 · 调用成功', { exact: true }).waitFor();
  await calls.getByText('查询转换任务 · 调用失败', { exact: true }).waitFor();
  await calls.getByText('提交转换 · 权限不足', { exact: true }).waitFor();
  await calls.getByText(/6 ms · 任务已完成/).waitFor();
  await page.route('**/api/conversions?job=*', route => {
    assert.equal(new URL(route.request().url()).searchParams.get('job'), agentTask);
    return route.fulfill({ json: { available: true, jobs: [{
      id: agentTask, status: 'completed', sourceTitle: 'Agent 转换样本', sourceFormat: 'TXT', format: 'EPUB',
    }] } });
  });
  await calls.getByRole('button', { name: '定位任务' }).click();
  const agentRow = page.locator(`[data-conversion-job="${agentTask}"]`);
  await agentRow.waitFor();
  await page.waitForFunction(id => document.activeElement.dataset.conversionJob === id, agentTask);
  await page.locator('.nav[data-view="ai"]').click();
  await page.unroute('**/api/conversions?job=*');
  await page.locator('#mcp-permissions input[name="conversionWrite"]').check();
  assert.match(await toolCount.textContent(), /10\s*\/\s*21/);
  await page.locator('#mcp-save-permissions').click();
  await page.locator('#mcp-status').filter({ hasText: '已保存 Agent 权限' }).waitFor();
  assert.equal(mcpSnapshot.permissions.conversionWrite, true);
  assert.equal(mcpSnapshot.permissions.previewText, undefined);
  await toolCount.filter({ hasText: /14\s*\/\s*21/ }).waitFor();
  await toolRow('submit_conversion').getByText('已授权', { exact: true }).waitFor();
  await sampleType.selectOption('workflow');
  assert.match(await sample.inputValue(), /确认版本后转为 EPUB/);
  for (const permission of ['sourceSearch', 'downloadWrite', 'handoffWrite']) {
    await page.locator(`#mcp-permissions input[name="${permission}"]`).check();
  }
  await page.locator('#mcp-save-permissions').click();
  await page.waitForFunction(() => !document.querySelector('#mcp-sample-type [value="delivery-workflow"]').disabled);
  await toolCount.filter({ hasText: /18\s*\/\s*21/ }).waitFor();
  await sampleType.selectOption('delivery-workflow');
  assert.match(await sample.inputValue(), /等我选定后再下载并发送到 CalibreNo/);

  const activityButton = page.locator('#mcp-activity-button');
  const activityPopover = page.locator('#mcp-activity-popover:popover-open');
  const mcpSettingsActivity = page.locator('#mcp-show-activity');
  const popoverAgents = activityPopover.locator('#mcp-popover-agents');
  const popoverCalls = activityPopover.locator('#mcp-popover-calls');
  const mcpPopoverClear = activityPopover.locator('#mcp-popover-clear');
  await mcpSettingsActivity.click();
  await activityPopover.waitFor();
  assert.equal(await mcpSettingsActivity.getAttribute('aria-expanded'), 'true');
  await popoverCalls.getByText('提交转换 · 权限不足', { exact: true }).waitFor();
  await page.keyboard.press('Escape');
  await activityPopover.waitFor({ state: 'hidden' });
  assert.equal(await mcpSettingsActivity.getAttribute('aria-expanded'), 'false');

  await page.locator('.nav[data-view="search"]').click();
  await activityButton.click();
  await activityPopover.waitFor();
  await activityPopover.locator('#mcp-popover-settings').click();
  await activityPopover.waitFor({ state: 'hidden' });
  await mcpSettingsActivity.waitFor();
  assert.equal(await page.locator('[data-ai-settings="mcp"]').getAttribute('aria-pressed'), 'true');

  await page.locator('.nav[data-view="search"]').click();
  const activeAt = '2026-11-26T00:02:00.000Z';
  mcpActivitySnapshot.activeCalls = [
    { id: 4, tool: 'search_library', clientName: 'Codex', at: activeAt },
    { id: 5, tool: 'get_conversion_job', clientName: 'Qoder', at: activeAt },
  ];
  mcpActivitySnapshot.agents = mcpActivitySnapshot.activeCalls.map(({ clientName }) => ({
    clientName, active: 1, total: 1, succeeded: 0, failed: 0, denied: 0, lastAt: activeAt,
  }));
  await dispatchMcpActivity();
  await page.getByRole('button', { name: '2 个 Agent 正在操作', exact: true }).waitFor();
  assert.equal(await activityButton.getAttribute('data-active'), 'true');
  await activityButton.click();
  await activityPopover.waitFor();
  for (const name of ['Codex', 'Qoder']) await popoverAgents.locator('li[data-active="true"]').getByText(name, { exact: true }).waitFor();
  await popoverCalls.getByText('查询转换任务 · 调用成功', { exact: true }).waitFor();

  const activityReadGate = Promise.withResolvers();
  blockedActivityRead = activityReadGate.promise;
  try {
    await Promise.all([page.waitForRequest('**/api/mcp/activity'), dispatchMcpActivity()]);
    await page.evaluate(() => {
      for (let index = 0; index < 5; index++) window.dispatchEvent(new Event('mcp:activity'));
    });
    await setTimeout(300);
    assert.equal(activityReadsDuringBurst, 1);
  } finally {
    blockedActivityRead = undefined;
    activityReadGate.resolve();
  }
  await Promise.all([page.waitForResponse('**/api/mcp/activity/clear'), mcpPopoverClear.click()]);
  await activityPopover.locator('#mcp-popover-empty').waitFor();
  assert.equal(activityClears, 1);
  assert.equal(await popoverCalls.locator('li').count(), 0);
  assert.equal(await popoverAgents.locator('li[data-active="true"]').count(), 2);
  assert.equal(await mcpPopoverClear.isDisabled(), true);

  mcpActivitySnapshot.activeCalls.pop();
  mcpActivitySnapshot.agents[1].active = 0;
  await dispatchMcpActivity();
  await page.getByRole('button', { name: 'Codex 正在操作', exact: true }).waitFor();
  assert.equal(await popoverAgents.locator('li[data-active="true"]').count(), 1);
  await page.keyboard.press('Escape');
  await activityPopover.waitFor({ state: 'hidden' });
  await page.unroute('**/api/mcp');
  await page.unroute('**/api/mcp/settings');
  await page.unroute('**/api/mcp/test');
  await page.unroute('**/api/mcp/activity');
  await page.unroute('**/api/mcp/activity/clear');
  await dispatchMcpActivity();
  const preferences = await application.evaluate(({ BrowserWindow }) => {
    const { contextIsolation, nodeIntegration, sandbox } = BrowserWindow.getAllWindows()[0].webContents.getLastWebPreferences();
    return { contextIsolation, nodeIntegration, sandbox };
  });
  assert.deepEqual(preferences, { contextIsolation: true, nodeIntegration: false, sandbox: true });
  assert.equal(await page.evaluate(() => typeof window.require), 'undefined');
  assert.equal(await page.locator('.topbar').count(), 0);
  if (process.platform === 'win32') {
    assert.equal(await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].isMenuBarVisible()), false);
    await page.locator('html[data-window-controls]').waitFor({ state: 'attached' });
    const windowBounds = await application.evaluate(({ BrowserWindow }) => {
      const window = BrowserWindow.getAllWindows()[0];
      const bounds = window.getBounds();
      window.setSize(720, 600);
      return bounds;
    });
    await page.waitForFunction(() => innerWidth < 750);
    await page.locator('.nav[data-view="library"]').click();
    const chrome = await page.evaluate(() => {
      const overlay = navigator.windowControlsOverlay.getTitlebarAreaRect();
      const actions = document.querySelector('.library-toolbar-actions');
      return {
        buttonStart: overlay.right, height: overlay.height, viewport: innerWidth,
        actionsEnd: actions.getBoundingClientRect().right,
        headingRegion: getComputedStyle(actions.closest('.workspace-toolbar')).getPropertyValue('app-region'),
        buttonRegion: getComputedStyle(actions.querySelector('button')).getPropertyValue('app-region'),
      };
    });
    assert.ok(chrome.height > 0 && chrome.height < 48 && chrome.buttonStart < chrome.viewport);
    assert.ok(chrome.actionsEnd <= chrome.buttonStart, 'Library actions must clear the native window buttons');
    assert.equal(chrome.headingRegion, 'drag');
    assert.equal(chrome.buttonRegion, 'no-drag');
    await page.locator('#open-conversions').click();
    await page.locator('.nav[data-view="library"]').click();
    await application.evaluate(({ BrowserWindow }, bounds) => {
      BrowserWindow.getAllWindows()[0].setBounds(bounds);
    }, windowBounds);
    const appMenu = page.locator('#app-menu');
    await appMenu.click();
    const menu = page.getByRole('menu', { name: '应用菜单' });
    await menu.getByRole('menuitem', { name: '打开下载文件夹' }).waitFor();
    assert.ok(await menu.getByRole('menuitem', { name: '转换本地电子书…' }).isDisabled());
    await page.keyboard.press('End');
    await page.keyboard.press('Escape');
    assert.ok(await appMenu.evaluate(element => element === document.activeElement));
    await appMenu.click();
    await menu.getByRole('menuitem', { name: '设置…' }).click();
    await page.locator('#view-settings').waitFor();
  }
  const testList = path.join(dataRoot, 'sample.csv');
  await writeFile(testList, '书名,作者\n测试书,作者');
  await application.evaluate(({ Menu, dialog, BrowserWindow }, file) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [file] });
    Menu.getApplicationMenu().items.find(item => item.label === '文件').submenu.items[0].click(undefined, BrowserWindow.getAllWindows()[0]);
  }, testList);
  await page.waitForFunction(() => document.querySelector('#booklist-text').value.includes('测试书'));
  assert.ok(await page.locator('#text-import').isVisible());
  await page.locator('.nav[data-view="search"]').click();
  const nativeMenus = await application.evaluate(({ Menu }) => {
    const labels = menu => menu.items.flatMap(item => item.type === 'separator' ? []
      : [item.label, ...(item.submenu ? labels(item.submenu) : [])]);
    return Menu.getApplicationMenu().items.filter(item => ['editmenu', 'windowmenu'].includes(item.role))
      .map(item => ({ title: item.label, entries: labels(item.submenu) }));
  });
  assert.deepEqual(nativeMenus.map(item => item.title), ['编辑', '窗口']);
  assert.ok(nativeMenus.every(item => item.entries.length && item.entries.every(label => /\p{Script=Han}/u.test(label))));
  assert.ok(nativeMenus[0].entries.includes('复制'));
  assert.ok(nativeMenus[1].entries.includes('最小化'));
  await application.evaluate(({ dialog }) => {
    dialog.showOpenDialog = async (_window, options) => ({ canceled: false, filePaths: [options.defaultPath] });
  });
  assert.equal(await page.evaluate(() => window.desktopLibrary.chooseDownloadDirectory()), path.join(dataRoot, 'demo', 'books'));
  assert.equal(await page.evaluate(() => window.desktopLibrary.revealDownloadedFile('nonexistent')), false);

  const executablePath = await application.evaluate(() => process.execPath);
  const second = spawn(executablePath, args, { stdio: 'ignore', windowsHide: true });
  const [code] = await once(second, 'exit', { signal: AbortSignal.timeout(15000) });
  assert.equal(code, 0);
  assert.equal(application.windows().length, 1);

  await page.locator('#query').fill('Pride');
  await page.locator('#search-submit').click();
  await page.locator('.book-card').first().waitFor();
  if (packagedExecutable) {
    await mkdir(path.join(projectRoot, 'test-results'), { recursive: true });
    await page.screenshot({ path: path.join(projectRoot, 'test-results', 'desktop-navigation-preview.png') });
  }
  const searchLayoutSaved = page.waitForResponse(response => new URL(response.url()).pathname === '/api/search/layout'
    && response.request().method() === 'POST' && response.ok());
  await page.locator('[data-layout="cover"]').click();
  await searchLayoutSaved;
  await page.locator('.book-card').first().getByRole('button', { name: '下载', exact: true }).click();
  await page.locator('#search-ready-text').filter({ hasText: /^已加入下载队列 · 1 本(?: · 总队列已暂停)?$/ }).waitFor();
  await page.locator('.nav[data-view="queue"]').click();
  await page.locator('#queue-list .status-completed').waitFor();

  const state = await (await page.request.get(new URL('/api/state', initialUrl).href)).json();
  const completed = state.queue.jobs.find(job => job.status === 'completed');
  assert.equal(path.resolve(state.directory), path.resolve(dataRoot, 'demo', 'books'));
  assert.match(completed.filename, /\.demo\.txt$/);
  assert.ok((await readFile(path.join(state.directory, completed.filename), 'utf8')).length);
  await application.evaluate(({ shell }) => { shell.showItemInFolder = () => {}; });
  assert.equal(await page.evaluate(jobId => window.desktopLibrary.revealDownloadedFile(jobId), completed.id), true);

  await page.locator('.nav[data-view="library"]').click();
  await page.locator('[data-library-layout="list"]').click();
  const libraryRow = page.locator('#local-library-results .library-row').first();
  await libraryRow.getByRole('heading', { name: completed.book.title, exact: true }).waitFor();
  const libraryId = await libraryRow.getAttribute('data-library-id');
  await application.evaluate(({ shell }) => { shell.openPath = async () => ''; });
  assert.equal(await page.evaluate(id => window.desktopLibrary.openLibraryFile(id), libraryId), true);
  assert.equal(await page.evaluate(id => window.desktopLibrary.revealLibraryFile(id), libraryId), true);
  const moved = path.join(state.directory, 'renamed.demo.txt');
  await rename(path.join(state.directory, completed.filename), moved);
  await page.locator('#local-library-refresh').click();
  const relink = libraryRow.getByRole('button', { name: '重新关联' });
  await relink.waitFor();
  await application.evaluate(({ dialog }, file) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [file] });
  }, moved);
  await relink.click();
  await libraryRow.getByRole('button', { name: '打开文件' }).waitFor();

  const post = async (route, data) => {
    const response = await page.request.post(new URL('/api/' + route, initialUrl).href, { data, headers: { 'x-local-client': '1' } });
    assert.equal(response.status(), 200);
    return response.json();
  };
  const imported = await post('booklist/import', { url: state.settings.site + '/booklist/1/demo/桌面演示书单.html' });
  let websiteBooklist;
  for (let attempt = 0; attempt < 100; attempt++) {
    ({ websiteBooklist } = await (await page.request.get(new URL('/api/state', initialUrl).href)).json());
    if (websiteBooklist?.id === imported.id && !websiteBooklist.running) break;
    await setTimeout(30);
  }
  assert.equal(websiteBooklist?.id, imported.id);
  assert.equal(websiteBooklist.running, false);
  const originalBook = websiteBooklist.books.find(book => book.url === completed.book.url);
  const { reused } = await post('booklist/download', { booklistId: imported.id, ids: [originalBook.id] });
  assert.equal(reused, 1);
  await page.locator('#completion-notices-button').click();
  await page.locator('#completion-notice-list').getByText('桌面演示书单', { exact: true }).waitFor();
  assert.equal(await page.locator('#completion-notice-list [data-summary-count="existing"] dd').first().textContent(), '1');

  await page.locator('.nav[data-view="settings"]').click();
  const settingsRequest = new URL('/api/transfers', initialUrl).href;
  const demoTransfers = await (await page.request.get(settingsRequest)).json();
  await page.route(settingsRequest, route => route.fulfill({ json: { ...demoTransfers, demo: false, credentials: 'system' } }));
  await page.locator('.nav[data-view="search"]').click();
  await page.locator('.nav[data-view="settings"]').click();
  await page.locator('[data-settings="transfer-settings-title"]').click();
  const kindle = page.locator('#kindle-transfer-settings');
  await page.getByText('Kindle · 邮件传书', { exact: true }).click();
  await kindle.locator('[name="sender"]').fill('reader@gmail.com');
  assert.equal(await kindle.locator('[name="host"]').inputValue(), 'smtp.gmail.com');
  assert.equal(await kindle.locator('[name="port"]').inputValue(), '465');
  assert.equal(await kindle.locator('[name="host"]').isVisible(), false);
  await page.locator('#kindle-advanced summary').click();
  await kindle.locator('[name="host"]').fill('smtp.example.test');
  await kindle.locator('[name="sender"]').fill('reader@example.test');
  assert.equal(await kindle.locator('[name="host"]').inputValue(), 'smtp.example.test');
  await page.unroute(settingsRequest);
  const transferHistory = page.locator('#transfer-history');
  await page.locator('[data-settings="transfer-settings-title"]').click();
  await page.getByText('最近传书记录', { exact: true }).click();
  await transferHistory.getByRole('button', { name: /确认.*已导入微信读书/ }).click();
  await transferHistory.getByText(/Pride and Prejudice.epub · 已导入 · 手动确认/).waitFor();
  assert.equal(await page.locator('html').getAttribute('data-theme'), 'light');
  const nativeThemeSource = () => application.evaluate(({ nativeTheme }) => nativeTheme.themeSource);
  assert.equal(await nativeThemeSource(), 'light');
  await page.locator('[data-settings="appearance-title"]').click();
  for (const [theme, label] of [['dark', '暗色主题'], ['system', '跟随系统'], ['light', '明亮主题'], ['dark', '暗色主题']]) {
    const appearanceSaved = page.waitForResponse(response => new URL(response.url()).pathname === '/api/appearance'
      && response.request().method() === 'POST' && response.ok());
    await page.getByRole('radio', { name: label }).check();
    await appearanceSaved;
    assert.equal(await page.locator('html').getAttribute('data-theme'), theme);
    assert.equal(await nativeThemeSource(), theme);
    if (theme === 'system') {
      const dark = await application.evaluate(({ nativeTheme }) => nativeTheme.shouldUseDarkColors);
      await page.waitForFunction(expected => getComputedStyle(document.documentElement).colorScheme === expected,
        dark ? 'dark' : 'light');
    }
  }

  if (process.platform === 'win32') {
    const appMenu = page.locator('#app-menu');
    await appMenu.click();
    const menu = page.getByRole('menu', { name: '应用菜单' });
    await menu.waitFor();
    if (packagedExecutable) await page.screenshot({ path: path.join(projectRoot, 'test-results', 'desktop-settings-menu-dark.png') });
    await page.keyboard.press('Escape');
    await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.setZoomFactor(1.25));
    await appMenu.click();
    const bounds = await menu.boundingBox();
    const viewport = await page.evaluate(() => ({ width: innerWidth, height: innerHeight,
      fits: document.documentElement.scrollWidth <= innerWidth }));
    assert.ok(viewport.fits && bounds.x >= 0 && bounds.y >= 0 &&
      bounds.x + bounds.width <= viewport.width && bounds.y + bounds.height <= viewport.height);
    await page.keyboard.press('Escape');
    await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.setZoomFactor(1));
  }

  const stopped = application.waitForEvent('close', { timeout: 15000 });
  await application.evaluate(({ BrowserWindow }) => {
    setTimeout(() => BrowserWindow.getAllWindows()[0].close(), 50);
  });
  await stopped;
  application = undefined;

  const reopened = await openDemo();
  assert.equal(await reopened.locator('html').getAttribute('data-theme'), 'dark');
  assert.equal(await nativeThemeSource(), 'dark');
  await reopened.waitForFunction(() => document.querySelector('[data-layout="cover"]')?.getAttribute('aria-pressed') === 'true');
  await reopened.locator('.nav[data-view="library"]').click();
  await reopened.waitForFunction(() => document.querySelector('[data-library-layout="list"]')?.getAttribute('aria-pressed') === 'true');
  await reopened.locator('.nav[data-view="settings"]').click();
  await reopened.locator('[data-settings="transfer-settings-title"]').click();
  await reopened.getByText('最近传书记录', { exact: true }).click();
  await reopened.locator('#transfer-history').getByText(/Pride and Prejudice.epub · 已导入 · 手动确认/).waitFor();
  await reopened.locator('.nav[data-view="queue"]').click();
  await reopened.locator('#queue-list .status-completed').waitFor();
  for (const target of ['/guard-test', 'about:blank']) {
    const result = await application.evaluate(async ({ BrowserWindow }, url) => {
      const { webContents } = BrowserWindow.getAllWindows()[0];
      const initial = webContents.getURL();
      await webContents.executeJavaScript(`location.assign(${JSON.stringify(url)}); void 0`);
      await new Promise(resolve => setTimeout(resolve, 400));
      return { initial, final: webContents.getURL() };
    }, target);
    assert.equal(result.final, result.initial, `Blocked navigation to ${target}`);
  }
  const healthUrl = new URL('/api/health', reopened.url());
  const beforeCrash = await fetch(healthUrl).then(response => response.json());
  await Promise.race([
    application.evaluate(async ({ BrowserWindow }) => {
      const { webContents } = BrowserWindow.getAllWindows()[0];
      const recovered = new Promise(resolve => webContents.once('did-finish-load', resolve));
      webContents.forcefullyCrashRenderer();
      await recovered;
      if (webContents.isCrashed()) throw new Error('The renderer did not recover.');
    }),
    setTimeout(15_000, null, { ref: false }).then(() => { throw new Error('Timed out recovering the renderer.'); }),
  ]);
  assert.deepEqual(await fetch(healthUrl).then(response => response.json()), beforeCrash);
  const recovered = await application.evaluate(async ({ BrowserWindow }) => {
    // Playwright's original page stays marked as crashed. Inspect the new renderer through Electron.
    const { webContents } = BrowserWindow.getAllWindows()[0];
    const deadline = performance.now() + 10_000;
    await webContents.executeJavaScript('document.querySelector(\'.nav[data-view="queue"]\').click()');
    while (performance.now() < deadline) {
      const state = await webContents.executeJavaScript(`({ theme: document.documentElement.dataset.theme,
        demo: !document.querySelector('#demo-banner').hidden,
        queueVisible: Boolean(document.querySelector('#queue-list .status-completed')?.getClientRects().length) })`);
      if (state.demo && state.queueVisible) return state;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    throw new Error('The recovered renderer did not restore the download queue.');
  });
  assert.deepEqual(recovered, { theme: 'dark', demo: true, queueVisible: true });
  await application.close();
  application = undefined;
  console.log('PASS: desktop menus, MCP settings and activity, persistent theme and search/library views, single instance, navigation guard, demo download, library relink, manual WeRead confirmation, completion notices, safe exit, queue persistence and renderer crash recovery.');
} finally {
  await application?.close();
  assert.equal(path.dirname(await realpath(dataRoot)), temp);
  await rm(dataRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
