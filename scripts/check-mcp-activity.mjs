import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { _electron as electron } from 'playwright-core';
import { closeTestApp } from './close-test-app.mjs';

const root = path.resolve(fileURLToPath(new URL('../', import.meta.url)));
const parent = await realpath(tmpdir());
const profile = await mkdtemp(path.join(parent, 'zlib-mcp-ui-'));
const appData = path.join(profile, 'live');
const output = path.join(profile, 'history.jsonl');
const shots = process.env.ZLIB_MCP_SCREENSHOTS;
const agents = [];
const errors = [];
let app, page;

async function launch() {
  app = await electron.launch({
    args: [root, '--user-data-dir=' + profile, '--disable-background-networking', '--proxy-server=http://127.0.0.1:1'],
  });
  page = await app.firstWindow();
  page.setDefaultTimeout(8000);
  page.on('pageerror', error => errors.push(error.message));
  await app.evaluate(({ dialog, BrowserWindow }, file) => {
    dialog.showSaveDialog = async () => ({ canceled: false, filePath: file });
    BrowserWindow.getAllWindows()[0].setSize(1120, 740);
  }, output);
  await page.locator('#mcp-activity-button').waitFor();
}

async function closeFixture() {
  await closeTestApp(app, profile);
  app = undefined;
}

async function screenshot(name) {
  if (shots) await page.screenshot({ path: path.join(shots, name + '.png'), scale: 'css' });
}

async function checkToolbar(size) {
  const views = ['search', 'booklist', 'queue', 'library', 'conversion', 'ai', 'settings'];
  const nav = page.locator('.sidebar .nav');
  assert.deepEqual(await nav.evaluateAll(items => items.map(item => item.dataset.view)), views);
  assert.equal(await page.locator('.sidebar #mcp-activity-button, main .view h1').count(), 0);
  for (const view of views) {
    await page.locator('.nav[data-view="' + view + '"]').click();
    await page.locator('#view-' + view + ':visible').waitFor();
    if (view === 'library') await page.locator('#local-library-count').waitFor();
    const metrics = await page.evaluate(() => {
      const rect = el => el.getBoundingClientRect();
      const bar = document.querySelector('.workspace-toolbar');
      const button = bar.querySelector('#mcp-activity-button');
      const current = document.querySelector('main > .view:not([hidden])');
      const frame = rect(current.querySelector('.settings-shell') || current);
      const overlay = navigator.windowControlsOverlay?.getTitlebarAreaRect();
      return {
        nav: [...document.querySelectorAll('.sidebar .nav')].map(item => [
          rect(item).height, rect(item.querySelector('svg')).width, getComputedStyle(item).paddingLeft,
          getComputedStyle(item).fontSize, getComputedStyle(item).gap,
        ]),
        layout: [rect(bar).top, rect(bar).height, frame.top, frame.left - rect(bar).left, frame.right - rect(bar).right],
        page: current.getAttribute('aria-label'),
        groups: [...bar.querySelectorAll('[data-page-tools]:not([hidden])')].map(el => el.dataset.pageTools),
        fits: rect(button).right <= (overlay?.right || innerWidth) && bar.scrollWidth <= bar.clientWidth + 1,
        overflow: [...bar.querySelectorAll('.library-toolbar-actions, .section-switch')].some(el => el.scrollWidth > el.clientWidth + 1),
      };
    });
    const message = size + ' ' + view + ' ' + JSON.stringify(metrics);
    assert.deepEqual(metrics.nav, views.map(() => [32, 16, '10px', '13px', '9px']), message);
    assert.deepEqual(metrics.layout, [0, 44, 56, 0, 0], message);
    assert.ok(metrics.page, message);
    assert.deepEqual(metrics.groups, Array({ search: 2, booklist: 1, queue: 1, library: 1 }[view] ?? 0).fill(view), message);
    assert.ok(metrics.fits && !metrics.overflow, message);
    if (['library', 'conversion', 'settings'].includes(view)) await screenshot(size + '-' + view);
  }
  await page.locator('.nav[data-view="search"]').click();
}

async function checkPopover() {
  const button = await page.locator('#mcp-activity-button').boundingBox();
  const panel = await page.locator('#mcp-activity-popover').boundingBox();
  assert.ok(Math.abs(button.x + button.width - panel.x - panel.width) < 1);
  assert.ok(Math.abs(panel.y - button.y - button.height - 6) < 1);
}

async function client(name) {
  const snapshot = await (await page.request.get(new URL('/api/mcp', page.url()).href)).json();
  const { command, args, env } = snapshot.configuration.mcpServers.zlibrary;
  const child = spawn(command, args, { env: { ...process.env, ...env }, windowsHide: true });
  agents.push(child);
  const replies = createInterface({ input: child.stdout });
  let id = 0;
  async function send(method, params) {
    const reply = once(replies, 'line', { signal: AbortSignal.timeout(5000) });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params, id: ++id }) + '\n');
    const response = JSON.parse((await reply)[0]);
    assert.equal(response.id, id);
    return response.result;
  }
  await send('initialize', { protocolVersion: '2025-11-25', clientInfo: { name, version: '1' } });
  return {
    call: (name, args = {}) => send('tools/call', { name, arguments: args }),
    close: () => child.stdin.end(),
  };
}

try {
  await mkdir(appData);
  await writeFile(path.join(appData, 'settings.json'), JSON.stringify({
    site: 'https://example.org', downloadDirectory: path.join(profile, 'books'), restoreSessionOnStart: false, autoUpdateSites: false,
  }));
  await launch();
  const status = text => page.getByRole('button', { name: text, exact: true }).waitFor();
  await status('MCP 已关闭');
  await checkToolbar('wide');
  await page.locator('#mcp-activity-button').click();
  const toggle = page.locator('#mcp-popover-toggle');
  const pending = Promise.withResolvers();
  await page.route('**/api/mcp/settings', async route => {
    await pending.promise;
    await route.fulfill({ status: 503, json: { error: '模拟保存失败' } });
  }, { times: 1 });
  try {
    await toggle.check();
    assert.ok(await toggle.isChecked());
    assert.ok(await toggle.isDisabled());
  } finally {
    pending.resolve();
  }
  await page.locator('#mcp-popover-feedback').filter({ hasText: '模拟保存失败' }).waitFor();
  assert.equal(await toggle.isChecked(), false);
  await status('MCP 已关闭');
  await toggle.check();
  await status('MCP 等待连接');
  const codex = await client('codex-mcp-client');
  await status('Codex 已连接');
  if (shots && process.platform === 'win32') {
    await page.keyboard.press('Escape');
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].maximize());
    await page.waitForFunction(() => navigator.windowControlsOverlay.getTitlebarAreaRect().height > 0 && innerWidth === screen.availWidth);
    await checkToolbar('maximized');
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].unmaximize());
    await page.waitForFunction(() => Math.abs(innerWidth - 1120) <= 1);
    await page.locator('#mcp-activity-button').click();
  }
  assert.ok(!(await codex.call('search_library', { query: '私密搜索词' })).isError);
  const qoder = await client('Qoder');
  await status('2 个 Agent 已连接');
  assert.equal((await qoder.call('search_source_books', { query: '未授权示例' })).isError, true);
  await page.locator('#mcp-popover-agents').filter({ hasText: 'Qoder' }).waitFor();
  await page.locator('#mcp-popover-calls').filter({ hasText: '权限不足' }).waitFor();
  await checkPopover();
  await screenshot('popover');
  await page.locator('#mcp-open-log').click();
  const rows = () => page.locator('#mcp-history .mcp-log-action');
  await rows().nth(3).waitFor();
  await rows().filter({ hasText: '联网找书' }).click();
  await page.locator('.mcp-log-detail:visible').filter({ hasText: '需要授权' }).waitFor();
  assert.ok(!(await page.locator('#mcp-history').textContent()).includes('私密搜索词'));
  await screenshot('log');
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(760, 610));
  await page.waitForFunction(() => innerWidth < 800);
  await page.evaluate(() => { document.documentElement.dataset.theme = 'dark'; });
  assert.ok(await page.locator('#mcp-log').evaluate(panel => panel.scrollWidth <= panel.clientWidth + 1));
  await screenshot('log-compact');
  await page.locator('#mcp-activity-button').click();
  await checkPopover();
  const bounds = await page.locator('#mcp-activity-popover').boundingBox();
  assert.ok(bounds.x >= 0 && bounds.y >= 0 && bounds.x + bounds.width <= 760 && bounds.y + bounds.height <= 610);
  await screenshot('popover-compact');
  await page.keyboard.press('Escape');
  await page.selectOption('#mcp-filter-client', 'Qoder');
  await page.selectOption('#mcp-filter-outcome', 'denied');
  await page.locator('#mcp-log-count').filter({ hasText: '共 1 条' }).waitFor();
  assert.equal(await rows().count(), 1);
  await page.locator('#mcp-export').click();
  await page.locator('#mcp-log-notice').filter({ hasText: '已导出' }).waitFor();
  assert.equal(JSON.parse(await readFile(output, 'utf8')).outcome, 'denied');
  await page.locator('#mcp-log-enabled').uncheck();
  await page.locator('#mcp-log-notice').filter({ hasText: '已暂停' }).waitFor();
  await codex.call('get_app_capabilities');
  qoder.close();
  await status('Codex 已连接');
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(700, 520));
  await page.waitForFunction(() => innerWidth <= 701);
  await checkToolbar('compact');
  codex.close();
  await status('MCP 等待连接');
  await closeFixture();
  await launch();
  await status('MCP 等待连接');
  await page.locator('#mcp-activity-button').click();
  await page.locator('#mcp-open-log').click();
  await rows().nth(3).waitFor();
  assert.equal(await rows().count(), 4);
  assert.equal(await page.locator('#mcp-log-enabled').isChecked(), false);
  page.once('dialog', dialog => dialog.accept());
  await page.locator('#mcp-clear-log').click();
  await page.locator('#mcp-log-count').filter({ hasText: '共 0 条' }).waitFor();
  assert.deepEqual(errors, []);
  console.log('PASS: shared toolbar, page alignment, MCP presence, permissions, log filters, export, pause, restart, clear.');
} finally {
  for (const agent of agents) if (agent.exitCode === null) agent.kill();
  await closeFixture();
  if (path.dirname(await realpath(profile)) === parent) await rm(profile, { recursive: true, force: true, maxRetries: 5 });
}
