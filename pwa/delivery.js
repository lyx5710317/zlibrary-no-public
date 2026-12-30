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
    <button type="button" class="send-now" hidden>分享这本书</button>
    <a class="save-copy" hidden>保存到文件</a>
    <details class="share-help" hidden>
      <summary>找不到接收应用？</summary>
      <p>可先保存到「文件」，再手动上传。下方链接不会自动附带书籍。</p>
      <a href="https://weread.qq.com/web/upload" target="_blank" rel="noopener noreferrer">微信读书网页版 ↗</a>
      <p>登录后选「传书到手机」，建议选择 EPUB 文件。</p>
      <a href="https://www.amazon.com/sendtokindle" target="_blank" rel="noopener noreferrer">Send to Kindle ↗</a>
      <p>用设备绑定的亚马逊账号登录，选文件并确认发送。</p>
    </details>`;
  const find = name => root.querySelector('.' + name);
  const input = find('book-input');
  const send = find('send-now');
  const help = find('share-help');
  const choose = find('choose-file');
  const save = find('save-copy');
  const status = find('send-state');
  let record, version = 0, objectUrl;
  function message(text, error = false) {
    status.textContent = text;
    status.toggleAttribute('data-error', error);
  }
  function render() {
    choose.hidden = !picker || Boolean(record);
    find('picked').hidden = !picker || !record;
    send.hidden = !record?.canShare;
    help.hidden = !record || record.ext === 'other';
    help.open = !help.hidden && !record.canShare;
    save.hidden = !picker || !record?.sample;
    if (!record) {
      message('选择已下载的 EPUB、PDF 或 TXT。文件只在本机处理。');
      return;
    }
    if (record.ext === 'other') {
      message('此格式可先保存，再用兼容的应用打开。');
      return;
    }
    message(record.canShare ? '在系统分享菜单里选择接收应用。' :
      '浏览器无法分享这个文件。请在「文件」中长按书籍，点「共享」。');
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
    send.disabled = false;
    send.textContent = '分享这本书';
    render();
  }
  async function select(original, sample = false) {
    clear();
    const id = version;
    message('正在检查文件…');
    try {
      const { file, ext } = await inspect(original, picker);
      if (version !== id) return;
      record = { file, ext, sample, canShare: shareable(file) };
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
  send.onclick = async () => {
    const selected = record;
    if (!selected?.canShare || send.disabled) return;
    send.disabled = true;
    try {
      // Invoke synchronously in the user gesture. iOS alone controls the chosen recipient.
      await navigator.share({ files: [selected.file] });
      if (record !== selected) return;
      message('分享菜单已关闭。请到接收应用确认是否已导入。');
      send.textContent = '再分享一次';
    } catch (error) {
      if (record !== selected) return;
      send.textContent = '分享这本书';
      if (error.name === 'AbortError') message('已取消分享，可以重试。');
      else {
        message('无法通过系统分享。请在「文件」中长按书籍，点「共享」。', true);
        if (!help.hidden) help.open = true;
      }
    } finally {
      if (record === selected) send.disabled = false;
    }
  };
  clear();
  return { select, clear, message };
}
