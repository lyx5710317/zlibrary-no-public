import { createDelivery } from './delivery.js';

const el = id => document.getElementById(id);
const delivery = createDelivery(el('delivery'), { picker: true });
const site = 'https://zh.z-library.sk';
const installed = matchMedia('(display-mode: standalone)').matches || navigator.standalone;
let until = 0, format = 'epub', phone = false;

function notify(event) {
  if (!phone) return;
  fetch('./phone/' + event, { method: 'POST', headers: { 'X-ZlibraryNo': 'pwa' },
    credentials: 'omit', redirect: 'error', cache: 'no-store' }).catch(() => {});
}
function verified() {
  if (until > Date.now()) return true;
  for (const id of ['site-entry', 'site-login', 'same-tab', 'quick-search']) el(id).hidden = true;
  el('search-site').removeAttribute('href');
  el('site-login').removeAttribute('href');
  el('source-note').textContent = '无法核验站点或名单已过期。请刷新页面，已下载的书仍可分享。';
  return false;
}
async function loadSource() {
  try {
    const response = await fetch('./catalog.json', { cache: 'no-store', redirect: 'error', credentials: 'omit',
      signal: AbortSignal.timeout(5000) });
    if (!response.ok) throw new Error();
    const info = await response.json();
    phone = info.role === 'phone';
    el('pair-link').hidden = info.role === 'static' || response.headers.has('X-Offline-Catalog');
    if (!el('pair-link').hidden) notify(installed ? 'standalone' : 'browser');
    if (info.site === site) until = Date.parse(info.expiresAt);
    if (!verified()) return;
    el('site-login').href = site + '/';
    for (const id of ['site-entry', 'site-login', 'same-tab', 'quick-search']) el(id).hidden = false;
    el('source-note').textContent = new URL(site).hostname + ' · 请核对网址，只在站内输入账号信息。';
    updateSearch();
  } catch { verified(); }
}

el('site-login').onclick = event => { if (!verified()) event.preventDefault(); };
el('copy-site').onclick = async () => {
  if (!verified()) return;
  const note = el('source-note');
  try {
    await navigator.clipboard.writeText(site + '/');
    note.textContent = '已复制 ' + site + '/，请粘贴到 Safari 地址栏。';
  } catch {
    note.textContent = '长按复制首页地址 ' + site + '/';
  }
};
window.addEventListener('pageshow', () => { if (until) verified(); });
document.addEventListener('visibilitychange', () => { if (!document.hidden && until) verified(); });
const formats = document.querySelectorAll('[data-format]');
formats.forEach(button => {
  button.onclick = () => {
    format = button.dataset.format;
    updateSearch();
    for (const option of formats) option.setAttribute('aria-pressed', String(option === button));
  };
});
// Keep ordinary, same-tab links. Safari owns login and site downloads.
function updateSearch() {
  const link = el('search-site');
  link.removeAttribute('href');
  if (!verified()) return false;
  const field = el('keywords');
  const query = field.value.trim();
  field.setCustomValidity('');
  if (!query || /^\.{1,2}$/.test(query) || /[\/\\]/.test(query)) {
    field.setCustomValidity('请输入书名、作者或 ISBN，请勿输入网址或斜杠。');
    return false;
  }
  const url = new URL('/s/' + encodeURIComponent(query), site);
  if (format) url.searchParams.set('extensions[]', format);
  url.searchParams.set('page', '1');
  link.href = url.href;
  return true;
}
el('keywords').oninput = updateSearch;
el('search-site').onclick = event => {
  if (!updateSearch()) {
    event.preventDefault();
    el('keywords').reportValidity();
  }
};
el('find-book').onsubmit = event => {
  event.preventDefault();
  if (updateSearch()) el('search-site').click();
};
el('use-sample').onclick = async () => {
  const button = el('use-sample');
  const picker = el('delivery').querySelector('.choose-file');
  picker.disabled = true;
  button.disabled = true;
  try {
    const res = await fetch('./sample.epub', { credentials: 'omit', redirect: 'error',
      cache: 'no-store', signal: AbortSignal.timeout(10000) });
    if (!res.ok) throw new Error();
    await delivery.select(new File([await res.blob()], '岛上的两盏灯.epub', { type: 'application/epub+zip' }), true);
    notify('sample');
  } catch { delivery.message('取不到样书，请检查网络或直接选本地文件。', true); }
  finally { button.disabled = picker.disabled = false; }
};
if (installed) {
  el('install-hint').textContent = '已从主屏幕启动';
  el('same-tab').textContent = '如需沿用 Safari 登录，复制网址后在 Safari 打开。';
}
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('./sw.js').then(() => navigator.serviceWorker.ready)
    .then(() => {
      const ready = () => { el('ready').textContent = '界面已缓存'; };
      if (navigator.serviceWorker.controller) ready();
      else navigator.serviceWorker.addEventListener('controllerchange', ready, { once: true });
    }).catch(() => {});
}
void loadSource();
