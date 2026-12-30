import { serviceText, tr } from './i18n.js';
const directions = { both: tr('双向同步'), upload: tr('仅上传'), download: tr('仅下载') };
const labels = {
  localOnly: tr('仅本地有'), remoteOnly: tr('仅网盘有'), same: tr('已核对一致'), unchecked: tr('同名同大小，待核对'),
  conflict: tr('同名或两端有变化'), localChanged: tr('本地有变化'), remoteChanged: tr('网盘版本有变化'),
  remoteMissing: tr('网盘原副本已移除'), localMissing: tr('本地原副本已移除'), unavailable: tr('文件不可用或超出限制'),
  pending: tr('已在队列中'), review: tr('上次未完成，待确认'),
};

export function installSyncPlan({ el, api, perform, render, notice, text, size, controls }) {
  const form = el('options');
  const field = key => form.elements.namedItem(key);
  const fields = [...form.querySelectorAll('input,select')];
  const selected = new Map();
  let preview, policy, edited = false;

  function setPolicy(value) {
    policy = value;
    edited = false;
    for (const input of fields) {
      if (input.type === 'checkbox') input.checked = value[input.name];
      else input.value = value[input.name];
    }
    form.dispatchEvent(new CustomEvent('draft:saved', { bubbles: true }));
  }

  function hidePlan() {
    el('diff').hidden = true;
    el('diff-items').replaceChildren();
    preview = null;
    selected.clear();
  }

  function refresh(state, blocked, addressChanged) {
    const section = el('sync');
    section.hidden = !state?.settings;
    if (section.hidden || addressChanged) {
      hidePlan();
      form.hidden = true;
      policy = null;
      notice('plan-status', '');
      if (section.hidden) return;
    }
    if (!policy || !edited) setPolicy(state.policy);
    const enabled = field('enabled').checked;
    const mode = field('mode').value;
    const auto = state.automation;
    el('mode-summary').textContent = directions[mode] + ' · ' + (enabled ? tr('自动同步开启') : tr('自动同步关闭')) + (edited ? tr(' · 未保存') : '');
    const last = auto?.last;
    notice('auto-status', auto?.checking ? tr('正在自动检查书库…') : serviceText(last?.message), last?.problem ? 'danger' : '');
    el('options-toggle').setAttribute('aria-expanded', String(!form.hidden));
    el('options-toggle').disabled = blocked;
    el('options-toggle').textContent = form.hidden ? tr('同步偏好') : tr('收起偏好');
    el('compare').disabled = blocked || edited;
    el('compare').textContent = preview ? tr('重新比较') : tr('查看差异');
    form.inert = blocked;
    el('diff').inert = blocked;
    el('options-save').disabled = !edited || blocked;
    const upload = mode !== 'download';
    el('upload-kinds').hidden = !upload;
    el('auto-triggers').hidden = !enabled;
    field('afterDownload').parentElement.hidden = !upload || !field('originals').checked;
    field('afterConversion').parentElement.hidden = !upload || !field('converted').checked;
    field('startup').disabled = !upload;
    if (!upload) field('startup').checked = true;
    el('auto-note').textContent = (upload ? tr('启动同步会检查现有书库，下载或转换后只检查新书。') : tr('启动时检查网盘当前目录。'))
      + tr('每次最多 50 本。') + (field('wifiOnly').checked ? tr('无法确认 Wi-Fi 时跳过自动任务。') : '');
  }

  el('options-toggle').onclick = () => {
    form.hidden = !form.hidden;
    if (!form.hidden) hidePlan();
    controls();
  };
  el('options-reset').onclick = () => {
    setPolicy(policy);
    form.hidden = true;
    notice('plan-status', '');
    controls();
  };
  form.onchange = () => {
    edited = true;
    hidePlan();
    notice('plan-status', tr('请保存同步偏好后再查看差异。'));
    controls();
  };
  form.onsubmit = event => {
    event.preventDefault();
    const next = Object.fromEntries(fields.map(input => [input.name, input.type === 'checkbox' ? input.checked : input.value]));
    if (next.enabled) {
      const content = next.mode === 'download' ? tr('启动时会从网盘下载新增书籍。')
        : next.startup ? tr('启动时会检查现有书库，并按范围上传书籍，包括所选范围内的本地文件。')
          : tr('选定的下载或转换任务完成后，会自动上传新书。');
      if (!confirm(tr('启用') + directions[next.mode] + tr('的自动任务？\n') + content + tr('\n同名或已删除的书籍留待手动确认。'))) return;
    }
    void perform('plan-status', async () => {
      const result = await api('/policy', next);
      setPolicy(result.policy);
      form.hidden = true;
      render(result);
      notice('plan-status', tr('同步偏好已保存。'), 'success');
    });
  };

  function counts() {
    const uploads = [...selected.values()].filter(direction => direction === 'upload').length;
    el('diff-count').textContent = tr('已选上传 ') + uploads + tr(' 本 · 导入 ') + (selected.size - uploads) + tr(' 本');
    el('apply').disabled = !selected.size;
    el('select-none').disabled = !selected.size;
    el('select-new').disabled = !preview.items.some(item => item.suggested);
  }

  function display() {
    const list = el('diff-items');
    const filter = el('diff-filter').value;
    const items = preview.items.filter(item => {
      if (filter === 'same') return item.status === 'same';
      if (filter === 'new') return !!item.suggested;
      if (filter === 'review') return item.status !== 'same' && !item.suggested && item.choices.length > 0;
      return item.status !== 'same';
    });
    list.replaceChildren();
    if (!items.length) list.append(text('p', tr('当前筛选下没有项目。'), 'setting-description'));
    function append(start) {
      for (const item of items.slice(start, start + 100)) {
        const row = document.createElement('div');
        const info = document.createElement('div');
        const name = [...new Set([item.local, item.remote].filter(Boolean))].join(' ↔ ');
        const details = [labels[item.status], item.converted && tr('转换版'), item.localBytes && tr('本地 ') + size(item.localBytes),
          item.remoteBytes && tr('网盘 ') + size(item.remoteBytes)];
        info.append(text('p', name), text('p', details.filter(Boolean).join(' · '), 'setting-description'));
        row.append(info);
        if (item.choices.length) {
          const select = document.createElement('select');
          select.setAttribute('aria-label', name + tr(' 的同步操作'));
          select.append(new Option(tr('跳过'), ''));
          for (const action of item.choices) {
            const label = action === 'upload' ? tr('上传') : tr('导入');
            select.append(new Option(label + (item.status === 'same' ? tr('附属文件') : ''), action));
          }
          select.value = selected.get(item.id) || '';
          select.onchange = () => {
            if (select.value && !selected.has(item.id) && selected.size >= 50) {
              select.value = '';
              notice('plan-status', tr('每批最多选择 50 本，请先取消部分选择。'), 'danger');
              return;
            }
            if (select.value) selected.set(item.id, select.value);
            else selected.delete(item.id);
            notice('plan-status', '');
            counts();
          };
          row.append(select);
        } else if (item.status !== 'same') {
          row.append(text('span', ['unavailable', 'pending'].includes(item.status) ? tr('跳过') : tr('范围外'), 'setting-description'));
        }
        list.append(row);
      }
      if (items.length > start + 100) {
        const more = text('button', tr('显示更多'), 'text-button');
        more.type = 'button';
        more.onclick = () => { more.remove(); append(start + 100); };
        list.append(more);
      }
    }
    append(0);
    list.scrollTop = 0;
    counts();
  }

  function selectNew() {
    selected.clear();
    for (const item of preview.items) {
      if (item.suggested) selected.set(item.id, item.suggested);
      if (selected.size === 50) break;
    }
    el('diff-filter').value = 'differences';
    display();
  }
  el('diff-filter').onchange = display;
  el('select-new').onclick = selectNew;
  el('select-none').onclick = () => { selected.clear(); display(); };
  el('diff-close').onclick = () => { hidePlan(); controls(); };
  el('compare').onclick = () => perform('plan-status', async () => {
    hidePlan();
    form.hidden = true;
    preview = await api('/compare', {});
    const same = preview.items.filter(item => item.status === 'same').length;
    el('diff-summary').textContent = [tr('新增可同步 ') + preview.items.filter(item => item.suggested).length + tr(' 本'),
      tr('已核对一致 ') + same + tr(' 本'), preview.folders && tr('未扫描 ') + preview.folders + tr(' 个子目录'),
      preview.availableBytes !== undefined && tr('网盘可用 ') + size(preview.availableBytes)].filter(Boolean).join(' · ');
    selectNew();
    el('diff').hidden = false;
    notice('plan-status', '');
    el('diff').scrollIntoView({ block: 'nearest' });
  });
  el('apply').onclick = () => perform('plan-status', async () => {
    const rows = [...selected].map(([id, direction]) => ({ id, direction }));
    const result = await api('/apply', { token: preview.token, selected: rows });
    hidePlan();
    render(result);
    notice('plan-status', tr('已提交 ') + rows.length + tr(' 本，请在同步记录查看进度。'), 'success');
    window.dispatchEvent(new Event('library:update'));
    el('jobs').scrollIntoView({ block: 'nearest' });
  });
  return { refresh };
}
