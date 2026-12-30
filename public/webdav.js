import { serviceText, tr, locale } from './i18n.js';
import { icon } from './ui-controls.js';
import { installSyncPlan } from './webdav-plan.js';

const section = document.getElementById('group-sync-title');
const settingsView = document.getElementById('view-settings');
const el = id => document.getElementById('webdav-' + id);
const form = el('form');
const picker = el('picker');
const selected = new Set();
const dates = new Intl.DateTimeFormat(locale, { dateStyle: 'short', timeStyle: 'short' });
const statuses = { queued: tr('等待中'), running: tr('正在核对'), paused: tr('已暂停'), cancelled: tr('已取消'), completed: tr('完成'), skipped: tr('内容相同，已跳过'), failed: tr('失败') };
const phases = { verifyLocal: tr('核对本地文件'), verifyRemote: tr('核对远端内容'), uploading: tr('正在上传'), downloading: tr('正在下载'),
  resuming: tr('续传中'), committing: tr('正在提交到远端'), registering: tr('正在加入书库'), attachments: tr('正在同步附属文件') };
let state, busy = false, dirty = false, timer, revision = 0, folder = '', jobSignature;
let connectionResult;
const visible = () => !section.hidden && !settingsView.hidden;
const running = () => state?.jobs.some(job => ['queued', 'running'].includes(job.status));

async function api(action = '', body) {
  const options = { signal: AbortSignal.timeout(action === '/compare' ? 95_000 : 40_000) };
  if (body) Object.assign(options, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-local-client': '1' }, body: JSON.stringify(body),
  });
  const response = await fetch('/api/webdav' + action, options);
  const result = await response.json();
  if (!response.ok) throw new Error(serviceText(result.error) || tr('无法完成 WebDAV 操作。'));
  return result;
}

export async function uploadToWebdav(libraryId) {
  if (dirty) throw new Error(tr('WebDAV 配置有未保存的更改，请先到「设置 → 同步」确认。'));
  return api('/upload', Array.isArray(libraryId) ? { libraryIds: libraryId } : { libraryId });
}

export async function openWebdavImport() {
  document.querySelector('.nav[data-view="settings"]').click();
  document.querySelector('[data-settings="sync-title"]').click();
  el('method').click();
  // Let the settings visibility observer start its refresh first.
  await Promise.resolve();
  await refresh();
  if (!state?.settings || dirty || busy || !picker.hidden) return;
  await browse('');
}

function text(tag, value, className = '') {
  const node = document.createElement(tag);
  node.textContent = value;
  node.className = className;
  return node;
}

function button(label, click, type = 'button small') {
  const node = text('button', label, type);
  node.type = 'button';
  node.onclick = click;
  return node;
}

function notice(id, message, tone = '') {
  const node = el(id);
  node.textContent = message;
  node.hidden = !message;
  node.className = ('setting-description ' + tone).trim();
}

function size(bytes) {
  if (bytes === null) return '';
  if (bytes < 1024) return bytes + ' B';
  if (bytes >= 1024 ** 3) return (bytes / 1024 ** 3).toFixed(1) + ' GB';
  return bytes < 1048576 ? Math.ceil(bytes / 1024) + ' KB' : (bytes / 1048576).toFixed(1) + ' MB';
}

function localHttps() {
  try {
    const url = new URL(el('server').value);
    return url.protocol === 'https:' && /^(?:10\.|127\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)[\d.]+$/.test(url.hostname);
  } catch { return false; }
}

function fingerprint() {
  return el('fingerprint').value.trim().replace(/[:\s]/g, '').toUpperCase().replace(/(..)(?=.)/g, '$1:');
}

function controls() {
  const disabled = !state?.available || busy;
  syncPlan.refresh(state, disabled || dirty, dirty);
  for (const input of form.querySelectorAll('input')) input.disabled = disabled;
  const saved = state?.settings;
  el('badge').textContent = dirty ? tr('未保存') : running() ? tr('同步中') : saved ? tr('已配置') : tr('未配置');
  el('badge').classList.toggle('active', !!saved && !dirty);
  section.querySelector('[data-jump="sync"]').disabled = !saved;
  el('pin-row').hidden = !localHttps();
  const same = saved && el('server').value.trim() === saved.server && el('username').value.trim() === saved.username
    && fingerprint() === (saved.fingerprint || '');
  el('password').required = !same;
  el('password').placeholder = same ? tr('已保存，留空保持不变') : tr('填写应用密码');
  el('test').disabled = disabled;
  el('use-mode').disabled = disabled;
  el('trial-upload').disabled = disabled;
  el('save').disabled = disabled || !dirty || running();
  el('clear').hidden = !saved || dirty;
  el('reset').hidden = !dirty;
  el('reset').disabled = busy;
  el('clear').disabled = disabled || running();
  el('browse').disabled = disabled || !saved || dirty;
  el('parent').disabled = busy || !folder;
  el('refresh').disabled = busy;
  el('selection').textContent = tr('已选 ') + selected.size + tr(' / 50 本');
  el('import').disabled = busy || dirty || !selected.size;
  el('items').inert = busy;
  for (const item of section.querySelectorAll('#webdav-queue button, #webdav-jobs button')) item.disabled = busy || dirty;
}

function closePicker() {
  selected.clear();
  picker.hidden = true;
  el('items').replaceChildren();
  el('browse').textContent = tr('从 WebDAV 导入');
  el('browse').setAttribute('aria-expanded', 'false');
  notice('feedback', '');
}

function fill() {
  dirty = false;
  closePicker();
  showConnectionResult(null);
  const saved = state.settings;
  el('server').value = saved?.server || '';
  el('fingerprint').value = saved?.fingerprint || '';
  el('username').value = saved?.username || '';
  el('folder').value = saved?.folder || '/';
  el('managed').checked = !!saved?.managed;
  el('initial-row').hidden = !!saved;
  el('initial-info').checked = true;
  el('password').value = '';
  notice('status', !state.available ? tr('请在桌面正式模式中使用同步。') : saved ? tr('已保存，可测试连接。') : tr('尚未配置 WebDAV。'));
}

function control(action, id) {
  if (action === 'cancel' && !id && !confirm(tr('取消所有未完成的同步任务？已完成的书籍保留，未完成的下载进度将清除。'))) return;
  void perform('queue-status', async () => {
    render(await api('/control', { action, id }));
    notice('queue-status', '');
    window.dispatchEvent(new Event('library:update'));
  });
}

for (const action of ['pause', 'resume', 'retryAll', 'cancel']) el(action).onclick = () => control(action);

function renderJobs() {
  const { batch, jobs, progress: p } = state;
  const locked = ['committing', 'registering'].includes(p?.phase);
  const available = jobs.filter(job => !locked || job.id !== p.id);
  const stoppable = available.some(job => ['queued', 'running'].includes(job.status));
  const paused = jobs.some(job => job.status === 'paused');
  const failed = jobs.filter(job => job.status === 'failed').length;
  el('pause').hidden = !stoppable;
  el('resume').hidden = !paused;
  el('cancel').hidden = !(stoppable || paused);
  el('retryAll').hidden = failed < 2;
  el('queue').hidden = !jobs.length;
  el('summary').textContent = [
    batch?.total > 1 && tr('本批已处理 ') + batch.finished + ' / ' + batch.total + tr(' 本'),
    batch?.failed && tr('失败 ') + batch.failed + tr(' 本'), batch?.paused && tr('暂停 ') + batch.paused + tr(' 本'),
    jobs.length && tr('显示最近 ') + jobs.length + tr(' 条'), state.cleanupPending && tr('待清理临时文件 ') + state.cleanupPending + tr(' 个'),
  ].filter(Boolean).join(' · ');
  const signature = JSON.stringify([jobs, locked]);
  if (signature !== jobSignature) {
    jobSignature = signature;
    const nodes = state.jobs.map(job => {
      const row = document.createElement('div');
      const copy = document.createElement('div');
      const prefix = job.direction === 'upload' ? tr('上传') : tr('导入');
      const target = job.savedAs || (job.direction === 'upload' && job.relative);
      const title = job.direction === 'import' ? job.relative : job.name;
      copy.append(text('p', (job.automatic ? tr('自动') : '') + prefix + ' · ' + title + (target && target !== job.name ? ' → ' + target : '')));
      const meta = [job.finishedAt && dates.format(new Date(job.finishedAt)), job.status === 'skipped' && job.message ? tr('原书已核对') : statuses[job.status], serviceText(job.message),
        job.savedBytes && tr('保留断点 ') + size(job.savedBytes),
        job.status === 'paused' && job.direction === 'upload' && tr('继续时将重新核对并上传')].filter(Boolean);
      copy.append(text('p', meta.join(' · '), job.status === 'failed' ? 'danger' : 'setting-description'));
      row.append(copy);
      const actions = document.createElement('div');
      actions.className = 'webdav-actions';
      if (['queued', 'running', 'paused'].includes(job.status) && (!locked || job.id !== p.id)) {
        const paused = job.status === 'paused';
        actions.append(button(paused ? tr('继续') : tr('暂停'), () => control(paused ? 'resume' : 'pause', job.id)),
          button(tr('取消'), () => control('cancel', job.id), 'text-button'));
      }
      if (job.status === 'failed') {
        actions.append(button(tr('重试'), () => perform('queue-status', async () => {
          render(await api('/retry', { id: job.id }));
          notice('queue-status', '');
        })));
        if (job.savedBytes) actions.append(button(tr('清除断点'), () => control('cancel', job.id), 'text-button'));
      }
      if (actions.childElementCount) row.append(actions);
      if (job.status === 'running') {
        const meter = document.createElement('progress');
        meter.setAttribute('aria-label', prefix + tr('进度'));
        meter.dataset.id = job.id;
        copy.append(meter);
      }
      return row;
    });
    el('jobs').replaceChildren(...(nodes.length ? nodes : [text('p', tr('暂无同步记录。'), 'setting-description')]));
  }
  const meter = el('jobs').querySelector('progress');
  if (meter && p?.id === meter.dataset.id) {
    if (p.total) { meter.max = p.total; meter.value = p.bytes; }
    else meter.removeAttribute('value');
    meter.previousElementSibling.textContent = (phases[p.phase] || tr('传输中')) + (p.total || p.bytes ? ' · ' + size(p.bytes) : '')
      + (p.total ? ' / ' + size(p.total) + ' · ' + Math.floor(p.bytes / p.total * 100) + '%' : '');
  }
  el('last').textContent = [state.indexed && tr('已核对 ') + state.indexed + tr(' 个文件'),
    state.lastSync && tr('最近同步 ') + dates.format(new Date(state.lastSync))].filter(Boolean).join(' · ');
}

function render(next, reset = false) {
  const first = !state;
  state = next;
  if (first || reset) {
    fill();
    form.dispatchEvent(new CustomEvent('draft:saved', { bubbles: true }));
  }
  if (state.warning) notice('status', serviceText(state.warning), 'danger');
  renderJobs();
  controls();
}

function schedule() {
  clearTimeout(timer);
  if (visible() && (running() || state?.automation?.checking)) timer = setTimeout(refresh, 800);
}

async function refresh() {
  if (!visible() || busy) return;
  const current = ++revision;
  try {
    const next = await api();
    if (current === revision) render(next);
  } catch (error) {
    if (current === revision) notice('status', serviceText(error.message), 'danger');
  } finally { schedule(); }
}

async function perform(id, work) {
  if (busy) return;
  busy = true;
  revision++;
  controls();
  notice(id, tr('正在处理…'));
  try { await work(); }
  catch (error) { notice(id, serviceText(error.message), 'danger'); }
  finally { busy = false; controls(); schedule(); }
}

form.addEventListener('input', event => {
  if (event.target === el('server')) el('fingerprint').value = '';
  if ([el('server'), el('username'), el('fingerprint')].includes(event.target)) el('password').value = '';
  dirty = true;
  closePicker();
  showConnectionResult(null);
  notice('status', tr('配置尚未保存。'));
  controls();
});

function config() {
  return { ...Object.fromEntries(['server', 'folder', 'username', 'password'].map(key => [key, el(key).value])),
    fingerprint: fingerprint(), managed: el('managed').checked };
}

el('reset').onclick = () => { fill(); controls(); };

function showConnectionResult(result) {
  connectionResult = result;
  el('connection-result').hidden = !result;
  if (!result) return;
  el('tested-folder').textContent = result.folder;
  el('tested-mode').textContent = result.managed ? tr('托管目录') : tr('普通目录');
  el('tested-count').textContent = result.count + tr(' 本');
  const addAccess = result.canAdd === true ? tr('服务器报告可新建文件') :
    result.canAdd === false ? tr('服务器未授予新建权限') : tr('写入权限未确认');
  el('tested-access').replaceChildren(text('span', result.missing ? tr('父目录可访问') : tr('可读取目录')), text('span', addAccess));
  notice('tested-space', result.availableBytes === undefined ? '' : tr('可用空间 ') + size(result.availableBytes));
  const suggestion = result.recommendation;
  const mode = suggestion?.managed ? tr('开启托管目录') : tr('关闭托管目录');
  el('use-mode').hidden = !suggestion;
  el('use-mode').textContent = mode;
  el('trial-upload').hidden = dirty || !state?.settings || !!suggestion || result.canAdd === false;
  el('tested-next').textContent = suggestion ? tr`${suggestion.folder} 中有 ${suggestion.count} 本书。${mode}后重新测试。` :
    [result.missing && tr('首次上传时创建 Books 子目录。'),
      result.canAdd !== false && (dirty ? tr('保存设置后可从书库选一本试传。') :
        tr('在书籍菜单中选「上传到 WebDAV」，完成后在手机云端书库刷新核对。'))].filter(Boolean).join('');
}

el('use-mode').onclick = () => {
  const suggestion = connectionResult?.recommendation;
  if (!suggestion) return;
  el('managed').checked = suggestion.managed;
  el('managed').dispatchEvent(new Event('input', { bubbles: true }));
  el('test').focus();
};

el('trial-upload').onclick = () => {
  document.querySelector('.nav[data-view="library"]').click();
  document.getElementById('local-library-query').focus();
};

el('test').onclick = () => {
  if (!form.reportValidity()) return;
  showConnectionResult(null);
  void perform('status', async () => {
    const result = await api('/test', config());
    showConnectionResult(result);
    notice('status', tr('连接成功。'), 'success');
  });
};

form.onsubmit = event => {
  event.preventDefault();
  if (el('save').disabled) return;
  const next = config();
  if (!state.settings) next.initialBookInfo = el('initial-info').checked;
  if (state.settings && (state.jobs.length || state.policy.enabled) &&
      (next.managed !== !!state.settings.managed || next.fingerprint !== (state.settings.fingerprint || '')
        || ['server', 'username', 'folder'].some(key => next[key] !== state.settings[key]))
      && !confirm(tr('切换账号、证书、目录或托管模式会重置同步偏好，并清除当前队列和断点。两端书籍都保留。继续保存？'))) return;
  void perform('status', async () => {
    // Verify the exact credentials and pin being saved, even for a password-only edit.
    showConnectionResult(null);
    const probe = await api('/test', next);
    if (probe.mismatch && !confirm(serviceText(probe.message) + tr('仍要使用当前选择的空目录吗？'))) {
      showConnectionResult(probe);
      notice('status', serviceText(probe.message), 'danger');
      return;
    }
    render(await api('/settings', next), true);
    showConnectionResult(probe);
    notice('status', tr('WebDAV 设置已保存。'), 'success');
  });
};

el('clear').onclick = () => {
  if (!confirm(tr('清除此设备的 WebDAV 配置、应用密码和同步记录？两端书籍都保留。'))) return;
  void perform('status', async () => render(await api('/settings', { clear: true }), true));
};

function display(items) {
  const list = el('items');
  list.replaceChildren();
  if (!items.length) list.append(text('p', tr('这里没有可导入的电子书。'), 'setting-description'));
  function append(start) {
    for (const item of items.slice(start, start + 100)) {
      const relative = [folder, item.name].filter(Boolean).join('/');
      if (item.directory) {
        const open = button('', () => browse(relative), 'text-button');
        open.innerHTML = icon('folder');
        open.append(document.createTextNode(item.name));
        list.append(open);
        continue;
      }
      const label = document.createElement('label');
      const check = document.createElement('input');
      check.type = 'checkbox';
      check.checked = selected.has(relative);
      check.onchange = () => {
        if (check.checked && selected.size >= 50) {
          check.checked = false;
          notice('feedback', tr('每批最多导入 50 本。'), 'danger');
          return;
        }
        if (check.checked) selected.add(relative);
        else selected.delete(relative);
        controls();
      };
      label.append(check, text('span', item.name), text('small', size(item.bytes)));
      list.append(label);
    }
    if (items.length > start + 100) list.append(button(tr('显示更多'), event => {
      event.currentTarget.remove();
      append(start + 100);
    }, 'text-button'));
  }
  append(0);
  list.scrollTop = 0;
}

function browse(path) {
  return perform('feedback', async () => {
    const result = await api('/list', { folder: path });
    folder = result.folder;
    el('path').textContent = (state.settings.folder === '/' ? '' : state.settings.folder) + '/' + folder;
    display(result.items);
    picker.hidden = false;
    el('browse').textContent = tr('收起目录');
    el('browse').setAttribute('aria-expanded', 'true');
    notice('feedback', '');
    picker.scrollIntoView({ block: 'nearest' });
  });
}

el('browse').onclick = () => picker.hidden ? browse('') : closePicker();
el('parent').onclick = () => browse(folder.split('/').slice(0, -1).join('/'));
el('refresh').onclick = () => browse(folder);
el('import').onclick = () => perform('feedback', async () => {
  render(await api('/import', { paths: [...selected] }));
  closePicker();
  notice('feedback', tr('已加入同步队列，请在下方查看进度。'));
  el('jobs').scrollIntoView({ block: 'nearest' });
});

for (const jump of section.querySelectorAll('[data-jump]')) {
  jump.onclick = () => {
    const target = el(jump.dataset.jump);
    if (jump.dataset.jump === 'sync' && el('options').hidden) el('options-toggle').click();
    target.tabIndex = -1;
    target.focus({ preventScroll: true });
    target.scrollIntoView({ block: 'start' });
  };
}

const observer = new MutationObserver(() => { if (visible()) void refresh(); else clearTimeout(timer); });
const syncPlan = installSyncPlan({ el, api, perform, render, notice, text, size, controls });
for (const node of [section, settingsView]) observer.observe(node, { attributes: true, attributeFilter: ['hidden'] });
window.addEventListener('webdav:update', refresh);
controls();
