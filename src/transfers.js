import { createHash, randomUUID } from 'node:crypto';
import { constants, createReadStream } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { atomicJson } from './utils.js';
import { createKindleTransfer, normalizeKindleTarget } from './transfer-kindle.js';
import { createBooxTransfer, normalizeBooxTarget } from './transfer-boox.js';
import { createWereadTransfer, WEREAD_URL } from './transfer-weread.js';

const targets = {
  kindle: { label: 'Kindle', formats: ['EPUB', 'PDF', 'TXT'], manualUrl: 'https://www.amazon.com/sendtokindle' },
  weread: { label: '微信读书', formats: ['EPUB'], manualUrl: WEREAD_URL },
  boox: { label: 'BOOX', formats: ['EPUB', 'PDF', 'MOBI', 'AZW3', 'TXT', 'DJVU', 'FB2'], manualUrl: 'https://send2boox.com/' },
};
const outcomes = new Set(['sent', 'imported', 'submitted', 'unconfirmed']);
const historyLimit = 500;

// A long send may still be pending while other targets fill the history.
export function prependTransfer(record, history) {
  const retained = [record, ...history];
  while (retained.length > historyLimit) {
    const index = retained.findLastIndex(item => item.status !== 'sending');
    if (index < 0) break;
    retained.splice(index, 1);
  }
  return retained;
}

function targetType(value) {
  if (typeof value !== 'string' || !Object.hasOwn(targets, value)) throw new Error('请选择传书目标');
  return value;
}

function present(record) {
  const { id, libraryId, target, filename, time, status, message, confirmedAt } = record;
  return { id, libraryId, target, filename, time, status, message, ...(confirmedAt && { confirmedAt }) };
}

function destinationKey(type, target) {
  if (type === 'kindle') return target.recipient.toLowerCase();
  return type === 'boox' ? target.url : 'weread';
}

export function createTransfers({ dataDir, demo, library, getBrowser, credentials, adapters: injected }) {
  const storage = path.join(dataDir, 'transfers.json');
  const controller = new AbortController();
  const active = new Set();
  const sending = new Map();
  let state;
  let writes = Promise.resolve();
  let closeTask;
  const envSecret = () => process.env.KINDLE_SMTP_SECRET || '';
  const adapters = injected || {
    kindle: createKindleTransfer({ getSecret: async () => {
      const { kindleSecret } = await read();
      return credentials && kindleSecret ? credentials.open(kindleSecret) : envSecret();
    } }),
    boox: createBooxTransfer(),
    weread: createWereadTransfer({ dataDir, getBrowser }),
  };

  async function read() {
    if (state) return state;
    try {
      const saved = JSON.parse(await readFile(storage, 'utf8'));
      if (saved?.version !== 1 || !saved.settings || !Array.isArray(saved.history)) throw new Error();
      state ??= { ...saved, history: saved.history.map(record => {
        if (record.status !== 'sending') return record;
        if (record.target === 'koreader') return { ...record, status: 'interrupted', message: '传书中断，可重新发送。相同文件会自动跳过。' };
        return { ...record, status: 'unconfirmed', message: '上次传书中断。请先检查目标，再决定是否重新发送。' };
      }) };
    } catch (error) {
      if (error.code !== 'ENOENT') throw new Error('传书记录无法读取，请检查数据目录中的 transfers.json');
      state ??= { version: 1, settings: {}, history: [] };
    }
    return state;
  }

  function change(work, { keepOnError = false } = {}) {
    const task = writes.then(async () => {
      const current = await read();
      const next = await work(current);
      if (next === current) return;
      try {
        await atomicJson(storage, next);
      } catch (error) {
        if (keepOnError) state = next;
        throw error;
      }
      state = next;
    });
    writes = task.catch(() => {});
    return task;
  }

  function config(data, type) {
    return type === 'weread' ? { id: type } : data.settings[type];
  }

  async function snapshot() {
    const data = await read();
    const hasKindleSecret = Boolean((credentials && data.kindleSecret) || envSecret());
    return {
      demo,
      credentials: credentials ? 'system' : 'environment',
      targets: Object.entries(targets).map(([id, details]) => ({
        id, ...details, settings: config(data, id) || null,
        ready: Boolean(demo || (config(data, id) && (id !== 'kindle' || hasKindleSecret))),
      })),
      history: data.history.slice(0, 50).map(present),
    };
  }

  async function save(input) {
    const type = targetType(input.target);
    if (demo) throw new Error('演示模式使用模拟传书设置');
    if (type === 'weread') throw new Error('微信读书会在浏览器中登录');
    await change(async data => {
      if (active.size) throw new Error('请等待当前传书操作结束后修改设置');
      const settings = { ...data.settings };
      let kindleSecret = data.kindleSecret;
      if (input.remove === true) {
        delete settings[type];
        if (type === 'kindle') kindleSecret = undefined;
      } else if (type === 'boox') {
        settings.boox = { ...normalizeBooxTarget(input), id: type };
      } else {
        const next = { ...normalizeKindleTarget(input), id: type };
        const previous = settings.kindle;
        const secret = typeof input.secret === 'string' ? input.secret : '';
        if (secret.length > 4096 || /[\r\n\0]/.test(secret)) throw new Error('邮箱授权码无效');
        if (secret && !credentials) throw new Error('网页版请通过 KINDLE_SMTP_SECRET 环境变量提供邮箱授权码');
        if (secret) kindleSecret = await credentials.seal(secret);
        else if (['host', 'port', 'sender', 'username'].some(key => previous?.[key] !== next[key])) kindleSecret = undefined;
        if (!kindleSecret && !envSecret()) throw new Error('请输入发件邮箱的 SMTP 授权码');
        settings.kindle = next;
      }
      return { ...data, settings, kindleSecret };
    });
    return snapshot();
  }

  async function withTarget(type, work) {
    if (controller.signal.aborted) throw new Error('程序正在退出');
    if (active.has(type)) throw new Error(`${targets[type].label} 正在处理另一项传书操作`);
    active.add(type);
    try {
      // A settings write already in progress completes before the configuration is read.
      await writes;
      const data = await read();
      const target = config(data, type);
      if (!target && !demo) throw new Error('请先在传书设置中配置此目标');
      return await work(target || { id: type });
    } finally {
      sending.delete(type);
      active.delete(type);
    }
  }

  function test(input) {
    const type = targetType(input.target);
    return withTarget(type, target => demo
      ? { status: 'demo', message: '演示连接检查成功' }
      : adapters[type].test(target, { signal: controller.signal }));
  }

  async function book(input) {
    const libraryId = input.jobId ? await library.idForJob(input.jobId) : input.libraryId;
    const file = typeof libraryId === 'string' ? await library.resolve(libraryId) : null;
    if (!file) throw new Error('找不到可用的本地书籍。请在我的书库检查文件或重新关联。');
    return { libraryId, file };
  }

  async function preview(input) {
    const { libraryId, file } = await book(input);
    return { libraryId, filename: file.filename, format: file.format, bytes: file.bytes };
  }

  async function begin(fields) {
    const record = { ...fields, id: randomUUID(), time: new Date().toISOString(), status: 'sending', message: '正在传书' };
    await change(current => ({ ...current, history: prependTransfer(record, current.history) }));
    return record;
  }

  async function finish(record, result) {
    const completed = { ...record, ...result };
    try {
      await change(current => ({ ...current, history: current.history.map(item => item.id === record.id ? completed : item) }), { keepOnError: true });
    } catch {
      completed.message += ' 本地传书记录暂时无法保存。';
    }
    return present(completed);
  }

  // Desktop IPC supplies the copy operation. The HTTP API never accepts a directory or a KOReader target.
  const directoryBooks = new Set();
  async function sendKOReader(ids, copy, activeWindow) {
    if (demo || !Array.isArray(ids) || !ids.length || ids.length > 50 || ids.some(id => typeof id !== 'string' || !id)) {
      throw new Error('每批请选择 1 至 50 本本地书籍。');
    }
    if (directoryBooks.size) throw new Error('KOReader 正在传书。');
    for (const id of ids) directoryBooks.add(id);
    const results = [];
    try {
      for (const id of directoryBooks) {
        if (!activeWindow() || controller.signal.aborted) return null;
        const file = await library.resolve(id).catch(() => null);
        const record = await begin({ libraryId: id, target: 'koreader',
          filename: file?.filename || library.recordedFilename?.(id) || '原文件不可用' });
        let outcome;
        try {
          if (!file) throw new Error();
          const { filename, skipped, warning } = await copy(file, controller.signal);
          outcome = { filename, status: skipped ? 'skipped' : 'sent',
            message: (skipped ? '目录中已有相同文件。' : '已写入 KOReader 目录。') + (warning || '') };
        } catch {
          outcome = { status: 'failed', message: file ? '请检查目录写入权限和剩余空间，或更换目录。' : '请重新关联原文件。' };
        }
        const completed = await finish(record, outcome);
        results.push({ id, filename: completed.filename, skipped: completed.status === 'skipped',
          message: completed.message, ...(completed.status === 'failed' && { error: completed.message }) });
      }
      return results;
    } finally {
      directoryBooks.clear();
    }
  }

  async function send(input) {
    const type = targetType(input.target);
    return withTarget(type, async target => {
      const { libraryId, file } = await book(input);
      sending.set(type, libraryId);
      if (!demo && !targets[type].formats.includes(file.format)) throw new Error(`当前传书方式不支持 ${file.format} 文件`);
      const hash = createHash('sha256');
      try {
        const content = createReadStream(file.file, {
          flags: constants.O_RDONLY | (constants.O_NOFOLLOW || 0), signal: controller.signal,
        });
        for await (const chunk of content) hash.update(chunk);
      } catch {
        throw new Error(controller.signal.aborted ? '程序正在退出' : '无法读取本地书籍，请确认文件仍在原位置');
      }
      const digest = hash.digest('hex');
      const destination = demo ? type : destinationKey(type, target);
      const data = await read();
      const previous = data.history.find(item => item.target === type && item.destination === destination && item.digest === digest && outcomes.has(item.status));
      if (previous && input.resend !== true) return { ...present(previous), duplicate: true };
      if (controller.signal.aborted) throw new Error('程序正在退出');
      const record = await begin({ libraryId, target: type, destination, digest, filename: file.filename });
      let result;
      try {
        result = demo ? { status: 'sent', message: '演示传书完成，未连接外部服务' }
          : await adapters[type].send(target, file, { signal: controller.signal });
      } catch (error) {
        result = controller.signal.aborted
          ? { status: 'unconfirmed', message: '传书已中断。请先检查目标，再决定是否重新发送。' }
          : { status: 'failed', message: error.message || '传书失败' };
      }
      return finish(record, { status: result?.status || 'unconfirmed', message: result?.message || '传书结果待确认，请检查目标后再重试' });
    });
  }

  function close() {
    closeTask ??= (async () => {
      controller.abort();
      await adapters.weread.close?.();
    })();
    return closeTask;
  }

  async function booxPage() {
    const { settings } = await read();
    return demo || !settings.boox ? null : normalizeBooxTarget(settings.boox).url;
  }

  async function confirmImport(id) {
    if (typeof id !== 'string' || !id || id.length > 128) throw new Error('无效的传书记录');
    let confirmed;
    await change(current => {
      const record = current.history.find(item => item.id === id);
      if (!record || record.target !== 'weread') throw new Error('找不到微信读书传书记录');
      if (record.status === 'imported' && record.confirmedAt) {
        confirmed = record;
        return current;
      }
      if (record.status !== 'unconfirmed') throw new Error('只有待确认的记录可以手动标记已导入');
      confirmed = { ...record, status: 'imported', confirmedAt: new Date().toISOString(), message: '已手动确认这本书在微信读书中可用。' };
      return { ...current, history: current.history.map(item => item.id === id ? confirmed : item) };
    });
    return { record: present(confirmed), message: confirmed.message };
  }

  return { usesBooks: ids => [...sending.values(), ...directoryBooks].some(id => ids.has(id)),
    snapshot, save, test, preview, send, sendKOReader, close, booxPage, confirmImport };
}
