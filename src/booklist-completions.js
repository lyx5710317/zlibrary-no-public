import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { atomicJson } from './utils.js';

const recordLimit = 100;

function collectBatches(jobs) {
  const batches = new Map();
  for (const job of jobs) {
    const seen = new Set();
    for (const source of job.sources || []) {
      if (typeof source.id !== 'string' || seen.has(source.id)) continue;
      seen.add(source.id);
      if (!batches.has(source.id)) {
        batches.set(source.id, {
          batchId: source.id, title: String(source.title || '未命名书单'),
          total: 0, completed: 0, failed: 0, existing: 0, cancelled: 0, pending: 0, lastFinished: '',
        });
      }
      const batch = batches.get(source.id);
      batch.total++;
      if (job.status === 'completed') batch[job.reused || source.reused ? 'existing' : 'completed']++;
      else if (job.status === 'failed') batch.failed++;
      else if (job.status === 'cancelled' || source.state === 'cancelled') batch.cancelled++;
      else batch.pending++;
      const finished = job.finishedAt || job.createdAt;
      if (typeof finished === 'string' && Number.isFinite(Date.parse(finished)) && finished > batch.lastFinished) {
        batch.lastFinished = finished;
      }
    }
  }
  return batches;
}

function readHistory(text) {
  const saved = JSON.parse(text);
  if (saved?.version !== 1 || !Array.isArray(saved.records) || !Array.isArray(saved.tracked)) throw new Error('书单提醒记录格式无效');
  const fields = ['id', 'batchId', 'title', 'finishedAt'];
  const counts = ['total', 'completed', 'failed', 'existing', 'cancelled'];
  const records = saved.records.filter(record => record && fields.every(key => typeof record[key] === 'string')
    && counts.every(key => Number.isInteger(record[key]) && record[key] >= 0) && typeof record.unread === 'boolean').slice(0, recordLimit);
  const tracked = new Map(saved.tracked.filter(pair => Array.isArray(pair)
    && typeof pair[0] === 'string' && ['pending', 'closed'].includes(pair[1])));
  return { records, tracked, systemEnabled: saved.systemEnabled === true };
}

export class BooklistCompletions {
  constructor(file, { onChange = () => {}, onNotify = () => {}, now = () => new Date().toISOString() } = {}) {
    Object.assign(this, { file, onChange, onNotify, now });
    this.records = [];
    this.tracked = new Map();
    this.systemEnabled = false;
    this.recoveredFromBackup = false;
    this.pending = Promise.resolve();
  }

  async init(jobs) {
    for (const file of [this.file, this.file + '.bak']) {
      try {
        Object.assign(this, readHistory(await readFile(file, 'utf8')));
        this.recoveredFromBackup = file !== this.file;
        break;
      } catch (error) {
        if (error.code && error.code !== 'ENOENT') throw error;
      }
    }
    await this.reconcile(jobs, { startup: true });
  }

  snapshot() {
    return { records: this.records, systemEnabled: this.systemEnabled };
  }

  serialize(operation) {
    const result = this.pending.then(operation);
    this.pending = result.catch(() => {});
    return result;
  }

  async save({ records = this.records, tracked = this.tracked, systemEnabled = this.systemEnabled }) {
    await atomicJson(this.file, { version: 1, records, tracked: [...tracked], systemEnabled }, { backup: !this.recoveredFromBackup });
    this.recoveredFromBackup = false;
    Object.assign(this, { records, tracked, systemEnabled });
    this.onChange(this.snapshot());
  }

  reconcile(jobs, { startup = false } = {}) {
    return this.serialize(async () => {
      const batches = collectBatches(jobs);
      const tracked = new Map();
      const fresh = [];
      for (const [id, batch] of batches) {
        const previous = this.tracked.get(id);
        tracked.set(id, batch.pending ? 'pending' : 'closed');
        if (batch.pending || previous === 'closed') continue;
        const { pending, lastFinished, ...counts } = batch;
        fresh.push({
          ...counts,
          id: randomUUID(),
          finishedAt: startup && lastFinished ? lastFinished : this.now(),
          unread: !startup || previous === 'pending',
        });
      }
      const markerChanged = tracked.size !== this.tracked.size || [...tracked].some(([id, value]) => this.tracked.get(id) !== value);
      const records = fresh.length
        ? [...fresh, ...this.records].sort((first, second) => second.finishedAt.localeCompare(first.finishedAt)).slice(0, recordLimit)
        : this.records;
      if (markerChanged || fresh.length || this.recoveredFromBackup) await this.save({ tracked, records });
      if (!startup && this.systemEnabled) for (const record of fresh) this.onNotify(record);
    });
  }

  markRead(id) {
    if (typeof id !== 'string') throw new Error('提醒编号无效');
    return this.serialize(async () => {
      if (this.records.some(record => record.id === id && record.unread)) {
        await this.save({ records: this.records.map(record => record.id === id ? { ...record, unread: false } : record) });
      }
      return this.snapshot();
    });
  }

  setSystemEnabled(enabled) {
    if (typeof enabled !== 'boolean') throw new Error('系统提醒开关必须为布尔值');
    return this.serialize(async () => {
      if (this.systemEnabled !== enabled) await this.save({ systemEnabled: enabled });
      return this.snapshot();
    });
  }
}
