import { english as sharedEnglish } from './english.js';

const english = { ...sharedEnglish, ...{
  "转换为": "Convert to",
  "导出": "Export",
  "加入书库 · 保留原件": "Add to library · Keep original",
  "更换": "Change",
  "拖入一本电子书": "Drop a book here",
  "将把所选页面的文字发送至已配置的远程 API。继续吗？": "Send the selected pages’ text to the configured remote API?",
  "将把全书文字发送至试转时使用的远程 API。继续吗？": "Send the full book text to the same remote API used for the preview?",
  "部分原书排版、链接或媒体在 MOBI 中可能有变化。": "Some layout, links or media may change in MOBI.",
  "将把全书文字发送至已配置的远程 API。继续吗？": "Send the full book text to the configured remote API?",
  "最近任务": "Recent tasks",
  "试转页码": "Preview pages",
  "例如 1-3 或 5, 8": "For example, 1-3 or 5, 8",
  "试转所选页": "Preview selected pages",
  "试转首页": "Preview first page",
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
  '已复制{}。': label => 'Copied ' + label + '.',
  '已选中{}，可以直接复制。': label => label + ' selected. Ready to copy.',
  '正在读取{}…': label => 'Loading ' + label + '…',
  '本地小模型{}。': reason => 'Local model · ' + reason + '.',
  '本地小模型{}。{}': (reason, help) => 'Local model · ' + reason + '. ' + help,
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
