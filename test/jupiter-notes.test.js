import assert from 'node:assert/strict';
import test from 'node:test';
import { analyzeJupiterNotes, maxJupiterLines } from '../src/jupiter-notes.js';

const ordinaryLines = ['正文😀提到①。', '第二行', '①腳註第一行', '注釋延續。', '附錄說明'];
const boxes = [
  [0.125, 0.30, 0.75, 0.34], [0.125, 0.37, 0.80, 0.41], [0.08, 0.75, 0.61, 0.77],
  [0.08, 0.79, 0.53, 0.81], [0.48, 0.96, 0.51, 0.98],
];

function spanScores(length, value, alternateLength, alternateValue) {
  const scores = Array(13).fill(-7);
  scores[0] = 0;
  if (length) scores[length] = value;
  if (alternateLength) scores[alternateLength] = alternateValue;
  return scores;
}

function parsePrompt(prompt) {
  assert.ok(prompt.endsWith('\nAnswer:'));
  return JSON.parse(prompt.split('\n').at(-2));
}

test('keeps the training prompt order and layout features, checks boundaries, and links a unique marker', async () => {
  const types = [];
  const result = await analyzeJupiterNotes(ordinaryLines, {
    boxes,
    async score(prompts, labels) {
      types.push(labels.join(''));
      return prompts.map(prompt => {
        const data = parsePrompt(prompt);
        if (labels.length === 4) {
          if (data.line === 3) {
            assert.equal(prompt.split('\n').at(-2), '{"line":3,"page_lines":5,"page_top":["正文😀提到①。","第二行"],'
              + '"context":{"-2":["正文😀提到①。",[12,30,100,null,75]],"-1":["第二行",[12,37,100,7,80]],'
              + '"TARGET":["①腳註第一行",[8,75,50,85,61]],"1":["注釋延續。",[8,79,50,5,53]],'
              + '"2":["附錄說明",[48,96,50,37,51]]},"earlier_inline_marker":true}');
          }
          return [7, 0, 0, 0];
        }
        if (labels.length === 2) return data.distance === 1 ? [-7, 7] : [7, -7];
        if (prompt.startsWith('Does a page footnote') && data.TARGET[0] === ordinaryLines[2]) {
          assert.deepEqual(data.TARGET[1], [8, 75, 61, 50, 85]);
          assert.equal(data.earlier_inline_marker_count, 1);
          return spanScores(3, 5, 2, 1);
        }
        if (prompt.startsWith('Does a collected endnote') && data.TARGET[0] === ordinaryLines[1]) {
          assert.equal(data.marked_rows_on_page, 1);
          return spanScores(3, 4);
        }
        return spanScores();
      });
    },
  });
  assert.deepEqual(types, ['BFCE', '0123456789XYZ', 'BC', '0123456789XYZ']);
  assert.deepEqual(result, {
    notes: [{ start: 3, end: 4, kind: 'footnote' }],
    links: [{ start: 3, end: 4, line: 1, offset: 6, symbol: '①' }],
  });
});

test('excludes an isolated folio from notes and keeps an ambiguous marker unlinked', async () => {
  const lines = ['正文提到①，又出現①。', ...ordinaryLines.slice(1, 4), '17'];
  const result = await analyzeJupiterNotes(lines, {
    boxes,
    async score(prompts, labels) {
      return prompts.map(prompt => {
        if (labels.length === 4) return [7, 0, 0, 0];
        if (labels.length === 2) return [-7, 7];
        const text = parsePrompt(prompt).TARGET[0];
        if (prompt.startsWith('Does a page footnote') && text === lines[2]) return spanScores(3, 5);
        if (text === '17') return spanScores(1, 5);
        return spanScores();
      });
    },
  });
  assert.deepEqual(result, { notes: [{ start: 3, end: 4, kind: 'footnote' }], links: [] });
});

test('keeps endnote line fallback longer than the span vocabulary and batches scores', async () => {
  const lines = Array.from({ length: 22 }, (_, index) => `OCR row ${index + 1}`);
  const sizes = [];
  const result = await analyzeJupiterNotes(lines, {
    async score(prompts, labels) {
      sizes.push(prompts.length);
      return prompts.map(prompt => {
        const data = parsePrompt(prompt);
        if (labels.length === 4) {
          if (data.line === 2 || data.line === 17) return [0, 0, 0, 1];
          if ((data.line >= 3 && data.line <= 15) || data.line === 18) return [0, 0, 1, 0];
          return [1, 0, 0, 0];
        }
        if (prompt.startsWith('Does a collected endnote') && data.TARGET[0] === lines[16]) return spanScores(1, 0.7);
        return spanScores();
      });
    },
  });
  assert.ok(sizes.every(size => size <= 16));
  assert.deepEqual(result, {
    notes: [{ start: 2, end: 15, kind: 'endnote' }, { start: 17, end: 18, kind: 'endnote' }], links: [],
  });
});

test('rejects incomplete scores and invalid page geometry and honours cancellation between batches', async () => {
  let calls = 0;
  const score = async () => { calls++; return [[1, 0, NaN, 0]]; };
  await assert.rejects(analyzeJupiterNotes(['文字'], { boxes: [[0.3, 0.3, 0.1, 0.6]], score }), /OCR/);
  await assert.rejects(analyzeJupiterNotes(Array(maxJupiterLines + 1).fill('文字'), { score }), /OCR/);
  assert.equal(calls, 0);
  await assert.rejects(analyzeJupiterNotes(['文字'], { score }), /评分无效/);
  const controller = new AbortController();
  await assert.rejects(analyzeJupiterNotes(Array(22).fill('文字'), {
    signal: controller.signal,
    async score(prompts, labels, signal) {
      assert.equal(signal, controller.signal);
      calls++;
      controller.abort();
      return prompts.map(() => labels.map(() => 0));
    },
  }), { name: 'AbortError' });
  assert.equal(calls, 2);
});
