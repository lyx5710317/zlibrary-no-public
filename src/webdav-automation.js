import { randomUUID } from 'node:crypto';
import { bookSpace, SyncError } from './webdav-client.js';
import { buildSyncPlan } from './webdav-plan.js';
import { wifiConnected } from './webdav-wifi.js';

const summary = (message, problem = false) => ({ message, problem, time: new Date().toISOString() });

export function createWebdavAutomation({ state, library, catalog, connect, submit, signal, onChange, isWifi = wifiConnected }) {
  let preview, timer, background, last, network, checkedAt = 0;
  let generation = new AbortController();
  let startup = false;
  const newBooks = new Set();

  async function canConnect() {
    if (Date.now() - checkedAt > 4000 || !network) {
      checkedAt = Date.now();
      network = Promise.resolve().then(isWifi).catch(() => false);
    }
    return (await network) === true;
  }

  async function calculate(config, ids, cancel) {
    if (!config.settings) throw new SyncError('请先保存 WebDAV 配置。');
    cancel.throwIfAborted();
    const client = bookSpace(await connect(undefined, cancel), config.settings);
    const plan = await buildSyncPlan({ library, client, index: catalog.session(config.settings),
      policy: config.policy, jobs: config.jobs, ids, signal: cancel });
    if (config.settings !== state().settings || config.policy !== state().policy || cancel.aborted) {
      throw new SyncError('配置已变化，请重新查看差异。');
    }
    return plan;
  }

  async function compare() {
    const config = state();
    const cancel = AbortSignal.any([signal, generation.signal, AbortSignal.timeout(90_000)]);
    const { rows, folders, availableBytes } = await calculate(config, null, cancel);
    const token = randomUUID();
    preview = { token, settings: config.settings, policy: config.policy, expires: Date.now() + 600_000,
      choices: new Map(rows.map(({ view, actions }) => [view.id, actions])) };
    return { token, folders, availableBytes, items: rows.map(row => row.view) };
  }

  async function apply({ token, selected }) {
    const plan = preview;
    if (!plan || token !== plan.token || Date.now() >= plan.expires) throw new SyncError('预览已过期，请重新查看差异。');
    if (!Array.isArray(selected) || !selected.length || selected.length > 50
        || new Set(selected.map(item => item?.id)).size !== selected.length) throw new SyncError('每批请选择 1 到 50 项。');
    const rows = selected.map(item => {
      const row = ['upload', 'import'].includes(item?.direction) && plan.choices.get(item.id)?.[item.direction];
      if (!row) throw new SyncError('所选任务不在当前预览中。');
      return row;
    });
    preview = null;
    await submit(plan, rows, false);
  }

  async function run(config, ids, cancel) {
    const { policy } = config;
    if (policy.wifiOnly && !await canConnect()) return summary('未确认连接 Wi-Fi，已跳过本次自动同步。', true);
    const { rows } = await calculate(config, ids, cancel);
    const eligible = rows.filter(row => row.view.suggested).map(row => row.actions[row.view.suggested]);
    const review = rows.filter(row => row.view.status !== 'same' && !row.view.suggested && row.view.choices.length).length;
    const count = eligible.length ? await submit(config, eligible, true) : 0;
    const remaining = eligible.length - count;
    return summary(['自动检查已完成', count && '已提交 ' + count + ' 本',
      remaining && '队列剩余容量不足，另有 ' + remaining + ' 本未提交', review && '有 ' + review + ' 项需查看差异']
      .filter(Boolean).join(' · '), remaining > 0);
  }

  function schedule() {
    if (signal.aborted || background || timer || (!startup && !newBooks.size)) return;
    timer = setTimeout(() => {
      timer = null;
      const config = state();
      const ids = startup ? null : new Set(newBooks);
      startup = false;
      newBooks.clear();
      if (signal.aborted || !config.settings || !config.policy.enabled) return;
      const cancel = AbortSignal.any([generation.signal, signal]);
      background = run(config, ids, cancel).catch(error =>
        summary(error instanceof SyncError ? error.message : '自动检查失败，请手动查看差异。', true)
      ).then(result => { if (!cancel.aborted) last = result; }).finally(() => {
        background = null;
        if (!signal.aborted) { onChange?.(); schedule(); }
      });
      onChange?.();
    }, 350);
    timer.unref();
  }

  // Only fresh website downloads and finished conversions enter the event path.
  // Opening a book, local import, startup reconciliation and WebDAV import never trigger it.
  function trigger(reason, ids = []) {
    const { policy, settings } = state();
    if (signal.aborted || !settings || !policy.enabled) return;
    if (reason === 'startup') {
      if (!policy.startup) return;
      startup = true;
    } else {
      if (policy.mode === 'download' || !(reason === 'download' && policy.afterDownload && policy.originals
          || reason === 'conversion' && policy.afterConversion && policy.converted)) return;
      for (const id of ids) newBooks.add(id);
    }
    schedule();
  }

  function reset() {
    generation.abort();
    generation = new AbortController();
    clearTimeout(timer);
    timer = null;
    newBooks.clear();
    startup = false;
    preview = last = network = undefined;
  }

  return {
    trigger, compare, apply, reset, canConnect,
    snapshot: () => ({ checking: !!background, last }),
    isWorking: () => !!background || !!timer,
    async close() { reset(); await background; },
  };
}
