import { serviceText, tr, locale } from './i18n.js';
const resultNames = {
  running: tr('执行中'), succeeded: tr('成功'), denied: tr('拒绝'), failed: tr('失败'), interrupted: tr('中断'),
};
const eventNames = {
  connected: tr('建立连接'), disconnected: tr('断开连接'), connection_lost: tr('连接中断'),
  download_completed: tr('下载完成'), download_failed: tr('下载失败'), download_cancelled: tr('下载已取消'),
};
const clock = new Intl.DateTimeFormat(locale, {
  month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
});
const stamp = date => clock.format(new Date(date));
const $ = id => document.getElementById(id);

export function setupMcpLog({ request, labels, locate, taskState, visible, onTab }) {
  const tabs = [...$('mcp-tabs').querySelectorAll('button')];
  const panel = $('mcp-log');
  const clients = $('mcp-filter-client');
  const tools = $('mcp-filter-tool');
  const outcomes = $('mcp-filter-outcome');
  const body = $('mcp-history').tBodies[0];
  const record = $('mcp-log-enabled');
  const subjects = $('mcp-log-subjects');
  const notice = $('mcp-log-notice');
  const warning = $('mcp-log-warning');
  const clear = $('mcp-clear-log');
  const save = $('mcp-export');
  let page = 1, expanded, timer, read, pending = false, saving = false, previousClients;
  for (const [value, label] of labels) tools.add(new Option(label, value));

  const filters = () => ({
    client: clients.value, tool: tools.value, outcome: outcomes.value,
    days: Number($('mcp-filter-days').value), page,
  });

  function show(log, reset = false) {
    for (const tab of tabs) {
      const pane = $(tab.getAttribute('aria-controls'));
      pane.hidden = (pane === panel) !== log;
      tab.setAttribute('aria-pressed', String(!pane.hidden));
    }
    panel.closest('.settings-content').scrollTop = 0;
    onTab();
    if (log && reset) {
      clients.value = tools.value = outcomes.value = '';
      outcomes.disabled = false;
      $('mcp-filter-days').value = '30';
      navigate(1);
    } else if (log) refresh(true);
    else read?.abort();
  }
  tabs.forEach((tab, i) => tab.addEventListener('click', () => show(i === 1)));

  function fillRow(entry, container) {
    const row = document.createElement('tr');
    const title = eventNames[entry.event] || labels.get(entry.tool) || entry.tool;
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'mcp-log-action';
    button.dataset.logId = entry.id;
    button.textContent = title;
    button.setAttribute('aria-expanded', String(expanded === entry.id));
    row.insertCell().textContent = stamp(entry.at);
    row.insertCell().textContent = entry.clientName || tr('未识别客户端');
    row.insertCell().append(button);
    const result = document.createElement('span');
    result.textContent = resultNames[entry.outcome] || (entry.event === 'connection_lost' ? tr('中断')
      : entry.event?.startsWith('download_') ? tr('下载') : tr('连接'));
    result.className = 'mcp-access-status';
    result.dataset.result = entry.outcome || entry.event;
    row.insertCell().append(result);
    row.insertCell().textContent = entry.durationMs == null ? '—' : entry.durationMs + ' ms';
    container.append(row);
    const details = document.createElement('tr');
    details.className = 'mcp-log-detail';
    details.hidden = expanded !== entry.id;
    const content = details.insertCell();
    content.colSpan = 5;
    const meta = [entry.tool, entry.subject, entry.startedAt && tr('开始 ') + stamp(entry.startedAt),
      entry.total != null && tr('共 ') + entry.total + tr(' 项'), taskState(entry), entry.reason,
      entry.event && title + ' · ' + new Date(entry.at).toLocaleString(locale),
      entry.event === 'connection_lost' && tr('本地连接已关闭，未收到结束通知。部分客户端退出时会直接关闭连接。')];
    content.textContent = meta.filter(Boolean).join(' · ');
    if (entry.taskId || entry.downloadJobId || entry.handoffId || entry.handoffAttemptId) {
      const go = document.createElement('button');
      go.type = 'button';
      go.className = 'text-button';
      go.textContent = entry.taskId ? tr('定位任务') : entry.downloadJobId ? tr('定位下载') : tr('查看回执');
      go.addEventListener('click', () => locate(entry));
      content.append(go);
    }
    row.addEventListener('click', () => {
      const previous = body.querySelector('[aria-expanded="true"]');
      if (previous && previous !== button) {
        previous.setAttribute('aria-expanded', 'false');
        previous.closest('tr').nextElementSibling.hidden = true;
      }
      details.hidden = !details.hidden;
      button.setAttribute('aria-expanded', String(!details.hidden));
      expanded = details.hidden ? undefined : entry.id;
    });
    container.append(details);
  }

  function render(data) {
    page = data.page;
    const { succeeded, failed, denied, running, interrupted } = data.counts;
    $('mcp-statistics').textContent = [
      tr('今日调用 ') + (succeeded + failed + denied + running + interrupted), tr('成功 ') + succeeded,
      tr('失败 ') + failed, tr('拒绝 ') + denied, running && tr('执行中 ') + running, interrupted && tr('中断 ') + interrupted,
    ].filter(Boolean).join('  ·  ');
    const signature = JSON.stringify(data.clients);
    if (signature !== previousClients) {
      previousClients = signature;
      const client = clients.value;
      clients.replaceChildren(new Option(tr('全部 Agent'), ''), ...data.clients.map(name => new Option(name, name)));
      if (client && data.clients.includes(client)) clients.value = client;
      else if (client) pending = true;
    }
    const focused = body.contains(document.activeElement) && document.activeElement.dataset.logId;
    const rows = document.createDocumentFragment();
    for (const entry of data.entries) fillRow(entry, rows);
    body.replaceChildren(rows);
    if (focused) body.querySelector('[data-log-id="' + CSS.escape(focused) + '"]')?.focus({ preventScroll: true });
    $('mcp-log-empty').hidden = data.total > 0;
    $('mcp-log-empty').textContent = data.enabled ? tr('暂无符合条件的记录') : tr('已暂停记录');
    $('mcp-log-count').textContent = tr('共 ') + data.total + tr(' 条 · 第 ') + page + ' / ' + data.pages + tr(' 页');
    $('mcp-log-previous').disabled = page <= 1;
    $('mcp-log-next').disabled = page >= data.pages;
    record.checked = data.enabled;
    record.disabled = false;
    subjects.checked = data.subjects;
    subjects.disabled = !data.enabled;
    clear.disabled = !data.clients.length && !data.warning;
    save.disabled = !data.total || !window.desktopLibrary?.exportMcpLog;
    warning.hidden = !data.warning;
    warning.textContent = serviceText(data.warning) || '';
  }

  function refresh(immediate = false) {
    if (panel.hidden || !visible()) return;
    if (immediate) {
      clearTimeout(timer);
      timer = undefined;
      read?.abort();
    } else if (timer) return;
    if (saving || read) { pending = true; return; }
    timer = setTimeout(async () => {
      timer = undefined;
      if (panel.hidden || !visible() || saving) return;
      read = new AbortController();
      pending = false;
      try {
        const data = await request('/api/mcp/log', filters(), read.signal);
        if (!read.signal.aborted) render(data);
      } catch (error) {
        if (!read.signal.aborted) {
          warning.hidden = false;
          warning.textContent = serviceText(error.message);
        }
      } finally {
        read = undefined;
        if (pending) refresh();
      }
    }, immediate ? 0 : 300);
  }

  function navigate(next) {
    page = next;
    expanded = undefined;
    notice.textContent = '';
    refresh(true);
    panel.closest('.settings-content').scrollTop = 0;
    body.closest('.mcp-table-shell').scrollTo(0, 0);
  }
  $('mcp-filters').addEventListener('change', () => {
    outcomes.disabled = ['downloads', 'connections'].includes(tools.value);
    if (outcomes.disabled) outcomes.value = '';
    navigate(1);
  });
  $('mcp-log-previous').addEventListener('click', () => navigate(page - 1));
  $('mcp-log-next').addEventListener('click', () => navigate(page + 1));

  async function configure(remove) {
    if (saving) return;
    if (remove && !window.confirm(tr('清空所有 MCP 历史日志和最近活动？正在执行的任务会继续。'))) return;
    saving = true;
    read?.abort();
    record.disabled = subjects.disabled = clear.disabled = true;
    try {
      await request('/api/mcp/log/settings', remove ? { clear: true } : { enabled: record.checked, subjects: subjects.checked });
      notice.textContent = remove ? tr('已清空日志。') : record.checked ? tr('日志设置已保存。') : tr('已暂停保存。最近活动仍在本次会话中显示。');
      if (remove) { clients.value = ''; page = 1; expanded = undefined; }
    } catch (error) { notice.textContent = serviceText(error.message); }
    finally { saving = false; refresh(true); }
  }
  record.addEventListener('change', () => void configure(false));
  subjects.addEventListener('change', () => void configure(false));
  clear.addEventListener('click', () => void configure(true));
  save.addEventListener('click', async () => {
    save.disabled = true;
    try {
      if (await window.desktopLibrary.exportMcpLog(filters())) notice.textContent = tr('已导出符合筛选条件的脱敏日志。');
    } catch { notice.textContent = tr('导出失败，请检查保存位置及 .jsonl 扩展名。'); }
    finally { refresh(true); }
  });
  return { show, refresh, visible: () => !panel.hidden && visible() };
}
