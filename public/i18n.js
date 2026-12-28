import { english } from './english.js';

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
