import path from 'node:path';
import { access } from 'node:fs/promises';
import { accessScreen } from './site-access.js';

export function browserPreference(value = 'chrome') {
  if (!['chrome', 'edge', 'auto'].includes(value)) throw new Error('请选择 Chrome、Edge 或自动选择浏览器');
  return value;
}

export function browserCandidates(preference = 'chrome', env = process.env) {
  browserPreference(preference);
  const chrome = [
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
    env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, 'Google/Chrome/Application/chrome.exe'),
    '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
  ].filter(Boolean).map(executablePath => ({ executablePath, name: 'Chrome', profile: 'browser-profile-chrome' }));
  const edge = [
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
    env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, 'Microsoft/Edge/Application/msedge.exe'),
    '/usr/bin/microsoft-edge', '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'
  ].filter(Boolean).map(executablePath => ({ executablePath, name: 'Edge', profile: 'browser-profile' }));
  if (env.BROWSER_PATH) return [{ executablePath: env.BROWSER_PATH, name: '自定义浏览器', profile: 'browser-profile-custom' }];
  return preference === 'chrome' ? chrome : preference === 'edge' ? edge : [...chrome, ...edge];
}

export async function resolveBrowser(preference, { env = process.env, exists = access } = {}) {
  for (const candidate of browserCandidates(preference, env)) {
    try { await exists(candidate.executablePath); return candidate; } catch {}
  }
  throw new Error(env.BROWSER_PATH ? 'BROWSER_PATH 指定的浏览器不存在，请检查路径' : `未找到${preference === 'edge' ? ' Edge' : preference === 'chrome' ? ' Chrome' : ' Chrome 或 Edge'}，请安装浏览器或在站点设置中更改浏览器选择`);
}

export function pageAccessProblem(title = '', body = '', url, httpStatus) {
  const screen = accessScreen(title, body, httpStatus);
  if (screen === 'verification') return { code: 'SITE_VERIFICATION_REQUIRED', message: '网站需要浏览器验证，已保留当前页面。请在 Chrome / Edge 中手动完成，保持窗口打开，然后重试。' };
  if (screen === 'rate-limited') return { code: 'SITE_RATE_LIMITED', message: '站点暂时限制访问频率，请稍后再试，避免连续刷新。' };
  if (screen === 'denied') {
    return { code: 'SITE_ACCESS_DENIED', message: '站点拒绝了本次访问。请用普通浏览器打开同一首页对照，稍后在「设置 → 账号」重新连接。' };
  }
  if (httpStatus === 401 || /^\/(?:[a-z]{2}(?:-[a-z]{2})?\/)?(?:login|signin|sign-in|auth)(?:\/|$)/i.test(new URL(url).pathname)) {
    return { code: 'LOGIN_REQUIRED', message: '网站要求登录，请在应用打开的浏览器中登录后重试。' };
  }
  return null;
}
