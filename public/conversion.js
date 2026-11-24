const dialog = document.querySelector('#conversion-dialog');
const form = dialog.querySelector('#conversion-form');
const startButton = form.querySelector('#conversion-start');
const bookName = form.querySelector('#conversion-book');
const bookFormat = form.querySelector('#conversion-format');
const jobsList = dialog.querySelector('#conversion-jobs');
const availabilityNotice = dialog.querySelector('#conversion-availability');
const actionNotice = dialog.querySelector('#conversion-notice');
const openButton = document.querySelector('#open-conversions');

const outputs = new Map([['EPUB', 'TXT'], ['TXT', 'EPUB']]);
const active = new Set(['queued', 'running']);
const statusLabels = new Map([
  ['queued', '等待转换'], ['running', '正在转换'], ['completed', '已加入书库'],
  ['failed', '转换失败'], ['cancelled', '已取消'], ['interrupted', '已中断'],
]);
const dates = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'short' });
let current;

export function conversionOutputFormat(format) {
  return outputs.get(format);
}

function notice(node, message, error = false) {
  node.hidden = !message;
  node.textContent = message || '';
  node.classList.toggle('danger', error);
}

async function request(action = '', input, signal) {
  const response = await fetch('/api/conversions' + action, input === undefined ? { signal } : {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-local-client': '1' },
    body: JSON.stringify(input),
  });
  const result = await response.json().catch(() => null);
  if (!response.ok || !result) throw new Error(result?.error || '暂时无法连接转换服务。');
  return result;
}

function createNode(tag, className, text) {
  const node = document.createElement(tag);
  node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function resultControl(view, id) {
  const bridge = window.desktopLibrary;
  if (!bridge?.openLibraryFile) {
    const link = createNode('a', 'button small', '保存副本');
    link.href = '/api/library/files/' + encodeURIComponent(id);
    return link;
  }
  const button = createNode('button', 'button small', '打开文件');
  button.type = 'button';
  button.addEventListener('click', async () => {
    button.disabled = true;
    try {
      if (!await bridge.openLibraryFile(id)) throw new Error('无法打开转换文件，请在「我的书库」核对文件位置。');
    } catch (error) {
      if (current === view) notice(actionNotice, error.message, true);
    } finally {
      button.disabled = false;
    }
  });
  return button;
}

function renderJob(view, job) {
  const row = createNode('li', 'conversion-job');
  row.dataset.conversionJob = job.id;
  row.tabIndex = -1;
  const info = createNode('div', 'conversion-job-info');
  const timestamp = Date.parse(job.updatedAt || job.createdAt);
  const formats = `${job.sourceFormat} → ${job.format}`;
  info.append(createNode('strong', '', job.sourceTitle || '书库文件'),
    createNode('p', '', Number.isFinite(timestamp) ? `${formats} · ${dates.format(timestamp)}` : formats));
  if (job.error) info.append(createNode('p', '', job.error));

  const controls = createNode('div', 'conversion-job-actions');
  const statusClass = statusLabels.has(job.status) ? ' status-' + job.status : '';
  controls.append(createNode('span', 'status-pill' + statusClass, statusLabels.get(job.status) || '状态待确认'));
  if (active.has(job.status)) {
    const button = createNode('button', 'button small', '取消转换');
    button.type = 'button';
    button.addEventListener('click', () => void write(view, '/cancel', { id: job.id }, button));
    controls.append(button);
  } else if (job.status === 'completed' && job.resultLibraryId) {
    controls.append(resultControl(view, job.resultLibraryId));
  }
  row.append(info, controls);
  return row;
}

function render(view) {
  form.hidden = !view.book || view.submitted;
  startButton.disabled = !view.available || view.busy;
  const demo = document.querySelector('#demo-banner').hidden === false;
  const unavailable = demo ? '演示模式不支持文件转换。' : '请先安装本地 Calibre，再重新打开转换窗口。';
  notice(availabilityNotice, view.available === false ? unavailable : '');

  const signature = JSON.stringify(view.jobs);
  if (signature === view.signature) return;
  view.signature = signature;
  const focusedJob = jobsList.contains(document.activeElement)
    ? document.activeElement.closest('[data-conversion-job]')?.dataset.conversionJob : null;
  if (view.jobs.length) jobsList.replaceChildren(...view.jobs.map(job => renderJob(view, job)));
  else jobsList.replaceChildren(createNode('li', 'conversion-empty', '暂无转换任务'));
  if (focusedJob) jobsList.querySelector(`[data-conversion-job="${CSS.escape(focusedJob)}"]`)?.focus({ preventScroll: true });
}

async function refresh(view) {
  if (current !== view) return;
  clearTimeout(view.timer);
  view.read?.abort();
  const read = new AbortController();
  view.read = read;
  let retry = false;
  try {
    const snapshot = await request('', undefined, read.signal);
    if (current !== view || read.signal.aborted) return;
    if (!Array.isArray(snapshot.jobs)) throw new Error('无法读取转换任务。');
    view.available = snapshot.available === true;
    view.jobs = snapshot.jobs;
    if (view.readFailed) notice(actionNotice, '');
    view.readFailed = false;
    render(view);
  } catch (error) {
    if (current !== view || read.signal.aborted) return;
    view.readFailed = retry = true;
    notice(actionNotice, error.message, true);
  } finally {
    if (current === view && view.read === read && (retry || view.jobs.some(job => active.has(job.status)))) {
      view.timer = setTimeout(() => void refresh(view), 1200);
    }
  }
}

async function write(view, action, input, button) {
  if (current !== view || view.busy) return;
  view.busy = true;
  button.disabled = true;
  startButton.disabled = true;
  notice(actionNotice, '');
  try {
    const { job } = await request(action, input);
    if (current !== view) return;
    if (!job?.id) throw new Error('转换服务未返回任务编号。');
    view.readFailed = false;
    if (action === '/start') view.submitted = true;
    view.jobs = [job, ...view.jobs.filter(previous => previous.id !== job.id)];
    notice(actionNotice, action === '/start' ? '已提交转换任务。' : '已请求取消转换。');
    render(view);
    if (action === '/start') jobsList.querySelector(`[data-conversion-job="${CSS.escape(job.id)}"]`)?.focus({ preventScroll: true });
    void refresh(view);
  } catch (error) {
    if (current === view) notice(actionNotice, error.message, true);
  } finally {
    if (current === view) {
      view.busy = false;
      button.disabled = false;
      render(view);
    }
  }
}

export function openConversion(book = null) {
  if (dialog.open) return;
  const format = conversionOutputFormat(book?.format);
  if (book && !format) return;
  current?.read?.abort();
  clearTimeout(current?.timer);
  current = { book, format, requestId: book ? crypto.randomUUID() : null, jobs: [], available: null };
  bookName.textContent = book?.title || '';
  bookFormat.textContent = book ? `${book.format} → ${format}` : '';
  notice(actionNotice, '');
  render(current);
  dialog.showModal();
  void refresh(current);
}

openButton.addEventListener('click', () => openConversion());
form.addEventListener('submit', event => {
  event.preventDefault();
  if (!current?.book || !current.available || current.submitted) return;
  const { book, format, requestId } = current;
  void write(current, '/start', { libraryId: book.id, format, requestId }, startButton);
});
dialog.addEventListener('close', () => {
  if (dialog.open) return;
  current?.read?.abort();
  clearTimeout(current?.timer);
  current = null;
});
