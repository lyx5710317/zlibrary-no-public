import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdtemp, rmdir, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { readBookCorpus } from './book-export.js';

const maxSources = 100;
const maxRecords = 250_000;
const maxOutputBytes = 512 * 1024 * 1024;
const manifest = Object.freeze({ format: 'manifest', name: 'manifest.json' });
const corpus = Object.freeze({ format: 'jsonl', name: 'corpus.jsonl' });
const training = Object.freeze({ format: 'train', name: 'train.jsonl' });
const validation = Object.freeze({ format: 'validation', name: 'validation.jsonl' });

export function plannedCorpusFiles({ validationPercent }) {
  return validationPercent ? [manifest, training, validation] : [manifest, corpus];
}

function digest(value) {
  return createHash('sha256').update(value).digest('hex');
}

function normalizedText(value) {
  return typeof value === 'string' ? value.normalize('NFKC').replace(/\s+/gu, ' ').trim() : '';
}

function addTitleAlias(aliases, title, author) {
  const name = normalizedText(title).toLowerCase();
  if (name) aliases.add('title:' + JSON.stringify([name, normalizedText(author).toLowerCase()]));
}

function needsReview(row) {
  return row.review_status === 'needs_review' || Boolean(row.quality?.warning);
}

function collectGroups(documents, validationPercent) {
  const byAlias = new Map();
  const groups = new Set();
  for (const document of documents) {
    const matching = new Set([...document.aliases].map(alias => byAlias.get(alias)).filter(Boolean));
    const group = { aliases: new Set(document.aliases), documents: [document] };
    for (const match of matching) {
      for (const alias of match.aliases) group.aliases.add(alias);
      group.documents.push(...match.documents);
      groups.delete(match);
    }
    for (const alias of group.aliases) byAlias.set(alias, group);
    groups.add(group);
  }

  const ordered = [...groups].map(group => {
    const canonical = [...group.aliases].sort().find(alias => !alias.startsWith('sha256:')) ?? group.documents[0].document_id;
    const work_id = 'sha256:' + digest('work-v1:' + canonical);
    const active = group.documents.some(document => document.records > 0);
    return { work_id, documents: group.documents, active };
  }).sort((left, right) => left.work_id.localeCompare(right.work_id));
  const active = ordered.filter(group => group.active);
  const validationCount = validationPercent && active.length > 1
    ? Math.min(active.length - 1, Math.max(1, Math.round(active.length * validationPercent / 100))) : 0;
  const heldOut = new Set(active.slice(0, validationCount));
  return ordered.map(group => {
    let split = 'excluded';
    if (group.active) split = validationPercent ? (heldOut.has(group) ? 'validation' : 'train') : 'corpus';
    for (const document of group.documents) document.split = split;
    const entries = group.documents.map(({ aliases, spool, split, ...entry }) => entry);
    return { work_id: group.work_id, split, documents: entries };
  });
}

async function writeRows(documents, selected, output, signal) {
  async function* stagedLines() {
    for (const document of documents) {
      signal?.throwIfAborted();
      if (document.split !== selected || !document.records) continue;
      yield* createReadStream(document.spool, { signal });
    }
  }
  await pipeline(stagedLines(), createWriteStream(output, { flags: 'wx' }), { signal });
}

export async function writeCorpusExport({ sources, total = Array.isArray(sources) ? sources.length : undefined,
  options, directory, signal, onProgress }) {
  signal?.throwIfAborted();
  if ((!Array.isArray(sources) && typeof sources?.[Symbol.asyncIterator] !== 'function')
      || !Number.isInteger(total) || total < 1 || total > maxSources) throw new Error('请选择有效的语料来源。');
  const { excludeReview, deduplicate, validationPercent } = options || {};
  if (typeof excludeReview !== 'boolean' || typeof deduplicate !== 'boolean'
      || !Number.isInteger(validationPercent) || validationPercent < 0 || validationPercent > 50) {
    throw new Error('语料筛选或划分设置无效。');
  }
  const batchOptions = { excludeReview, deduplicate, validationPercent };
  const files = plannedCorpusFiles(batchOptions);
  const stats = { sources: 0, records: 0, filtered: 0, duplicates: 0, trainRecords: 0, validationRecords: 0 };
  const staged = await mkdtemp(path.join(directory, '.corpus-'));
  const spools = [];
  const documents = new Map();
  const seen = new Set();
  let recordsRead = 0, outputBytes = 0;

  try {
    onProgress?.({ completed: 0, total, records: 0 });
    signal?.throwIfAborted();
    for await (const source of sources) {
      signal?.throwIfAborted();
      if (stats.sources === total) throw new Error('语料来源数量不一致。');
      const { metadata, records } = await readBookCorpus(source, signal);
      const { document_id, title, author, source_format } = metadata;
      const existing = documents.get(document_id);
      const document = existing ?? { document_id, title, author, source_format, records: 0, filtered: 0, duplicates: 0,
        aliases: new Set([document_id]), spool: path.join(staged, String(documents.size) + '.jsonl') };
      addTitleAlias(document.aliases, title, author);
      addTitleAlias(document.aliases, source.title, source.author);
      const workKey = normalizedText(source.workKey);
      if (workKey) document.aliases.add('library:' + workKey);

      function* acceptedLines() {
        for (const row of records) {
          signal?.throwIfAborted();
          if (++recordsRead > maxRecords) throw new Error('本批语料超过 25 万条，请减少书目后重试。');
          if (existing) { stats.duplicates++; document.duplicates++; continue; }
          if (excludeReview && needsReview(row)) { stats.filtered++; document.filtered++; continue; }
          if (deduplicate) {
            const fingerprint = digest(normalizedText(row.text));
            if (seen.has(fingerprint)) { stats.duplicates++; document.duplicates++; continue; }
            seen.add(fingerprint);
          }
          const line = JSON.stringify(row) + '\n';
          outputBytes += Buffer.byteLength(line);
          if (outputBytes > maxOutputBytes) throw new Error('本批语料超过 512 MB，请减少书目后重试。');
          stats.records++;
          document.records++;
          yield line;
        }
      }

      if (existing) {
        for (const _line of acceptedLines()) { /* Repeated versions only contribute duplicate counts. */ }
      } else {
        documents.set(document_id, document);
        spools.push(document.spool);
        await pipeline(acceptedLines(), createWriteStream(document.spool, { flags: 'wx' }), { signal });
      }
      stats.sources++;
      onProgress?.({ completed: stats.sources, total, records: stats.records });
      signal?.throwIfAborted();
    }

    signal?.throwIfAborted();
    if (stats.sources !== total) throw new Error('语料来源数量不一致。');
    if (!stats.records) throw new Error('没有符合设置的正文语料，请调整质量筛选或选择其他书籍。');
    const works = collectGroups([...documents.values()], validationPercent);
    for (const { format, name } of files.slice(1)) {
      const selected = format === 'jsonl' ? 'corpus' : format;
      await writeRows(documents.values(), selected, path.join(directory, name), signal);
    }
    for (const document of documents.values()) {
      if (document.split === 'train') stats.trainRecords += document.records;
      if (document.split === 'validation') stats.validationRecords += document.records;
    }
    await writeFile(path.join(directory, manifest.name), JSON.stringify({ schema_version: 1, options: batchOptions, stats, files, works }, null, 2) + '\n',
      { flag: 'wx', signal });
    return { files, stats };
  } finally {
    for (const file of spools) await unlink(file).catch(error => { if (error.code !== 'ENOENT') throw error; });
    await rmdir(staged);
  }
}
