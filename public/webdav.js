import { icon } from './ui-controls.js';
import { installSyncPlan } from './webdav-plan.js';

const section = document.getElementById('group-sync-title');
const settingsView = document.getElementById('view-settings');
const el = id => document.getElementById('webdav-' + id);
const form = el('form');
const picker = el('picker');
const selected = new Set();
const dates = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'short' });
const statuses = { queued: '等待中', running: '正在核对', paused: '已暂停', cancelled: '已取消', completed: '完成', skipped: '内容相同，已跳过', failed: '失败' };
const phases = { verifyLocal: '核对本地文件', verifyRemote: '核对远端内容', uploading: '正在上传', downloading: '正在下载',
  resuming: '续传中', committing: '正在提交到远端', registering: '正在加入书库', attachments: '正在同步附属文件' };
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
  if (!response.ok) throw new Error(result.error || '无法完成 WebDAV 操作。');
  return result;
}

export async function uploadToWebdav(libraryId) {
  if (dirty) throw new Error('WebDAV 配置有未保存的更改，请先到「设置 → 同步」确认。');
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
  el('badge').textContent = dirty ? '未保存' : running() ? '同步中' : saved ? '已配置' : '未配置';
  el('badge').classList.toggle('active', !!saved && !dirty);
  section.querySelector('[data-jump="sync"]').disabled = !saved;
  el('pin-row').hidden = !localHttps();
  const same = saved && el('server').value.trim() === saved.server && el('username').value.trim() === saved.username
    && fingerprint() === (saved.fingerprint || '');
  el('password').required = !same;
  el('password').placeholder = same ? '已保存，留空保持不变' : '填写应用密码';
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
  el('selection').textContent = '已选 ' + selected.size + ' / 50 本';
  el('import').disabled = busy || dirty || !selected.size;
  el('items').inert = busy;
  for (const item of section.querySelectorAll('#webdav-queue button, #webdav-jobs button')) item.disabled = busy || dirty;
}

function closePicker() {
  selected.clear();
  picker.hidden = true;
  el('items').replaceChildren();
  el('browse').textContent = '从 WebDAV 导入';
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
  notice('status', !state.available ? '请在桌面正式模式中使用同步。' : saved ? '已保存，可测试连接。' : '尚未配置 WebDAV。');
}

function control(action, id) {
  if (action === 'cancel' && !id && !confirm('取消所有未完成的同步任务？已完成的书籍保留，未完成的下载进度将清除。')) return;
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
    batch?.total > 1 && '本批已处理 ' + batch.finished + ' / ' + batch.total + ' 本',
    batch?.failed && '失败 ' + batch.failed + ' 本', batch?.paused && '暂停 ' + batch.paused + ' 本',
    jobs.length && '显示最近 ' + jobs.length + ' 条', state.cleanupPending && '待清理临时文件 ' + state.cleanupPending + ' 个',
  ].filter(Boolean).join(' · ');
  const signature = JSON.stringify([jobs, locked]);
  if (signature !== jobSignature) {
    jobSignature = signature;
    const nodes = state.jobs.map(job => {
      const row = document.createElement('div');
      const copy = document.createElement('div');
      const prefix = job.direction === 'upload' ? '上传' : '导入';
      const target = job.savedAs || (job.direction === 'upload' && job.relative);
      const title = job.direction === 'import' ? job.relative : job.name;
      copy.append(text('p', (job.automatic ? '自动' : '') + prefix + ' · ' + title + (target && target !== job.name ? ' → ' + target : '')));
      const meta = [job.finishedAt && dates.format(new Date(job.finishedAt)), job.status === 'skipped' && job.message ? '原书已核对' : statuses[job.status], job.message,
        job.savedBytes && '保留断点 ' + size(job.savedBytes),
        job.status === 'paused' && job.direction === 'upload' && '继续时将重新核对并上传'].filter(Boolean);
      copy.append(text('p', meta.join(' · '), job.status === 'failed' ? 'danger' : 'setting-description'));
      row.append(copy);
      const actions = document.createElement('div');
      actions.className = 'webdav-actions';
      if (['queued', 'running', 'paused'].includes(job.status) && (!locked || job.id !== p.id)) {
        const paused = job.status === 'paused';
        actions.append(button(paused ? '继续' : '暂停', () => control(paused ? 'resume' : 'pause', job.id)),
          button('取消', () => control('cancel', job.id), 'text-button'));
      }
      if (job.status === 'failed') {
        actions.append(button('重试', () => perform('queue-status', async () => {
          render(await api('/retry', { id: job.id }));
          notice('queue-status', '');
        })));
        if (job.savedBytes) actions.append(button('清除断点', () => control('cancel', job.id), 'text-button'));
      }
      if (actions.childElementCount) row.append(actions);
      if (job.status === 'running') {
        const meter = document.createElement('progress');
        meter.setAttribute('aria-label', prefix + '进度');
        meter.dataset.id = job.id;
        copy.append(meter);
      }
      return row;
    });
    el('jobs').replaceChildren(...(nodes.length ? nodes : [text('p', '暂无同步记录。', 'setting-description')]));
  }
  const meter = el('jobs').querySelector('progress');
  if (meter && p?.id === meter.dataset.id) {
    if (p.total) { meter.max = p.total; meter.value = p.bytes; }
    else meter.removeAttribute('value');
    meter.previousElementSibling.textContent = (phases[p.phase] || '传输中') + (p.total || p.bytes ? ' · ' + size(p.bytes) : '')
      + (p.total ? ' / ' + size(p.total) + ' · ' + Math.floor(p.bytes / p.total * 100) + '%' : '');
  }
  el('last').textContent = [state.indexed && '已核对 ' + state.indexed + ' 个文件',
    state.lastSync && '最近同步 ' + dates.format(new Date(state.lastSync))].filter(Boolean).join(' · ');
}

function render(next, reset = false) {
  const first = !state;
  state = next;
  if (first || reset) fill();
  if (state.warning) notice('status', state.warning, 'danger');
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
    if (current === revision) notice('status', error.message, 'danger');
  } finally { schedule(); }
}

async function perform(id, work) {
  if (busy) return;
  busy = true;
  revision++;
  controls();
  notice(id, '正在处理…');
  try { await work(); }
  catch (error) { notice(id, error.message, 'danger'); }
  finally { busy = false; controls(); schedule(); }
}

form.addEventListener('input', event => {
  if (event.target === el('server')) el('fingerprint').value = '';
  if ([el('server'), el('username'), el('fingerprint')].includes(event.target)) el('password').value = '';
  dirty = true;
  closePicker();
  showConnectionResult(null);
  notice('status', '配置尚未保存。');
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
  el('tested-mode').textContent = result.managed ? '托管目录' : '普通目录';
  el('tested-count').textContent = result.count + ' 本';
  const addAccess = result.canAdd === true ? '服务器报告可新建文件' :
    result.canAdd === false ? '服务器未授予新建权限' : '写入权限未确认';
  el('tested-access').replaceChildren(text('span', result.missing ? '父目录可访问' : '可读取目录'), text('span', addAccess));
  notice('tested-space', result.availableBytes === undefined ? '' : '可用空间 ' + size(result.availableBytes));
  const suggestion = result.recommendation;
  const mode = suggestion?.managed ? '开启托管目录' : '关闭托管目录';
  el('use-mode').hidden = !suggestion;
  el('use-mode').textContent = mode;
  el('trial-upload').hidden = dirty || !state?.settings || !!suggestion || result.canAdd === false;
  el('tested-next').textContent = suggestion ? `${suggestion.folder} 中有 ${suggestion.count} 本书。${mode}后重新测试。` :
    [result.missing && '首次上传时创建 Books 子目录。',
      result.canAdd !== false && (dirty ? '保存设置后可从书库选一本试传。' :
        '在书籍菜单中选「上传到 WebDAV」，完成后在手机云端书库刷新核对。')].filter(Boolean).join('');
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
    notice('status', '连接成功。', 'success');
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
      && !confirm('切换账号、证书、目录或托管模式会重置同步偏好，并清除当前队列和断点。两端书籍都保留。继续保存？')) return;
  void perform('status', async () => {
    // Verify the exact credentials and pin being saved, even for a password-only edit.
    showConnectionResult(null);
    const probe = await api('/test', next);
    if (probe.mismatch && !confirm(probe.message + '仍要使用当前选择的空目录吗？')) {
      showConnectionResult(probe);
      notice('status', probe.message, 'danger');
      return;
    }
    render(await api('/settings', next), true);
    showConnectionResult(probe);
    notice('status', 'WebDAV 设置已保存。', 'success');
  });
};

el('clear').onclick = () => {
  if (!confirm('清除此设备的 WebDAV 配置、应用密码和同步记录？两端书籍都保留。')) return;
  void perform('status', async () => render(await api('/settings', { clear: true }), true));
};

function display(items) {
  const list = el('items');
  list.replaceChildren();
  if (!items.length) list.append(text('p', '这里没有可导入的电子书。', 'setting-description'));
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
          notice('feedback', '每批最多导入 50 本。', 'danger');
          return;
        }
        if (check.checked) selected.add(relative);
        else selected.delete(relative);
        controls();
      };
      label.append(check, text('span', item.name), text('small', size(item.bytes)));
      list.append(label);
    }
    if (items.length > start + 100) list.append(button('显示更多', event => {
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
    el('browse').textContent = '收起目录';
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
  notice('feedback', '已加入同步队列，请在下方查看进度。');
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
