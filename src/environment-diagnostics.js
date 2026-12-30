import { randomUUID } from 'node:crypto';
import { open, statfs, unlink } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { release } from 'node:os';
import path from 'node:path';
import { resolveBrowser } from './browser-config.js';
import { downloadFailureStage } from './download-errors.js';
import { siteUrl } from './utils.js';

const { version: appVersion } = createRequire(import.meta.url)('../package.json');
const MiB = 1024n * 1024n;
const labels = { browser: '浏览器可用性', site: '站点连接', session: '账号会话', directory: '目录写入权限', space: '磁盘剩余空间' };
const statusLabels = { ok: '正常', issue: '需处理', unknown: '未能确认', skipped: '已跳过' };
const stageLabels = { search: '搜索', starting: '下载启动', transferring: '文件传输', saving: '文件保存' };
const sessionChecks = {
  'not-open': ['unknown', 'SESSION_NOT_OPEN', '尚未打开专用浏览器。', '打开登录浏览器，完成登录后重新检查。'],
  'no-page': ['unknown', 'SESSION_NO_PAGE', '专用浏览器没有当前站点页面。', '打开登录浏览器并切到当前站点。'],
  unreachable: ['unknown', 'SESSION_UNREACHABLE', '暂时无法连接站点，登录状态尚未确认。', '检查网络后重新检查登录状态。'],
  'logged-in': ['ok', 'SESSION_LOGGED_IN', '当前站点页面显示已登录。'],
  'login-required': ['issue', 'SESSION_LOGIN_REQUIRED', '页面要求登录。', '在专用浏览器中登录后重新检查。'],
  verification: ['issue', 'SESSION_VERIFICATION_REQUIRED', '页面要求完成验证。', '在专用浏览器中完成网站验证。'],
  denied: ['issue', 'SESSION_ACCESS_DENIED', '站点拒绝了专用浏览器的访问，无法判断账号状态。', '用普通浏览器打开同一首页对照。若同样被拒，请保留参考编号并联系站点。若能打开，请在「账号」重新连接。'],
  'rate-limited': ['issue', 'SESSION_RATE_LIMITED', '专用浏览器收到 HTTP 429。', '请等待访问限制解除，避免连续刷新。'],
  busy: ['unknown', 'SESSION_BUSY', '专用浏览器正在处理任务。', '任务结束后重新检查。'],
  unconfirmed: ['unknown', 'SESSION_UNCONFIRMED', '当前页面无法确认登录状态。', '在专用浏览器中核对账号状态。'],
};

function result(id, status, code, detail, action) {
  return { id, label: labels[id], status, statusLabel: statusLabels[status], code, detail, ...(action ? { action } : {}) };
}

function errorCode(error) {
  return error?.cause?.code || error?.code;
}

export async function checkDirectoryWritable(directory) {
  const probe = path.join(directory, `.zlibrary-write-test-${randomUUID()}.tmp`);
  const handle = await open(probe, 'wx');
  try { await handle.close(); }
  finally { await unlink(probe); }
}

export async function probeSite(site, { fetchImpl = fetch, timeoutMs = 5000 } = {}) {
  const signal = AbortSignal.timeout(timeoutMs);
  const response = await fetchImpl(siteUrl(site), { method: 'HEAD', redirect: 'manual', credentials: 'omit', signal });
  return response.status;
}

async function browserCheck(preference, findBrowser, provider) {
  try {
    const { name } = await findBrowser(preference);
    const browser = ['Chrome', 'Edge'].includes(name) ? name : '已配置的浏览器';
    // Only report an already-running browser. Never launch a browser or read its profile.
    let version;
    try { version = provider?.context?.browser?.()?.version(); } catch { /* closing */ }
    const running = provider?.browserName === name && /^\d{1,4}(?:\.\d{1,6}){1,3}$/.test(version) ? ` ${version}` : '';
    return { ...result('browser', 'ok', 'BROWSER_FOUND', `检测到 ${browser}${running}。`), summary: browser + running };
  } catch {
    return result('browser', 'issue', 'BROWSER_NOT_FOUND', '未找到设置中选择的浏览器。', '安装 Chrome 或 Edge，或在设置中选择已安装的浏览器。');
  }
}

async function siteCheck(site, checkSite) {
  try {
    const status = await checkSite(site);
    if (!Number.isInteger(status) || status < 100 || status > 599 || [405, 501].includes(status)) {
      return result('site', 'unknown', 'SITE_PROBE_UNSUPPORTED', '未能通过只读请求确认站点状态。', '在专用浏览器中打开站点确认。');
    }
    const response = (...args) => ({ ...result('site', ...args), summary: `HEAD HTTP ${status}` });
    if (status === 429) return response('issue', 'SITE_RATE_LIMITED', '站点返回 HTTP 429，请求暂时受限。', '等待限制解除后重新检查。');
    if (status === 401 || status === 403) return response('issue', 'SITE_ACCESS_RESTRICTED', `站点拒绝了无凭据的连接检查（HTTP ${status}）。`, '请以专用浏览器中的页面为准。');
    if (status >= 400) return response('issue', 'SITE_HTTP_ERROR', `站点返回 HTTP ${status}。`, '核对站点设置，或稍后重新检查。');
    return response('ok', 'SITE_REACHABLE', `站点已响应只读检查（HTTP ${status}）。登录状态请看「账号会话」。`);
  } catch (error) {
    const code = errorCode(error);
    if (['ENOTFOUND', 'EAI_AGAIN'].includes(code)) return result('site', 'issue', 'SITE_DNS_FAILED', '无法解析站点地址。', '检查网络和保存的站点地址。');
    if (code === 'ECONNRESET') return result('site', 'issue', 'SITE_CONNECTION_RESET', '站点连接被重置。', '请用普通浏览器打开相同首页，确认网络是否可用。');
    if (/^(?:CERT_|ERR_TLS_|UNABLE_TO_VERIFY_LEAF_SIGNATURE|DEPTH_ZERO_SELF_SIGNED_CERT)/.test(code)) {
      return result('site', 'issue', 'SITE_TLS_FAILED', '无法确认站点的安全连接。', '请检查系统时间和站点地址，确认前不要输入账号信息。');
    }
    const timeout = error?.name === 'TimeoutError' || ['ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT'].includes(code);
    return result('site', 'issue', timeout ? 'SITE_TIMEOUT' : 'SITE_UNREACHABLE', timeout ? '站点连接超时。' : '未能建立站点连接。', '检查网络、代理和站点地址，并在专用浏览器中确认。');
  }
}

async function sessionCheck(provider, busy) {
  let state = 'unconfirmed';
  try {
    if (busy()) state = 'busy';
    else state = await provider.diagnoseSession();
  } catch { /* A closing or navigating tab may no longer be readable. */ }
  return result('session', ...(Object.hasOwn(sessionChecks, state) ? sessionChecks[state] : sessionChecks.unconfirmed));
}

async function directoryCheck(directory, checkWritable) {
  try {
    await checkWritable(directory);
    return result('directory', 'ok', 'DIRECTORY_WRITABLE', '当前下载目录可写入。');
  } catch (error) {
    const code = errorCode(error);
    if (['EACCES', 'EPERM', 'EROFS'].includes(code)) return result('directory', 'issue', 'DIRECTORY_READ_ONLY', '当前下载目录不可写入。', '选择可写目录，或更改该目录的权限。');
    if (['ENOENT', 'ENOTDIR'].includes(code)) return result('directory', 'issue', 'DIRECTORY_MISSING', '当前下载目录不存在或无法访问。', '重新选择下载目录。');
    if (['ENOSPC', 'EDQUOT'].includes(code)) return result('directory', 'issue', 'DIRECTORY_NO_SPACE', '当前下载目录所在磁盘空间不足。', '释放空间或选择其他磁盘。');
    return result('directory', 'unknown', 'DIRECTORY_CHECK_FAILED', '未能确认当前目录可写入。', '检查目录是否可访问，或选择其他下载目录。');
  }
}

async function spaceCheck(directory, filesystemStat) {
  try {
    const { bavail, bsize } = await filesystemStat(directory, { bigint: true });
    const available = bavail * bsize;
    if (typeof available !== 'bigint' || available < 0n || bsize <= 0n) throw new Error('无效的磁盘空间数据');
    const freeMiB = available / MiB;
    if (freeMiB < 100n) return result('space', 'issue', 'DISK_SPACE_LOW', `下载磁盘剩余 ${freeMiB} MiB，少于 100 MiB。`, '释放空间或选择其他磁盘。');
    const amount = freeMiB >= 1024n ? `${(Number(freeMiB) / 1024).toFixed(1)} GiB` : `${freeMiB} MiB`;
    return result('space', 'ok', 'DISK_SPACE_AVAILABLE', `下载磁盘剩余 ${amount}。`);
  } catch {
    return result('space', 'unknown', 'DISK_SPACE_UNKNOWN', '未能读取下载磁盘的可用空间。', '在系统文件管理器中查看所在磁盘。');
  }
}

function diagnosticReport(version, checks, failureStages) {
  const detectedStages = new Set(failureStages.map(stage => stage === 'search' ? stage : downloadFailureStage({ downloadStage: stage })));
  const stageNames = Object.keys(stageLabels).filter(stage => detectedStages.has(stage)).map(stage => stageLabels[stage]);
  const safeVersion = /^\d{1,4}(?:\.\d{1,4}){2}$/.test(version) ? version : '未知';
  const system = { darwin: 'macOS (Darwin)', win32: 'Windows', linux: 'Linux' }[process.platform] || '其他系统';
  const systemVersion = /^\d+(?:\.\d+){0,3}/.exec(release())?.[0] || '未知';
  return [
    `ZlibraryNo ${safeVersion} · ${system} ${systemVersion}`,
    ...checks.map(({ label, statusLabel, code, summary }) => [label, statusLabel, code, summary].filter(Boolean).join(' · ')),
    ...(stageNames.length ? [`失败发生阶段 · ${stageNames.join('、')}`] : []),
  ].join('\n');
}

export async function checkEnvironment({
  settings, directory, demo, provider, siteVerified = true, busy = () => false, version = appVersion, failureStages = [], conversion,
}, {
  findBrowser = resolveBrowser, checkSite = probeSite, checkWritable = checkDirectoryWritable, filesystemStat = statfs,
} = {}) {
  const occupied = () => Boolean(busy() || provider?.active || provider?.launching || provider?.loginRequest);
  const skip = id => result(id, 'skipped', 'DEMO_OFFLINE', '演示模式不依赖实际网站或账号。');
  const checks = await Promise.all([
    browserCheck(settings.browser, findBrowser, provider),
    demo ? skip('site') : !siteVerified
      ? result('site', 'skipped', 'SITE_NOT_VERIFIED', '当前站点尚未核验。', '在「账号」检测地址。')
      : occupied()
      ? result('site', 'unknown', 'SITE_PROBE_BUSY', '当前有任务在运行，暂缓站点检查。', '任务结束后重新检查。')
      : siteCheck(settings.site, checkSite),
    demo ? skip('session') : sessionCheck(provider, occupied),
    directoryCheck(directory, checkWritable),
    spaceCheck(directory, filesystemStat),
  ]);
  if (conversion) {
    for (const [id, label] of Object.entries({ pdfAvailable: 'PDF 识别', epubPdfAvailable: 'PDF 排印',
      kindleAvailable: 'Kindle 读取', epubAzw3Available: 'Kindle 生成' })) {
      const ready = conversion[id];
      const code = id.replace(/[A-Z]/g, c => '_' + c).toUpperCase() + (ready ? '_OK' : '_MISSING');
      checks.push({ ...result(id, ready ? 'ok' : 'issue', code, ready ? '转换组件可用。' : '无法使用此组件，请检查应用版本或重新安装。'), label });
    }
  }
  return { checks, report: diagnosticReport(version, checks, failureStages) };
}
