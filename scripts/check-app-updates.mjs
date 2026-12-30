import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { _electron as electron } from 'playwright-core';
import { readFeed, selectUpdate } from '../src/update-feed.js';

const root = await mkdtemp(path.join(tmpdir(), 'zlib-update-'));
const executablePath = process.argv[2] && path.resolve(process.argv[2]);
const args = ['--user-data-dir=' + root, '--disable-background-networking'];
if (process.platform === 'darwin') args.push('--use-mock-keychain');
if (!executablePath) args.unshift(process.cwd());
let app;
try {
  const directory = path.join(root, 'app-updates');
  await mkdir(directory);
  const signed = await readFile(new URL('../updates.json', import.meta.url), 'utf8');
  await writeFile(path.join(directory, 'state.json'), JSON.stringify({ auto: false, signed, last: Date.now() }));
  app = await electron.launch({ executablePath, args });
  const page = await app.firstWindow();
  page.setDefaultTimeout(16000);
  await page.click('.nav[data-view="settings"]');
  await page.click('[data-settings="diagnostics-title"]');
  await page.waitForSelector('#update-check');
  assert.equal(await page.isChecked('#update-auto'), false);
  await page.click('#update-auto');
  await page.waitForSelector('#update-auto:enabled:checked');
  await page.click('#update-auto');
  await page.waitForSelector('#update-auto:enabled:not(:checked)');
  assert.ok((await page.innerText('#app-version')).includes('当前版本'));
  assert.ok((await page.innerText('#update-last')).includes('上次检查'));
  await app.evaluate(({session}) => session.defaultSession.webRequest.onBeforeRequest(
    {urls:['https://raw.githubusercontent.com/*']}, (_details, reply) => reply({ cancel:true })));
  await page.click('#update-check');
  await page.getByText('未能获取或验证更新', { exact:false }).waitFor();
  assert.equal(await page.isDisabled('#update-check'), false);
  assert.equal(JSON.parse(await readFile(path.join(directory, 'state.json'), 'utf8')).auto, false);
  console.log('PASS: version entry, signed cache, preferences and offline recovery');

  // Drive the renderer with signed offer metadata. No installer is downloaded or launched.
  const feed = readFeed(signed);
  const win = await app.browserWindow(page);
  const offer = async (platform, ready) => {
    const item = selectUpdate(feed, platform, '0.0.0');
    const state = { item, dot: true, ready, bytes: ready ? item.size : 0 };
    await app.evaluate(({ ipcMain }, state) => {
      ipcMain.removeHandler('desktop-library:update');
      ipcMain.handle('desktop-library:update', (_event, action) => {
        if (action === 'download') state.ready = true;
        if (action === 'ignore') state.dot = false;
        if (action === 'install') state.task = 'install';
        return state;
      });
    }, state);
    await win.evaluate((window, state) => window.webContents.send('desktop-library:update-state', state), state);
  };
  const button = name => page.locator('#update-details').getByRole('button', { name, exact: true });
  await offer('darwin-arm64', false);
  await button('跳过此版本').waitFor();
  await button('下载更新').click();
  await button('重启并更新').waitFor();
  assert.match(await page.innerText('#update-info'), /自动安装新版并重新打开/);
  await button('稍后更新').click();
  await page.waitForSelector('#update-ignore', { state: 'hidden' });
  assert.equal(await page.locator('[data-settings="diagnostics-title"].has-app-update').count(), 0);
  await button('重启并更新').click();
  await page.waitForSelector('#update-action:disabled');
  assert.match(await page.innerText('#update-info'), /准备重启应用/);
  await offer('win32-x64', true);
  await button('安装更新').waitFor();
  assert.equal(await page.isHidden('#update-ignore'), true);
  await button('安装更新').click();
  await page.getByText('正在核对安装包…', { exact: true }).waitFor();
  await page.evaluate(async () => (await import('/i18n.js')).setLanguage('en'));
  await offer('darwin-arm64', true);
  await button('Restart and update').waitFor();
  await button('Update later').waitFor();
  assert.match(await page.innerText('#update-info'), /reopen the app/);
  console.log('PASS: macOS restart and defer in both languages, Windows installer and busy state');
} finally {
  await app?.close();
  await rm(root,{recursive:true,force:true,maxRetries:4});
}
