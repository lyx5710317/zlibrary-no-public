import { createDelivery } from './delivery.js';

// All book data and object URLs are scoped to the current pairing.
export function createPickup({ call, resetPhone, el, show, describe, notify, siteFailure }) {
  let current, timer, objectUrl, chapters;
  const handoff = createDelivery(el('received-delivery'));
  const buttons = ['consent', 'book-progress', 'refresh-job', 'receive', 'read', 'open-pdf', 'save-file', 'received-delivery'];
  const size = bytes => bytes < 1024 ? bytes + ' B' : bytes < 1048576
    ? (bytes / 1024).toFixed(1) + ' KB' : (bytes / 1048576).toFixed(1) + ' MB';
  function message(text, warning = false) {
    el('book-status').textContent = text;
    el('book-status').toggleAttribute('data-error', warning);
  }
  function clear() {
    handoff.clear();
    if (current?.sample) {
      show('bridge', true);
      show('try', true);
      show('web', true);
      el('search-title').textContent = '通过电脑搜书';
      el('back-books').textContent = '‹ 返回结果';
    }
    current = chapters = undefined;
    clearTimeout(timer);
    if (objectUrl) URL.revokeObjectURL(objectUrl);
    objectUrl = undefined;
    for (const name of buttons) show(name, false);
    if (el('reader').open) el('reader').close();
    for (const id of ['book-title', 'book-version', 'book-publisher', 'book-status', 'summary-text',
      'chapter', 'reader-text', 'reader-title']) el(id).replaceChildren();
    for (const link of ['open-pdf', 'save-file']) el(link).removeAttribute('href');
    el('save-file').removeAttribute('download');
    el('permitted').checked = false;
    el('download').disabled = true;
    el('synopsis').open = false;
    show('synopsis', false);
    show('selection', false);
    show('books', true);
    show('search-status', true);
    show('back-books', true);
  }
  function request(item, route, input, onBytes) {
    return call(route, {
      Authorization: 'Bearer ' + item.token, ...(input && { 'Content-Type': 'application/json' }),
    }, input, onBytes);
  }
  function failure(item, error, hint = '') {
    if (current !== item) return;
    if (error.message === 'disconnected') return resetPhone(describe('disconnected'));
    siteFailure(error);
    message((describe(error.message) || '操作未完成。') + hint, true);
  }
  async function select(pair, index, book, label) {
    clear();
    const item = current = { token: pair.token, index, book, label };
    show('selection', true);
    show('books', false);
    show('search-status', false);
    el('book-title').textContent = book.title;
    el('book-version').textContent = label;
    message('正在从电脑读取版本详情…');
    el('back-books').focus();
    try {
      const data = await request(item, 'details', { index });
      if (item !== current) return;
      el('book-version').textContent = [label, data.size].filter(Boolean).join(' · ');
      el('book-publisher').textContent = [data.publisher, data.isbn && 'ISBN ' + data.isbn].filter(Boolean).join(' · ');
      el('summary-text').textContent = data.description;
      show('synopsis', Boolean(data.description));
      show('consent', data.supported);
      message(data.supported ? '请核对版本。电脑会保留文件，手机可接收不超过 64 MiB 的文件。' : '此格式暂不支持取书。');
    } catch (error) { failure(item, error); }
  }
  el('back-books').onclick = () => {
    if (current.sample) {
      resetPhone();
      return el('sample').focus();
    }
    const index = current.index;
    clear();
    el('books').querySelectorAll('button')[index]?.focus();
  };
  el('permitted').onchange = () => { el('download').disabled = !el('permitted').checked; };

  async function update(submit) {
    const item = current;
    if (!item || item.pending || (submit && !el('permitted').checked)) return;
    clearTimeout(timer);
    item.pending = true;
    for (const id of ['consent', 'refresh-job', 'back-books']) show(id, false);
    if (submit) message('正在加入电脑下载队列…');
    try {
      const info = await request(item, submit ? 'download' : 'progress', submit ? { index: item.index } : undefined);
      if (current !== item) return;
      const active = info.status === 'running' || info.status === 'queued';
      show('book-progress', active);
      if (info.percent == null) el('book-progress').removeAttribute('value');
      else el('book-progress').value = info.percent;
      if (info.status === 'completed') {
        if (info.tooLarge) return message('文件为 ' + size(info.bytes) + '，超出接收上限。请在电脑上打开。', true);
        item.info = info;
        message('电脑已就绪 · ' + info.format + ' · ' + size(info.bytes));
        show('receive', true);
      } else if (active) {
        message(info.status === 'queued' ? '正在排队…' : '电脑正在下载' + (info.percent == null ? '…' : ' · ' + info.percent + '%'));
        timer = setTimeout(() => update(false), 2500);
      } else {
        message(info.status === 'paused' ? '队列已暂停。请在电脑上处理后刷新进度。' : '下载已取消或失败。请在电脑上检查任务后刷新进度。', true);
        show('refresh-job', true);
      }
    } catch (error) {
      if (current !== item) return;
      const safe = submit && ['queue-held', 'busy', 'check-login', 'offline'].includes(error.message);
      show('back-books', safe);
      show('consent', safe);
      show('refresh-job', !safe);
      failure(item, error, safe ? '' : '请先核对电脑上的任务，避免重复下载。');
    } finally { item.pending = false; }
  }
  el('download').onclick = () => update(true);
  el('refresh-job').onclick = () => update(false);

  async function receive(item, response) {
    if (Number(response.headers.get('Content-Length')) !== item.info.bytes || !response.body) {
      await response.body?.cancel();
      throw new Error('check-queue');
    }
    const reader = response.body.getReader();
    const chunks = [];
    let bytes = 0;
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        bytes += value.byteLength;
        if (item !== current || bytes > item.info.bytes) throw new Error('check-queue');
        chunks.push(value);
        el('book-progress').value = 100 * bytes / item.info.bytes;
        message('正在接收 ' + size(bytes) + ' / ' + size(item.info.bytes));
      }
    } finally { await reader.cancel(); }
    if (bytes !== item.info.bytes) throw new Error('check-queue');
    const stem = item.book.title.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').slice(0, 70).trim() || 'Book';
    return new File(chunks, stem + '.' + item.info.format.toLowerCase(), { type: response.headers.get('Content-Type') });
  }
  async function sampleFile(item) {
    const options = { cache: 'no-store', credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(12000) };
    const meta = await fetch('./sample.json', options);
    if (!meta.ok) throw new Error('network');
    item.info = await meta.json();
    if (item !== current) return;
    item.book = { title: item.info.title };
    el('book-title').textContent = item.book.title;
    el('book-version').textContent = '自制样书 · 中文 · EPUB · 两章';
    const response = await fetch('./sample.epub', options);
    if (!response.ok) throw new Error('network');
    return receive(item, response);
  }
  el('sample').onclick = () => {
    clear();
    current = { sample: true };
    for (const id of ['bridge', 'try', 'web', 'search-form', 'books', 'search-status']) show(id, false);
    show('search', true);
    show('selection', true);
    el('search-title').textContent = '试收样书';
    el('back-books').textContent = '‹ 返回配对';
    el('back-books').focus();
    void collect();
  };
  el('receive').onclick = collect;
  async function collect() {
    const item = current;
    show('receive', false);
    show('book-progress', true);
    el('book-progress').removeAttribute('value');
    message('正在核对电脑上的文件…');
    try {
      const file = await (item.sample ? sampleFile(item) : request(item, 'receive', undefined, res => receive(item, res)));
      if (current !== item) return;
      item.file = file;
      objectUrl = URL.createObjectURL(file);
      el('save-file').download = file.name;
      el('save-file').href = objectUrl;
      show('save-file', true);
      show('received-delivery', true);
      void handoff.select(file);
      if (item.info.format === 'PDF') {
        el('open-pdf').href = objectUrl;
        show('open-pdf', true);
      }
      show('read', ['TXT', 'EPUB'].includes(item.info.format) && file.size <= 16 * 1024 * 1024);
      if (item.sample) notify('sample');
      message('已接收 ' + size(file.size) + (item.sample ? '。可以试读、保存或用其他应用打开。' : '。请在断开或刷新前保存文件。'));
    } catch (error) {
      if (current !== item) return;
      show('receive', true);
      if (item.sample) message('未能收到样书，请检查电脑连接并重新接收。', true);
      else failure(item, error, '可以重新接收同一文件。');
    } finally { if (current === item) show('book-progress', false); }
  }
  function render(index) {
    el('chapter').selectedIndex = index;
    el('reader-text').textContent = chapters[index].text;
    el('reader-text').scrollTop = 0;
    el('prev').disabled = index === 0;
    el('next').disabled = index === chapters.length - 1;
  }
  el('chapter').onchange = event => render(event.target.selectedIndex);
  el('prev').onclick = () => render(el('chapter').selectedIndex - 1);
  el('next').onclick = () => render(el('chapter').selectedIndex + 1);
  el('close-reader').onclick = () => el('reader').close();
  el('read').onclick = async () => {
    const item = current;
    if (chapters) return el('reader').showModal();
    el('read').disabled = true;
    message('正在准备纯文字阅读…');
    try {
      const sections = item.info.format === 'TXT'
        ? [{ title: item.book.title, text: await item.file.text() }]
        : item.sample ? item.info.chapters : (await request(item, 'read')).chapters;
      if (current !== item) return;
      if (!sections?.length) throw new Error('empty');
      chapters = sections;
      el('reader-title').textContent = item.book.title;
      show('chapters', chapters.length > 1);
      el('chapter').replaceChildren(...chapters.map(part => new Option(part.title)));
      render(0);
      el('reader').showModal();
      message(item.sample ? '试读完成后，可保存样书或返回配对。' : '纯文字阅读已就绪。请在断开或刷新前保存文件。');
    } catch (error) { failure(item, error, '请保存文件后用系统阅读器打开。'); }
    finally { el('read').disabled = false; }
  };
  return { select, clear };
}
