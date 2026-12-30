import { english as sharedEnglish } from './english.js';

const english = { ...sharedEnglish, ...{
  "重启并更新": "Restart and update",
  "稍后更新": "Update later",
  "已下载。点「重启并更新」后，应用会自动安装新版并重新打开。": "Download complete. Choose “Restart and update” to install the new version and reopen the app.",
  "正在核对安装包并准备重启应用…": "Verifying the update and preparing to restart the app…",
  "更新已保留，可稍后重启应用并更新。": "Update saved. You can restart and update the app later.",
  "当前安装位置无法更新，请将应用放到可写的“应用程序”文件夹后重试。": "Cannot update the app here. Move it to a writable Applications folder and try again.",
  "当前应用验证失败，请从发布页重新安装。": "Could not verify the current app. Reinstall it from the releases page.",
  "新版应用与当前安装不匹配或签名无效，请检查发布页。": "The update does not match the installed app or its signature is invalid. Check the releases page.",
  "无法读取更新镜像，请重试或查看发布页。": "Cannot read the update disk image. Retry or check the releases page.",
  "无法卸载更新镜像，请关闭占用该镜像的程序后重试。": "Cannot eject the update disk image. Close any apps using it and try again.",
  "无法复制新版应用，请检查磁盘空间和文件夹权限。": "Cannot copy the new app. Check disk space and folder permissions.",
  "未能启动更新程序，请重试": "Cannot start the updater. Try again.",
  "更新失败，已重新打开原版本": "Update failed. The previous version has reopened.",
  "请先将应用安装在可写入的本地目录": "Install the app in a writable local folder first.",
  "无法安全退出，已取消更新": "Cannot quit safely. The update was canceled.",
  "查看站点提示": "View site notice",
  "搜索本地书库": "Search my library",
  "原提示页已关闭或发生变化。未重新提交搜索。": "The original notice was closed or changed. The search was not sent again.",
  "搜索被拒绝": "Search denied",
  "搜索频率受限": "Search rate limited",
  "账号页显示已登录，但站点拒绝了上次搜索。请保留参考编号和发生时间，联系站点复核。": "The account page shows you are signed in. The site denied your last search. Save the reference number and time for the site’s support team.",
  "账号页显示已登录，但站点限制了搜索频率。请稍后再试。": "The account page shows you are signed in. The site is limiting searches. Try again later.",
  "站点拒绝了本次搜索。请保留参考编号和发生时间，联系站点复核。无需反复登录。": "The site denied this search. Save the reference number and time for the site’s support team. You do not need to keep signing in.",
  "下载目录必须是完整的绝对路径，例如 /Users/reader/Books": "Enter an absolute download path such as /Users/reader/Books.",
  "无法验证下载服务器的证书，请检查系统时间、代理设置和系统证书库。": "Could not verify the download server certificate. Check the system clock, proxy settings and trusted certificates.",
  "当前 PDF 识别组件不支持脚注行定位，请更新桌面应用。": "Update the desktop app to support PDF footnote positioning.",
  "EPUB 章节的备用文件存在循环引用。": "An EPUB chapter contains a circular fallback reference.",
  "转换为": "Convert to",
  "导出": "Export",
  "转换书库中的 PDF": "Convert a PDF from the library",
  "请在书库查找《论语》的 PDF，确认版本后转为 EPUB，告诉我任务状态和文件位置。": "Find The Analects in my library as a PDF, confirm the edition, convert to EPUB and report its status and location.",
  "读取 PDF 页文字需要查询转换任务权限。Agent 读取的文字可能进入客户端的模型服务。": "Reading PDF text requires access to conversion tasks. Your agent may send text to its model provider.",
  "提交整本书的离线转换。": "Convert a complete book offline.",
  "加入书库": "Add to library",
  "保留原件": "Keep original",
  "保存位置": "Save to",
  "选择目录…": "Choose folder…",
  "OCR 文字识别": "Text recognition (OCR)",
  "识别范围": "OCR pages",
  "自动识别扫描页": "Auto-detect",
  "所有页面": "All pages",
  "提取文字": "Extract text",
  "正在核对原件…": "Checking original…",
  "开启 OCR 并选择目录": "Enable OCR and select a folder",
  "开启 OCR 并转换": "Convert with OCR",
  "已保存文件": "File saved",
  "原件已移入回收站": "Original moved to trash",
  "原件已保留，请手动检查。": "Original kept. Please check the file.",
  "原件受书库保护或已变更，请保留原件。": "This file is protected or has changed. Keep the original.",
  "原件已变更，请重新选择。": "The original has changed. Select it again.",
  "转换成功后将原件移入回收站？": "Move the original to trash after successful conversion?",
  "转换并移入回收站": "Convert and move original to trash",
  "检测到扫描页面，请开启 OCR 后重新转换。": "Scanned pages detected. Convert again with OCR.",
  "无法保存转换文件，请检查保存位置和磁盘空间。": "Could not save the file. Check the folder and available space.",
  "无法找到转换文件。": "Converted file not found.",
  "更换": "Change",
  "拖入一本电子书": "Drop a book here",
  "部分原书排版、链接或媒体在 MOBI 中可能有变化。": "Some layout, links or media may change in MOBI.",
  "将把全书文字发送至已配置的远程 API。继续吗？": "Send the full book text to the configured remote API?",
  "最近任务": "Recent tasks",
  "横排": "Horizontal",
  "可调字号，适合手机和阅读器": "Reflowable text for phones and e-readers",
  "仅保留文字，不含图片和样式": "Plain text only. Images and formatting will be removed.",
  "按 A4 重新分页，适合打印": "Repaginate for A4 printing",
  "适用于支持 KF8 的 Kindle": "For Kindle devices that support KF8",
  "现代 MOBI，早期 Kindle 可能不兼容": "Modern MOBI. Older Kindle devices may not be compatible.",
  "保留章节和基础排版，复杂样式会简化": "Keeps chapters and basic formatting. Complex styles are simplified.",
  "将 EPUB 调整为横排": "Change EPUB to horizontal text",
  "将 EPUB 调整为从右向左的竖排": "Change EPUB to right-to-left vertical text",
  "组件不可用，请在设置的诊断页检查": "Component unavailable. Check Diagnostics in Settings.",
  "Kindle 生成组件不可用，请在设置的诊断页检查。": "Kindle writer unavailable. Check Diagnostics in Settings.",
  "当前版本缺少内置 MOBI／AZW3 转换组件，请在设置的诊断页检查转换组件。": "Kindle reader unavailable. Check Diagnostics in Settings.",
  "当前版本缺少内置 PDF 识别组件，请在设置的诊断页检查转换组件。": "PDF recognition unavailable. Check Diagnostics in Settings.",
  "缺少内置 PDF 识别组件，请在设置的诊断页检查转换组件。": "PDF recognition unavailable. Check Diagnostics in Settings.",
  "缺少内置 MOBI／AZW3 转换组件，请在设置的诊断页检查转换组件。": "Kindle reader unavailable. Check Diagnostics in Settings.",
  "缺少内置 MOBI／AZW3 生成组件，请在设置的诊断页检查转换组件。": "Kindle writer unavailable. Check Diagnostics in Settings.",
  "正在生成": "Generating",
  "请一次拖入一本书。": "Drop one book at a time.",
  "请另选文件名并检查目录权限。": "Choose a different file name and check folder permissions.",
  "已保存副本": "Copy saved",
  "检查站点连接、专用浏览器、账号会话、下载目录和转换组件。复制的报告不含站点地址、账号、Cookie 或页面参考编号。": "Check the connection, browser, session, download folder and converters. The report excludes site URLs, accounts, cookies and page reference numbers.",
  "转换组件可用。": "Component ready.",
  "无法使用此组件，请检查应用版本或重新安装。": "Component unavailable. Check the app version or reinstall.",
  "Kindle 读取": "Kindle reader",
  "Kindle 生成": "Kindle writer",
  "PDF 排印": "PDF printing",
  "PDF 识别": "PDF recognition",
  "重新转换": "Convert again",
  "查看位置": "Show in folder"
} };

// The renderer receives the saved language on <html>. Electron runs in a
// separate process and sets its menu and dialog language on service startup.
export let locale = globalThis.document?.documentElement?.lang === 'en' ? 'en' : 'zh-CN';
export function setLanguage(language) {
  locale = language === 'en' ? 'en' : 'zh-CN';
}

function lookup(source) {
  const key = source.trim();
  if (!key || !Object.hasOwn(english, key)) return source;
  return source.replace(key, () => english[key]);
}

// Only translate literal markup from the application's own HTML templates.
// User text, metadata and file paths interpolated into templates stay intact.
function literal(part) {
  if (!/[<>"]/.test(part)) return lookup(part);
  return part.replace(/[^<>"\n=]+/g, lookup);
}

// Complete patterns for reordered words, units and counts.
const phrases = {
  '开始转换 · {}': format => 'Convert to ' + format,
  '已复制{}。': label => 'Copied ' + label + '.',
  '已选中{}，可以直接复制。': label => label + ' selected. Ready to copy.',
  '正在读取{}…': label => 'Loading ' + label + '…',
  '本地模型{}。': reason => 'Local model · ' + reason + '.',
  '本地模型{}。{}': (reason, help) => 'Local model · ' + reason + '. ' + help,
  '{}为{}{}。{}每次转换仍可单独选择。': (context, label, model, detail) =>
    context + ' ' + label + model + '. ' + detail + ' You can override this per conversion.',
  '第 {} 页': n => 'Page ' + n,
  '第 {} 页{}': (n, suffix) => 'Page ' + n + suffix,
  '第 {} / {} 页': (n, total) => 'Page ' + n + ' of ' + total,
  '第 {} 页，共 {} 页 · {}{}{}{}': (n, total, ...details) => 'Page ' + n + ' of ' + total + ' · ' + details.join(''),
  '第 {} 行': n => 'Line ' + n,
  '第 {}–{} 行': (a, b) => 'Lines ' + a + '–' + b,
  '正文第 {} 行{}': (n, mark) => 'Text line ' + n + mark,
  '原页图像，第 {} 页': n => 'Original page ' + n,
  'PDF · 第 {} 页': n => 'PDF · Page ' + n,
  '{} 个单本任务': n => n + (n === 1 ? ' individual task' : ' individual tasks'),
  '{} 本': n => n + (n === 1 ? ' book' : ' books'),
  '本页 {} 个版本': n => n + (n === 1 ? ' edition' : ' editions') + ' on this page',
  '“{}” 的搜索结果': query => 'Results for “' + query + '”',
  '{} 的封面': title => 'Cover of ' + title,
  '已加入 {} 本': n => 'Added ' + n + (n === 1 ? ' book' : ' books'),
  '已加入下载队列 · {} 本': n => 'Queued ' + n + (n === 1 ? ' book' : ' books'),
  '本地已有 {} 本，已复用': n => 'Reused ' + n + ' from the library',
};

export function tr(message, ...args) {
  const en = locale === 'en';
  if (!Array.isArray(message) || !message.raw) {
    return en && typeof message === 'string' ? literal(message) : message;
  }
  if (en) {
    const key = message.join('{}');
    const format = Object.hasOwn(phrases, key) && phrases[key];
    if (format) return format(...args);
  }
  let result = en ? literal(message[0]) : message[0];
  for (let i = 0; i < args.length; i++) {
    const next = message[i + 1];
    result += String(args[i]) + (en ? literal(next) : next);
  }
  return result;
}

// Render the static page before first paint. Do not change input values,
// option IDs, the language names themselves, or the document structure.
export function englishPage(page) {
  return page.replace('lang="zh-CN"', 'lang="en"')
    .replace(/(>)([^<>]+)(?=<)|((?:aria-label|title|placeholder|alt|aria-description)=")([^"]+)(?=")/g,
      (_, tag, text, attr, value) => (tag || attr) + lookup(text ?? value));
}

// Translate only application-owned messages, leaving user and site data alone.
export function serviceText(value) {
  if (locale !== 'en' || typeof value !== 'string') return value;
  const http = /^下载服务器返回 HTTP (\d{3})（[^）]+）。.+其他书籍会继续下载。$/.exec(value);
  if (http) {
    const code = Number(http[1]);
    const advice = code === 410 ? 'Link expired. Request a new link or choose another edition.'
      : code === 522 ? 'The origin server timed out. Try again after the site recovers.'
      : code >= 500 ? 'Try again later or choose another edition.'
      : 'Check sign-in, quota and availability.';
    return 'Download failed (HTTP ' + code + '). ' + advice + ' Other downloads will continue.';
  }
  return lookup(value)
    .replace(/^HTTPS 已连接，站点返回 HTTP (\d{3})$/, 'Connected · HTTP $1')
    .replace(/^每次可检查最多 (\d+) 个书籍版本$/, 'Check up to $1 editions at a time.')
    .replace(/^下载磁盘剩余 (.+)，少于 100 MiB。$/, 'Only $1 free (below 100 MiB).')
    .replace(/^下载磁盘剩余 (.+)。$/, '$1 free on the download disk.')
    .replace(/^检测到 (.+)。$/, 'Detected $1.')
    .replace(/^站点已响应只读检查（HTTP (\d+)）。登录状态请看「账号会话」。$/, 'Site responded (HTTP $1). See Account session for sign-in status.')
    .replace(/^站点拒绝了无凭据的连接检查（HTTP (\d+)）。$/, 'Anonymous probe denied (HTTP $1).')
    .replace(/^站点返回 HTTP (\d+)。$/, 'Site returned HTTP $1.');
}
