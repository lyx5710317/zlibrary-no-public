import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { atomicJson, siteUrl, validateBook } from './utils.js';

function cleanBook(input, site) {
  const book = validateBook(input, site);
  const url = new URL(book.url);
  book.url = url.origin + url.pathname;
  if (book.url.length > 4096) throw new Error('书籍链接过长');
  delete book.cover;
  return book;
}

export async function searchShelf(dataDir) {
  const file = path.join(dataDir, 'search-shelf.json');
  let state = { later: [], history: [] };
  try {
    const raw = JSON.parse(await readFile(file, 'utf8'));
    state = {
      later: raw.later.slice(0, 500).map(b => cleanBook(b, siteUrl(new URL(b.url).origin))),
      history: raw.history.filter(s => typeof s === 'string' && s.length <= 300).slice(0, 6),
    };
  } catch (error) {
    if (error.code !== 'ENOENT') throw new Error('无法读取收藏和搜索记录，原文件已保留');
  }
  let writes = Promise.resolve();
  function update(data, site) {
    const next = writes.then(async () => {
      const value = { ...state };
      switch (data.action) {
        case 'save': {
          const book = cleanBook(data.book, site);
          value.later = [book, ...state.later.filter(b => b.url !== book.url || b.format !== book.format)];
          if (value.later.length > 500) throw new Error('稍后下载最多保留 500 本');
          break;
        }
        case 'remove':
          value.later = state.later.filter(b => b.url !== data.url || b.format !== data.format);
          break;
        case 'search': {
          const term = String(data.term ?? '').trim().slice(0, 300);
          if (!term) throw new Error('请输入搜索内容');
          value.history = [term, ...state.history.filter(s => s !== term)].slice(0, 6);
          break;
        }
        case 'forget': value.history = state.history.filter(s => s !== data.term); break;
        case 'clear': value.history = []; break;
        default: throw new Error('无效的搜索操作');
      }
      await atomicJson(file, value);
      state = value;
      return state;
    });
    writes = next.catch(() => {});
    return next;
  }
  return { read: () => state, update, flush: () => writes };
}
