import { serviceText, tr, setLanguage } from '../public/i18n.js';
import { app, BrowserWindow, dialog, ipcMain, Menu, nativeImage, nativeTheme, Notification, safeStorage, shell, Tray } from 'electron';
import { registerKOReader } from './koreader.js';
import squirrelStartup from 'electron-squirrel-startup';
import { randomUUID } from 'node:crypto';
import { constants, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { copyFile, open, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startLibrary } from '../src/server.js';
import { epubPdfRenderer } from './epub-pdf.js';
import { createUpdater } from './updates.js';
import { acknowledgeMacUpdate, installMacUpdate, macRestartArgs, macUpdateStart } from './mac-update.js';
import { fetchDesktopModel } from './model-download.js';
import { macDownloadFetch } from './mac-download-fetch.js';
import { jupiterAsset } from '../src/jupiter-model.js';
import { calibreNoHandoffPreferences } from '../src/calibreno-handoff.js';
import { migrateLegacyData, recoverInterruptedLegacyImport } from '../src/desktop-migration.js';
import { downloadDirectoryPath } from '../src/utils.js';
import { windowsMcpRuntime } from './windows-mcp-launcher.js';

const desktopDirectory = path.dirname(fileURLToPath(import.meta.url));
const appIconPath = path.join(desktopDirectory, 'app-icon.png');
const windowIconPath = process.platform === 'win32' ? appIconPath : path.join(desktopDirectory, 'tray.png');
const displayName = 'ZlibraryNo';
const installedWindowsAppId = 'com.squirrel.zlibrary_local_library.Z-Library';
const windows = process.platform === 'win32';
const macUpdate = macUpdateStart();
const demo = process.argv.includes('--demo');
const maxBooklistBytes = 1024 * 1024;
const selectionChannel = 'desktop-library:choose-directory';
const revealChannel = 'desktop-library:reveal-file';
const libraryFormats = new Map([
  ['EPUB', '.epub'], ['PDF', '.pdf'], ['MOBI', '.mobi'], ['AZW3', '.azw3'],
  ['DJVU', '.djvu'], ['FB2', '.fb2'], ['TXT', '.txt'], ['DEMO', '.demo.txt'],
]);
const visibleNotifications = new Set();
let mainWindow;
let tray;
let service;
let startingService;
let quitting = false;
let allowQuit = false;
let updater, pendingReader, preparingUpdate;
let confirmingClose = false;
let importing = false;

function windowsInstallRoot() {
  const executableDirectory = path.dirname(process.execPath);
  const root = path.dirname(executableDirectory);
  if (windows && app.isPackaged && path.basename(executableDirectory) === 'program'
    && existsSync(path.join(root, 'unins000.exe')) && existsSync(path.join(root, 'unins000.dat'))) return root;
  if (windows && app.isPackaged && /^app-\d/.test(path.basename(executableDirectory))
    && existsSync(path.join(root, 'Update.exe'))) return root;
}

function windowsAppId() {
  if (windowsInstallRoot()) return installedWindowsAppId;
  // The Windows taskbar otherwise groups these windows under an existing installation's shortcut.
  return app.isPackaged ? 'com.zlibrarylocallibrary.desktop.portable' : 'com.zlibrarylocallibrary.desktop.development';
}

function desktopMcpLauncher() {
  const root = windowsInstallRoot();
  let command = process.execPath;
  let entry = path.join(app.getAppPath(), 'src', 'mcp-stdio.js');
  if (root) {
    try {
      const runtime = windowsMcpRuntime(app.getPath('userData'), command);
      entry = path.join(runtime, path.relative(path.dirname(command), entry));
      command = path.join(runtime, path.basename(command));
    } catch (error) {
      console.warn('Could not refresh the Windows MCP runtime:', error.code || error.message);
    }
  }
  return { command, args: [entry], env: { ELECTRON_RUN_AS_NODE: '1' } };
}

function syncWindowsInstallIcon() {
  const root = windowsInstallRoot();
  if (!root) return;
  const target = path.join(root, 'app.ico');
  let temporary;
  try {
    // Squirrel keeps an existing app.ico when it upgrades the uninstall entry.
    const brand = readFileSync(path.join(process.resourcesPath, 'app-icon.ico'));
    try { if (readFileSync(target).equals(brand)) return; }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    temporary = path.join(root, `.app-icon-${randomUUID()}.tmp`);
    writeFileSync(temporary, brand, { flag: 'wx' });
    renameSync(temporary, target);
  } catch (error) {
    console.warn('Could not refresh the Windows installation icon:', error.code);
  } finally { if (temporary) try { rmSync(temporary, { force: true }); } catch {} }
}

function desktopDataDirectory() {
  return path.join(app.getPath('userData'), demo ? 'demo' : 'live');
}

function defaultDownloadDirectory() {
  return demo ? path.join(desktopDataDirectory(), 'books') : path.join(app.getPath('downloads'), 'Z-Library');
}

function prepareProfile() {
  try {
    const customData = app.commandLine.getSwitchValue('user-data-dir');
    const userData = customData ? path.resolve(customData) : path.join(app.getPath('appData'), 'Z-Library Local Library');
    mkdirSync(userData, { recursive: true });
    app.setPath('userData', userData);
    app.setPath('sessionData', userData);
    return app.requestSingleInstanceLock();
  } catch (error) {
    dialog.showErrorBox(tr('无法打开应用数据目录'), serviceText(error.message));
    return false;
  }
}

function supportsBundledConversion() {
  return (process.platform === 'win32' && process.arch === 'x64') || (process.platform === 'darwin' && process.arch === 'arm64');
}

function bundledPdfWorker() {
  if (!supportsBundledConversion()) return undefined;
  const resources = app.isPackaged ? process.resourcesPath : path.join(app.getAppPath(), '.local', 'pdf-runtime', 'dist');
  return path.join(resources, 'pdf-ocr', process.platform === 'darwin' ? 'pdf-ocr' : 'pdf-ocr.exe');
}

function bundledKindleWorker() {
  if (!supportsBundledConversion()) return undefined;
  const resources = app.isPackaged ? process.resourcesPath : path.join(app.getAppPath(), '.local', 'kindle-runtime', 'dist');
  return path.join(resources, 'kindle-runtime', process.platform === 'darwin' ? 'mobitool' : 'mobitool.exe');
}

function bundledKindleWriter() {
  if (!supportsBundledConversion()) return undefined;
  const resources = app.isPackaged ? process.resourcesPath : path.join(app.getAppPath(), '.local', 'epub3-kindle-runtime', 'dist');
  return path.join(resources, 'epub3-kindle', process.platform === 'darwin' ? 'epub3-kindle' : 'epub3-kindle.exe');
}

function bundledLocalModelRuntime() {
  if (process.platform !== 'win32' || process.arch !== 'x64') return undefined;
  const resources = app.isPackaged ? process.resourcesPath : path.join(app.getAppPath(), '.local', 'llama-runtime', 'dist');
  return path.join(resources, 'llama-runtime', 'llama-server.exe');
}

function jupiterModelSource() {
  if (!windows || process.arch !== 'x64' || demo) return undefined;
  return process.env.ZLIB_JUPITER_MODEL_URL || (app.isPackaged ? jupiterAsset.downloadUrl : undefined);
}

function windowButtonOverlay() {
  return {
    height: 32,
    ...(nativeTheme.shouldUseDarkColors
      ? { color: '#111110', symbolColor: '#eeeeec' }
      : { color: '#f9f9f8', symbolColor: '#272725' }),
  };
}

const desktopCredentials = {
  async seal(secret) {
    try {
      if (!await safeStorage.isAsyncEncryptionAvailable()) throw new Error();
      return (await safeStorage.encryptStringAsync(secret)).toString('base64');
    } catch {
      throw new Error(tr('系统凭证存储暂不可用，请检查系统密钥服务后重试'));
    }
  },
  async open(secret) {
    try {
      return (await safeStorage.decryptStringAsync(Buffer.from(secret, 'base64'))).result;
    } catch {
      throw new Error(tr('无法读取保存的凭证，请重新配置'));
    }
  },
};

function startService() {
  startingService = (async () => {
    const dataDir = desktopDataDirectory();
    if (!demo) await recoverInterruptedLegacyImport(dataDir);
    service = await startLibrary({
      autoUpdateSitesByDefault: true,
      dataDir,
      version: app.getVersion(),
      defaultDirectory: defaultDownloadDirectory(),
      demo,
      port: 0,
      pdfWorkerPath: bundledPdfWorker(),
      epubPdfRenderer,
      kindleWorkerPath: bundledKindleWorker(),
      kindleWriterPath: bundledKindleWriter(),
      localModelRuntime: bundledLocalModelRuntime(),
      jupiterModelSource: jupiterModelSource(),
      jupiterModelFetch: fetchDesktopModel,
      systemDownloadFetch: process.platform === 'darwin' ? macDownloadFetch : undefined,
      allowExports: true,
      calibreNoHandoffDirectory: demo ? undefined : process.env.ZLIB_CALIBRENO_HANDOFF_DIR,
      calibreNoHandoffPreferencesPath: demo ? undefined : calibreNoHandoffPreferences(app.getPath('appData')),
      calibreNoHandoffLegacyDirectory: path.join(app.getPath('appData'), 'ZlibraryNo-CalibreNo', 'inbox'),
      transferCredentials: desktopCredentials,
      webdavCredentials: desktopCredentials,
      opdsCredentials: desktopCredentials,
      aiCredentials: desktopCredentials,
      mcpLauncher: desktopMcpLauncher(),
      onBooklistCompletion: showCompletionNotification,
      onLanguageChange(language) {
        setLanguage(language);
        installMenu();
      },
      onThemeChange(theme) {
        nativeTheme.themeSource = theme;
      },
      onShutdown(error) {
        if (error) dialog.showErrorBox(tr('停止服务时遇到问题'), serviceText(error.message));
        void quit('desktop-api-shutdown', true);
      },
    });
  })();
  return startingService;
}

async function quit(reason, serviceAlreadyClosed = false) {
  if (quitting || importing) return;
  if (preparingUpdate) {
    await preparingUpdate.catch(() => {});
    if (quitting || importing) return;
  }
  quitting = true;
  try {
    await startingService?.catch(() => {});
    updater?.close();
    if (!serviceAlreadyClosed) await service?.close(reason);
  } catch (error) {
    dialog.showErrorBox(tr('停止服务时遇到问题'), serviceText(error.message));
  } finally {
    await pendingReader?.();
    tray?.destroy();
    allowQuit = true;
    app.quit();
  }
}

function restoreWindow() {
  if (quitting || !mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
  tray?.destroy();
  tray = undefined;
}

function showCompletionNotification(record) {
  if (!Notification.isSupported() || !mainWindow || quitting || importing) return;
  const notification = new Notification({
    title: tr('书单已处理完毕'),
    body: tr`${record.title.slice(0, 100)} · 完成 ${record.completed} 本 · 失败 ${record.failed} 本 · 已存在 ${record.existing} 本${record.cancelled ? tr` · 已取消 ${record.cancelled} 本` : ''}`,
  });
  visibleNotifications.add(notification);
  notification.once('close', () => visibleNotifications.delete(notification));
  notification.once('failed', () => visibleNotifications.delete(notification));
  notification.once('click', () => {
    visibleNotifications.delete(notification);
    if (!mainWindow || mainWindow.isDestroyed() || quitting || importing) return;
    restoreWindow();
    if (!mainWindow.webContents.isCrashed()) mainWindow.webContents.send('desktop-library:show-completion', record.id);
  });
  notification.show();
}

function hideForBackground() {
  if (!tray) {
    const icon = nativeImage.createFromPath(windowIconPath).resize({ width: 18, height: 18 });
    tray = new Tray(icon);
    tray.setToolTip(displayName);
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: tr('显示主窗口'), click: restoreWindow },
      { label: tr('暂停并退出'), click: () => void requestWindowClose('desktop-tray-quit') },
    ]));
    tray.on('double-click', restoreWindow);
  }
  mainWindow.hide();
}

async function requestWindowClose(reason = 'desktop-window-close') {
  if (importing || quitting || confirmingClose || preparingUpdate) return;
  if (!mainWindow || mainWindow.isDestroyed() ||
      (!pendingReader?.() && !service?.isWorking() && updater?.state().task !== 'download')) {
    await quit(reason);
    return;
  }
  confirmingClose = true;
  try {
    const { response } = await dialog.showMessageBox(...(mainWindow.isVisible() ? [mainWindow] : []), {
      type: 'question',
      message: service?.opds?.isRunning() ? tr('OPDS 书库仍在共享') : tr('任务仍在运行'),
      detail: service?.opds?.isRunning() ? tr('后台运行将继续共享书库。暂停并退出会停止共享并中断取书。')
        : tr('可关闭窗口并继续处理任务，或保存任务状态后退出。'),
      buttons: [tr('继续后台运行'), tr('暂停并退出'), tr('取消')],
      defaultId: 0,
      cancelId: 2,
    });
    if (response === 0) hideForBackground();
    if (response === 1) await quit(reason);
  } catch (error) {
    dialog.showErrorBox(tr('关闭窗口时遇到问题'), serviceText(error.message));
  } finally {
    confirmingClose = false;
  }
}

function parseUrl(value) {
  try { return new URL(value); } catch { return null; }
}

function isAppPage(url) {
  return Boolean(service && url?.origin === service.origin && url.pathname === '/');
}

function setupWindowAccess(window) {
  const contents = window.webContents;
  const allowedNavigation = value => {
    const target = parseUrl(value);
    return isAppPage(target) || Boolean(service && target?.origin === service.origin && /^\/api\/files\/[\w-]+$/.test(target.pathname));
  };
  contents.setWindowOpenHandler(({ url }) => {
    const target = parseUrl(url);
    if (isAppPage(parseUrl(contents.getURL())) && target?.protocol === 'https:' && !target.username && !target.password) {
      void shell.openExternal(target.href).catch(error => dialog.showErrorBox(tr('无法打开链接'), error.message));
    }
    return { action: 'deny' };
  });
  contents.on('will-frame-navigate', event => {
    if (!event.isMainFrame || !allowedNavigation(event.url)) event.preventDefault();
  });
  contents.on('will-redirect', event => {
    if (!allowedNavigation(event.url)) event.preventDefault();
  });
  contents.on('did-navigate', (_event, url) => {
    // Chromium also permits certain non-network documents without a cancellable navigation event.
    if (service && !quitting && !allowedNavigation(url)) {
      void contents.loadURL(service.origin).catch(() => {});
    }
  });
  contents.on('will-attach-webview', (event) => event.preventDefault());
  contents.session.webRequest.onBeforeRequest((details, respond) => {
    const cancel = details.resourceType === 'subFrame' || (details.resourceType === 'mainFrame' && !allowedNavigation(details.url));
    respond({ cancel });
  });
  contents.session.setPermissionCheckHandler((_contents, permission, origin) =>
    permission === 'clipboard-sanitized-write' && Boolean(service) && parseUrl(origin)?.origin === service.origin);
  contents.session.setPermissionRequestHandler((_contents, permission, respond, details) =>
    respond(permission === 'clipboard-sanitized-write' && isAppPage(parseUrl(details.requestingUrl))));
}

function trustedRenderer(event) {
  return event.sender === mainWindow?.webContents &&
    event.senderFrame?.parent === null &&
    isAppPage(parseUrl(event.senderFrame.url));
}

async function confirmUpdate(item) {
  const { response } = await dialog.showMessageBox(mainWindow, {
    type: 'question', message: tr('安装 ZlibraryNo ') + item.version + '？',
    detail: tr('校验成功后，应用将退出并打开安装程序。'),
    buttons: [tr('退出并安装'), tr('稍后')], defaultId: 1, cancelId: 1,
  });
  return response === 0 && !quitting;
}

function updateBlocked() {
  if (!service || quitting || confirmingClose || importing || pendingReader?.() || service.isWorking()) return service?.opds?.isRunning()
    ? tr('请先关闭 OPDS 共享，再安装更新') : tr('请等待当前任务结束，再安装更新');
}

async function launchUpdate(file, item) {
  const blocked = updateBlocked();
  if (blocked) return blocked;
  if (!windows) {
    if (!app.isPackaged) return tr('请先将应用安装在可写入的本地目录');
    preparingUpdate = installMacUpdate({
      file, item, current: app.getVersion(), appPath: path.resolve(process.execPath, '../../..'),
      helper: path.join(process.resourcesPath, 'zlibrary-update'), args: macRestartArgs(app),
      blocked: updateBlocked,
      shutdown() {
        quitting = true;
        return service.close('desktop-update');
      },
      failed() {
        dialog.showErrorBox(tr('安装未启动'), tr('无法安全退出，已取消更新'));
        app.relaunch({ args: macRestartArgs(app) });
      },
      finish() {
        tray?.destroy();
        allowQuit = true;
        app.quit();
      },
    });
    try { return await preparingUpdate; }
    finally { preparingUpdate = undefined; }
  }
  if (!windowsInstallRoot()) {
    shell.showItemInFolder(file);
    return tr('当前为免安装版本，请退出应用后手动安装');
  }
  quitting = true;
  try {
    await service.close('desktop-update');
    if (await shell.openPath(file)) throw Error(tr('未能启动安装器'));
  } catch {
    shell.showItemInFolder(file);
    dialog.showErrorBox(tr('安装未启动'), tr('请在退出后手动打开已下载的安装包。'));
  } finally {
    tray?.destroy();
    allowQuit = true;
    app.quit();
  }
  return '';
}

function registerUpdates() {
  if (demo || !['win32', 'darwin'].includes(process.platform)) {
    ipcMain.handle('desktop-library:update', () => null);
    return;
  }
  const start = createUpdater({
    directory: path.join(app.getPath('userData'), 'app-updates'),
    current: app.getVersion(), platform: process.platform + '-' + process.arch,
    request: fetchDesktopModel, confirm: windows ? confirmUpdate : undefined, install: launchUpdate,
    deferCleanup: macUpdate?.mode === 'launch',
    notify(state) {
      if (!quitting && mainWindow && !mainWindow.isDestroyed() && isAppPage(parseUrl(mainWindow.webContents.getURL())))
        mainWindow.webContents.send('desktop-library:update-state', state);
    },
  }).then(value => {
    updater = value;
    if (app.isPackaged && !app.commandLine.hasSwitch('user-data-dir')) {
      const check = () => { if (!quitting) void updater.run('automatic'); };
      setTimeout(check, 15000).unref();
      setInterval(check, 3600000).unref();
    }
    return value;
  }).catch(() => null);
  ipcMain.handle('desktop-library:update', async (event, action) => {
    const client = await start;
    if (!client || !trustedRenderer(event) || quitting) return null;
    const state = await client.run(action);
    // app.quit() is asynchronous. Keep the restart action locked until the
    // old window closes, even if the IPC reply beats the close event.
    return quitting ? null : state;
  });
  return start;
}

function installDirectoryActions() {
  ipcMain.handle('desktop-library:opds', async (event, action, options) => {
    if (!trustedRenderer(event) || !service?.opds || quitting || importing) return null;
    const current = service;
    try {
      const result = await current.opds.control(action, options);
      if (service !== current || quitting || !trustedRenderer(event)) return null;
      return result;
    } catch (error) { return { problem: error.message }; }
  });
  const canUseAppMenu = event => process.platform === 'win32' && trustedRenderer(event) && !quitting;
  ipcMain.handle('desktop-library:menu-items', event => canUseAppMenu(event)
    ? fileCommands().map(item => item.type === 'separator' ? null : { id: item.id, label: item.label, disabled: item.enabled === false })
    : []);
  ipcMain.handle('desktop-library:run-menu-item', (event, id) => {
    if (importing || !canUseAppMenu(event) || typeof id !== 'string') return;
    const command = fileCommands().find(item => item.id === id);
    if (command && command.enabled !== false) command.click?.();
  });
  ipcMain.handle('desktop-library:import-legacy', event => {
    if (trustedRenderer(event)) return importLegacyData();
  });
  ipcMain.handle('desktop-library:choose-booklist', async event => {
    if (!trustedRenderer(event) || importing || quitting) return null;
    const result = await dialog.showOpenDialog(mainWindow, {
      title: tr('从文件导入书单'), properties: ['openFile'],
      filters: [{ name: tr('TXT / CSV 书单'), extensions: ['txt', 'csv'] }],
    });
    if (result.canceled || !result.filePaths[0] || importing || quitting || !trustedRenderer(event)) return null;
    const handle = await open(result.filePaths[0], constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      const metadata = await handle.stat();
      if (!metadata.isFile()) throw new Error(tr('请选择书单文件'));
      if (metadata.size > maxBooklistBytes) throw new Error(tr('书单不能超过 1 MB'));
      const bytes = Buffer.allocUnsafe(maxBooklistBytes + 1);
      let length = 0;
      while (length < bytes.length) {
        const { bytesRead } = await handle.read(bytes, length, bytes.length - length, null);
        if (!bytesRead) break;
        length += bytesRead;
      }
      if (length > maxBooklistBytes) throw new Error(tr('书单不能超过 1 MB'));
      return bytes.toString('utf8', 0, length);
    } finally { await handle.close(); }
  });
  ipcMain.handle('desktop-library:open-boox-transfer', async event => {
    if (!trustedRenderer(event) || importing || quitting) return false;
    const current = service;
    const url = await current.booxTransferPage();
    if (!url || service !== current || !trustedRenderer(event) || importing || quitting) return false;
    await shell.openExternal(url);
    return true;
  });
  const canUseCalibreNo = event => !demo && service && trustedRenderer(event) && !importing && !quitting;
  ipcMain.handle('desktop-library:choose-calibreno-inbox', async event => {
    if (!canUseCalibreNo(event)) return null;
    const defaultPath = await service.getCalibreNoHandoffDirectory().catch(() => null);
    const result = await dialog.showOpenDialog(mainWindow, {
      title: tr('选择 CalibreNo 待整理文件夹'),
      defaultPath: defaultPath || app.getPath('documents'),
      properties: ['openDirectory', 'createDirectory'],
    });
    if (result.canceled || !result.filePaths[0] || !canUseCalibreNo(event)) return null;
    const directory = await service.setCalibreNoHandoffDirectory(result.filePaths[0]);
    return { directory };
  });
  ipcMain.handle('desktop-library:open-calibreno-inbox', async (event, handoffId) => {
    if (!canUseCalibreNo(event)) return false;
    const current = service;
    const inbox = await current.getCalibreNoHandoffDirectory(handoffId);
    if (!inbox || service !== current || !canUseCalibreNo(event)) return false;
    if (await shell.openPath(inbox)) throw new Error(tr('无法打开待整理文件夹。'));
    return true;
  });
  ipcMain.handle('desktop-library:receive-with-calibreno', async event => {
    if (!canUseCalibreNo(event)) return false;
    const current = service;
    if (!await current.getCalibreNoHandoffDirectory() || service !== current || !canUseCalibreNo(event)) return false;
    try { await shell.openExternal('dalibre://inbox'); }
    catch { throw new Error(tr('请在 CalibreNo 的「待整理」中选择该文件夹。')); }
    return true;
  });
  ipcMain.handle('desktop-library:open-calibreno-book', async (event, libraryId, bookId) => {
    if (!canUseCalibreNo(event) || typeof libraryId !== 'string'
        || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(libraryId)
        || !Number.isSafeInteger(bookId) || bookId < 1) return false;
    await shell.openExternal(`dalibre://book/${libraryId}/${bookId}`);
    return true;
  });
  ipcMain.handle(selectionChannel, async (event, requestedDirectory) => {
    if (!trustedRenderer(event) || importing || quitting) return null;
    const current = service;
    let defaultPath = current.directory;
    if (typeof requestedDirectory === 'string' && requestedDirectory.length <= 4096 &&
        (process.platform !== 'win32' || /^[a-z]:[\\/]/i.test(requestedDirectory))) {
      try { defaultPath = downloadDirectoryPath(requestedDirectory); } catch { /* Use the saved folder. */ }
    }
    const result = await dialog.showOpenDialog(mainWindow, { defaultPath, properties: ['openDirectory', 'createDirectory'] });
    if (result.canceled || service !== current || !trustedRenderer(event) || importing || quitting) return null;
    return result.filePaths[0] || null;
  });
  ipcMain.handle(revealChannel, async (event, jobId) => {
    if (!trustedRenderer(event) || importing || quitting || typeof jobId !== 'string' || !/^[\w-]{1,128}$/.test(jobId)) return false;
    const current = service;
    const file = await current.findCompletedFile(jobId);
    if (!file || !(await stat(file).catch(() => null))?.isFile()) return false;
    if (service !== current || !trustedRenderer(event) || importing || quitting) return false;
    shell.showItemInFolder(file);
    return true;
  });
  const libraryRequest = (event, id) => trustedRenderer(event) && !importing && !quitting
    && typeof id === 'string' && /^[\w-]{1,128}$/.test(id);
  ipcMain.handle('desktop-library:open-library-file', async (event, id) => {
    if (!libraryRequest(event, id)) return false;
    const current = service;
    const entry = await current.resolveLibraryFile(id);
    if (service !== current || !libraryRequest(event, id)) return false;
    const extension = libraryFormats.get(entry?.format);
    if (!extension || ((entry.format === 'DEMO') !== demo)) return false;
    const file = entry.file.toLowerCase();
    if (!file.endsWith(extension) && !(entry.format === 'DJVU' && file.endsWith('.djv'))) return false;
    const error = await shell.openPath(entry.file);
    if (error) throw new Error(tr('系统无法打开此文件，请先确认已安装适合该格式的阅读器。'));
    await current.markLibraryOpened(id).catch(() => {});
    return true;
  });
  ipcMain.handle('desktop-library:reveal-library-file', async (event, id) => {
    if (!libraryRequest(event, id)) return false;
    const current = service;
    const entry = await current.resolveLibraryFile(id);
    if (!entry || service !== current || !libraryRequest(event, id)) return false;
    shell.showItemInFolder(entry.file);
    return true;
  });
  ipcMain.handle('desktop-library:relink-library-file', async (event, id) => {
    if (!libraryRequest(event, id)) return false;
    const result = await dialog.showOpenDialog(mainWindow, {
      title: tr('选择书籍移动后的文件'),
      properties: ['openFile'],
      filters: [{
        name: demo ? tr('演示文件') : tr('电子书'),
        extensions: demo ? ['txt'] : [...libraryFormats.values()].filter(value => value !== '.demo.txt').map(value => value.slice(1)).concat('djv'),
      }],
    });
    if (result.canceled || !result.filePaths[0] || !libraryRequest(event, id)) return false;
    return service.relinkLibraryFile(id, result.filePaths[0]);
  });
  const canSelectConversionFile = event => !demo && service && trustedRenderer(event) && !importing && !quitting;
  pendingReader = registerKOReader({ ipcMain, dialog, credentials: desktopCredentials, window: () => mainWindow, valid: canSelectConversionFile,
    current: () => service, data: desktopDataDirectory });
  ipcMain.handle('desktop-library:import-books', async (event, kind, mode) => {
    if (!canSelectConversionFile(event) || !['files', 'folder', 'koreader'].includes(kind) || !['copy', 'link'].includes(mode)) return null;
    const current = service;
    const selection = await dialog.showOpenDialog(mainWindow, kind !== 'files' ? {
      title: kind === 'koreader' ? tr('选择包含原书和 .sdr 阅读记录的目录') : tr('选择要导入的文件夹（包含子目录）'), properties: ['openDirectory'],
    } : {
      title: tr('导入本地电子书'), properties: ['openFile', 'multiSelections'],
      filters: [{ name: tr('电子书'), extensions: ['epub', 'pdf', 'txt', 'fb2', 'mobi', 'azw3', 'djvu', 'djv'] }],
    });
    if (selection.canceled || !selection.filePaths.length || current !== service || !canSelectConversionFile(event)) return null;
    let last = 0;
    return current.importLibraryBooks(selection.filePaths, mode, update => {
      const now = Date.now();
      if (now - last < 150 || event.sender.isDestroyed() || current !== service) return;
      last = now;
      event.sender.send('desktop-library:import-progress', update);
    }, kind === 'koreader' ? current.koRecords : undefined);
  });
  ipcMain.handle('desktop-library:cancel-import-books', event => {
    if (canSelectConversionFile(event)) service.cancelLibraryImport();
  });
  ipcMain.handle('desktop-library:trash-books', async (event, ids) => {
    if (!canSelectConversionFile(event) || !Array.isArray(ids) || !ids.length || ids.length > 50
        || !ids.every(id => libraryRequest(event, id)) || new Set(ids).size !== ids.length) return null;
    const current = service;
    const files = await Promise.all(ids.map(id => current.resolveTrashableLibraryFile(id)));
    if (files.some(file => !file)) throw new Error(tr('部分文件正在使用、无法读取或不是本机副本，未移入回收站。'));
    const answer = await dialog.showMessageBox(mainWindow, {
      type: 'warning', message: tr('同时将 ') + ids.length + tr(' 本书的磁盘文件移入回收站？'),
      detail: tr('仅移走下列本机下载文件或导入副本。保留云端副本和下载记录。\n\n') + files.map(item => item.file).join('\n'),
      buttons: [tr('取消'), tr('移入回收站')], defaultId: 0, cancelId: 0,
    });
    if (answer.response !== 1 || current !== service || !canSelectConversionFile(event)) return null;
    const removed = [];
    for (const [i, id] of ids.entries()) {
      if (current !== service || !canSelectConversionFile(event)) break;
      const moved = await current.trashLibraryBook(id, files[i], async file => {
        if (current !== service || !canSelectConversionFile(event)) return false;
        try { await shell.trashItem(file); return true; }
        catch { return false; }
      });
      if (moved) removed.push(id);
    }
    return { removed };
  });
  ipcMain.handle('desktop-library:drop-conversion-file', async (event, file) => {
    if (!canSelectConversionFile(event) || typeof file !== 'string' || !path.isAbsolute(file)) return null;
    return service.selectLocalConversionFile(file);
  });
  ipcMain.handle('desktop-library:retry-conversion', (event, id) =>
    canSelectConversionFile(event) && libraryRequest(event, id) ? service.retryConversionSource(id) : null);
  ipcMain.handle('desktop-library:open-conversion', async (event, id, reveal) => {
    if (!canSelectConversionFile(event) || !libraryRequest(event, id)) return false;
    const current = service;
    const file = await current.resolveSavedBook(id);
    if (!file || !canSelectConversionFile(event) || current !== service) return false;
    if (reveal) { shell.showItemInFolder(file); return true; }
    return !(await shell.openPath(file));
  });
  ipcMain.handle('desktop-library:convert-recycle', async (event, input) => {
    const current = service;
    const valid = () => current === service && canSelectConversionFile(event);
    if (!valid()) return null;
    return current.startWithRecycle(input, async file => {
      if (!valid()) return false;
      const answer = await dialog.showMessageBox(mainWindow, {
        type: 'warning', message: tr('转换成功后将原件移入回收站？'),
        detail: file, buttons: [tr('取消'), tr('转换并移入回收站')], defaultId: 0, cancelId: 0,
      });
      return valid() && answer.response === 1;
    }, async (file, id, expected) => {
      const move = async target => {
        if (!valid() || target !== file) return false;
        await shell.trashItem(file);
        return true;
      };
      return id ? current.trashLibraryBook(id, expected, move) : move(file);
    });
  });
  ipcMain.handle('desktop-library:save-conversion-copy', async (event, id) => {
    if (!libraryRequest(event, id)) return false;
    const current = service;
    const entry = await current.resolveLibraryFile(id);
    if (!entry || !libraryRequest(event, id) || service !== current) return false;
    const suffix = path.extname(entry.file).toLowerCase();
    if (!['.epub', '.pdf', '.mobi', '.azw3', '.txt', '.fb2'].includes(suffix)) return false;
    const output = await dialog.showSaveDialog(mainWindow, {
      title: tr('保存副本'), defaultPath: path.basename(entry.file),
      filters: [{ name: suffix.slice(1).toUpperCase(), extensions: [suffix.slice(1)] }],
    });
    if (output.canceled || !output.filePath || service !== current || !libraryRequest(event, id)) return false;
    if (path.extname(output.filePath).toLowerCase() !== suffix) throw new Error('Invalid file extension');
    await copyFile(entry.file, output.filePath, constants.COPYFILE_EXCL);
    return true;
  });
  ipcMain.handle('desktop-library:choose-conversion-file', async event => {
    if (!canSelectConversionFile(event)) return null;
    const result = await dialog.showOpenDialog(mainWindow, {
      title: tr('选择要转换的本地文件'),
      properties: ['openFile'],
      filters: [{ name: tr('可转换的书籍'), extensions: ['txt', 'epub', 'pdf', 'fb2', 'mobi', 'azw3'] }],
    });
    if (result.canceled || !result.filePaths[0] || !canSelectConversionFile(event)) return null;
    return service.selectLocalConversionFile(result.filePaths[0]);
  });
  ipcMain.handle('desktop-library:export-mcp-log', async (event, filter) => {
    if (!canSelectConversionFile(event) || !filter || typeof filter !== 'object') return false;
    const current = service;
    const result = await dialog.showSaveDialog(mainWindow, {
      title: tr('导出脱敏日志'), defaultPath: 'ZlibraryNo-MCP-' + new Date().toISOString().slice(0, 10) + '.jsonl',
      filters: [{ name: 'JSON Lines', extensions: ['jsonl'] }], properties: ['showOverwriteConfirmation'],
    });
    if (result.canceled || !result.filePath || service !== current || !canSelectConversionFile(event)) return false;
    if (path.extname(result.filePath).toLowerCase() !== '.jsonl') throw new Error(tr('请使用 .jsonl 扩展名。'));
    await writeFile(result.filePath, current.exportMcpLog(filter), { mode: 0o600 });
    return true;
  });
  ipcMain.handle('desktop-library:choose-export-directory', async event => {
    if (!canSelectConversionFile(event)) return null;
    const result = await dialog.showOpenDialog(mainWindow, {
      title: tr('选择导出目录'),
      properties: ['openDirectory', 'createDirectory'],
    });
    if (result.canceled || !result.filePaths[0] || !canSelectConversionFile(event)) return null;
    return service.selectExportDirectory(result.filePaths[0]);
  });
  ipcMain.handle('desktop-library:open-export-directory', async (event, id) => {
    if (!libraryRequest(event, id) || demo) return false;
    const current = service;
    const directory = await current.resolveExportDirectory(id);
    if (!directory || service !== current || !libraryRequest(event, id)) return false;
    return await shell.openPath(directory) === '';
  });
}

async function openDownloads() {
  if (!service || importing || quitting) return;
  try {
    const error = await shell.openPath(service.directory);
    if (error) throw new Error(error);
  } catch (error) {
    dialog.showErrorBox(tr('无法打开下载文件夹'), serviceText(error.message));
  }
}

async function importLegacyData() {
  if (!mainWindow || importing || quitting || preparingUpdate || demo || !service || pendingReader?.()) return;
  importing = true;
  let result;
  try {
    const selection = await dialog.showOpenDialog(mainWindow, {
      title: tr('选择旧版本的项目文件夹'),
      properties: ['openDirectory'],
    });
    if (selection.canceled) return;
    const confirmation = await dialog.showMessageBox(mainWindow, {
      type: 'question',
      message: tr('导入旧版设置和任务记录？'),
      detail: tr('请先退出旧版程序。当前任务将在导入时暂停，已保存的书籍保留原位置。导入后请在桌面版重新登录。'),
      buttons: [tr('取消'), tr('继续导入')],
      defaultId: 0,
      cancelId: 0,
    });
    if (confirmation.response !== 1) return;

    try { await service.close('desktop-migration'); }
    finally { service = undefined; }
    const options = {
      projectDirectory: selection.filePaths[0],
      dataDirectory: desktopDataDirectory(),
      defaultDownloadDirectory: defaultDownloadDirectory(),
    };
    try {
      result = await migrateLegacyData(options);
    } catch (error) {
      if (error.code !== 'MIGRATION_DESTINATION_NOT_EMPTY') throw error;
      const replacement = await dialog.showMessageBox(mainWindow, {
        type: 'warning',
        message: tr('桌面版已有设置或任务'),
        detail: tr('替换前会备份现有记录。已下载的书籍仍保留在原文件夹。'),
        buttons: [tr('保留现有数据'), tr('备份并替换')],
        defaultId: 0,
        cancelId: 0,
      });
      if (replacement.response !== 1) return;
      result = await migrateLegacyData({ ...options, replaceExisting: true });
    }
  } catch (error) {
    dialog.showErrorBox(tr('无法导入旧版数据'), serviceText(error.message));
  } finally {
    if (!service) {
      try {
        await startService();
        await mainWindow.loadURL(service.origin);
      } catch (error) {
        dialog.showErrorBox(tr`无法重新启动 ${displayName}`, serviceText(error.message));
        importing = false;
        void quit('desktop-restart-failed');
      }
    }
    importing = false;
  }
  if (result && !quitting) {
    const details = [];
    if (result.unavailableHistory) details.push(tr`有 ${result.unavailableHistory} 条历史路径目前不可用。`);
    if (result.downloadDirectoryChanged) details.push(tr('后续下载将使用桌面版默认文件夹。'));
    if (result.recoveredFromBackup) details.push(tr('部分任务记录来自旧版备份。'));
    if (result.backupDirectory) details.push(tr`原桌面版记录的备份位于 ${result.backupDirectory}`);
    await dialog.showMessageBox(mainWindow, {
      type: 'info',
      message: result.status === 'already-imported' ? tr('这些旧版记录已经导入') : tr('已导入旧版记录'),
      detail: details.join('\n'),
    });
  }
}

function menuCommand(name) {
  if (!mainWindow || mainWindow.isDestroyed() || importing || quitting) return;
  const contents = mainWindow.webContents;
  if (contents.isCrashed() || !isAppPage(parseUrl(contents.getURL()))) return;
  restoreWindow();
  contents.send('desktop-library:menu-command', name);
}

function fileCommands() {
  return [
    { id: 'booklist', label: tr('从文件导入书单…'), click: () => menuCommand('booklist') },
    { id: 'convert', label: tr('转换本地电子书…'), enabled: !demo, click: () => menuCommand('convert') },
    { id: 'folder', label: tr('打开下载文件夹'), click: () => void openDownloads() },
    { type: 'separator' },
    ...(process.platform === 'darwin' ? [{ label: tr('关闭窗口'), role: 'close' }] : [
      { id: 'settings', label: tr('设置…'), click: () => menuCommand('settings') },
      { id: 'quit', label: tr('退出 ') + displayName, click: () => void requestWindowClose('desktop-menu-quit') },
    ]),
  ];
}

function installMenu() {
  if (process.platform === 'win32') {
    Menu.setHighlightColors({ light: { background: '#eaf4f9', foreground: '#346b89' }, dark: { background: '#1b3544', foreground: '#92c6e1' } });
  }
  const template = [
    { label: tr('文件'), submenu: fileCommands() },
    { role: 'editMenu', label: tr('编辑') },
    { role: 'windowMenu', label: tr('窗口') },
  ];
  if (process.platform === 'darwin') template.unshift({ label: displayName, submenu: [
    { role: 'about', label: tr('关于 ') + displayName }, { type: 'separator' },
    { label: tr('设置…'), accelerator: 'Command+,', click: () => menuCommand('settings') },
    { type: 'separator' }, { role: 'services', label: tr('服务') }, { type: 'separator' },
    { role: 'hide', label: tr('隐藏 ') + displayName }, { role: 'hideOthers', label: tr('隐藏其他应用') },
    { role: 'unhide', label: tr('显示全部') }, { type: 'separator' }, { role: 'quit', label: tr('退出 ') + displayName },
  ] });
  const menu = Menu.buildFromTemplate(template);
  const labels = new Map([
    ['undo', tr('撤销')],
    ['redo', tr('重做')],
    ['cut', tr('剪切')],
    ['copy', tr('复制')],
    ['paste', tr('粘贴')],
    ['pasteandmatchstyle', tr('粘贴并匹配样式')],
    ['delete', tr('删除')],
    ['selectall', tr('全选')],
    ['Substitutions', tr('替换')],
    ['showsubstitutions', tr('显示替换选项')],
    ['togglesmartquotes', tr('智能引号')],
    ['togglesmartdashes', tr('智能破折号')],
    ['toggletextreplacement', tr('文本替换')],
    ['Speech', tr('朗读')],
    ['startspeaking', tr('开始朗读')],
    ['stopspeaking', tr('停止朗读')],
    ['minimize', tr('最小化')],
    ['zoom', tr('缩放窗口')],
    ['close', tr('关闭窗口')],
    ['front', tr('全部置于前台')],
  ]);
  function translate(item) {
    const label = labels.get(item.role || item.label);
    if (label) item.label = label;
    item.submenu?.items.forEach(translate);
  }
  // Keep Electron's platform-specific roles, shortcuts and separators.
  for (const item of menu.items) {
    if (item.role === 'editmenu' || item.role === 'windowmenu') item.submenu.items.forEach(translate);
  }
  Menu.setApplicationMenu(menu);
}

async function openWindow(appId) {
  mainWindow = new BrowserWindow({
    title: displayName,
    width: 1200,
    height: 820,
    minWidth: 700,
    ...(windows && {
      titleBarStyle: 'hidden',
      titleBarOverlay: windowButtonOverlay(),
    }),
    minHeight: 520,
    show: false,
    icon: windowIconPath,
    webPreferences: {
      preload: path.join(desktopDirectory, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      partition: 'local-library-window',
    },
  });
  if (windows) mainWindow.removeMenu();
  if (appId && appId !== installedWindowsAppId) {
    const projectArgument = app.isPackaged ? '' : ` "${app.getAppPath()}"`;
    mainWindow.setAppDetails({
      appId,
      appIconPath: app.isPackaged ? process.execPath : path.join(desktopDirectory, 'app-icon.ico'),
      relaunchCommand: `"${process.execPath}"${projectArgument}${demo ? ' --demo' : ''}`,
      relaunchDisplayName: displayName,
    });
  }
  setupWindowAccess(mainWindow);
  mainWindow.on('close', event => {
    if (allowQuit) return;
    event.preventDefault();
    void requestWindowClose();
  });
  const window = mainWindow;
  await window.loadURL(service.origin);
  let lastRecovery = -Infinity;
  let recovering = false;
  const canRecover = () => service && window === mainWindow && !window.isDestroyed() && !quitting && !importing;
  window.webContents.on('render-process-gone', async (_event, details) => {
    if (details.reason === 'clean-exit' || recovering || !canRecover()) return;
    recovering = true;
    try {
      const now = performance.now();
      if (now - lastRecovery >= 30_000) {
        lastRecovery = now;
        try { await window.loadURL(service.origin); return; } catch { if (!canRecover()) return; }
      }
      const { response } = await dialog.showMessageBox(window, {
        type: 'warning', message: tr('界面进程已退出'),
        detail: tr('后台服务仍在运行。可以重新加载界面，继续查询下载和转换任务。'),
        buttons: [tr('重新加载'), tr('关闭提示')], defaultId: 0, cancelId: 1,
      });
      if (response === 0 && canRecover()) {
        lastRecovery = performance.now();
        await window.loadURL(service.origin);
      }
    } catch (error) {
      if (canRecover()) dialog.showErrorBox(tr('无法恢复界面'), serviceText(error.message));
    } finally {
      recovering = false;
    }
  });
  if (macUpdate?.mode === 'launch') await acknowledgeMacUpdate(window, macUpdate.version);
  restoreWindow();
}

if (!squirrelStartup || process.argv[1] === '--squirrel-install' || process.argv[1] === '--squirrel-updated') syncWindowsInstallIcon();
// On Squirrel events the startup helper quits after its shortcut command finishes.
if (!squirrelStartup && !prepareProfile()) app.quit();
else if (!squirrelStartup) {
  const appId = windows ? windowsAppId() : undefined;
  if (appId) app.setAppUserModelId(appId);
  app.on('activate', restoreWindow);
  app.on('second-instance', restoreWindow);
  app.on('before-quit', event => {
    if (allowQuit) return;
    event.preventDefault();
    void requestWindowClose('desktop-quit');
  });
  app.whenReady().then(async () => {
    if (macUpdate?.mode === 'launch' && app.getVersion() !== macUpdate.version) {
      app.exit(1);
      return;
    }
    if (windows) nativeTheme.on('updated', () => {
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.setTitleBarOverlay(windowButtonOverlay());
    });
    if (!app.isPackaged) app.dock?.setIcon(appIconPath);
    app.setAboutPanelOptions({ applicationName: displayName, applicationVersion: app.getVersion(), iconPath: appIconPath });
    const updates = registerUpdates();
    installDirectoryActions();
    await startService();
    if (quitting) return;
    await openWindow(appId);
    if (macUpdate?.mode === 'launch') await (await updates)?.cleanup().catch(() => {});
    if (macUpdate?.mode === 'rollback') {
      void dialog.showMessageBox(mainWindow, { type: 'warning', message: tr('更新失败，已重新打开原版本') });
    }
  }).catch(error => {
    if (quitting) return;
    if (macUpdate?.mode !== 'launch') dialog.showErrorBox(tr`无法启动 ${displayName}`, serviceText(error.message));
    void quit('desktop-start-failed');
  });
}
