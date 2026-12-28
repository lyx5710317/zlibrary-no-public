import { serviceText, tr } from './i18n.js';
const bridge = window.desktopLibrary?.opds;
const el = key => document.getElementById('opds-' + key);
const panel = el('panel');
const section = document.getElementById('group-sync-title');
const settings = document.getElementById('view-settings');
const visible = () => !section.hidden && !settings.hidden && !document.hidden;
let running = false, pending = false, hideTimer, refreshTimer;

function hideSecret() {
  clearTimeout(hideTimer);
  el('password').textContent = '••••••••';
  el('reveal').textContent = tr('显示密码');
  hideTimer = null;
}
function message(value, problem = false) {
  el('notice').textContent = value;
  el('notice').classList.toggle('danger', problem);
}
function update(data, action) {
  el('method').hidden = false;
  const changed = running !== data.running;
  running = data.running;
  const address = el('address');
  const previous = address.value;
  const choices = data.choices.map(item => new Option(tr(item.name) + ' · ' + item.address, item.address));
  if (!running || changed) address.replaceChildren(...choices);
  const selected = data.address || previous;
  if (selected && data.choices.some(item => item.address === selected)) address.value = selected;
  if (running || changed) el('port').value = data.port;
  el('status').textContent = running ? tr('共享中') : tr('已关闭');
  el('status').classList.toggle('active', running);
  el('toggle').textContent = running ? tr('关闭共享') : tr('开启共享');
  el('connection').hidden = !running;
  if (changed || action === 'reset') hideSecret();
  if (running) {
    el('url').textContent = data.url;
    el('user').textContent = data.username;
    if (el('qr').getAttribute('src') !== data.qr) el('qr').src = data.qr;
  } else {
    el('qr').removeAttribute('src');
    el('url').textContent = '';
  }
  if (data.error) message(serviceText(data.error), true);
  else if (action === 'reset') message(tr('已重置密码，请在阅读器中更新。'));
  else if (action !== 'status' || changed || !running) message(running ?
    (data.address === '127.0.0.1' ? tr('仅允许本机访问。') : tr('已开启，请在同一局域网连接。')) : tr('开启后显示地址和专用密码。'));
}

async function control(action) {
  if (pending) return;
  pending = true;
  el('toggle').disabled = el('reset').disabled = el('reveal').disabled = true;
  try {
    const result = await bridge(action, { address: el('address').value, port: el('port').valueAsNumber });
    if (!result) { document.getElementById('webdav-method').click(); el('method').hidden = true; hideSecret(); return; }
    if (result.problem) throw new Error(result.problem);
    if (action === 'reveal') {
      if (visible() && !panel.hidden && document.hasFocus()) {
        el('password').textContent = result;
        el('reveal').textContent = tr('隐藏密码');
        hideTimer = setTimeout(hideSecret, 30000);
      }
    } else update(result, action);
  } catch (error) { message(serviceText(error.message), true); }
  finally {
    el('address').disabled = el('port').disabled = running;
    el('toggle').disabled = el('reset').disabled = el('reveal').disabled = pending = false;
    schedule();
  }
}
function schedule() {
  clearTimeout(refreshTimer);
  if (running && visible()) refreshTimer = setTimeout(() => control('status'), 6000);
}
function refresh() {
  if (visible()) void control('status');
  else { hideSecret(); clearTimeout(refreshTimer); }
}
if (bridge) {
  el('toggle').onclick = () => control(running ? 'stop' : 'start');
  el('reset').onclick = () => {
    if (confirm(tr('重置 OPDS 专用密码？已连接的阅读器需要重新输入密码。'))) void control('reset');
  };
  el('reveal').onclick = () => hideTimer ? hideSecret() : control('reveal');
  el('copy').onclick = async () => {
    try { await navigator.clipboard.writeText(el('url').textContent); message(tr('地址已复制。')); }
    catch { message(tr('请选中地址后手动复制。'), true); }
  };
  const dav = document.getElementById('webdav-panel');
  const davButton = document.getElementById('webdav-method');
  function selectMethod(opds) {
    panel.hidden = !opds;
    dav.hidden = opds;
    el('method').setAttribute('aria-pressed', String(opds));
    davButton.setAttribute('aria-pressed', String(!opds));
    if (opds) refresh();
    else hideSecret();
  }
  el('method').hidden = false;
  el('method').onclick = () => selectMethod(true);
  davButton.onclick = () => selectMethod(false);
  const observer = new MutationObserver(refresh);
  for (const node of [section, settings]) observer.observe(node, { attributes: true, attributeFilter: ['hidden'] });
  document.addEventListener('visibilitychange', refresh);
  window.addEventListener('blur', hideSecret);
  refresh();
}
