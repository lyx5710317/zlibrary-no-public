import { createPickup } from './pickup.js';
const el = id => document.getElementById(id);
const show = (id, visible) => { el(id).hidden = !visible; };
const clock = time => new Date(time).toLocaleTimeString('zh-CN', { hour12: false });
const site = 'https://zh.z-library.sk';
const simulate = new URLSearchParams(location.search).has('phone');
let desktop = false, pairing, invitationTimer, sessionTimer, siteExpiry, lanPhone = false;
const pickup = createPickup({ call, resetPhone, el, show, notify, siteFailure, describe: code => errors[code] });
const errors = {
  offline: '请在电脑上启动 ZlibraryNo 桌面版或本地网页版，再重新检查。',
  expired: '配对码失效或已用过，请在电脑上重新生成。',
  invalid: '配对码不正确，请核对电脑上显示的数字。',
  disconnected: '配对已过期、被撤销或电脑已重启，请重新配对。',
  busy: '电脑正在处理上一次请求，请稍后再试。',
  wait: '请间隔两秒再检查。',
  failed: '暂时无法核验，请检查桌面端的站点和浏览器设置。',
  network: '无法连接配对服务，请检查网络和电脑上的服务。',
  'bad-query': '请输入 1 至 100 个字的书名、作者或 ISBN，请勿输入网址或斜杠。',
  'no-search': '本次配对没有可用的搜索权限。',
  'check-login': '未能确认电脑登录状态。请重新检查后再试。',
  'search-failed': '电脑未能返回可验证的站点搜索结果，请在电脑上检查网络与登录状态。',
  verification: '站点要求验证，请在电脑的专用浏览器内手动完成。',
  'login-required': '请在电脑上重新登录。',
  'rate-limited': '站点暂时限制了访问频率，请稍后再试。',
  denied: '网站拒绝了本次请求，请在电脑上检查站点。',
  'no-book': '本次配对未授权取书。',
  'bad-selection': '这个版本暂时无法取书，请选择其他版本。',
  'queue-held': '电脑上的下载队列已暂停，请在电脑上确认后再试。',
  'check-queue': '未能核对唯一的下载文件。请在电脑上查看任务和本地文件。',
  'book-failed': '电脑未能完成请求，请检查网络或桌面端任务。',
  'already-submitted': '已经提交了一本书，如需更换，请重新配对。',
  'not-ready': '文件暂时无法接收，请在电脑上查看。',
};
const states = {
  'logged-in': ['电脑检测到登录标记', '搜索和下载权限还需分别验证。', 'yes'],
  'login-required': ['需要登录', '请在电脑的专用浏览器中登录，再检查。'],
  'not-open': ['浏览器未打开', '点「检查登录状态」尝试恢复电脑上保存的会话。'],
  'no-page': ['没有可检查的页面', '请在电脑端打开登录浏览器。'],
  'verification': ['需要网站验证', '请在电脑上手动完成验证，再检查。'],
  'unconfirmed': ['未能确认登录', '请在电脑上核对站点和账号状态。'],
  'unreachable': ['网站暂时不可达', '请检查电脑的网络连接。'],
  'busy': ['电脑忙碌中', '请等待电脑完成当前操作。'],
  'denied': ['站点拒绝访问', '请暂停操作并核对站点访问权限。登录标记不能保证可下载。'],
  'rate-limited': ['站点限制访问频率', '请稍后再检查。'],
};

function result(id, title, detail, tone = '') {
  const box = el(id + '-state');
  box.hidden = false;
  box.dataset.tone = tone;
  box.querySelector('strong').textContent = title;
  box.querySelector('p').textContent = detail;
}

function siteFailure(error) {
  const code = error.siteStatus || error.message;
  if (['denied', 'verification', 'login-required', 'rate-limited', 'unreachable'].includes(code)) {
    const [title, detail] = states[code];
    result('desktop', title, detail, 'warn');
  } else if (error.message === 'check-login') {
    result('desktop', '需要重新检查', errors['check-login'], 'warn');
  }
}

async function call(route, extra = {}, input, onBytes) {
  let data;
  try {
    const response = await fetch('./' + route, {
      method: 'POST', headers: { 'X-ZlibraryNo': 'pwa', ...extra },
      body: input ? JSON.stringify(input) : undefined,
      credentials: 'omit', cache: 'no-store', redirect: 'error',
      signal: AbortSignal.timeout(route === 'search' ? 93000 : route === 'receive' ? 180000 : 65000),
    });
    if (response.ok && route === 'receive') return onBytes(response);
    data = await response.json();
    if (!response.ok) throw new Error(data.error);
    return data;
  } catch {
    const error = new Error(errors[data?.error] ? data.error : 'network');
    if (data?.status && Object.hasOwn(states, data.status)) error.siteStatus = data.status;
    throw error;
  }
}

function resetPhone(message) {
  pickup.clear();
  clearTimeout(sessionTimer);
  pairing = undefined;
  document.body.classList.remove('paired');
  el('permission').textContent = '配对码 2 分钟内有效。授权最多 15 分钟，刷新后需重新配对。账号和 Cookie 留在电脑上。';
  show('search', false);
  el('query').value = '';
  el('books').replaceChildren();
  el('search-status').textContent = '';
  el('check').disabled = false;
  show('checks', false);
  show('pair-form', true);
  el('code').value = '';
  if (message) result('desktop', '请重新配对', message, 'warn');
  else show('desktop-state', false);
}

async function inspect(action) {
  const current = pairing;
  if (!desktop && !current) return;
  const controls = el('checks').querySelectorAll('button');
  if (current?.canSearch) el('submit-search').disabled = true;
  controls.forEach(button => { button.disabled = true; });
  result('desktop', action === 'open' ? '正在打开登录窗口' : '正在检查', '等待电脑专用浏览器响应…', 'wait');
  try {
    const data = await call(desktop ? 'desk/' + action : 'check', current ? { Authorization: 'Bearer ' + current.token } : {});
    if (current !== pairing) return;
    const [title, hint, tone] = states[data.status] || states.unconfirmed;
    result('desktop', title, hint + ' ' + clock(data.checkedAt) + ' 检查', tone || 'warn');
    if (current?.canSearch) {
      show('search', true);
      show('search-form', true);
      el('submit-search').disabled = data.status !== 'logged-in';
      el('search-status').removeAttribute('data-error');
      el('search-status').textContent = data.status === 'logged-in'
        ? '仅限一次。发出站点请求后即消耗授权，最多显示 8 条。' : hint;
    }
    el('check').textContent = data.status === 'logged-in' ? '重新检查' : '检查登录状态';
  } catch (error) {
    if (current !== pairing) return;
    if (error.message === 'disconnected') return resetPhone(errors.disconnected);
    result('desktop', '未能检查', errors[error.message], 'warn');
  } finally { controls.forEach(button => { button.disabled = false; }); }
}

el('check').onclick = () => inspect('check');
el('search-form').onsubmit = async event => {
  event.preventDefault();
  const current = pairing;
  if (!current?.canSearch || el('submit-search').disabled) return;
  const query = el('query').value.trim();
  const message = el('search-status');
  if (!query || /^\.{1,2}$/.test(query) || /[\/\\]/.test(query)) {
    message.dataset.error = '';
    message.textContent = errors['bad-query'];
    return;
  }
  el('submit-search').disabled = el('check').disabled = el('query').disabled = true;
  message.removeAttribute('data-error');
  message.textContent = '正在核对电脑会话并请求第一页…';
  try {
    const data = await call('search', {
      Authorization: 'Bearer ' + current.token, 'Content-Type': 'application/json',
    }, { query });
    if (pairing !== current) return;
    current.canSearch = false;
    result('desktop', '本次搜索已返回', '网站已响应搜索，尚未验证下载权限。', 'yes');
    show('search-form', false);
    message.textContent = '「' + query + '」' + (data.pageCount
      ? '首页读取 ' + data.pageCount + ' 条，显示 ' + data.books.length + ' 条。' : '未找到匹配的书籍。')
      + (data.incomplete ? '部分结果未加载。' : '') + '再次搜索需重新配对。';
    for (const [index, book] of data.books.entries()) {
      const row = document.createElement('li');
      const title = document.createElement('strong');
      const detail = document.createElement(current.allowBook ? 'small' : 'p');
      title.textContent = book.title;
      detail.textContent = [book.author, book.year, book.language, book.format].filter(Boolean).join(' · ');
      if (current.allowBook) {
        const button = document.createElement('button');
        const label = document.createElement('span');
        button.className = 'choose';
        label.append(title, detail);
        button.append(label);
        button.onclick = () => pickup.select(current, index, book, detail.textContent);
        row.append(button);
      } else row.append(title, detail);
      el('books').append(row);
    }
  } catch (error) {
    if (pairing !== current) return;
    if (error.message === 'disconnected') return resetPhone(errors.disconnected);
    const retry = ['bad-query', 'check-login', 'busy', 'offline'].includes(error.message);
    current.canSearch = retry;
    show('search-form', retry);
    message.dataset.error = '';
    message.textContent = errors[error.message] + (retry ? '' : '如需再试，请重新授权配对。');
    siteFailure(error);
  } finally {
    if (pairing === current) {
      el('check').disabled = el('query').disabled = false;
      el('submit-search').disabled = el('desktop-state').dataset.tone !== 'yes';
    }
  }
};
el('open').onclick = () => inspect('open');
el('disconnect').onclick = async () => {
  const token = pairing?.token;
  resetPhone();
  try { await call('disconnect', { Authorization: 'Bearer ' + token }); }
  catch { if (!pairing) resetPhone('本页已断开。可在电脑上点「撤销配对」确保授权失效。'); }
};

el('pair-form').onsubmit = async event => {
  event.preventDefault();
  const button = el('pair-form').querySelector('button');
  if (button.disabled) return;
  button.disabled = el('sample').disabled = true;
  try {
    const code = el('code').value;
    el('code').value = '';
    pairing = await call('pair', { 'X-Pair-Code': code });
    document.body.classList.add('paired');
    const scope = pairing.allowBook ? '本次含一次搜索、详情及一本书下载' : pairing.canSearch ? '本次含一次搜索' : '仅可检查登录';
    const until = clock(Date.now() + 15 * 60000);
    el('permission').textContent = scope + '，授权至 ' + until + '。' +
      (pairing.allowBook ? '请在到期、断开或刷新前保存文件。' : '刷新后需重新配对。') +
      '账号和 Cookie 留在电脑上。';
    el('query').disabled = false;
    sessionTimer = setTimeout(() => resetPhone(errors.disconnected), 15 * 60000);
    show('checks', true);
    show('pair-form', false);
    show('disconnect', true);
    await inspect('check');
  } catch (error) { resetPhone(errors[error.message]); }
  finally { button.disabled = el('sample').disabled = false; }
};

function clearCode() {
  clearTimeout(invitationTimer);
  el('pair-code').textContent = '';
  show('offer', false);
}

async function invitation(issue) {
  clearCode();
  show('invite-message', false);
  el('issue').disabled = el('revoke').disabled = true;
  try {
    const grant = el('allow-book').checked ? 'desk/issue-book' : 'desk/issue-search';
    const data = await call(issue ? (el('allow-search').checked ? grant : 'desk/issue') : 'desk/revoke');
    if (!issue) {
      el('invite-message').textContent = '配对码和已有授权均已撤销。';
      show('invite-message', true);
      return;
    }
    el('pair-code').textContent = data.code.slice(0, 4) + ' ' + data.code.slice(4);
    el('allow-search').checked = false;
    el('allow-book').checked = false;
    show('book-option', false);
    el('expiry').textContent = (data.allowBook ? '含一次搜索、详情及一本书下载。' : data.canSearch ? '含一次搜索。' : '仅检查登录。')
      + clock(data.until) + ' 前可使用一次。生成新码会撤销已有授权。';
    show('offer', true);
    invitationTimer = setTimeout(clearCode, 120000);
  } catch (error) {
    el('invite-message').textContent = errors[error.message];
    show('invite-message', true);
  } finally { el('issue').disabled = el('revoke').disabled = false; }
}
el('issue').onclick = () => invitation(true);
el('allow-search').onchange = () => {
  el('allow-book').checked = false;
  show('book-option', el('allow-search').checked);
};
el('revoke').onclick = () => invitation(false);

function verified() {
  if (Date.now() < siteExpiry) return true;
  show('direct-actions', false);
  show('safari-test', false);
  show('extension-setup', false);
  if (desktop) {
    el('notice').textContent = '站点地址未通过核验，已隐藏二维码。请更新站点名单。已下载的书仍可分享。';
    show('notice', true);
  }
  el('visit').removeAttribute('href');
  result('direct', '站点未通过核验', '请更新站点名单或获取新版验证页。', 'warn');
  return false;
}
el('visit').onclick = event => { if (!verified()) event.preventDefault(); };

// Inspect only a small, readable HTML response. The inert template is never inserted
// into a live document. A successful HTTP response alone is not a login signal.
async function hasLogout(response) {
  if (!response.body || !/^text\/html\b/i.test(response.headers.get('content-type') || '') ||
      new URL(response.url).origin !== site) {
    await response.body?.cancel();
    return false;
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let html = '', size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > 1024 * 1024) return false;
      html += decoder.decode(value, { stream: true });
    }
  } finally { await reader.cancel(); }
  const template = document.createElement('template');
  template.innerHTML = html + decoder.decode();
  if (template.content.querySelector('input[type=password]')) return false;
  return [...template.content.querySelectorAll('a[href],form[action]')].some(node => {
    try {
      const url = new URL(node.getAttribute(node.matches('a') ? 'href' : 'action'), response.url);
      return url.origin === site && /^\/(?:[a-z]{2}\/)?(?:logout|signout)\/?$/i.test(url.pathname);
    } catch { return false; }
  });
}

el('direct').onclick = async () => {
  if (!verified()) return;
  el('direct').disabled = true;
  result('direct', '正在测试网页直连', '等待网站允许浏览器读取响应…', 'wait');
  try {
    // Regular browser CORS rules apply. Never render, cache or forward third-party HTML.
    const response = await fetch(site + '/', {
      mode: 'cors', credentials: 'include', cache: 'no-store', referrerPolicy: 'no-referrer',
      redirect: 'error', signal: AbortSignal.timeout(12000),
    });
    if (!response.ok) {
      await response.body?.cancel();
      result('direct', '站点返回 HTTP ' + response.status, '无法据此判断账号登录状态。', 'warn');
    } else if (await hasLogout(response)) {
      result('direct', '站点首页可读', '当前浏览器检测到退出入口。电脑登录状态和下载权限仍需单独检查。', 'yes');
    } else {
      result('direct', '网页响应可读', '未检测到明确的登录标记，无法确认当前账号。');
    }
  } catch (error) {
    result('direct', error.name === 'TimeoutError' ? '连接超时' : '无法读取站点首页',
      '可能受到跨域、跳转或网络限制。即使网站已登录，本页也无法确认。', 'warn');
  } finally { el('direct').disabled = false; }
};

function notify(event) {
  if (lanPhone) void call('phone/' + event).catch(() => {});
}

async function visits() {
  try {
    if (document.hidden) return;
    const times = await call('desk/visits');
    const labels = { browser: '浏览器打开', standalone: '主屏幕启动', sample: '收到样书' };
    const steps = Object.keys(labels).filter(key => times[key]).map(key => labels[key] + ' ' + clock(times[key]));
    el('visits').textContent = steps.length ? '局域网最近记录 · ' + steps.join(' · ') : '等待手机打开页面';
  } catch { el('visits').textContent = '无法更新手机连接状态，请检查本机服务。'; }
  finally { setTimeout(visits, 5000); }
}

el('close-lan').onclick = async () => {
  el('close-lan').disabled = true;
  try {
    await call('desk/close-lan');
    location.reload();
  } catch {
    el('close-lan').disabled = false;
    el('notice').textContent = '未能确认手机访问已关闭，请刷新页面或停止配对服务。';
    show('notice', true);
  }
};

function setupPhone(mobile) {
  el('pair-info').textContent = '在手机上打开配对页后再生成配对码。配对码 2 分钟内有效，授权持续 15 分钟。';
  el('qr').src = mobile.qr;
  el('phone-url').textContent = mobile.url + '/send.html';
  el('cert-expiry').textContent = '证书有效至 ' + new Date(mobile.expires).toLocaleDateString('zh-CN');
  if (mobile.trust) {
    const { name, fingerprint, filename } = mobile.trust;
    el('issuer').textContent = name;
    el('fingerprint').textContent = fingerprint.replaceAll(':', ' ');
    el('certificate').href = './desk/phone.cer';
    el('certificate').download = filename;
    el('trust').open = true;
    show('trust', true);
  }
  show('phone-setup', true);
  show('lan-status', true);
  void visits();
}

async function init() {
  const installed = matchMedia('(display-mode: standalone)').matches || navigator.standalone;
  if (installed) el('install').textContent = '已从主屏幕启动';
  try {
    const response = await fetch('./site.json', { cache: 'no-store', credentials: 'omit', signal: AbortSignal.timeout(6000) });
    if (!response.ok) throw new Error();
    const info = await response.json();
    if (!simulate && info.role === 'phone') return location.replace('./send.html');
    desktop = info.role === 'desktop' && !simulate;
    const phone = !desktop && info.role !== 'static';
    el('mode').textContent = desktop ? '电脑端' : phone ? (info.role === 'desktop' ? '手机模拟' : '手机端') : '静态版';
    if (info.site === site) siteExpiry = Date.parse(info.expiresAt);
    if (verified()) {
      el('visit').href = site + '/';
      if (desktop) {
        show('extension-setup', true);
        if (info.mobile) {
          el('iphone-code').onload = () => show('iphone-scan', verified());
          el('iphone-code').src = './desk/iphone-code.png';
        }
        el('safari-host').textContent = new URL(site).hostname;
        el('safari-code').onload = () => show('safari-test', verified());
        el('safari-code').src = './safari-home.png';
        document.addEventListener('visibilitychange', () => { if (!document.hidden) verified(); });
      }
      show('direct-actions', true);
      result('direct', new URL(site).hostname, '站点地址已核验，尚未测试网页访问。');
    }
    if (info.role === 'static') return;
    show('bridge', true);
    if (phone) {
      lanPhone = info.role === 'phone';
      document.body.classList.add('phone-pairing');
      el('page-title').textContent = '连接电脑书库';
      el('intro').textContent = '请在可信网络中连接自己的电脑，勿将配对码发给他人。';
      show('try', true);
      notify(installed ? 'standalone' : 'browser');
      return resetPhone();
    }
    el('page-title').textContent = 'iPhone 下载与传书';
    el('intro').textContent = '在 Safari 登录，用 ZlibraryNo 搜书、下载和分享。安装后无需连接电脑。';
    el('install').textContent = '使用扩展版无需电脑配对。';
    show('computer-tools', false);
    show('toggle-tools', true);
    let inspected = false;
    el('toggle-tools').onclick = () => {
      const expand = el('computer-tools').hidden;
      el('toggle-tools').setAttribute('aria-expanded', String(expand));
      show('computer-tools', expand);
      if (expand && !inspected) {
        inspected = true;
        void inspect('read');
      }
    };
    show('invite', true);
    show('checks', true);
    show('open', true);
    if (info.mobile) setupPhone(info.mobile);
    else {
      el('pair-info').textContent = '当前仅限本机。可在模拟手机页输入配对码测试。连接真机需启用局域网 HTTPS。';
    }
  } catch {
    el('mode').textContent = '连接不可用';
    el('notice').textContent = '无法连接验证服务。请检查网络和服务，恢复后刷新本页。';
    show('notice', true);
    result('direct', '无法核对站点', '离线界面不保留登录结果。', 'warn');
  }
}

window.addEventListener('offline', () => {
  clearCode();
  if (pairing) resetPhone('连接已中断，请重新配对。');
  el('notice').textContent = '当前离线，之前的结果仅代表上次检查。联网后请刷新。';
  show('notice', true);
});
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('./sw.js').then(() => navigator.serviceWorker.ready)
    .then(() => { el('cache').textContent = '离线界面已就绪'; })
    .catch(() => { el('cache').textContent = '离线界面不可用'; });
} else el('cache').textContent = '离线界面需要安全连接';
init();
