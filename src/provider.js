import { extractBooksDom } from './book-extract.js';
import { extractBookDetailsDom } from './book-details.js';
import { adjacentSearchPages, openSearchPage, readStableSearch, sameSearchPath, searchPageUrl } from './search-page.js';
import { chromium } from 'playwright-core';
import { mkdir, writeFile, stat, unlink } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { redirectOrigin } from './site-trust.js';
import { buildSearchUrl, validateBookUrl } from './utils.js';
import { demoBooks } from './demo.js';
import { resolveBrowser, pageAccessProblem } from './browser-config.js';
import { findDownloadButton } from './download-link.js';
import { bookFilename, publishDownload } from './download-name.js';
import { validateBooklistUrl } from './booklist.js';
import { booklistPageState, booklistResponseInfo, readBooklistResponse, booklistResponseDiagnostic, booklistDomDiagnostic, booklistApiCursor, fetchBooklistApiPage, booklistApiRecords } from './booklist-pagination.js';
import { watchDownload, observeBrowserDownload } from './download-watch.js';
import { interceptBookFile } from './book-transfer.js';
import { downloadHttp, isDownloadNetworkError, discardPartial, readPartial, checkBrowserFile } from './http-download.js';
import { atDownloadStage } from './download-errors.js';
import { downloadWithBrowserStream } from './browser-stream-download.js';
import { waitForDownloadStart } from './download-start.js';
import { TaskLimiter } from './task-limiter.js';
import { downloadLimitOnPage, downloadLimitFromText, dailyQuotaFromText, extractDownloadLimitNotice } from './download-limit.js';
import { findExistingDownload } from './existing-download.js';
import { createSiteNavigation } from './site-navigation.js';

const reconnectStates = new Set(['denied', 'unreachable', 'rate-limited']);
const accountMessages = {
  denied: '站点拒绝了本次访问。请用普通浏览器打开同一首页对照，稍后再试。',
  'rate-limited': '站点暂时限制访问频率，请稍后再试，避免连续刷新。',
  unreachable: '登录页面暂不可用，请检查网络或稍后再试。',
  verification: '请在专用浏览器中完成网站验证，保持窗口打开。',
  'login-required': '请在专用浏览器中登录，保持窗口打开后返回应用。',
  'logged-in': '当前页面已确认登录，可以返回应用。',
};

async function settleBrowserCleanup(work, timeoutMs = 2000) {
  let timer;
  await Promise.race([
    work.catch(() => {}),
    new Promise(resolve => { timer = setTimeout(resolve, timeoutMs); }),
  ]);
  clearTimeout(timer);
}

async function closePage(page) {
  if (page && !page.isClosed()) await settleBrowserCleanup(page.close());
}

async function pageTargetId(context, page) {
  const session = await context.newCDPSession(page);
  try { return (await session.send('Target.getTargetInfo')).targetInfo.targetId; }
  finally { await settleBrowserCleanup(session.detach()); }
}

function browserClosingError() {
  return new Error('浏览器正在关闭，请稍后重试');
}

async function navigateToBookDetail(page, navigate) {
  // Chromium aborts the navigation on HTTP 204 before goto or reload can return the response.
  let empty = false;
  const onResponse = response => {
    if (response.status() !== 204) return;
    const request = response.request();
    if (request.isNavigationRequest() && request.frame() === page.mainFrame()) empty = true;
  };
  page.on('response', onResponse);
  let response;
  try { response = await navigate(); }
  catch (error) { if (!empty) throw error; }
  finally { page.off('response', onResponse); }
  if (empty || response?.status() === 204) {
    throw Object.assign(new Error('该版本详情页无内容，暂无法下载。请返回搜索结果选择其他版本。'), { httpStatus: 204 });
  }
  return response;
}

export class LibraryProvider {
  sessionProbePage = null;
  sessionProbeFailed = false;
  searchNotice = null;
  searchAccess = null;

  constructor({ getSettings, dataDir, demo, headless = false, siteTrust, downloadFetch }) {
    Object.assign(this, { getSettings, dataDir, demo, headless, siteTrust, downloadFetch });
    this.context = null;
    this.launching = null;
    this.active = 0;
    this.recoveryPage = null;
    this.browserName = '';
    this.sessionMessage = '';
    this.pageCreation = Promise.resolve();
    this.browserTransfers = new TaskLimiter(1);
    this.chromeTransfers = new TaskLimiter(() => Math.min(2, this.getSettings().downloadConcurrency || 1));
    this.booklistRetryDelays = [1500, 3000, 6000, 10000, 15000];
    this.visible = false;
    this.visibleBounds = null;
  }

  runBrowserTransfer(task, signal) { return this.browserTransfers.run(task, signal); }
  transferHttp(options) { return downloadHttp(options); }
  readPartial(directory, key) { return readPartial(directory, key); }
  discardPartial(directory, key) { return discardPartial(directory, key); }
  runChromeTransfer(task, signal) { return this.chromeTransfers.run(task, signal); }

  backgroundMode() { return !this.headless && (this.getSettings().browserMode || 'background') === 'background'; }

  async hideWindowWithSession(session, targetId) {
    const { windowId } = await session.send('Browser.getWindowForTarget', targetId ? { targetId } : {});
    const { bounds } = await session.send('Browser.getWindowBounds', { windowId });
    const onScreen = Number.isFinite(bounds.left) && Number.isFinite(bounds.top) && bounds.left > -10000 && bounds.top > -10000;
    if (onScreen && bounds.width > 0 && bounds.height > 0) this.visibleBounds = { left: bounds.left, top: bounds.top, width: bounds.width, height: bounds.height };
    if (bounds.windowState !== 'normal') await session.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'normal' } });
    await session.send('Browser.setWindowBounds', { windowId, bounds: { left: -32000, top: -32000, width: 1280, height: 900 } });
    await session.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'minimized' } });
    this.visible = false;
  }

  async hideWindow(page) {
    if (this.headless || !page || page.isClosed()) return false;
    let session;
    try {
      session = await this.context.newCDPSession(page);
      await this.hideWindowWithSession(session);
      return true;
    } catch { return false; }
    finally { await session?.detach().catch(() => {}); }
  }

  async showWindow(page) {
    if (this.headless || !page || page.isClosed()) return false;
    let session;
    try {
      session = await this.context.newCDPSession(page);
      const { windowId } = await session.send('Browser.getWindowForTarget');
      await session.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'normal' } });
      const fallback = { left: 60, top: 55, width: 1050, height: 760 };
      await session.send('Browser.setWindowBounds', { windowId, bounds: this.visibleBounds || fallback });
      const { bounds } = await session.send('Browser.getWindowBounds', { windowId });
      if (bounds.windowState === 'minimized' || bounds.left <= -10000 || bounds.top <= -10000) {
        await session.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'normal' } });
        await session.send('Browser.setWindowBounds', { windowId, bounds: fallback });
      }
      this.visible = true;
      return true;
    } catch { return false; }
    finally { await session?.detach().catch(() => {}); }
  }

  async operationPage(context, forceBackground = false) {
    if (this.closed || this.closing) throw browserClosingError();
    if (this.headless || (!forceBackground && !this.backgroundMode())) {
      const page = await context.newPage();
      try {
        await this.siteNavigation?.protect(page);
        if (!this.headless && !this.visible) await this.showWindow(page);
        return page;
      } catch (error) { await closePage(page); throw error; }
    }
    const create = this.pageCreation.then(async () => {
      if (this.closed || this.closing) throw browserClosingError();
      const anchor = context.pages().find(page => !page.isClosed()) || await context.newPage();
      let session, targetId, page, abandonTarget = false;
      try {
        session = await context.newCDPSession(anchor);
        const target = Promise.resolve().then(async () => {
          const { targetId: id } = await session.send('Target.createTarget', { url: 'about:blank', background: true });
          if (abandonTarget) await settleBrowserCleanup(session.send('Target.closeTarget', { targetId: id }));
          else targetId = id;
          return id;
        });
        const match = context.waitForEvent('page', {
          timeout: forceBackground ? 5000 : 30000,
          predicate: async candidate => {
            // Another download can produce its own popup before this tab is ready.
            const wanted = await target;
            return await pageTargetId(context, candidate).catch(() => null) === wanted;
          },
        });
        [page] = await Promise.all([match, target]);
        if (this.closed || this.closing) throw browserClosingError();
        await this.siteNavigation?.protect(page);
        if (!this.visible) {
          await this.hideWindowWithSession(session, targetId);
          this.sessionMessage = `${this.browserName} 正在后台运行；搜索、书单读取和下载不会主动弹出窗口。`;
        }
        return page;
      } catch (error) {
        abandonTarget = true;
        if (page) await closePage(page);
        else if (targetId) await settleBrowserCleanup(session.send('Target.closeTarget', { targetId }));
        throw error;
      } finally { if (session) await settleBrowserCleanup(session.detach()); }
    });
    this.pageCreation = create.catch(() => {});
    return create;
  }

  profileDirectory(profile) {
    const { site, browserProfileSite } = this.getSettings();
    if (!browserProfileSite || site === browserProfileSite) return path.join(this.dataDir, profile);
    return path.join(this.dataDir, profile + '-sites', createHash('sha256').update(site).digest('hex').slice(0, 32));
  }

  async browser(interactive = false, forceBackground = false) {
    this.siteTrust?.requireVerified(this.getSettings().site);
    if (this.closed || this.closing) throw browserClosingError();
    if (this.launching) await this.launching;
    if (this.closed || this.closing) throw browserClosingError();
    if (this.context && interactive && this.active && !this.visible) throw new Error('正在搜索或下载，请等待完成后打开登录浏览器');
    if (this.context) return this.context;
    this.launching = (async () => {
      const selected = await resolveBrowser(this.getSettings().browser || 'chrome');
      if (this.closed || this.closing) throw browserClosingError();
      const background = !this.headless && !interactive && (forceBackground || this.backgroundMode());
      this.context = await chromium.launchPersistentContext(this.profileDirectory(selected.profile), { executablePath: selected.executablePath, headless: this.headless, args: background ? ['--start-minimized', '--window-position=-32000,-32000', '--window-size=1280,900', '--no-first-run', '--no-default-browser-check'] : [], acceptDownloads: true, downloadsPath: path.join(this.dataDir, 'transfers'), viewport: { width: 1280, height: 900 }, locale: 'zh-CN', ...(this.siteTrust && { serviceWorkers: 'block' }), ...(forceBackground ? { timeout: 10000 } : {}) });
      this.browserName = selected.name;
      this.sessionProbeFailed = false;
      this.visible = !background && !this.headless;
      this.sessionMessage = background ? `${selected.name} 正在后台运行；搜索、书单读取和下载不会主动弹出窗口。` : '浏览器已打开；请在独立窗口中登录，搜索和下载将共用此会话。';
      const context = this.context;
      context.on('close', () => {
        if (this.context !== context) return;
        this.context = this.siteNavigation = this.loginPage = this.recoveryPage = this.sessionProbePage = null;
        this.searchNotice = this.searchAccess = null;
        this.sessionMessage = '浏览器已关闭，已保存的会话可在下次打开时使用。';
      });
      if (this.closed || this.closing) return context;
      if (this.siteTrust) {
        try {
          const from = this.getSettings().site;
          this.siteNavigation = await createSiteNavigation(context, url => {
            try { return from === this.siteTrust.requireVerified(this.getSettings().site) && new URL(url).origin === from; }
            catch { return false; }
          }, url => {
            if (this.context !== context || this.closing || from !== this.getSettings().site) return;
            const target = redirectOrigin(from, url);
            const offer = target && this.siteTrust.mirror?.(from, target);
            if (!offer && !this.mirror) return;
            this.mirror = offer ? { ...offer, id: ++this.mirrorId } : undefined;
            this.onMirror?.();
          });
        } catch (error) { await context.close().catch(() => {}); throw error; }
      }
      if (background) await this.hideWindow(context.pages()[0]);
      return context;
    })();
    try {
      const context = await this.launching;
      if (this.closed || this.closing || this.context !== context) throw browserClosingError();
      return context;
    } finally { this.launching = null; }
  }

  login() {
    // The toolbar, sidebar and settings share one in-flight login.
    this.loginRequest ??= this.openLogin().finally(() => { this.loginRequest = null; });
    return this.loginRequest;
  }

  async openLogin() {
    if (this.demo) return { message: '演示模式不需要登录' };
    this.mirror = undefined;
    const context = await this.browser(true);
    const site = this.getSettings().site;
    const existing = [this.recoveryPage, this.loginPage, this.sessionProbePage]
      .find(page => page && !page.isClosed() && new URL(page.url()).origin === site);
    // A starting search or transfer can own a still-blank tab.
    const page = existing || (!this.active && context.pages().find(tab => tab.url() === 'about:blank')) || await context.newPage();
    let status;
    try {
      await this.siteNavigation?.protect(page);
      // Restore the dedicated window during the user gesture, before a slow navigation.
      if (!this.headless) {
        await this.showWindow(page);
        await page.bringToFront();
      }
      // Only a user action may retry a failed document. Never reload a form,
      // a pending verification or the last search/download URL.
      if (existing) status = await this.accountPageStatus(page, site).catch(() => 'unconfirmed');
      if (!existing || reconnectStates.has(status)) {
        if (this.recoveryPage === page) this.recoveryPage = null;
        const response = await page.goto(site, { waitUntil: 'domcontentloaded', timeout: 45000 });
        status = await this.accountPageStatus(page, site, response?.status?.()).catch(() => 'unconfirmed');
      }
      if (new URL(page.url()).origin !== site) throw new Error('登录页面跳转到了其他站点。请核对站点地址。');
    } catch (error) {
      const blocked = this.siteNavigation?.wasBlocked(page);
      await closePage(page);
      if (blocked) throw new Error('已拦截登录页面跳转。请在「账号」核对目标地址。');
      this.sessionProbeFailed = true;
      throw error;
    }
    // A challenge tab is closed after a successful retry. Keep the account tab.
    if (this.recoveryPage !== page || !this.loginPage || this.loginPage.isClosed()) this.loginPage = page;
    this.sessionProbeFailed = false;
    await this.showWindow(page);
    await page.bringToFront();
    this.visible = true;
    this.sessionMessage = accountMessages[status] || `已打开 ${this.browserName}。请在专用浏览器中核对账号状态。`;
    return { status, message: this.sessionMessage };
  }

  async checkPage(page, httpStatus) {
    const body = (await page.locator('body').innerText()).slice(0, 20000);
    const problem = pageAccessProblem(await page.title(), body, page.url(), httpStatus);
    if (problem) throw Object.assign(new Error(problem.message), {
      code: problem.code, needsUser: true, ...(httpStatus === 429 && { httpStatus }),
    });
  }

  mirrorId = 0;
  sessionStatus() {
    const offer = this.mirror;
    if (offer && (offer.from !== this.getSettings().site ||
        !this.siteTrust.mirror(offer.from, offer.target, offer.version))) this.mirror = undefined;
    return { open: !!this.context, browser: this.browserName, message: this.sessionMessage, mirror: this.mirror,
      searchAccess: this.searchAccess };
  }

  async restoreSession(signal) {
    if (this.demo || signal?.aborted || this.launching || this.active || this.sessionPage()) return;
    const { site, browser } = this.getSettings();
    const initialContext = this.context;
    let page;
    const abort = () => { void closePage(page); };
    try {
      const { profile } = await resolveBrowser(browser || 'chrome');
      const saved = await stat(this.profileDirectory(profile)).catch(error => {
        if (error.code !== 'ENOENT') throw error;
        return null;
      });
      if (!saved?.isDirectory() || signal?.aborted || this.context !== initialContext || this.launching || this.sessionPage()) return;
      const context = await this.browser(false, true);
      if (signal?.aborted || context !== this.context || this.getSettings().site !== site) return;
      page = await this.operationPage(context, true);
      signal?.addEventListener('abort', abort, { once: true });
      if (signal?.aborted) return;
      // goto() can describe an intermediate 503 even when the site has already
      // replaced it with a signed-in homepage. Only re-read the page, never replay a request.
      const response = await page.goto(site, { waitUntil: 'domcontentloaded', timeout: 12000 }).catch(error => {
        if (!/net::ERR_ABORTED|interrupted by another navigation/i.test(error.message)) throw error;
      });
      const initialStatus = response?.status?.() ?? (response?.ok() ? 200 : 503);
      const deadline = performance.now() + 3500;
      let status;
      for (let attempt = 0; attempt < 9; attempt++) {
        if (signal?.aborted || context !== this.context || this.getSettings().site !== site || page.isClosed()) return;
        if (this.siteNavigation?.wasBlocked(page)) throw new Error('站点跳转已拦截');
        try {
          status = await this.accountPageStatus(page, site, initialStatus);
        } catch (error) {
          if (error.name !== 'TimeoutError' && !/execution context was destroyed|cannot find context|navigation/i.test(error.message)) throw error;
          status = 'no-page';
        }
        if (status === 'logged-in' || status === 'denied' || status === 'rate-limited' ||
            (initialStatus !== 503 && !['no-page', 'unconfirmed'].includes(status))) break;
        if (performance.now() >= deadline || attempt === 8) break;
        await delay(400, undefined, { signal });
      }
      if (signal?.aborted || context !== this.context || this.getSettings().site !== site) return;
      if (status === 'unreachable' || status === 'no-page' || new URL(page.url()).origin !== site) {
        throw new Error('无法核验登录页面');
      }
      this.sessionProbeFailed = false;
      this.sessionProbePage = page;
    } catch {
      if (!signal?.aborted) {
        this.sessionProbeFailed = true;
        this.sessionMessage = '暂时无法核验已保存的登录会话，可打开专用浏览器重新检查。';
        return 'unreachable';
      }
    } finally {
      signal?.removeEventListener('abort', abort);
      if (this.sessionProbePage !== page) await closePage(page);
    }
  }

  sessionPage() {
    if (!this.context) return;
    const site = this.getSettings().site;
    // A refused search says nothing about the account on the home page.
    const pages = [this.recoveryPage, this.loginPage, this.sessionProbePage,
      ...this.context.pages().filter(page => page !== this.searchNotice?.page)];
    return pages.find(candidate => candidate && !candidate.isClosed() && new URL(candidate.url()).origin === site);
  }

  async diagnoseSession() {
    if (this.active || this.launching || this.loginRequest) return 'busy';
    if (!this.context) return 'not-open';
    const page = this.sessionPage();
    if (!page) return this.sessionProbeFailed ? 'unreachable' : 'no-page';
    return this.accountPageStatus(page, this.getSettings().site);
  }

  async accountPageStatus(page, site, initialStatus) {
    const snapshot = await page.locator('body').evaluate((body) => ({
      title: document.title,
      text: (body.innerText || '').slice(0, 20000),
      url: document.URL,
      httpStatus: performance.getEntriesByType('navigation')[0]?.responseStatus,
      loginForm: Boolean(body.querySelector('form[action*="login"] input[type="password"], form[action*="signin"] input[type="password"]')),
      signOut: [...body.querySelectorAll('a[href], form[action]')].some(element => {
        try {
          const url = new URL(element.href || element.action, document.URL);
          return url.origin === location.origin && /\/(?:logout|signout)(?:\/|$)/i.test(url.pathname);
        } catch { return false; }
      }),
    }), null, { timeout: 2000 });
    const current = new URL(snapshot.url);
    if (current.origin !== site) return 'no-page';
    const httpStatus = snapshot.httpStatus || initialStatus;
    const problem = pageAccessProblem(snapshot.title, snapshot.text, snapshot.url, httpStatus);
    if (problem?.code === 'SITE_VERIFICATION_REQUIRED') return 'verification';
    if (problem?.code === 'SITE_ACCESS_DENIED') return 'denied';
    if (problem?.code === 'SITE_RATE_LIMITED') return 'rate-limited';
    if (problem?.code === 'LOGIN_REQUIRED' || snapshot.loginForm) return 'login-required';
    if (httpStatus >= 400) return 'unreachable';
    return snapshot.signOut ? 'logged-in' : 'unconfirmed';
  }

  async inspectSession() {
    if (this.loginRequest || this.active || this.launching) return { message: '浏览器正在处理任务，请稍后再检查。' };
    if (!this.context) return { message: '尚未打开登录浏览器，请先点击右上角的登录按钮。' };
    const page = this.sessionPage();
    if (!page) return { message: '浏览器中没有当前站点页面，请先打开登录浏览器。' };
    const status = await this.accountPageStatus(page, this.getSettings().site);
    if (status === 'logged-in' || status === 'unconfirmed') {
      const limit = await downloadLimitOnPage(page);
      if (limit) { this.sessionMessage = '网站当前下载额度已用完；检查页面不会改变队列状态。'; return { ...this.sessionStatus(), downloadLimit: { code: limit.code, quota: limit.quota } }; }
    }
    this.sessionMessage = accountMessages[status] || '当前页面无法确认登录状态，请在专用浏览器中核对。';
    return this.sessionStatus();
  }

  async checkDownloadQuota({ signal } = {}) {
    if (this.demo) return { available: false, message: '演示模式不检查真实网站额度' };
    if (signal?.aborted) throw new Error('额度检查已停止');
    const context = await this.browser();
    this.active++;
    let page;
    const abort = () => { void closePage(page); };
    try {
      page = await this.operationPage(context);
      signal?.addEventListener('abort', abort, { once: true });
      if (signal?.aborted) throw new Error('额度检查已停止');
      await page.setExtraHTTPHeaders({ 'Cache-Control': 'no-cache' });
      const response = await page.goto(this.getSettings().site, { waitUntil: 'domcontentloaded', timeout: 30000 });
      if (!response?.ok()) return { available: false, message: '网站暂时无法访问，保持暂停' };
      if (new URL(page.url()).origin !== new URL(this.getSettings().site).origin) return { available: false, message: '网站跳转到其他站点，未确认额度恢复，保持暂停' };
      await this.checkPage(page);
      if (/\/(?:login|signin|auth)(?:[/?#]|$)/i.test(page.url())) return { available: false, message: '需要重新登录，保持暂停' };
      if (await page.locator('form[action*="login"] input[type="password"], form[action*="signin"] input[type="password"]').count()) return { available: false, message: '需要重新登录，保持暂停' };
      await page.waitForFunction(() => /(?:每日限额|每日下载(?:限额|次数)|daily(?:\s+downloads?)?\s+limit)/i.test(document.body?.textContent || ''), undefined, { timeout: 8000 }).catch(() => {});
      const text = await page.evaluate(extractDownloadLimitNotice);
      const quota = dailyQuotaFromText(text);
      if (signal?.aborted) throw new Error('额度检查已停止');
      if (downloadLimitFromText(text)) return { available: false, quota, message: '每日下载额度仍已用完，继续等待' };
      return { available: !!quota && quota.used < quota.limit, quota, message: quota ? '已读取每日下载额度' : '未读到明确的每日额度，保持暂停；请检查登录或验证状态' };
    } finally { signal?.removeEventListener('abort', abort); await closePage(page); this.active--; }
  }

  async holdForUser(page, error) {
    if (!error.needsUser || !page || page.isClosed()) return false;
    if (this.recoveryPage && this.recoveryPage !== page && !this.recoveryPage.isClosed()) return false;
    this.recoveryPage = page;
    if (this.backgroundMode()) {
      this.sessionMessage = this.visible ? error.message : `${error.message} 浏览器仍保持在后台，请点击“打开登录浏览器”处理。`;
    } else {
      this.sessionMessage = error.message;
      await page.bringToFront().catch(() => {});
    }
    return true;
  }

  // Keep at most one notice separate from the tab used for a login or challenge.
  // Only the opaque handle leaves this process, never the site's reference or URL.
  holdSearchNotice(page, error) {
    this.searchAccess = error.code === 'SITE_ACCESS_DENIED' ? 'denied' : 'rate-limited';
    if (this.searchAccess === 'denied') {
      error.message = '站点拒绝了本次搜索。请保留参考编号和发生时间，联系站点复核。无需反复登录。';
    }
    this.sessionMessage = error.message;
    if (!page || page.isClosed() || new URL(page.url()).origin !== this.getSettings().site) return false;
    const previous = this.searchNotice;
    if (previous && previous.page !== page && !previous.page.isClosed() && previous.page.url() === previous.url) return false;
    this.searchNotice = { id: randomUUID(), page, url: page.url(), status: this.searchAccess };
    error.noticeId = this.searchNotice.id;
    return true;
  }

  async showSearchNotice(id) {
    const notice = this.searchNotice;
    if (!notice || notice.id !== id || !this.context || this.closing) return false;
    const { page, url, status } = notice;
    const site = this.getSettings().site;
    const current = () => this.searchNotice === notice && !page.isClosed() && page.url() === url && new URL(url).origin === site;
    if (!current() || await this.accountPageStatus(page, site).catch(() => null) !== status || !current()) return false;
    if (!this.headless && !await this.showWindow(page)) return false;
    if (!current()) return false;
    return page.bringToFront().then(() => true, () => false);
  }

  async search(query, filters, pageNumber = 1, { pageUrl, signal } = {}) {
    const base = this.getSettings().site;
    const initial = new URL(buildSearchUrl(base, query, filters, pageNumber));
    const requested = pageUrl === undefined ? initial : searchPageUrl(pageUrl, initial);
    if (!requested) throw new Error('搜索分页链接无效，请重新搜索。');
    const target = requested.href;
    signal?.throwIfAborted();
    if (this.demo) {
      const books = demoBooks(base).filter(b => (!query || `${b.title} ${b.author}`.toLowerCase().includes(query.toLowerCase())) && (!filters.format || b.format === filters.format) && (!filters.language || b.language === filters.language) && (!filters.yearFrom || +b.year >= +filters.yearFrom) && (!filters.yearTo || +b.year <= +filters.yearTo));
      return { books: pageNumber === 1 ? books : [], page: pageNumber, hasNext: false, source: 'demo' };
    }
    this.active++;
    let page, retained = false;
    const abort = () => { void closePage(page); };
    signal?.addEventListener('abort', abort, { once: true });
    try {
      const context = await this.browser();
      signal?.throwIfAborted();
      let navigate = true;
      let loginRequired = false;
      const pending = [this.recoveryPage, this.searchNotice?.page].find(tab => tab && !tab.isClosed() && tab.url() === target);
      if (!this.loginRequest && pending) {
        page = pending;
        if (page === this.recoveryPage) this.recoveryPage = null;
        if (page === this.searchNotice?.page) this.searchNotice = null;
        const status = await this.accountPageStatus(page, base).catch(() => 'unconfirmed');
        navigate = reconnectStates.has(status);
        loginRequired = status === 'login-required';
      } else {
        page = await this.operationPage(context);
      }
      signal?.throwIfAborted();
      const response = navigate ? await openSearchPage(page, target, signal) : null;
      if (new URL(page.url()).origin !== initial.origin) throw new Error('搜索页面跳转到了其他站点，请检查站点地址。');
      await this.checkPage(page, loginRequired ? 401 : response?.status?.());
      if (!sameSearchPath(new URL(page.url()), initial)) throw new Error('搜索页面发生跳转，请重新搜索。');
      if (response && !response.ok()) {
        const status = response.status();
        const hint = status >= 500 ? '书源暂时无法服务，稍后重试。' : '请检查站点地址或登录状态。';
        throw new Error(`网站返回 HTTP ${status}。${hint}`);
      }
      const result = await readStableSearch(page, signal);
      const landing = new URL(page.url());
      if (landing.origin === initial.origin && !sameSearchPath(landing, initial)) await this.checkPage(page);
      if (!sameSearchPath(landing, initial)) throw new Error('搜索页面发生跳转，请重新搜索。');
      signal?.throwIfAborted();
      const { books } = result;
      if (!books.length && !result.noResults) await this.checkPage(page);
      if (!books.length && !result.noResults) throw new Error('未能识别搜索结果。请检查网页是否加载完成、登录或验证后重试。');
      this.mirror = undefined;
      this.searchAccess = null;
      this.sessionMessage = '搜索成功，正在使用当前浏览器会话。';
      const pagination = adjacentSearchPages(result.pageLinks, landing, initial, pageNumber);
      const warning = books.length && result.incomplete ? '网页结果尚未完整载入，已显示可读取的书籍。' : '';
      return { books, page: pageNumber, ...pagination, source: 'website', incomplete: result.incomplete, warning };
    } catch (error) {
      signal?.throwIfAborted();
      if (this.siteNavigation?.wasBlocked(page)) throw new Error('搜索页面跳转到了其他站点，请检查站点地址。');
      retained = error.code === 'SITE_ACCESS_DENIED' || error.code === 'SITE_RATE_LIMITED'
        ? this.holdSearchNotice(page, error)
        : await this.holdForUser(page, error);
      throw error;
    } finally {
      signal?.removeEventListener('abort', abort);
      if (signal?.aborted && this.recoveryPage === page) this.recoveryPage = null;
      if (!retained || signal?.aborted) await closePage(page);
      this.active--;
    }
  }

  async bookDetails(value, { signal } = {}) {
    const base = this.getSettings().site;
    const target = validateBookUrl(value, base);
    signal?.throwIfAborted();
    if (this.demo) {
      const book = demoBooks(base).find(item => item.id === target.pathname);
      return book ? { authors: [book.author] } : {};
    }
    this.active++;
    let page;
    const abort = () => { void closePage(page); };
    const sameBook = () => {
      const current = new URL(page.url());
      return current.origin === target.origin && /^\/book\//.test(current.pathname)
        && current.pathname.split('/')[2] === target.pathname.split('/')[2];
    };
    signal?.addEventListener('abort', abort, { once: true });
    try {
      const context = await this.browser(false, true);
      signal?.throwIfAborted();
      page = await this.operationPage(context, true);
      signal?.throwIfAborted();
      page.on('download', download => { void download.cancel().catch(() => {}); });
      const response = await navigateToBookDetail(page, () => page.goto(target.href, { waitUntil: 'domcontentloaded', timeout: 15000 }));
      if (new URL(page.url()).origin !== target.origin) throw new Error('书籍详情跳转到了其他站点。');
      await this.checkPage(page, response?.status?.());
      if (!sameBook()) throw new Error('书籍详情发生跳转。请回到搜索结果重试。');
      const details = await page.evaluate(extractBookDetailsDom);
      if (!sameBook()) throw new Error('书籍详情发生跳转。请回到搜索结果重试。');
      if (response && !response.ok() && (response.status() !== 503 || !Object.keys(details).length)) {
        throw new Error(`书籍详情返回 HTTP ${response.status()}。请稍后重试。`);
      }
      return details;
    } catch (error) {
      signal?.throwIfAborted();
      if (error.httpStatus === 204) return {};
      if (error.code === 'SITE_ACCESS_DENIED' || error.code === 'SITE_RATE_LIMITED') throw error;
      if (error.needsUser) throw new Error('请打开登录浏览器，检查网站登录或验证状态后重试。');
      throw error;
    } finally {
      signal?.removeEventListener('abort', abort);
      await closePage(page);
      this.active--;
    }
  }

  async importBooklist(value, { signal, onProgress }) {
    const url = validateBooklistUrl(value, this.getSettings().site);
    if (signal.aborted) throw new Error('已停止读取书单');
    if (this.demo) {
      const books = demoBooks(this.getSettings().site);
      const slug = decodeURIComponent(new URL(url).pathname.split('/').filter(Boolean).at(-1) || '').replace(/\.html?$/i, '');
      const title = slug || '演示网站书单';
      onProgress({ title, books, pages: 1 }); return { title, books, pages: 1 };
    }
    const context = await this.browser(); this.active++;
    let page, retained = false;
    const stop = () => { void closePage(page); };
    signal.addEventListener('abort', stop, { once: true });
    const target = new URL(url);
    const checkBooklistLocation = () => {
      const current = new URL(page.url());
      if (current.origin !== target.origin || current.pathname !== target.pathname) throw new Error('书单页面发生跳转，请确认书单可访问并已登录');
    };
    const all = new Map(); let title = '网站书单', pages = 0, pageDepth = 1, apiCursor = null, finishedAfterDom = false, sourceTotal = null;
    const complete = () => ({ title: title.trim(), books: [...all.values()], pages, sourceTotal,
      warning: sourceTotal !== null && sourceTotal !== all.size ? `网站标示 ${sourceTotal} 条，实际返回 ${all.size} 本。已读取至分页末尾；数量差异来自网站返回结果，不能保证未返回的条目可访问。` : '' });
    const recoveryAttempts = new Map();
    try {
      if (signal.aborted) throw new Error('已停止读取书单');
      page = await this.operationPage(context);
      if (signal.aborted) throw new Error('已停止读取书单');
      let response = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 });
      await this.checkPage(page, response?.status?.());
      checkBooklistLocation();
      const booklistRoot = page.locator('.booklist-main .readlist-view').first();
      if (response && !response.ok()) {
        // The site sometimes returns 503 while still rendering a complete, usable booklist page.
        const usable = await booklistRoot.waitFor({ state: 'attached', timeout: 3000 }).then(() => true).catch(() => false);
        if (!usable) throw new Error(`书单返回 HTTP ${response.status()}，请检查网站连接${[401, 403].includes(response.status()) ? '及访问权限' : '，稍后可重试读取'}`);
      }
      await booklistRoot.waitFor({ state: 'attached', timeout: 12000 });
      await page.waitForLoadState('load', { timeout: 10000 }).catch(() => {});
      title = await page.locator('.booklist-header__title-value').first().textContent().catch(() => null) || (await page.title()).split(/—|\|/)[0].trim();
      const listId = target.pathname.split('/')[2];
      booklistLoop: for (let round = 0; round < 1500; round++) {
        if (signal.aborted) throw new Error('已停止读取书单');
        await this.checkPage(page);
        const result = await page.evaluate(extractBooksDom, { booklist: true });
        for (const book of result.books) {
          const bookUrl = new URL(book.url);
          if (bookUrl.origin !== target.origin || !/^\/book\//.test(bookUrl.pathname)) continue;
          book.id = bookUrl.pathname; all.set(book.id, book);
        }
        pages = Math.max(pages, pageDepth);
        onProgress({ title: title.trim(), books: [...all.values()], pages });
        if (all.size >= 5000) throw new Error('书单已读取 5000 本，达到单次上限；可下载已读取部分');
        if (finishedAfterDom) return complete();
        const more = page.locator('.booklist-main .page-load-more').first();
        if (!apiCursor) {
          if (!await more.count()) return complete();
          if (!await more.isVisible()) await more.waitFor({ state: 'visible', timeout: 2000 }).catch(() => {});
          if (!await more.isVisible()) return complete();
        }
        const before = (await page.evaluate(booklistPageState)).count;
        let loaded, loadError;
        try {
          if (apiCursor) {
            const raw = await page.evaluate(fetchBooklistApiPage, { ...apiCursor, timeoutMs: this.booklistPageTimeoutMs || 30000 });
            loaded = { ok: () => raw.status >= 200 && raw.status < 300, status: () => raw.status, text: async () => raw.text, url: () => apiCursor.url };
          } else {
            const pending = page.waitForResponse(r => new URL(r.url()).pathname.startsWith(`/papi/booklist/${listId}/get-books/`), { timeout: 25000 });
            [loaded] = await Promise.all([pending, more.click({ timeout: 10000 })]);
          }
          if (loaded.ok()) {
            const responseText = await readBooklistResponse(loaded, this.booklistPageTimeoutMs || 30000);
            const info = booklistResponseInfo(responseText);
            if (process.env.BOOKLIST_DIAGNOSTICS === '1') console.log('BOOKLIST_RESPONSE', JSON.stringify({ before, books: all.size, info, shape: booklistResponseDiagnostic(responseText) }));
            if (info.error) throw new Error(`分页接口返回错误：${info.error}，已保留读取结果`);
            if (info.pagination?.totalItems !== null && info.pagination?.totalItems !== undefined) sourceTotal = info.pagination.totalItems;
            if (apiCursor && info.pagination?.current !== apiCursor.page) throw new Error('分页接口未推进到指定页，已保留读取结果');
            if (info.emptyEnd) { pages = Math.max(pages, info.pagination?.current || pages); return complete(); }
            if (apiCursor || info.emptyPage) {
              if (!info.pagination || (!info.pagination.lastPage && !info.pagination.nextPage)) throw new Error('后续分页缺少有效的页码信息，已保留读取结果');
              const records = booklistApiRecords(responseText, url);
              const htmlBooks = records.html ? (await page.evaluate(extractBooksDom, { html: records.html })).books : [];
              const returnedBooks = [...records.books, ...htmlBooks];
              if (returnedBooks.length !== records.expected) throw new Error('后续分页的部分书籍无法识别，已保留读取结果');
              for (const book of returnedBooks) {
                const bookUrl = new URL(book.url);
                if (bookUrl.origin !== target.origin || !/^\/book\//.test(bookUrl.pathname)) throw new Error('后续分页返回了无效书籍链接，已保留读取结果');
                book.id = bookUrl.pathname; all.set(book.id, book);
              }
              if (all.size >= 5000) throw new Error('书单已读取 5000 本，达到单次上限；可下载已读取部分');
              pages = Math.max(pages, info.pagination.current); pageDepth = info.pagination.current;
              if (info.pagination.lastPage) return complete();
              const request = apiCursor || { method: loaded.request().method(), body: loaded.request().postData(), headers: await loaded.request().allHeaders() };
              apiCursor = booklistApiCursor(loaded.url(), request, info.pagination.current, info.pagination.nextPage);
              await page.waitForTimeout(this.headless ? 0 : 600);
              continue booklistLoop;
            }
            try {
              await page.waitForFunction(booklistPageState, { before, requireGrowth: info.requireGrowth }, { timeout: this.booklistPageTimeoutMs || 30000 });
            } catch (error) {
              if (error.name !== 'TimeoutError') throw error;
              if (process.env.BOOKLIST_DIAGNOSTICS === '1') console.log('BOOKLIST_DOM_TIMEOUT', JSON.stringify(await page.evaluate(booklistDomDiagnostic).catch(() => null)));
              throw Object.assign(new Error('分页响应已收到，但书籍内容未正常更新，已保留读取结果'), { code: 'BOOKLIST_PAGE_TIMEOUT' });
            }
            finishedAfterDom = Boolean(info.pagination?.lastPage);
          }
        } catch (error) { loadError = error; }
        if (loadError || !loaded?.ok()) {
          const status = loaded?.status();
          const transient = (status >= 300 && status <= 399)
            || [408, 425, 429].includes(status)
            || (status >= 500 && status <= 599)
            || loadError?.code === 'BOOKLIST_PAGE_TIMEOUT'
            || /Timeout/i.test(loadError?.name || loadError?.message || '');
          const checkpoint = `${all.size}:${pageDepth}`;
          const attempt = recoveryAttempts.get(checkpoint) || 0;
          if (!transient || attempt >= this.booklistRetryDelays.length) {
            if (loadError) throw loadError;
            if (status) throw new Error(`加载后续书籍失败（HTTP ${status}），已保留读取结果`);
            throw loadError || new Error('加载后续书籍失败，已保留读取结果');
          }
          recoveryAttempts.set(checkpoint, attempt + 1);
          const delay = this.booklistRetryDelays[attempt];
          const reason = loadError?.code === 'BOOKLIST_PAGE_TIMEOUT' ? '分页页面更新超时' : status ? `HTTP ${status}` : '分页请求超时';
          onProgress({
            title: title.trim(),
            books: [...all.values()],
            pages,
            message: `网站暂时出现${reason}，${Math.ceil(delay / 1000)} 秒后重新载入并续读（${attempt + 1}/${this.booklistRetryDelays.length}）…`,
          });
          await page.waitForTimeout(delay);
          if (signal.aborted) throw new Error('已停止读取书单');
          response = await page.reload({ waitUntil: 'domcontentloaded', timeout: 45000 });
          await this.checkPage(page);
          checkBooklistLocation();
          await booklistRoot.waitFor({ state: 'attached', timeout: 12000 });
          await page.waitForLoadState('load', { timeout: 10000 }).catch(() => {});
          pageDepth = 1; apiCursor = null; finishedAfterDom = false;
          continue booklistLoop;
        }
        pageDepth++;
        await new Promise(resolve => setTimeout(resolve, this.headless ? 0 : 600));
      }
      throw new Error('书单加载次数达到上限，已保留读取结果');
    } catch (error) {
      if (signal.aborted) throw new Error('已停止读取书单');
      retained = await this.holdForUser(page, error); throw error;
    } finally { signal.removeEventListener('abort', stop); this.active--; if (!retained) await closePage(page); }
  }

  async download(book, directory, signal, onProgress, resumeKey) {
    const staged = path.join(directory, '.' + randomUUID() + '.part');
    let published;
    try {
      const result = await this.transferBook(book, directory, signal, onProgress, staged, resumeKey);
      if (result.reused) {
        await discardPartial(directory, resumeKey).catch(() => {});
        return result;
      }
      const { bytes } = result;
      published = await publishDownload(staged, result.filename, bytes, signal);
      signal.throwIfAborted();
      onProgress(this.demo ? '演示文件已保存' : {
        state: 'completed', message: '文件已保存', receivedBytes: bytes, totalBytes: bytes, percent: 100,
      });
      signal.throwIfAborted();
      await discardPartial(directory, resumeKey).catch(() => {});
      signal.throwIfAborted();
      return { filename: published.filename, bytes };
    } catch (error) {
      await published?.rollback();
      throw atDownloadStage(error, 'saving');
    } finally {
      await unlink(staged).catch(() => {});
    }
  }

  async transferBook(book, directory, signal, onProgress, staged, resumeKey) {
    try {
      if (this.siteTrust && !this.demo) validateBookUrl(book.url, this.siteTrust.requireVerified(this.getSettings().site));
      await mkdir(directory, { recursive: true });
      if (signal.aborted) throw new Error('已取消');
      if (!this.demo) {
        const existing = await findExistingDownload(directory, book);
        if (existing) {
          onProgress({ state: 'completed', message: '文件已存在，已跳过下载', receivedBytes: existing.bytes, totalBytes: existing.bytes, percent: 100 });
          return existing;
        }
      }
      if (this.demo) {
        const text = `演示下载占位文件（不是电子书）\n${book.title}\n${book.author}\n此文件仅用于验证下载队列和保存流程。\n`;
        await writeFile(staged, text, { flag: 'wx' });
        return { filename: bookFilename(book, '', { demo: true }), bytes: Buffer.byteLength(text) };
      }
    } catch (error) { throw atDownloadStage(error, 'saving'); }
    const context = await this.browser().catch(error => { throw atDownloadStage(error, 'starting'); });
    this.active++;
    let stage = 'starting';
    let page, download, saveTask, watch, nativeProgress, retained = false, fileRequest, directRoute, chromeFallback = false;
    const cancel = () => { download?.cancel().catch(() => {}); void closePage(page); };
    signal.addEventListener('abort', cancel, { once: true });
    try {
      if (signal.aborted) throw new Error('已取消');
      page = await this.operationPage(context);
      if (signal.aborted) throw new Error('已取消');
      const response = await navigateToBookDetail(page, () => page.goto(book.url, { waitUntil: 'domcontentloaded', timeout: 45000 }));
      const initialLimit = await downloadLimitOnPage(page);
      if (initialLimit) throw initialLimit;
      await this.checkPage(page, response?.status?.());
      await page.waitForLoadState('load', { timeout: 10000 }).catch(() => {});
      let button;
      try { button = await findDownloadButton(page, { timeoutMs: 15000 }); }
      catch (error) {
        const limit = await downloadLimitOnPage(page);
        if (limit) throw limit;
        if (response?.status() !== 503) throw error;
        await page.waitForTimeout(1500);
        const refreshed = await navigateToBookDetail(page, () => page.reload({ waitUntil: 'domcontentloaded', timeout: 45000 }));
        const refreshedLimit = await downloadLimitOnPage(page);
        if (refreshedLimit) throw refreshedLimit;
        await this.checkPage(page, refreshed?.status?.());
        await page.waitForLoadState('load', { timeout: 10000 }).catch(() => {});
        button = await findDownloadButton(page, { timeoutMs: 15000 });
      }
      // Start download-response monitoring only after the usable detail page is ready.
      // The site may render a valid detail page with an anomalous HTTP 503 status.
      const requestHeaders = {
        'user-agent': await page.evaluate(() => navigator.userAgent),
        'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8',
        referer: page.url(),
      };
      // Queue jobs own a stable checkpoint and can take over a same-site
      // download before Chrome starts its native download manager.
      if (resumeKey) {
        fileRequest = interceptBookFile({
          context, page, site: book.url, referer: page.url(), signal, headers: requestHeaders, onProgress, fetchImpl: this.downloadFetch,
          transfer: options => this.transferHttp({
            ...this.downloadTimeouts, ...options, destination: staged, resumeKey, onProgress,
          }),
        });
        await button.evaluate(link => {
          link.target = '_self';
          link.removeAttribute('download');
        });
      }
      const standalone = Promise.withResolvers();
      let armDirectRoute = false;
      directRoute = fileRequest?.handler ?? (async route => {
        const request = route.request();
        if (armDirectRoute && request.isNavigationRequest() && new URL(request.url()).origin !== new URL(book.url).origin) {
          armDirectRoute = false;
          standalone.resolve({ url: request.url(), headers: request.headers() });
          await route.abort('aborted').catch(() => {});
          return;
        }
        await route.fallback().catch(() => {});
      });
      await page.route('**/*', directRoute);
      nativeProgress = await observeBrowserDownload(context, page);
      onProgress('正在排队等待请求文件…');
      const outcome = await this.runBrowserTransfer(async () => {
        if (signal.aborted) throw new Error('已取消');
        const limit = await downloadLimitOnPage(page);
        if (limit) throw limit;
        watch = watchDownload(context, page, { ...this.downloadTimeouts, checkLimit: tab => downloadLimitOnPage(tab, { allowCounter: false }) });
        // Directory-wide file polling cannot associate a GUID with this book.
        // In particular, a late download from a timed-out attempt can otherwise
        // make a new request incorrectly display "saving" and someone else's bytes.
        armDirectRoute = true;
        fileRequest?.arm();
        await this.siteNavigation?.allowFileTransfer(page);
        onProgress('正在请求文件…');
        return waitForDownloadStart({
          page, context, signal, watch, directTransfer: fileRequest?.result ?? standalone.promise,
          timeoutMs: this.downloadTimeouts?.startTimeoutMs,
          trigger: () => button.click({ noWaitAfter: true, timeout: 120000 }),
        }).catch(error => { throw fileRequest?.startFailure(error) ?? error; });
      }, signal);
      download = outcome.download;
      if (signal.aborted) { await download?.cancel(); throw new Error('已取消'); }
      onProgress('正在传输文件…');
      watch.startTransfer();
      const suggested = download?.suggestedFilename() || '';
      if (/\.(html?|aspx?|php)$/i.test(suggested)) throw new Error('网站返回了网页而非电子书，请检查登录或下载额度');
      await page.unroute('**/*', directRoute).catch(() => {}); directRoute = null;
      stage = 'transferring';
      let info;
      if (outcome.direct) {
        Object.assign(requestHeaders, outcome.direct.headers || {});
        for (const name of Object.keys(requestHeaders)) if (!['accept', 'accept-language', 'cookie', 'referer', 'user-agent'].includes(name.toLowerCase())) delete requestHeaders[name];
        await watch.dispose(); watch = null;
        let directFailure;
        try {
          if (outcome.direct.error) throw outcome.direct.error;
          saveTask = outcome.direct.task ?? this.transferHttp({ url: outcome.direct.url, destination: staged, headers: requestHeaders, signal, onProgress });
          info = await saveTask;
        } catch (error) {
          if (outcome.direct.fileResponse || error.partial || !isDownloadNetworkError(error) || signal.aborted) throw error;
          directFailure = error;
        }
        if (!info) {
          chromeFallback = true;
          const code = directFailure?.cause?.cause?.code || directFailure?.cause?.code || directFailure?.code;
          const diagnostic = /^[A-Z][A-Z0-9_]{1,80}$/.test(code || '') ? code : '网络连接异常';
          onProgress(`直连失败（${diagnostic}），正在排队通过 Chrome 稳定传输文件…`);
          if (process.env.DOWNLOAD_DIAGNOSTICS === '1') console.log('DOWNLOAD_DIRECT_FALLBACK', JSON.stringify({ host: new URL(outcome.direct.url).hostname, code: diagnostic }));
          info = await this.runChromeTransfer(async () => {
            if (signal.aborted) throw new Error('已取消');
            saveTask = downloadWithBrowserStream({
              context,
              page,
              url: outcome.direct.url,
              destination: staged,
              signal,
              onProgress: update => onProgress(typeof update === 'string' ? update : { ...update, transfer: 'browser', resumable: false }),
              timeouts: this.downloadTimeouts,
            });
            return saveTask;
          }, signal);
        }
      } else {
        onProgress({ state: 'inProgress', message: '正在通过浏览器兼容模式传输…', transferStarted: true,
          transfer: 'browser', resumable: false, receivedBytes: 0, totalBytes: 0, percent: null });
        nativeProgress.follow(download, update => {
          watch.progress(update);
          if (update.state !== 'canceled') onProgress(update);
        });
        saveTask = download.saveAs(staged);
        await watch.race(saveTask);
        const failure = await watch.race(download.failure());
        if (failure) throw new Error(failure);
        stage = 'saving';
        info = await stat(staged);
      }
      if (!info.size) throw new Error('下载的文件为空');
      if (download || chromeFallback) await checkBrowserFile(staged, info.size);
      return { filename: bookFilename(book, suggested), bytes: info.size };
    } catch (error) {
      const failure = atDownloadStage(watch?.error || error, stage);
      await fileRequest?.close();
      await download?.cancel().catch(() => {});
      await saveTask?.catch(() => {});
      if (signal.aborted) throw new Error('已取消');
      if (/Target page, context or browser has been closed/.test(failure.message)) {
        const phase = chromeFallback ? 'Chrome 兜底传输' : '下载页面处理';
        throw atDownloadStage(new Error(`${phase}期间页面意外关闭，文件未保存（原始错误：${failure.message}）。请重新打开登录浏览器后重试。`), failure.downloadStage);
      }
      if (page && !page.isClosed() && failure.needsUser && this.siteNavigation) {
        await this.siteNavigation.protect(page).catch(() => closePage(page));
      }
      retained = await this.holdForUser(page, failure);
      if (/Timeout/.test(failure.name)) throw atDownloadStage(new Error('下载等待超时：请在登录浏览器中检查额度、验证页面或下载按钮是否跳转到其他页面'), failure.downloadStage);
      throw failure;
    } finally {
      if (directRoute) await page?.unroute('**/*', directRoute).catch(() => {});
      await fileRequest?.close();
      await nativeProgress?.dispose();
      await watch?.dispose();
      signal.removeEventListener('abort', cancel);
      this.active--;
      if (!retained) await closePage(page);
    }
  }

  close({ shutdown = false } = {}) {
    this.mirror = undefined;
    if (shutdown) this.closed = true;
    if (this.closing) return this.closing;
    const launching = this.launching;
    this.closing = Promise.resolve().then(async () => {
      const context = this.context ?? await launching?.catch(() => null);
      await context?.close();
      if (this.context === context) this.context = null;
    }).finally(() => { this.closing = null; });
    return this.closing;
  }
}
