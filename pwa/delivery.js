const destinations = {
  weread: { name: '微信读书', url: 'https://weread.qq.com/web/upload', web: '微信读书网页版 ↗',
    check: '微信读书书架', help: '分享菜单里找不到微信读书？打开网页版，登录后选「传书到手机」，再选 EPUB。' },
  kindle: { name: 'Kindle', url: 'https://www.amazon.com/sendtokindle', web: 'Send to Kindle ↗',
    check: 'Kindle 资料库', help: '分享菜单里找不到 Kindle？用设备绑定的亚马逊账号登录上方网页，选文件并确认发送。' },
};
const types = { epub: 'application/epub+zip', pdf: 'application/pdf', txt: 'text/plain' };

async function inspect(file, picker) {
  if (!file.size) throw new Error('文件为空，请重新下载。');
  // The paired desktop can also supply formats for other installed readers.
  if (!picker && /\.(azw3|mobi|fb2|djvu)$/i.test(file.name)) return { file, ext: 'other' };
  const ext = /\.(epub|pdf|txt)$/i.exec(file.name)?.[1].toLowerCase();
  if (!ext) throw new Error('请选择 EPUB、PDF 或 TXT 原文件。建议下载 EPUB 版。');
  // Reject common error pages and mismatched downloads without loading a full book.
  const data = await file.slice(0, 1024).arrayBuffer();
  const start = new TextDecoder().decode(data);
  if ((ext === 'epub' && !start.startsWith('PK\x03\x04')) ||
      (ext === 'pdf' && !start.includes('%PDF-')) ||
      (ext === 'txt' && (/^\s*<(?:!doctype\s+html|html|head|body)\b/i.test(start) ||
        start.startsWith('PK\x03\x04') || start.startsWith('%PDF-')))) {
    throw new Error('文件内容与扩展名不符，可能下载了网页。请重新选择电子书。');
  }
  // Preserve the original bytes and name if Files reports a generic MIME type.
  return { ext, file: file.type === types[ext] ? file :
    new File([file], file.name, { type: types[ext], lastModified: file.lastModified }) };
}

function shareable(file) {
  try { return Boolean(navigator.share && navigator.canShare?.({ files: [file] })); }
  catch { return false; }
}

export function createDelivery(root, { picker = false } = {}) {
  root.innerHTML = `
    <div class="destinations" role="group" aria-label="传书目标">
      <button type="button" data-to="weread" aria-pressed="true">
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 6Q7 3 2 5v14q5-2 10 1 5-3 10-1V5q-5-2-10 1v14"/></svg>
        微信读书
      </button>
      <button type="button" data-to="kindle" aria-pressed="false">
        <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="4" y="2" rx="3" width="16" height="20"/><path d="M8 7h8m-8 4h6m-3 7h2"/></svg>
        Kindle
      </button>
    </div>
    <input class="book-input" type="file" accept=".epub,.pdf,.txt,application/epub+zip,application/pdf,text/plain" hidden>
    <button type="button" class="choose-file">
      <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 19V5q0-1 2-1h4l3 3h8q1 0 1 1v11q0 1-2 1H5q-2 0-2-1ZM3 10h18"/></svg>
      从「文件」选书
    </button>
    <div class="picked" hidden>
      <div><strong class="file-name" dir="auto"></strong><small class="file-info"></small></div>
      <button type="button" class="remove-file quiet" aria-label="移除已选文件">×</button>
    </div>
    <p class="send-state" role="status"></p>
    <button type="button" class="send-other" hidden></button>
    <button type="button" class="send-now" hidden>打开系统分享</button>
    <div class="fallback">
      <a class="save-copy" hidden>保存到文件</a>
      <a class="web-target" target="_blank" rel="noopener noreferrer"></a>
    </div>
    <p class="web-help"></p>`;
  const find = name => root.querySelector('.' + name);
  const input = find('book-input');
  const targets = root.querySelectorAll('[data-to]');
  const send = find('send-now');
  const sendOther = find('send-other');
  const choose = find('choose-file');
  const save = find('save-copy');
  const status = find('send-state');
  let destination = 'weread', record, version = 0, objectUrl;
  const otherDestination = () => destination === 'weread' ? 'kindle' : 'weread';
  function message(text, error = false) {
    status.textContent = text;
    status.toggleAttribute('data-error', error);
  }
  function render() {
    const target = destinations[destination];
    targets.forEach(button => button.setAttribute('aria-pressed', String(button.dataset.to === destination)));
    find('web-target').href = target.url;
    find('web-target').textContent = target.web;
    find('web-help').textContent = target.help;
    find('destinations').hidden = find('fallback').hidden = find('web-help').hidden = record?.ext === 'other';
    choose.hidden = !picker || Boolean(record);
    find('picked').hidden = !picker || !record;
    send.hidden = !record || !record.canShare;
    // iOS never tells us which app the user picked, or whether it imported the book.
    const other = otherDestination();
    const offerNext = record?.ext !== 'other' && record?.results[destination]?.menuClosed &&
      !record.results[other]?.menuClosed;
    sendOther.hidden = !offerNext;
    sendOther.textContent = offerNext ? '再共享一次 · 选「' + destinations[other].name + '」' : '';
    send.classList.toggle('secondary', Boolean(offerNext));
    send.textContent = offerNext ? '重试 · 选「' + target.name + '」' : '打开系统分享';
    save.hidden = !picker || !record?.sample;
    if (!record) {
      message('选择已下载的 EPUB、PDF 或 TXT。文件只在本机处理。');
      return;
    }
    if (record.ext === 'other') {
      message(record.results[destination]?.text || '此格式可先保存，再用兼容的应用打开。');
      return;
    }
    const tip = destination === 'weread' && record.ext !== 'epub' ? '微信读书网页版建议用 EPUB。' : '';
    const state = record.results[destination];
    if (state) message(state.text, state.error);
    else if (record.canShare) message(tip + '打开系统分享，在菜单里选「' + target.name + '」。');
    else message(tip + '浏览器无法分享这个文件。请在「文件」中长按共享，或打开下方网页重新选书。');
  }
  function clear() {
    ++version;
    record = undefined;
    if (objectUrl) URL.revokeObjectURL(objectUrl);
    objectUrl = undefined;
    save.removeAttribute('href');
    save.removeAttribute('download');
    input.value = '';
    find('file-name').textContent = find('file-info').textContent = '';
    send.disabled = sendOther.disabled = false;
    targets.forEach(button => { button.disabled = false; });
    render();
  }
  async function select(original, sample = false) {
    clear();
    const id = version;
    message('正在检查文件…');
    try {
      const { file, ext } = await inspect(original, picker);
      if (version !== id) return;
      record = { file, ext, sample, canShare: shareable(file), results: {} };
      if (picker) {
        find('file-name').textContent = file.name;
        const size = file.size < 1048576 ? (file.size / 1024).toFixed(1) + ' KB' : (file.size / 1048576).toFixed(1) + ' MB';
        find('file-info').textContent = ext.toUpperCase() + ' · ' + size;
        if (sample) {
          objectUrl = URL.createObjectURL(file);
          save.href = objectUrl;
          save.download = file.name;
        }
      }
      render();
    } catch (error) {
      if (version === id) message(error instanceof DOMException ? '暂时读不到文件，请先把书下载到手机。' : error.message, true);
    }
  }
  choose.onclick = () => input.click();
  input.onchange = () => {
    const file = input.files[0];
    if (file) void select(file);
  };
  find('remove-file').onclick = () => { clear(); choose.focus(); };
  targets.forEach(button => {
    button.onclick = () => {
      destination = button.dataset.to;
      if (record || !status.hasAttribute('data-error')) render();
      else {
        const text = status.textContent;
        render();
        message(text, true);
      }
    };
  });
  async function share(to) {
    const selected = record;
    if (!selected?.canShare || send.disabled) return;
    destination = to;
    render();
    send.disabled = sendOther.disabled = true;
    targets.forEach(button => { button.disabled = true; });
    try {
      // Invoke synchronously in the user gesture. iOS alone controls the chosen recipient.
      await navigator.share({ files: [selected.file] });
      const recipient = selected.ext === 'other' ? '接收应用' : destinations[to].check;
      selected.results[to] = { menuClosed: true, text: '分享菜单已关闭。请到「' + recipient + '」确认是否收到。' };
    } catch (error) {
      selected.results[to] = error.name === 'AbortError' ? { text: '已取消分享，可以重试。' } :
        { text: '无法通过系统分享。请在「文件」中长按共享，或打开下方网页重新选书。', error: true };
    } finally {
      if (record === selected) {
        send.disabled = sendOther.disabled = false;
        targets.forEach(button => { button.disabled = false; });
        render();
      }
    }
  }
  send.onclick = () => share(destination);
  sendOther.onclick = () => share(otherDestination());
  clear();
  return { select, clear, message };
}
