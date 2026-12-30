import { userFacingError } from './download-errors.js';
import { createOpds } from './opds.js';
import { englishPage } from '../public/i18n.js';
import { rendererAssets } from './renderer-assets.js';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { readFile, mkdir, stat } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { LibraryProvider } from './provider.js';
import { DownloadQueue } from './queue.js';
import { atomicJson, browserMode, downloadConcurrency, downloadDirectoryPath, parseBooklist, filtersFrom, siteUrl, validateBook } from './utils.js';
import { searchShelf } from './search-shelf.js';
import { APP_ID, serviceProfile, startLocalServer, openBrowser } from './startup.js';
import { browserPreference } from './browser-config.js';
import { appendBooklist, validateBooklistUrl } from './booklist.js';
import { randomUUID } from 'node:crypto';
import { configureDownloadProxy } from './download-proxy.js';
import { startRuntimeDiagnostics } from './runtime-diagnostics.js';
import { QuotaRecovery, quotaRecoverySettings } from './quota-recovery.js';
import { conversionTargets } from './conversion-routes.js';
import { checkDirectoryWritable, checkEnvironment } from './environment-diagnostics.js';
import { BooklistCompletions } from './booklist-completions.js';
import { createKORecords } from './koreader.js';
import { createLocalLibrary } from './local-library.js';
import { createLibraryImporter } from './library-import.js';
import { createTransfers } from './transfers.js';
import { createWebdavSync } from './webdav-sync.js';
import { createCalibreNoHandoff } from './calibreno-handoff.js';
import { createConversions } from './conversions.js';
import { createAiSettings } from './ai-settings.js';
import { createMcpConnection } from './mcp-connection.js';
import { callMcpTool, mcpToolFailure } from './mcp-tools.js';
import { McpToolError } from './mcp-tool-access.js';
import { createMcpDownloads } from './mcp-downloads.js';
import { createMcpHandoffs } from './mcp-handoffs.js';
import { createManagedModelRuntime } from './local-model.js';
import { createJupiterModel, jupiterAsset } from './jupiter-model.js';
import { createJupiterPreview } from './jupiter-preview.js';
import { createSiteTrust, defaultSite } from './site-trust.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const bookLayouts = new Set(['cover', 'grid', 'list']);
const appearanceThemes = new Set(['light', 'dark', 'system']);
const settingsDependentActions = new Set([
  '/api/search', '/api/search/book-details', '/api/login', '/api/browser/check', '/api/browser/search-notice', '/api/diagnostics',
  '/api/quota/check', '/api/quota-recovery', '/api/quota-recovery/wait',
  '/api/queue/add', '/api/queue/action', '/api/booklist/import', '/api/booklist/download',
  '/api/booklist/match', '/api/booklist/match-download',
]);
export async function startLibrary({
  demo = false,
  version,
  dataDir = path.join(root, '.data', demo ? 'demo' : 'live'),
  defaultDirectory = path.join(root, 'downloads', demo ? 'demo' : 'books'),
  port = 0,
  moveLegacyFiles = port !== 0,
  onShutdown = () => {},
  onBooklistCompletion = () => {},
  onThemeChange = () => {},
  onLanguageChange = () => {},
  transferCredentials,
  webdavCredentials,
  opdsCredentials,
  webdavWifi,
  aiCredentials,
  mcpLauncher,
  localModelRuntime,
  jupiterModelSource,
  jupiterModelFetch,
  pdfWorkerPath,
  kindleWorkerPath,
  kindleWriterPath,
  epubPdfRenderer,
  allowExports = false,
  calibreNoHandoffDirectory,
  calibreNoHandoffPreferencesPath,
  calibreNoHandoffLegacyDirectory,
  siteTrustOptions, autoUpdateSitesByDefault = false, systemDownloadFetch,
} = {}) {
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('PORT 必须为 0–65535');
  let closing = null;
  let savingSettings = false;
  let settingsDependentRequests = 0;
  const profile = serviceProfile(dataDir);
  await mkdir(dataDir, { recursive: true });
  const configFile = path.join(dataDir, 'settings.json');
  // A damaged optional file must never prevent opening the main library.
  const savedSearch = await searchShelf(dataDir).catch(() => null);
  const appearanceFile = path.join(dataDir, 'appearance.json');
  let appearance = { theme: 'light', language: 'zh-CN', libraryLayout: 'cover' };
  try {
    const saved = JSON.parse(await readFile(appearanceFile, 'utf8'));
    if (saved?.language === 'en') appearance.language = 'en';
    if (appearanceThemes.has(saved?.theme)) appearance.theme = saved.theme;
    if (bookLayouts.has(saved?.libraryLayout)) appearance.libraryLayout = saved.libraryLayout;
    if (bookLayouts.has(saved?.searchLayout)) appearance.searchLayout = saved.searchLayout;
  } catch (error) {
    if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) console.warn('无法读取外观设置：', error.code);
  }
  onThemeChange(appearance.theme);
  onLanguageChange(appearance.language);
  let appearanceSaves = Promise.resolve();

  function saveAppearance(update) {
    const save = appearanceSaves.then(async () => {
      const next = { ...appearance, ...update };
      const languageChanged = next.language !== appearance.language;
      const themeChanged = next.theme !== appearance.theme;
      if (Object.keys(update).some(key => next[key] !== appearance[key])) {
        await atomicJson(appearanceFile, next);
        appearance = next;
        if (languageChanged) onLanguageChange(next.language);
        if (themeChanged) onThemeChange(next.theme);
      }
      return appearance;
    });
    appearanceSaves = save.catch(() => {});
    return save;
  }
  async function prepareDownloadDirectory(value) {
    const target = downloadDirectoryPath(value);
    try {
      await mkdir(target, { recursive: true });
      await checkDirectoryWritable(target);
    } catch (error) {
      throw new Error(`无法使用下载目录 ${target}：${error.message}`);
    }
    return target;
  }
  let settings = { site: defaultSite, browser: 'chrome', browserMode: 'background', restoreSessionOnStart: false, downloadDirectory: defaultDirectory, downloadConcurrency: 2, ...quotaRecoverySettings() };
  let hasSavedSettings = false;
  try {
    const saved = JSON.parse(await readFile(configFile, 'utf8'));
    settings = { site: siteUrl(saved.site), browser: browserPreference(saved.browser), browserMode: browserMode(saved.browserMode), restoreSessionOnStart: saved.restoreSessionOnStart === true, downloadDirectory: downloadDirectoryPath(saved.downloadDirectory || defaultDirectory), downloadConcurrency: downloadConcurrency(saved.downloadConcurrency), ...quotaRecoverySettings(saved) };
    hasSavedSettings = true;
    settings.autoUpdateSites = saved.autoUpdateSites === true;
    if (saved.browserProfileSite) settings.browserProfileSite = siteUrl(saved.browserProfileSite);
  } catch (e) { if (e.code !== 'ENOENT') throw e; }
  if (!demo && !hasSavedSettings) {
    settings.restoreSessionOnStart = true;
    settings.autoUpdateSites = autoUpdateSitesByDefault;
  }
  // Validate saved paths when the user changes them or starts a download. An offline drive
  // must not prevent opening the library, changing settings, or converting local books.
  let directory = downloadDirectoryPath(settings.downloadDirectory);
  if (!hasSavedSettings) {
    // macOS can deny Downloads access on first launch. Keep settings and diagnostics reachable.
    try { await prepareDownloadDirectory(directory); }
    catch { /* Recheck on save or first write, without redirecting books to another folder. */ }
  }
  const downloadNetwork = demo ? { active: false, source: 'demo', message: '演示模式无需外部下载网络。' } : await configureDownloadProxy();
  const siteTrust = await createSiteTrust({ ...siteTrustOptions, dataDir, demo });
  if (!hasSavedSettings && !demo) settings.site = siteTrust.inspect(settings.site).alternatives[0] || settings.site;
  let registryTimer, backgroundUpdate;
  async function updateSites() {
    await siteTrust.refresh();
    const active = siteTrust.inspect(settings.site);
    if (!demo && active.status !== 'verified' && (provider.context || provider.launching)) await provider.close();
    return active;
  }
  function scheduleSiteUpdate() {
    clearInterval(registryTimer);
    if (demo || !settings.autoUpdateSites || closing) return;
    const check = () => {
      if (backgroundUpdate || closing) return;
      backgroundUpdate = updateSites().catch(() => null).finally(() => { backgroundUpdate = undefined; });
    };
    check();
    registryTimer = setInterval(check, 86400000);
    registryTimer.unref();
    return backgroundUpdate;
  }
  const downloadFetch = downloadNetwork.source === 'direct' ? systemDownloadFetch : undefined;
  if (downloadFetch) Object.assign(downloadNetwork, { source: 'macos', message: '内置下载使用 macOS 系统网络设置。' });
  const provider = new LibraryProvider({ getSettings: () => settings, dataDir, demo, siteTrust, downloadFetch });
  const clients = new Map();
  provider.onMirror = () => broadcast('account-session', {});
  const changedProgress = new Map();
  let queueEventTimer, needsQueueSnapshot = false;
  function broadcast(event, data, allow = () => true) {
    let message;
    for (const [client, incremental] of clients) {
      if (!allow(incremental)) continue;
      if (client.writableLength > 2 * 1024 * 1024) { client.destroy(); clients.delete(client); }
      else {
        message ??= `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
        client.write(message);
      }
    }
  }
  function queueChanged(progressJob) {
    if (closing || !clients.size) return;
    if (progressJob) changedProgress.set(progressJob.id, progressJob);
    else needsQueueSnapshot = true;
    if (queueEventTimer) return;
    queueEventTimer = setTimeout(() => {
      queueEventTimer = null;
      if (needsQueueSnapshot) broadcast('queue', queueSnapshot());
      else {
        const updates = [...changedProgress.values()].filter(job => job.status === 'running')
          .map(({ id, message, progress }) => ({ id, message, progress }));
        if (updates.length && [...clients.values()].some(Boolean)) broadcast('queue-progress', updates, incremental => incremental);
        if ([...clients.values()].includes(false)) broadcast('queue', queueSnapshot(), incremental => !incremental);
      }
      needsQueueSnapshot = false;
      changedProgress.clear();
    }, 150);
    queueEventTimer.unref();
  }
  const completions = new BooklistCompletions(path.join(dataDir, 'booklist-completions.json'), {
    onChange: snapshot => { if (clients.size) broadcast('completions', snapshot); },
    onNotify: record => { if (!demo && !closing) onBooklistCompletion(record); },
  });
  let library, webdav, mcp;
  const queue = new DownloadQueue({
    file: path.join(dataDir, 'queue.json'), provider, directory, concurrency: settings.downloadConcurrency,
    delayMs: demo ? 150 : 2500, onChange: queueChanged, moveLegacyFiles,
    onPersist: async jobs => {
      mcp?.downloads(jobs);
      const [notices, index] = await Promise.allSettled([completions.reconcile(jobs), library?.sync(jobs)]);
      if (notices.status === 'rejected') diagnostics.record('completion_history_save_failed', { code: notices.reason?.code });
      if (index.status === 'rejected') diagnostics.record('library_sync_failed', { code: index.reason?.code });
      else if (index.value === true && clients.size && !closing) broadcast('library', {});
    },
  });
  await queue.init();
  library = await createLocalLibrary({ dataDir, demo, pdfWorkerPath, getJobs: () => queue.jobs, filePath: job => queue.filePath(job),
    onDownloaded: ids => webdav?.trigger('download', ids) });
  const opds = !demo && opdsCredentials ? createOpds({ library, dataDir, credentials: opdsCredentials }) : null;
  const libraryChanged = () => { if (clients.size && !closing) broadcast('library', {}); };
  const importer = createLibraryImporter({ library, demo, getDirectory: () => directory, onChange: libraryChanged });
  function booksInUse(ids) {
    return [conversions, webdav, transfers, calibreNoHandoff].some(service => service.usesBooks(ids));
  }
  async function removeLibraryBooks(ids) {
    if (Array.isArray(ids) && booksInUse(new Set(ids))) throw new Error('所选书籍有转换、同步或发送任务，请等任务结束后再移出。');
    const result = await library.remove(ids);
    libraryChanged();
    return result;
  }
  const koRecords = createKORecords(dataDir);
  const transfers = createTransfers({ dataDir, demo, library, getBrowser: () => settings.browser, credentials: transferCredentials });
  webdav = await createWebdavSync({
    dataDir, demo, library, credentials: webdavCredentials, isWifi: webdavWifi, getDirectory: () => directory,
    syncExports: (...args) => conversions.syncExports(...args),
    onChange(job) {
      if (closing || !clients.size) return;
      if (job?.direction === 'import' && (job.status === 'completed' || job.bookSaved)) broadcast('library', {});
      broadcast('webdav', job ? { direction: job.direction, status: job.status, name: job.name,
        libraryId: job.libraryId, message: job.message } : {});
    },
  });
  const calibreNoHandoff = createCalibreNoHandoff({ dataDir, demo, directory: calibreNoHandoffDirectory,
    preferencesPath: calibreNoHandoffPreferencesPath, legacyDirectory: calibreNoHandoffLegacyDirectory, library });
  await completions.init(queue.jobs).catch(error => {
    console.error('无法读取书单提醒记录：', error.code || 'UNKNOWN');
  });
  const queueSnapshot = () => ({ ...queue.snapshot(), completions: completions.snapshot() });
  const quotaRecovery = new QuotaRecovery({ queue, provider, getSettings: () => settings, onChange: queueChanged });
  let quotaSettingsWrites = Promise.resolve();
  function updateQuotaSettings(getOptions) {
    const write = quotaSettingsWrites.then(async () => {
      const options = await getOptions();
      const updated = { ...settings, ...options };
      await atomicJson(configFile, updated);
      settings = updated;
      quotaRecovery.configure();
    });
    quotaSettingsWrites = write.catch(() => {});
    return write;
  }
  let matching = null, matchingTask = null;
  let searchFailed = false;
  const websiteBooklistFile = path.join(dataDir, 'website-booklist.json');
  let websiteBooklist = null, importController = null, importTask = null;
  try {
    const saved = JSON.parse(await readFile(websiteBooklistFile, 'utf8'));
    if (Array.isArray(saved?.books)) websiteBooklist = { ...saved, running: false };
  } catch (error) {
    if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) {
      console.warn('无法恢复网站书单记录：', error.code || 'UNKNOWN');
    }
  }
  let startupSessionController;
  let startupSessionTask;
  function probeSavedAccount() {
    const controller = startupSessionController = new AbortController();
    startupSessionTask = provider.restoreSession(controller.signal).catch(() => 'unreachable').finally(() => {
      startupSessionTask = null;
      if (!closing && !controller.signal.aborted) broadcast('account-session', {});
    });
    return startupSessionTask;
  }
  async function stopStartupSessionCheck() {
    if (!startupSessionTask) return;
    startupSessionController.abort();
    await startupSessionTask;
  }
  const accountCheckBusy = () => savingSettings || startupSessionTask || provider.active || provider.launching || provider.loginRequest
    || queue.busy || matching?.running || websiteBooklist?.running;

  async function accountSessionStatus() {
    if (demo) return 'demo';
    if (siteTrust.inspect(settings.site).status !== 'verified') return 'unconfirmed';
    if (accountCheckBusy()) return 'busy';
    const { site, browser } = settings;
    const context = provider.context;
    const status = await provider.diagnoseSession().catch(() => 'unconfirmed');
    if (accountCheckBusy()) return 'busy';
    if (!provider.context) return 'not-open';
    if (provider.context !== context || settings.site !== site || settings.browser !== browser) return 'unconfirmed';
    return status;
  }

  let origin = `http://127.0.0.1:${port}`;
  const requests = new Set();
  const aiRequest = new AbortController();
  const aiSettings = createAiSettings({ dataDir, demo, credentials: aiCredentials });
  mcp = createMcpConnection({ dataDir, demo, launcher: mcpLauncher, onActivityChange: () => {
    if (!closing) broadcast('mcp-activity', {});
  } });
  const mcpDownloads = createMcpDownloads({
    queue, library, getSite: () => settings.site,
    searchBooks: (query, filters, page, options) => withMcpSettings('SOURCE_SEARCH_BUSY', () => {
      if (matching?.running) throw new McpToolError('SOURCE_SEARCH_BUSY', 409);
      return searchSite(query, filters, page, options);
    }),
    enqueueBook: (book, expectedSite) => withMcpSettings('DOWNLOAD_QUEUE_UNAVAILABLE', () => {
      if (expectedSite !== settings.site) throw new McpToolError('SOURCE_CANDIDATE_EXPIRED', 409);
      let selected;
      try { selected = validateBook(book, settings.site); }
      catch { throw new McpToolError('SOURCE_CANDIDATE_EXPIRED', 409); }
      return addBooks([selected], undefined, { includeJobs: true, preservePause: true });
    }),
  });
  const mcpHandoffs = createMcpHandoffs({ calibreNoHandoff });
  const diagnostics = startRuntimeDiagnostics({ directory: path.join(dataDir, 'logs'), getStatus: () => ({ paused: queue.paused, busy: queue.busy, running: queue.controllers.size, jobs: queue.jobs.length }) });
  const jupiterModel = createJupiterModel({ dataDir, demo, source: jupiterModelSource, fetchModel: jupiterModelFetch,
    runtimeAvailable: () => jupiterRuntime.available(),
    async onInactive() {
      await jupiterPreview.stop();
      await jupiterRuntime.unload();
    },
  });
  const jupiterRuntime = createManagedModelRuntime({ demo, runtimePath: localModelRuntime, profile: jupiterModel.activeProfile });
  const conversions = createConversions({
    dataDir, demo, library, pdfWorkerPath, kindleWorkerPath, kindleWriterPath, epubPdfRenderer, aiSettings, allowExports,
    pdfNoteModel: { snapshot: jupiterModel.snapshot, scoreTokens: jupiterRuntime.scoreTokens,
      async profile() {
        if (!await jupiterRuntime.available()) return null;
        const profile = await jupiterModel.activeProfile();
        return profile && { id: profile.id, model: profile.model, version: jupiterAsset.version };
      },
    },
    onLibraryChange: id => { libraryChanged(); webdav.trigger('conversion', [id]); },
    onError: error => diagnostics.record('conversion_state_save_failed', { code: error.code }),
  });
  const jupiterPreview = createJupiterPreview({ dataDir, demo, asset: jupiterAsset, pdfWorkerPath,
    sourceForPreview: conversions.sourceForJupiterPreview, model: jupiterModel, runtime: jupiterRuntime });

  function findCompletedFile(jobId) {
    const job = queue.jobs.find(item => item.id === jobId && item.status === 'completed');
    return queue.filePath(job);
  }

  async function addBooks(books, source, options = { includeFailures: true }) {
    siteTrust.requireVerified(settings.site);
    const existingFiles = await library.findExisting(books);
    return queue.add(books, { ...options, source, existingFiles });
  }

  async function withMcpSettings(busyCode, work) {
    if (closing || savingSettings) throw new McpToolError(busyCode, 409);
    settingsDependentRequests++;
    try {
      if (startupSessionTask) await stopStartupSessionCheck();
      if (closing) throw new McpToolError(busyCode, 409);
      return await work();
    }
    finally { settingsDependentRequests--; }
  }

  async function searchSite(query, filters, page, options) {
    try {
      const result = await provider.search(query, filters, page, options);
      if (!options?.signal?.aborted) searchFailed = false;
      return result;
    } catch (error) {
      if (!options?.signal?.aborted) searchFailed = true;
      throw error;
    }
  }

  function json(res, status, value) {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
    res.end(JSON.stringify(value));
  }
  async function body(req) {
    if (!req.headers['content-type']?.startsWith('application/json')) throw new Error('请求必须使用 JSON');
    let chunks = [], length = 0;
    for await (const chunk of req) { length += chunk.length; if (length > 1024 * 1024) throw new Error('请求内容不能超过 1 MB'); chunks.push(chunk); }
    try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw new Error('JSON 格式错误'); }
  }
  async function runMatching(job) {
    try {
      for (const entry of job.entries) {
        if (job.cancelled) break;
        entry.status = 'searching';
        try {
          const result = await provider.search(entry.query, job.filters);
          entry.candidates = result.books.slice(0, 8);
          entry.status = entry.candidates.length ? 'matched' : 'missing';
        } catch (e) { entry.status = 'failed'; entry.error = e.message; job.error = e.message; break; }
        job.done++;
        if (!demo && !job.cancelled) await new Promise(r => setTimeout(r, 1500));
      }
    } finally { job.running = false; }
  }

  async function importWebsiteBooklist(job, controller) {
    try {
      const result = await provider.importBooklist(job.url, { signal: controller.signal, onProgress: update => {
        Object.assign(job, update, { message: update.message || `已读取 ${update.books.length} 本，正在加载后续书籍…` });
        broadcast('booklist', job);
      } });
      Object.assign(job, result, { complete: true, message: `书单读取完成，共 ${result.books.length} 本` });
    } catch (error) { job.error = error.message; job.message = error.message; }
    finally {
      try { await atomicJson(websiteBooklistFile, { ...job, running: false }); } catch (error) { job.error = `保存书单失败：${error.message}`; }
      job.running = false;
      broadcast('booklist', job);
      if (importController === controller) importController = null;
    }
  }

  async function handleRequest(req, res) {
    let usesSettings = false;
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Content-Security-Policy', "default-src 'self'; style-src 'self'; script-src 'self'; connect-src 'self'; img-src 'self' data: https:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
    try {
      if (closing) return json(res, 503, { error: '程序正在退出' });
      // Loopback binding + Host/Origin/JSON checks prevent external websites from controlling this local service.
      if (req.headers.host !== `127.0.0.1:${port}` && req.headers.host !== `localhost:${port}`) return json(res, 403, { error: '不允许的 Host' });
      if (req.headers.origin && ![origin, `http://localhost:${port}`].includes(req.headers.origin)) return json(res, 403, { error: '禁止跨站请求' });
      if (req.headers['sec-fetch-site'] === 'cross-site') return json(res, 403, { error: '禁止跨站请求' });
      const url = new URL(req.url, origin);
      if (req.method === 'GET' && url.pathname === '/api/browser/session') return json(res, 200, { status: await accountSessionStatus() });
      if (req.method === 'GET' && url.pathname === '/api/health') return json(res, 200, { app: APP_ID, demo, directory, workspace: root, profile, pid: process.pid });
      if (req.method === 'GET' && url.pathname === '/api/state') return json(res, 200, { demo, version, appearance, settings, directory, downloadNetwork, browserSession: provider.sessionStatus(), siteTrust: siteTrust.inspect(settings.site), queue: queueSnapshot(), matching, websiteBooklist });
      if (req.method === 'GET' && url.pathname === '/api/library') {
        const controller = new AbortController();
        res.once('close', () => controller.abort());
        const listing = await library.list(Object.fromEntries(url.searchParams), webdav.libraryStatuses(), false, controller.signal);
        if (!res.destroyed) json(res, 200, listing);
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/library/layout') return json(res, 200, { layout: appearance.libraryLayout });
      if (req.method === 'GET' && url.pathname === '/api/search/layout') return json(res, 200, { layout: appearance.searchLayout ?? null });
      if (req.method === 'GET' && url.pathname === '/api/search/shelf') return savedSearch
        ? json(res, 200, savedSearch.read()) : json(res, 503, { error: '无法读取收藏和搜索记录，原文件已保留' });
      if (req.method === 'GET' && url.pathname === '/api/transfers') return json(res, 200, await transfers.snapshot());
      if (req.method === 'GET' && url.pathname === '/api/webdav') return json(res, 200, webdav.snapshot());
      if (req.method === 'GET' && url.pathname === '/api/calibreno-handoff') {
        const input = Object.fromEntries(url.searchParams);
        const snapshot = await calibreNoHandoff.snapshot(input);
        if (!snapshot.available || (!input.focusId && !input.focusAttemptId)) return json(res, 200, snapshot);
        let handoffId = input.focusId;
        let attempt;
        if (!handoffId && input.focusAttemptId) {
          try { ({ attempt } = await mcpHandoffs.get({ attemptId: input.focusAttemptId })); }
          catch (error) { if (error.code !== 'HANDOFF_ATTEMPT_NOT_FOUND') throw error; }
          handoffId = attempt?.handoffId;
        }
        let item = snapshot.items.find(entry => entry.id === handoffId);
        if (!item && handoffId) {
          item = await calibreNoHandoff.get(handoffId);
          if (item) snapshot.items.push(item);
        }
        return json(res, 200, { ...snapshot, focus: { id: item?.id, state: attempt?.state, error: attempt?.error } });
      }
      if (req.method === 'GET' && url.pathname === '/api/ai') return json(res, 200, await aiSettings.snapshot());
      if (req.method === 'GET' && url.pathname === '/api/ai/preference') return json(res, 200, await conversions.pdfAiPreference());
      if (req.method === 'GET' && url.pathname === '/api/mcp') return json(res, 200, mcp.snapshot());
      if (req.method === 'GET' && url.pathname === '/api/mcp/activity') return json(res, 200, mcp.activitySnapshot());
      if (req.method === 'GET' && url.pathname === '/api/jupiter/model') return json(res, 200, await jupiterModel.snapshot());
      if (req.method === 'GET' && url.pathname === '/api/jupiter/preview') {
        return json(res, 200, await jupiterPreview.status(Object.fromEntries(url.searchParams)));
      }
      if (req.method === 'POST' && ['/api/mcp/call', '/api/mcp/session'].includes(url.pathname)) {
        if (!mcp.authorized(req.headers.authorization)) return json(res, 403, { error: '本地 MCP 连接未启用或凭证无效。' });
        const input = await body(req);
        if (!mcp.authorized(req.headers.authorization) || closing) return json(res, 403, { error: '本地 MCP 连接已停止。' });
        if (url.pathname === '/api/mcp/session') {
          if (!mcp.connect(input, res)) json(res, 409, { error: '无法登记 MCP 会话。' });
          return;
        }
        const observation = mcp.observeCall(input);
        let result;
        let failure;
        try {
          result = await callMcpTool(input, {
            library, conversions, downloads: mcpDownloads, handoffs: mcpHandoffs, permissions: mcp.permissions, onStart: observation?.start,
          });
        } catch (error) {
          failure = mcpToolFailure(error);
        }
        const outcome = !failure ? 'succeeded' : failure.code === 'PERMISSION_DENIED' ? 'denied' : 'failed';
        observation?.finish(outcome, result, failure?.code);
        return failure ? json(res, failure.status, { code: failure.code }) : json(res, 200, result);
      }
      if (req.method === 'GET' && url.pathname === '/api/conversions') {
        const snapshot = await conversions.snapshot({ focusJobId: url.searchParams.get('job') });
        return json(res, 200, { ...snapshot, targets: conversionTargets(snapshot) });
      }
      if (req.method === 'GET' && url.pathname === '/api/conversions/corpus-pdfs') return json(res, 200, await conversions.corpusPdfs());
      const pdfPath = /^\/api\/conversions\/pdf\/([a-f0-9-]{36})(?:\/(\d{1,4})(\.jpg)?)?$/i.exec(url.pathname);
      if (req.method === 'GET' && pdfPath) {
        const [, id, page, image] = pdfPath;
        if (image) {
          const bytes = await conversions.pdfPageImage(id, Number(page));
          if (!bytes) return json(res, 404, { error: '原 PDF 页面暂时无法打开。' });
          res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Content-Length': bytes.length, 'Cache-Control': 'no-store' });
          res.end(bytes);
          return;
        }
        const result = page ? await conversions.pdfPage(id, Number(page)) : await conversions.pdfWorkspace(id);
        return result ? json(res, 200, result) : json(res, 404, { error: '找不到该 PDF 工作区或页面。' });
      }
      if (req.method === 'GET' && url.pathname === '/api/events') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache', 'Connection': 'keep-alive' });
        res.write(`event: queue\ndata: ${JSON.stringify(queueSnapshot())}\n\n`);
        if (websiteBooklist) res.write(`event: booklist\ndata: ${JSON.stringify(websiteBooklist)}\n\n`);
        clients.set(res, url.searchParams.get('progress') === 'delta');
        const heartbeat = setInterval(() => res.write(': keepalive\n\n'), 15000);
        heartbeat.unref();
        res.on('close', () => { clearInterval(heartbeat); clients.delete(res); });
        return;
      }
      if (req.method === 'POST' && url.pathname.startsWith('/api/')) {
        if (req.headers['x-local-client'] !== '1') return json(res, 403, { error: '缺少本地客户端标识' });
        const input = await body(req);
        if (closing) return json(res, 503, { error: '程序正在退出' });
        if (settingsDependentActions.has(url.pathname)) {
          if (savingSettings) return json(res, 409, { error: '正在保存站点设置，请稍后重试' });
          usesSettings = true;
          settingsDependentRequests++;
          if (startupSessionTask) await stopStartupSessionCheck();
          if (closing) return json(res, 503, { error: '程序正在退出' });
        }
        switch (url.pathname) {
          case '/api/site/check': return json(res, 200, siteTrust.inspect(input.site));
          case '/api/site/probe': return json(res, 200, await siteTrust.probe(input.site));
          case '/api/site/refresh': {
            let active;
            try { active = await updateSites(); }
            catch { return json(res, 503, { error: '站点名单更新失败。请检查网络或稍后重试。' }); }
            return json(res, 200, { active, result: siteTrust.inspect(input.site ?? settings.site) });
          }
          case '/api/language': {
            const { language } = input;
            if (language !== 'zh-CN' && language !== 'en') throw new Error('请选择简体中文或英语');
            return json(res, 200, { language: (await saveAppearance({ language })).language });
          }
          case '/api/appearance': {
            const { theme } = input;
            if (!appearanceThemes.has(theme)) throw new Error('请选择明亮主题、暗色主题或跟随系统');
            return json(res, 200, { theme: (await saveAppearance({ theme })).theme });
          }
          case '/api/library/selection': {
            if (res.destroyed) return;
            const controller = new AbortController();
            res.once('close', () => controller.abort());
            const selection = await library.list(input, webdav.libraryStatuses(), true, controller.signal);
            if (!res.destroyed) json(res, 200, selection);
            return;
          }
          case '/api/library/remove': return json(res, 200, await removeLibraryBooks(input.ids));
          case '/api/library/layout': {
            if (!bookLayouts.has(input.layout)) throw new Error('请选择封面、网格或列表');
            const { libraryLayout } = await saveAppearance({ libraryLayout: input.layout });
            return json(res, 200, { layout: libraryLayout });
          }
          case '/api/search/shelf': {
            if (!savedSearch) throw new Error('无法读取收藏和搜索记录，原文件已保留');
            return json(res, 200, await savedSearch.update(input, settings.site));
          }
          case '/api/search/layout': {
            if (!bookLayouts.has(input.layout)) throw new Error('请选择封面、网格或列表');
            const { searchLayout } = await saveAppearance({ searchLayout: input.layout });
            return json(res, 200, { layout: searchLayout });
          }
          case '/api/transfers/settings': return json(res, 200, await transfers.save(input));
          case '/api/transfers/test': return json(res, 200, await transfers.test(input));
          case '/api/transfers/book': return json(res, 200, await transfers.preview(input));
          case '/api/transfers/send': return json(res, 200, await transfers.send(input));
          case '/api/transfers/confirm': return json(res, 200, await transfers.confirmImport(input.id));
          case '/api/webdav/settings': return json(res, 200, await webdav.save(input));
          case '/api/webdav/test': return json(res, 200, await webdav.test(input));
          case '/api/webdav/list': return json(res, 200, await webdav.list(input));
          case '/api/webdav/import': return json(res, 202, await webdav.enqueue('import', input));
          case '/api/webdav/upload': return json(res, 202, await webdav.enqueue('upload', input));
          case '/api/webdav/retry': return json(res, 202, await webdav.enqueue('retry', input));
          case '/api/webdav/control': return json(res, 200, await webdav.control(input));
          case '/api/webdav/policy': return json(res, 200, await webdav.savePolicy(input));
          case '/api/webdav/compare': return json(res, 200, await webdav.compare());
          case '/api/webdav/apply': return json(res, 202, await webdav.apply(input));
          case '/api/calibreno-handoff/send': return json(res, 200, await calibreNoHandoff.send(input));
          case '/api/ai/settings': return json(res, 200, await aiSettings.save(input));
          case '/api/ai/preference': return json(res, 200, await conversions.savePdfAiPreference(input));
          case '/api/ai/test': return json(res, 200, await aiSettings.test({ signal: aiRequest.signal, draft: input.draft }));
          case '/api/mcp/settings': return json(res, 200, await mcp.save(input));
          case '/api/mcp/activity/clear': return json(res, 200, mcp.clearActivity());
          case '/api/mcp/log': return json(res, 200, mcp.logs(input));
          case '/api/mcp/log/settings': return json(res, 200, await mcp.configureLog(input));
          case '/api/mcp/test': return json(res, 200, await mcp.test(aiRequest.signal));
          case '/api/jupiter/model/download': return json(res, 202, await jupiterModel.download());
          case '/api/jupiter/model/pause': return json(res, 200, await jupiterModel.pause());
          case '/api/jupiter/model/enabled': return json(res, 200, await jupiterModel.setEnabled(input));
          case '/api/jupiter/model/remove': return json(res, 200, await jupiterModel.remove());
          case '/api/jupiter/preview': return json(res, 202, await jupiterPreview.start(input));
          case '/api/jupiter/preview/cancel': return json(res, 200, await jupiterPreview.cancel(input));
          case '/api/conversions/start': return json(res, 200, await conversions.start(input));
          case '/api/conversions/batch': return json(res, 200, await conversions.startBatch(input));
          case '/api/conversions/corpus': return json(res, 200, await conversions.startCorpus(input));
          case '/api/conversions/cancel': return json(res, 200, await conversions.cancel(input));
          case '/api/conversions/pdf/rerun': return json(res, 200, await conversions.rerunPdfPage(input));
          case '/api/conversions/pdf/rerun-batch': return json(res, 200, await conversions.rerunPdfBatch(input));
          case '/api/conversions/pdf/enhance': return json(res, 200, await conversions.enhancePdfWithApi(input));
          case '/api/conversions/pdf/resume': return json(res, 200, await conversions.resumePdf(input));
          case '/api/conversions/pdf/relink': return json(res, 200, await conversions.relinkPdfSource(input));
          case '/api/search': {
            const query = String(input.query || '').trim();
            if (!query || query.length > 300) throw new Error('请输入 1–300 字的书名、作者或 ISBN');
            if (matching?.running) throw new Error('书单正在匹配，请完成或停止匹配后搜索');
            const { pageUrl } = input;
            if (pageUrl !== undefined && (typeof pageUrl !== 'string' || !pageUrl || pageUrl.length > 8192)) {
              throw new Error('搜索分页链接无效');
            }
            const page = Number(input.page || 1);
            if (!Number.isSafeInteger(page) || page < 1 || (!pageUrl && page > 1000)) throw new Error('页码无效');
            const filters = filtersFrom(input.filters);
            if (res.destroyed) return;
            const controller = new AbortController();
            const abort = () => controller.abort();
            res.once('close', abort);
            try {
              const result = await searchSite(query, filters, page, { pageUrl, signal: controller.signal });
              if (!controller.signal.aborted) return json(res, 200, result);
            } catch (error) {
              if (controller.signal.aborted) return;
              if (error.needsUser) return json(res, 400, {
                error: userFacingError(error), code: error.code, needsUser: true, noticeId: error.noticeId,
              });
              throw error;
            } finally {
              res.off('close', abort);
            }
            return;
          }
          case '/api/search/book-details': {
            if (res.destroyed) return;
            const controller = new AbortController();
            const abort = () => controller.abort();
            res.once('close', abort);
            try {
              const details = await provider.bookDetails(input.url, { signal: controller.signal });
              if (!controller.signal.aborted) return json(res, 200, { details });
            } catch (error) {
              if (!controller.signal.aborted) throw error;
            } finally {
              res.off('close', abort);
            }
            return;
          }
          case '/api/browser/session': {
            if (demo) return json(res, 200, { status: 'demo' });
            siteTrust.requireVerified(settings.site);
            if (accountCheckBusy() || settingsDependentRequests) return json(res, 200, { status: 'busy' });
            if (!provider.sessionPage() && await probeSavedAccount() === 'unreachable') {
              return json(res, 200, { status: 'unreachable' });
            }
            return json(res, 200, { status: await accountSessionStatus() });
          }
          case '/api/login':
            siteTrust.requireVerified(settings.site);
            return json(res, 200, await provider.login());
          case '/api/browser/search-notice':
            siteTrust.requireVerified(settings.site);
            return json(res, 200, { shown: await provider.showSearchNotice(input.noticeId) });
          case '/api/browser/check':
            siteTrust.requireVerified(settings.site);
            return json(res, 200, await provider.inspectSession());
          case '/api/diagnostics': return json(res, 200, await checkEnvironment({
            conversion: demo ? null : await conversions.availability(),
            settings, directory, demo, provider, siteVerified: siteTrust.inspect(settings.site).status === 'verified',
            busy: () => queue.busy || matching?.running || websiteBooklist?.running,
            failureStages: [
              ...(searchFailed ? ['search'] : []),
              ...queue.jobs.filter(job => job.status === 'failed').map(job => job.failureStage),
            ],
          }));
          case '/api/quota/check': {
            if (provider.active || provider.launching || provider.loginRequest) throw new Error('浏览器正在处理任务，请稍后检查额度');
            return json(res, 200, await provider.checkDownloadQuota());
          }
          case '/api/quota-recovery': {
            await updateQuotaSettings(() => quotaRecoverySettings(input));
            return json(res, 200, { settings, quotaRecovery: quotaRecovery.snapshot() });
          }
          case '/api/quota-recovery/wait': {
            await updateQuotaSettings(async () => {
              if (!queue.paused || queue.busy || provider.active || provider.launching || provider.loginRequest) throw new Error('请先暂停下载并等待当前操作结束');
              const version = queue.controlVersion;
              const options = quotaRecoverySettings({ quotaAutoResume: true, quotaCheckMinutes: input.quotaCheckMinutes ?? settings.quotaCheckMinutes });
              const result = await provider.checkDownloadQuota();
              if (result.available || !result.quota) throw new Error(result.available ? '网站额度已可用，请确认后直接继续下载' : result.message || '未读到明确额度，保持暂停');
              await queue.waitForQuotaRecovery(result.quota, version);
              return options;
            });
            return json(res, 200, { settings, queue: queue.snapshot() });
          }
          case '/api/settings': {
            if (savingSettings || settingsDependentRequests) return json(res, 409, { error: '请等待当前操作结束后修改设置' });
            if (queue.busy || provider.active || matching?.running || websiteBooklist?.running || (provider.launching && !startupSessionTask)) throw new Error('请等待当前搜索、书单读取或下载结束后修改设置');
            if (queue.jobs.some(j => j.status === 'queued')) throw new Error('请先完成或取消待下载任务，再修改设置');
            savingSettings = true;
            try {
              const site = input.site === undefined ? settings.site : siteUrl(input.site);
              const validateSite = () => {
                const offer = input.mirror;
                if (offer !== undefined && (!offer || offer.active !== settings.site || site === settings.site ||
                    !Number.isSafeInteger(offer.version) || !siteTrust.mirror(offer.from, site, offer.version))) {
                  throw new Error('站点或名单已变更，请重新检测。');
                }
                if (site !== settings.site) siteTrust.requireVerified(input.site);
              };
              validateSite();
              const browser = browserPreference(input.browser ?? settings.browser);
              const mode = browserMode(input.browserMode ?? settings.browserMode);
              const concurrency = downloadConcurrency(input.downloadConcurrency ?? settings.downloadConcurrency);
              const restoreSessionOnStart = input.restoreSessionOnStart ?? settings.restoreSessionOnStart;
              if (typeof restoreSessionOnStart !== 'boolean') throw new Error('请选择是否在启动时恢复登录会话');
              const downloadDirectory = await prepareDownloadDirectory(input.downloadDirectory ?? settings.downloadDirectory);
              if (site !== settings.site || browser !== settings.browser || mode !== settings.browserMode) {
                await stopStartupSessionCheck();
                await provider.close();
              }
              validateSite();
              const autoUpdateSites = input.autoUpdateSites ?? settings.autoUpdateSites ?? false;
              if (typeof autoUpdateSites !== 'boolean') throw new Error('请选择是否自动更新站点名单');
              const updateChanged = autoUpdateSites !== settings.autoUpdateSites;
              const updated = { ...settings, site, browser, browserMode: mode, restoreSessionOnStart, autoUpdateSites, downloadDirectory, downloadConcurrency: concurrency };
              // Keep the existing profile with the original site, even across restarts.
              if (!demo && site !== settings.site) updated.browserProfileSite ??= settings.site;
              await atomicJson(configFile, updated);
              settings = updated; directory = downloadDirectory; queue.setDirectory(directory); queue.setConcurrency(concurrency);
              if (updateChanged) scheduleSiteUpdate();
              quotaRecovery.configure();
              return json(res, 200, { settings });
            } finally {
              savingSettings = false;
            }
          }
          case '/api/queue/add': {
            if (!Array.isArray(input.books) || !input.books.length || input.books.length > 200) throw new Error('每次请选择 1–200 本书');
            return json(res, 200, await addBooks(input.books.map(b => validateBook(b, settings.site))));
          }
          case '/api/queue/action': {
            if (!['pause', 'resume', 'job-pause', 'job-resume', 'clear', 'clear-selected', 'cancel', 'retry', 'batch-pause', 'batch-resume', 'batch-cancel', 'batch-delete', 'batch-delete-selected', 'batch-cancel-delete'].includes(input.action)) throw new Error('无效的队列操作');
            await queue.action(input.action, input.id, input.ids); return json(res, 200, queue.snapshot());
          }
          case '/api/shutdown': {
            res.once('finish', () => void close('api').then(() => onShutdown(), onShutdown));
            json(res, 200, { message: '正在安全退出，任务记录会保留。需要使用时请重新打开 ZlibraryNo。' });
            return;
          }
          case '/api/booklist/parse': {
            if (typeof input.append === 'string') return json(res, 200, { text: appendBooklist(input.text, input.append) });
            return json(res, 200, { entries: parseBooklist(input.text || '') });
          }
          case '/api/booklist/completion/read': return json(res, 200, await completions.markRead(input.id));
          case '/api/booklist/completion/settings': return json(res, 200, await completions.setSystemEnabled(input.enabled));
          case '/api/library/known': {
            if (!Array.isArray(input.books) || input.books.length > 200) throw new Error('每次最多查询 200 个版本');
            return json(res, 200, { books: await library.known(input.books) });
          }
          case '/api/booklist/import': {
            if (websiteBooklist?.running) throw new Error('已有网站书单正在读取');
            const url = validateBooklistUrl(input.url, settings.site);
            const job = { id: randomUUID(), url, title: '正在读取网站书单', running: true, complete: false, books: [], pages: 0, message: '正在打开书单页面…', createdAt: new Date().toISOString() };
            websiteBooklist = job;
            importController = new AbortController();
            importTask = importWebsiteBooklist(job, importController).catch(error => { job.running = false; job.error = error.message; broadcast('booklist', job); });
            return json(res, 200, job);
          }
          case '/api/booklist/import-stop': importController?.abort(); return json(res, 200, { message: '正在停止书单读取，已读取的书籍会保留' });
          case '/api/booklist/download': {
            if (!websiteBooklist || websiteBooklist.running) throw new Error('请先读取书单，或停止读取后再下载');
            if (input.booklistId !== websiteBooklist.id) throw new Error('书单已更新，请刷新页面后重试');
            const ids = input.ids;
            if (!Array.isArray(ids) || !ids.length || ids.length > 5000) throw new Error('请选择要下载的书籍');
            const selected = new Set(ids);
            const books = websiteBooklist.books.filter(book => selected.has(book.id)).map(book => validateBook(book, settings.site));
            if (!books.length || books.length !== selected.size) throw new Error('部分书籍不属于当前书单，请重新选择');
            const result = await addBooks(books, { id: websiteBooklist.id, title: websiteBooklist.title, url: websiteBooklist.url, createdAt: websiteBooklist.createdAt });
            return json(res, 200, result);
          }
          case '/api/booklist/match': {
            if (matching?.running) throw new Error('已有书单正在匹配');
            const entries = parseBooklist(input.text || '').map(e => ({ ...e, status: 'pending', candidates: [] }));
            matching = { id: randomUUID(), running: true, cancelled: false, done: 0, filters: filtersFrom(input.filters), entries, createdAt: new Date().toISOString() };
            matchingTask = runMatching(matching).catch(e => { matching.error = e.message; matching.running = false; });
            return json(res, 200, matching);
          }
          case '/api/booklist/match-download': {
            if (!matching || matching.running || matching.id !== input.matchId) throw new Error('请先完成或停止当前书单匹配');
            if (!Array.isArray(input.books) || !input.books.length || input.books.length > 1600) throw new Error('每次请选择 1–1600 个版本');
            const candidates = new Map(matching.entries.flatMap(entry => (entry.candidates || []).map(book => [book.url, book])));
            const selected = [...new Set(input.books.map(book => book?.url))];
            if (selected.some(url => !candidates.has(url))) throw new Error('部分版本不属于当前书单');
            const books = selected.map(url => validateBook(candidates.get(url), settings.site));
            return json(res, 200, await addBooks(books, { id: matching.id, title: '本地导入书单', createdAt: matching.createdAt }));
          }
          case '/api/booklist/stop': if (matching) matching.cancelled = true; return json(res, 200, { message: '当前搜索结束后停止匹配' });
        }
      }
      if (req.method === 'GET' && url.pathname.startsWith('/api/library/covers/')) {
        const controller = new AbortController();
        res.once('close', () => controller.abort());
        const cover = await library.cover(decodeURIComponent(url.pathname.slice('/api/library/covers/'.length)), controller.signal);
        if (controller.signal.aborted) return;
        if (!cover) return json(res, 404, { error: '暂无书籍封面' });
        if (cover.source) {
          // Let Chromium load the original image under the same rules as search thumbnails.
          res.writeHead(302, { Location: cover.source, 'Cache-Control': 'no-store' });
          res.end();
          return;
        }
        const cacheControl = url.searchParams.get('v') === cover.version ? 'private, max-age=86400' : 'no-cache';
        res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Content-Length': cover.image.length, 'Cache-Control': cacheControl });
        res.end(cover.image);
        return;
      }
      if (req.method === 'GET' && url.pathname.startsWith('/api/library/files/')) {
        const entry = await library.resolve(decodeURIComponent(url.pathname.slice('/api/library/files/'.length)));
        if (!entry) return json(res, 404, { error: '本地书籍文件不存在' });
        const info = await stat(entry.file);
        res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': info.size, 'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(entry.filename)}` });
        await pipeline(createReadStream(entry.file), res);
        return;
      }
      if (req.method === 'GET' && url.pathname.startsWith('/api/files/')) {
        const id = decodeURIComponent(url.pathname.slice('/api/files/'.length));
        const job = queue.jobs.find(j => j.id === id && j.status === 'completed');
        const file = queue.filePath(job);
        if (!file) return json(res, 404, { error: '文件不存在' });
        const info = await stat(file);
        res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': info.size, 'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(job.filename)}` });
        await pipeline(createReadStream(file), res); return;
      }
      if (req.method === 'GET' && rendererAssets[url.pathname]) {
        const [file, type] = rendererAssets[url.pathname];
        const content = await readFile(path.join(root, 'public', file));
        res.writeHead(200, { 'Content-Type': type, 'Cache-Control': url.pathname === '/' ? 'no-store' : 'no-cache' });
        if (url.pathname === '/') {
          const page = content.toString('utf8').replace('data-theme="light"', 'data-theme="' + appearance.theme + '"');
          res.end(appearance.language === 'en' ? englishPage(page) : page);
        } else res.end(content);
        return;
      }
      json(res, 404, { error: '未找到请求的资源' });
    } catch (e) { if (res.destroyed) return; if (!res.headersSent) json(res, e.code === 'ENOENT' ? 404 : 400, { error: userFacingError(e) }); else res.destroy(); }
    finally { if (usesSettings) settingsDependentRequests--; }
  }
  const server = http.createServer((req, res) => {
    const request = handleRequest(req, res);
    requests.add(request);
    void request.then(() => requests.delete(request), error => {
      requests.delete(request);
      res.destroy(error);
    });
  });
  server.requestTimeout = 180000;
  let started;
  try {
    started = await startLocalServer(server, { port, directory, demo, workspace: root, profile });
    port = started.port;
    origin = `http://127.0.0.1:${port}`;
    diagnostics.record(started.reused ? 'reused' : 'ready', { port });
  } catch (error) {
    diagnostics.record('startup_failed', { code: error.code });
    diagnostics.close();
    throw error;
  }
  if (started.reused) diagnostics.close();
  else {
    await mcp.start(origin);
    mcp.downloads(queue.jobs);
    quotaRecovery.start();
    webdav.trigger('startup');
    const initialUpdate = scheduleSiteUpdate();
    if (hasSavedSettings) await initialUpdate;
    if (!demo && settings.restoreSessionOnStart && siteTrust.inspect(settings.site).status === 'verified'
        && (hasSavedSettings || (await stat(path.join(dataDir, 'browser-profile-chrome')).catch(() => null))?.isDirectory())
        && !accountCheckBusy() && !settingsDependentRequests) {
      probeSavedAccount();
    }
  }

  async function shutdown(reason) {
    if (started.reused) return;
    clearInterval(registryTimer);
    await backgroundUpdate;
    diagnostics.record('shutdown_requested', { reason });
    try {
      queue.closing = true;
      queue.paused = true;
      if (matching) matching.cancelled = true;
      importController?.abort();
      aiRequest.abort();
      mcpDownloads.close();
      mcp.disconnectAll();
      clearTimeout(queueEventTimer);
      for (const client of clients.keys()) client.end();
      const stopped = new Promise(resolve => server.close(() => resolve()));
      server.closeAllConnections();
      // Abort transfers before closing their browser and before joining the requests waiting on it.
      const queueStopped = queue.close();
      const browserStopped = provider.close({ shutdown: true });
      const results = await Promise.allSettled([queueStopped, browserStopped, quotaRecovery.close(), transfers.close(), savedSearch?.flush(),
        opds?.close(), calibreNoHandoff.close(), webdav.close(), importer.close(), conversions.close(), mcp.close(),
        jupiterPreview.close(), jupiterModel.close(), jupiterRuntime.close(), stopStartupSessionCheck(),
        importTask, matchingTask, ...requests, stopped]);
      const failures = results.filter(result => result.status === 'rejected').map(result => result.reason);
      if (failures.length) throw new AggregateError(failures, '未能安全关闭全部下载服务');
      diagnostics.record('shutdown_complete');
    } catch (error) {
      diagnostics.record('shutdown_failed', { code: error.code });
      throw error;
    } finally {
      diagnostics.close();
    }
  }
  function close(reason = 'host') {
    closing ??= Promise.resolve().then(() => shutdown(reason));
    return closing;
  }
  return {
    origin, reused: started.reused, get directory() { return directory; }, networkMessage: downloadNetwork.message, close, findCompletedFile,
    opds,
    exportMcpLog: filter => mcp.logs(filter, true),
    resolveLibraryFile: id => library.resolve(id),
    async resolveTrashableLibraryFile(id) {
      const file = await library.resolveTrashable(id, false);
      return booksInUse(new Set([id])) ? null : file;
    },
    koRecords,
    sendKOReader: transfers.sendKOReader,
    koBook: id => library.bookDetails(id),
    koTarget: webdav.readingTarget,
    koExchange: (digest, request) => webdav.reading(koRecords, digest, request),
    importLibraryBooks: importer.start,
    cancelLibraryImport: importer.cancel,
    async trashLibraryBook(id, expected, move) {
      const moved = await library.trash(id, expected, file => !closing && !booksInUse(new Set([id])) && move(file));
      if (moved) libraryChanged();
      return moved;
    },
    async markLibraryOpened(id) { await library.markOpened(id); libraryChanged(); },
    getCalibreNoHandoffDirectory: id => calibreNoHandoff.getDirectory(id),
    setCalibreNoHandoffDirectory: directory => calibreNoHandoff.setDirectory(directory),
    startWithRecycle: conversions.startWithRecycle,
    retryConversionSource: conversions.retrySource,
    resolveSavedBook: conversions.resolveSavedBook,
    selectLocalConversionFile: file => conversions.selectLocalFile(file),
    selectExportDirectory: directory => conversions.selectExportDirectory(directory),
    resolveExportDirectory: id => conversions.openableExportDirectory(id),
    booxTransferPage: () => transfers.booxPage(),
    async relinkLibraryFile(id, file) {
      const linked = await library.relink(id, file);
      if (linked && clients.size && !closing) broadcast('library', {});
      return linked;
    },
    isWorking: () => Boolean(opds?.isRunning() || queue.busy || provider.active || provider.launching || matching?.running || websiteBooklist?.running
      || importer.isWorking() || webdav.isWorking() || conversions.isWorking() || jupiterPreview.isWorking() || jupiterModel.isWorking() || requests.size),
  };
}

async function runCli() {
  const demo = process.argv.includes('--demo');
  const port = Number(process.env.PORT || 3210);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('PORT 必须为 1–65535');
  const exit = error => {
    if (error) console.error('Failed to finish safe shutdown:', error.message);
    process.exit(error ? 1 : 0);
  };
  const service = await startLibrary({ demo, port, autoUpdateSitesByDefault: true, onShutdown: exit });
  if (service.reused) console.log(`\n  ZlibraryNo 已在运行，直接使用现有服务：${service.origin}\n`);
  else console.log(`\n  ZlibraryNo${demo ? ' · 演示模式' : ''}\n  ${service.origin}\n  下载目录: ${service.directory}\n  ${service.networkMessage}\n  按 Ctrl+C 停止\n`);
  if (process.env.OPEN_BROWSER === '1') openBrowser(service.origin);
  if (!service.reused) {
    for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => void service.close(signal).then(() => exit(), exit));
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try { await runCli(); }
  catch (error) { console.error(error.message); process.exitCode = 1; }
}
