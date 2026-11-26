import assert from 'node:assert/strict';
import test from 'node:test';
import { reflowPdfPages } from '../src/pdf-ai.js';

test('PDF AI applies only adjacent original line boundaries and preserves explicit paragraphs', async () => {
  const pages = [{ text: '繁體中文\n接續原文。\n\nText continues\non this line.' }, { text: '第二頁獨立。' }];
  const calls = [];
  const result = await reflowPdfPages(pages, {
    signal: new AbortController().signal,
    language: 'zh-Hant',
    formatter: { async complete({ messages }) {
      calls.push(JSON.parse(messages[1].content));
      return JSON.stringify({ joins: [{ after: 1, separator: calls.length === 1 ? 'none' : 'space' }] });
    } },
  });
  assert.deepEqual(calls, [
    { language: 'zh-Hant', lines: ['繁體中文', '接續原文。'] },
    { language: 'zh-Hant', lines: ['Text continues', 'on this line.'] },
  ]);
  assert.deepEqual(result, {
    pages: [{ text: '繁體中文接續原文。\n\nText continues on this line.', ai: 'checked' }, pages[1]],
    aiSummary: { checked: 1, fallback: 0 },
  });
  assert.deepEqual(await reflowPdfPages(pages, { signal: new AbortController().signal }), { pages });
});

test('a page with an invalid or rewritten response retains its source lines and later pages can continue', async () => {
  const pages = [{ text: '本頁\n原文' }, { text: '次の\nページ' }, { text: 'Third\npage' }];
  const replies = [
    '{"joins":[],"rewritten":"不可採用"}',
    '{"joins":[{"after":9,"separator":"none"}]}',
    '{"joins":[{"after":1,"separator":"space"}]}',
  ];
  const { pages: result, aiSummary } = await reflowPdfPages(pages, {
    signal: new AbortController().signal,
    formatter: { complete: async () => replies.shift() },
  });
  assert.deepEqual(result, [
    { text: pages[0].text, ai: 'fallback', aiFallback: 'RESPONSE' },
    { text: pages[1].text, ai: 'fallback', aiFallback: 'RESPONSE' },
    { text: 'Third page', ai: 'checked' },
  ]);
  assert.deepEqual(aiSummary, { checked: 1, fallback: 2 });
});

test('a failed connection keeps remaining source lines and cancellation stops the task', async () => {
  const pages = [{ text: 'First\npage' }, { text: 'Next\npage' }];
  const controller = new AbortController();
  let calls = 0;
  const result = await reflowPdfPages(pages, {
    signal: controller.signal,
    formatter: { async complete() { calls++; throw new Error('service failure'); } },
  });
  assert.equal(calls, 1);
  assert.deepEqual(result, {
    pages: pages.map(page => ({ ...page, ai: 'fallback', aiFallback: 'PROVIDER' })), aiSummary: { checked: 0, fallback: 2 },
  });
  await assert.rejects(reflowPdfPages(pages, {
    signal: controller.signal,
    formatter: { async complete() { controller.abort(); controller.signal.throwIfAborted(); } },
  }), { name: 'AbortError' });
});
