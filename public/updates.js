import { tr, locale } from './i18n.js';
const bridge = window.desktopLibrary;
const el = id => document.getElementById('update-' + id);
const mb = size => (size / 1048576).toFixed(1) + ' MB';
let action;

function render(state) {
  if (!state) return;
  const { auto, item, bytes, ready, task, last, message, dot } = state;
  const loading = task === 'download';
  const checking = task === 'check' || task === 'automatic';
  const macReady = ready && item?.file.endsWith('.dmg');
  el('panel').hidden = el('check').hidden = false;
  document.querySelector('.nav[data-view="settings"]').classList.toggle('has-app-update', dot);
  document.querySelector('[data-settings="diagnostics-title"]').classList.toggle('has-app-update', dot);
  el('auto').checked = auto;
  el('check').textContent = checking ? tr('检查中…') : tr('检查更新');
  el('check').disabled = el('auto').disabled = !!task;
  el('last').textContent = last ? tr('上次检查　') + new Date(last).toLocaleString(locale) : tr('每天检查一次，下载前询问');
  el('info').textContent = loading ? tr('正在下载　') + mb(bytes) + ' / ' + mb(item.size)
    : task === 'install' ? (macReady ? tr('正在核对安装包并准备重启应用…') : tr('正在核对安装包…'))
    : message || (macReady ? tr('已下载。点「重启并更新」后，应用会自动安装新版并重新打开。')
      : ready ? tr('已下载，可稍后安装') : !item && last ? tr('上次检查时已是最新版本') : '');
  el('info').hidden = !el('info').textContent;
  el('details').hidden = !item;
  if (!item) return;
  el('version').textContent = tr('可直接升级至 ') + item.version + '　·　' + item.date + '　·　' + mb(item.size);
  el('notes').textContent = item.notes;
  el('progress').hidden = !loading;
  el('progress').value = bytes / item.size;
  el('page').href = item.page;
  el('mirror').hidden = !item.mirror;
  if (item.mirror) el('mirror').href = item.mirror;
  el('ignore').hidden = !!task || !dot || (ready && !macReady);
  el('ignore').textContent = macReady ? tr('稍后更新') : tr('跳过此版本');
  el('action').disabled = !!task && !loading;
  el('action').textContent = loading ? tr('暂停下载') : macReady ? tr('重启并更新') : ready ? tr('安装更新')
    : bytes ? tr('继续下载') : tr('下载更新');
  action = loading ? 'cancel' : ready ? 'install' : 'download';
}

if (bridge?.update) {
  const run = name => bridge.update(name).then(render).catch(() => {
    el('info').hidden = false;
    el('info').textContent = tr('更新服务暂不可用');
  });
  bridge.onUpdate(render);
  el('check').onclick = () => run('check');
  el('auto').onchange = () => run(el('auto').checked ? 'enable' : 'disable');
  el('action').onclick = () => run(action);
  el('ignore').onclick = () => run('ignore');
  void run('state');
}
