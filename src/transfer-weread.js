import path from 'node:path';
import { chromium } from 'playwright-core';
import { resolveBrowser } from './browser-config.js';

export const WEREAD_URL = 'https://weread.qq.com/web/shelf';
const uploadUrl = 'https://weread.qq.com/web/upload';
const origin = new URL(WEREAD_URL).origin;
const fileInput = 'input[type="file"]';
const loginPrompt = '使用微信扫一扫登录';
const pageTimeout = 15000;
const importTimeout = 30000;
const successText = /^(?:导入成功|(?:书籍|文件)导入成功|导入完成|已成功导入(?:书架)?|(?:已|成功)加入书架)[。！!]?$/u;
const failureText = /^(?:(?:书籍|文件)?(?:上传|导入)失败|(?:文件)?格式不支持|不支持(?:该|此)文件格式|(?:已)?超出(?:上传|导入)限额)(?:[，。：:！!].*)?$/u;

function officialPage(page) {
  return new URL(page.url()).origin === origin;
}

function uploadPage(page) {
  const url = new URL(page.url());
  return url.origin === origin && /^\/web\/upload\/?$/.test(url.pathname);
}

function fallback(message = '请在微信读书的「传书到手机」页面手动选择 EPUB。') {
  return { status: 'manual', message, url: WEREAD_URL };
}

async function openUploadPage(page) {
  if (officialPage(page) && (await page.locator('body').innerText()).includes(loginPrompt)) return 'login_required';

  if (!uploadPage(page)) {
    await page.goto(uploadUrl, { waitUntil: 'load', timeout: pageTimeout });
    if (!officialPage(page)) return 'manual';
    if (!uploadPage(page)) {
      // Logged-out visits to /web/upload redirect to the homepage. The shelf's official entry opens the QR dialog.
      await page.goto(WEREAD_URL, { waitUntil: 'load', timeout: pageTimeout });
      if (!officialPage(page)) return 'manual';
      const entry = page.getByRole('button', { name: '传书到手机', exact: true });
      await entry.click({ timeout: 6000 });
    }
  }

  const state = await page.waitForFunction(({ expectedOrigin, selector, prompt }) => {
    if (location.origin !== expectedOrigin) return 'manual';
    if (document.body?.innerText.includes(prompt)) return 'login_required';
    if (/^\/web\/upload\/?$/.test(location.pathname) && document.querySelector(selector)) return 'ready';
    return false;
  }, { expectedOrigin: origin, selector: fileInput, prompt: loginPrompt }, { timeout: 6000, polling: 200 });
  return state.jsonValue();
}

function loginRequired() {
  return { status: 'login_required', message: '请在已打开的微信读书窗口扫码登录，完成后回到本程序重试。', url: WEREAD_URL };
}

async function watchImport(page, previousText) {
  const state = await page.waitForFunction(({ expectedOrigin, previousText, success, failure }) => {
    if (location.origin !== expectedOrigin) return 'unconfirmed';
    const lines = (document.body?.innerText || '').split('\n').map(line => line.trim()).filter(Boolean);
    const previous = new Set(previousText);
    const current = lines.filter(line => !previous.has(line));
    const failurePattern = new RegExp(failure, 'u');
    const successPattern = new RegExp(success, 'u');
    if (current.some(line => failurePattern.test(line))) return 'rejected';
    return current.some(line => successPattern.test(line)) ? 'imported' : false;
  }, { expectedOrigin: origin, previousText, success: successText.source, failure: failureText.source }, { timeout: importTimeout, polling: 250 });
  return state.jsonValue();
}

export function createWereadTransfer({ dataDir, getBrowser = () => 'auto' }) {
  let context;
  let opening;
  let uploadTab;
  let tabDisposition = 'idle';
  let queued = Promise.resolve();
  let closing;

  function serialize(work) {
    const operation = queued.then(() => {
      if (closing) throw new Error('程序正在退出');
      return work();
    });
    queued = operation.catch(() => {});
    return operation;
  }

  async function browserTab() {
    if (!context) {
      const browser = await resolveBrowser(getBrowser());
      if (closing) throw new Error('程序正在退出');
      opening = chromium.launchPersistentContext(path.join(dataDir, 'weread', browser.profile), {
        executablePath: browser.executablePath, headless: false, locale: 'zh-CN', timeout: pageTimeout,
      });
      try {
        const opened = await opening;
        context = opened;
        opened.on('close', () => {
          if (context === opened) {
            context = undefined;
            uploadTab = undefined;
          }
        });
      } finally { opening = undefined; }
    }
    if (closing) throw new Error('程序正在退出');
    if (tabDisposition === 'finished') {
      if (uploadTab && !uploadTab.isClosed()) await uploadTab.close().catch(() => {});
      uploadTab = undefined;
    }
    if (!uploadTab || uploadTab.isClosed() || tabDisposition === 'unconfirmed') {
      uploadTab = context.pages().find(page => page.url() === 'about:blank') || await context.newPage();
      tabDisposition = 'idle';
    }
    await uploadTab.bringToFront();
    return uploadTab;
  }

  async function prepare() {
    const page = await browserTab();
    const state = await openUploadPage(page);
    return { page, state };
  }

  return {
    test() {
      return serialize(async () => {
        try {
          const { state } = await prepare();
          if (state === 'ready') return { status: 'ready', message: '微信读书已登录，传书页可用。' };
          if (state === 'login_required') return loginRequired();
        } catch {
          if (closing) throw new Error('程序正在退出');
        }
        return fallback('未能打开微信读书的上传表单。请检查浏览器和网络，或打开官网手动传书。');
      });
    },

    send(_target, file) {
      if (file.format !== 'EPUB') throw new Error('微信读书自动传书目前支持 EPUB 文件');
      return serialize(async () => {
        let attached = false;
        try {
          const { page, state } = await prepare();
          if (state === 'login_required') return loginRequired();
          if (state !== 'ready') return fallback();
          const previousText = (await page.locator('body').innerText()).split('\n').map(line => line.trim()).filter(Boolean);
          const inputs = await page.locator(fileInput).elementHandles();
          // Bind to the verified page's file input so navigation cannot retarget the local file to another origin.
          if (inputs.length !== 1 || !uploadPage(page)) return fallback();
          const accept = (await inputs[0].getAttribute('accept') || '').toLowerCase().split(',').map(value => value.trim()).filter(Boolean);
          if (accept.length && !accept.some(value => ['.epub', 'application/epub+zip', 'application/*', '*/*'].includes(value))) {
            return fallback('当前微信读书页面没有提供 EPUB 上传选项，请检查官网的文件格式要求。');
          }
          if (closing) throw new Error('程序正在退出');
          tabDisposition = 'unconfirmed';
          attached = true;
          await inputs[0].setInputFiles(file.file, { timeout: 6000 });
          const result = await watchImport(page, previousText);
          if (result === 'imported' || result === 'rejected') tabDisposition = 'finished';
          if (result === 'imported') return { status: 'imported', message: '微信读书已确认导入，请到书架或「我的文档」查看。' };
          if (result === 'rejected') return { status: 'failed', message: '微信读书页面报告上传或导入失败，请查看传书窗口。' };
        } catch {
          if (!attached) {
            if (closing) throw new Error('程序正在退出');
            return fallback('未能准备微信读书上传表单，请打开官网手动选择 EPUB。');
          }
        }
        return { status: 'unconfirmed', message: '微信读书传书结果待确认，请查看已打开的传书页及微信读书书架，再决定是否重试。' };
      });
    },

    close() {
      closing ??= Promise.resolve(opening).catch(() => {}).then(() => context?.close().catch(() => {}));
      return closing;
    },
  };
}
