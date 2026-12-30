import { downloadLimitError, downloadLimitFromText } from './download-limit.js';
import { accessScreen } from './site-access.js';

// The site can already be counting the current download. Only an explicit
// limit notice (not a full counter) should stop the file the user just chose.
export function downloadNoticeError(text, status) {
  const limit = downloadLimitFromText(text, status, { allowCounter: false });
  if (limit) return limit;
  if (status === 429) return downloadHttpError(status);
  const title = text.match(/<title[^>]*>(.*?)<\/title>/is)?.[1];
  const screen = accessScreen(title, text.replace(/<[^>]+>/g, ' '));
  if (screen === 'denied') return Object.assign(Error('站点拒绝了本次访问。请用普通浏览器打开同一首页对照，稍后在「设置 → 账号」重新连接。'), { code: 'SITE_ACCESS_DENIED' });
  if (screen === 'verification') return Object.assign(Error('下载需要网站验证，请在专用浏览器中完成验证后重试。'), { code: 'SITE_VERIFICATION_REQUIRED' });
  if (/<input\b[^>]*\btype\s*=\s*["']?password\b/i.test(text)) return Object.assign(Error('网站要求登录，请在应用打开的浏览器中登录后重试。'), { code: 'LOGIN_REQUIRED' });
}

const retryableStatuses = new Set([410, 502, 503, 504, 522]);
const failureStages = new Set(['starting', 'transferring', 'saving']);
const fileSystemCalls = new Set(['open', 'write', 'rename', 'mkdir', 'stat', 'fsync', 'close']);

// Keep protocol details for retry decisions, never expose navigation logs or URLs in the UI.
export function userFacingError(error) {
  const message = String(error?.message || '操作失败，请重试。');
  if (error?.code === 'ENOSPC') return '磁盘空间不足，请清理空间或更改保存目录。';
  if (!/net::ERR_|^page\.(?:goto|reload|waitForNavigation):|^browserContext\.|^locator\.\w+:/i.test(message)) return message;
  if (/ERR_(?:CERT_|SSL_)/i.test(message)) return '无法验证站点的安全连接，请检查设备时间和站点地址。';
  if (/ERR_NAME_NOT_RESOLVED/i.test(message)) return '无法解析站点地址，请检查网络和「设置 → 账号」中的站点地址。';
  if (/ERR_INTERNET_DISCONNECTED/i.test(message)) return '网络已断开，请恢复网络后重试。';
  if (/timeout|timed_out/i.test(message)) return '网站响应超时，请检查网络后重试。';
  if (/has been closed/i.test(message)) return '专用浏览器已关闭，请重新打开后重试。';
  return '站点连接中断，请检查网络或前往「设置 → 诊断」检查运行环境。';
}

export function downloadFailureStage(error) {
  const stage = error?.downloadStage;
  return failureStages.has(stage) ? stage : undefined;
}

export function atDownloadStage(error, stage) {
  const failure = error instanceof Error ? error : new Error(String(error));
  if (!downloadFailureStage(failure)) {
    failure.downloadStage = fileSystemCalls.has(failure.syscall) ? 'saving' : stage;
  }
  return failure;
}

export function downloadHttpStatus(error) {
  return Number(error?.httpStatus) || Number(error?.message?.match(/下载服务器返回 HTTP (\d{3})\b/)?.[1]) || 0;
}

export function isRetryableDownloadHttpError(error) {
  return retryableStatuses.has(downloadHttpStatus(error));
}

// Keep status and wording consistent for HTTP, browser navigation and CDP.
export function downloadHttpError(status) {
  if (status === 429) return downloadLimitError('request-limit', { httpStatus: status });
  if (status === 206) return Object.assign(new Error('下载服务器返回 HTTP 206，仅收到文件的一部分。请重新获取下载链接后重试。'), { httpStatus: status });
  const reasons = { 410: '下载链接已失效', 502: '网关错误', 503: '服务暂时不可用', 504: '网关超时', 522: '网站源站连接超时' };
  const advice = status === 522 ? '网站加速节点连接源站超时，请等待网站恢复后重试。' : status === 410 ? '请重新获取下载链接，或选择其他版本。' : status >= 500 ? '请稍后重试，或选择其他版本。' : '请检查登录状态、下载额度及该书是否仍可下载。';
  const message = `下载服务器返回 HTTP ${status}（${reasons[status] || '请求失败'}）。${advice}其他书籍会继续下载。`;
  return Object.assign(new Error(message), { httpStatus: status });
}
