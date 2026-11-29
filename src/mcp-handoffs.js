import { randomUUID } from 'node:crypto';
import { McpToolError, mcpErrorMessages } from './mcp-tool-access.js';

const maxAttempts = 100;
const safeJobId = /^[A-Za-z0-9_-]{1,128}$/;
const sendFailures = new Map([
  ['请先选择待整理文件夹。', 'HANDOFF_NOT_CONFIGURED'],
  ['正在发送另一本书，请稍候重试。', 'HANDOFF_BUSY'],
  ['找不到可交接的书籍，请先完成下载或重新关联文件。', 'HANDOFF_SOURCE_UNAVAILABLE'],
  ['源文件已变更，请从书库重新选择。', 'HANDOFF_SOURCE_UNAVAILABLE'],
]);

function visibleItem(item) {
  const { id, libraryId, jobId, title, format, filename, createdAt, state, retryable, targetLibraryId, targetBookId } = item;
  return { id, libraryId, ...(safeJobId.test(jobId ?? '') && { jobId }), title, format, filename, createdAt, state,
    ...(retryable === true && { retryable }), ...(targetLibraryId && targetBookId && { targetLibraryId, targetBookId }) };
}

export function createMcpHandoffs({ calibreNoHandoff }) {
  const attempts = new Map();
  let current;

  async function list(input) {
    let response;
    try { response = await calibreNoHandoff.listPage(input); }
    catch { throw new McpToolError('HANDOFF_READ_FAILED', 500); }
    const { available, configured, items, page, pages, total } = response;
    return { available, configured, page, pages, total, items: items.map(visibleItem) };
  }

  async function readItem(handoffId) {
    try { return await calibreNoHandoff.get(handoffId); }
    catch { throw new McpToolError('HANDOFF_READ_FAILED', 500); }
  }

  async function get({ handoffId, attemptId }) {
    if (attemptId !== undefined) {
      const saved = attempts.get(attemptId);
      if (!saved) throw new McpToolError('HANDOFF_ATTEMPT_NOT_FOUND', 404);
      const attempt = { ...saved };
      const item = attempt.handoffId ? await readItem(attempt.handoffId) : null;
      return { attempt, ...(item && { item: visibleItem(item) }) };
    }
    const item = await readItem(handoffId);
    if (!item) throw new McpToolError('HANDOFF_NOT_FOUND', 404);
    return { item: visibleItem(item) };
  }

  async function publish(attempt, source) {
    try {
      const { item } = await calibreNoHandoff.send(source);
      Object.assign(attempt, { state: 'published', handoffId: item.id, libraryId: item.libraryId });
    } catch (failure) {
      const errorCode = sendFailures.get(failure?.message) ?? 'HANDOFF_SEND_FAILED';
      Object.assign(attempt, { state: 'failed', errorCode, error: mcpErrorMessages[errorCode] });
    } finally { current = undefined; }
  }

  async function send({ jobId, libraryId }) {
    const { available } = await calibreNoHandoff.snapshot({ capability: '1' });
    if (!available) throw new McpToolError('HANDOFF_UNAVAILABLE', 409);
    let directory;
    try { directory = await calibreNoHandoff.getDirectory(); }
    catch { throw new McpToolError('HANDOFF_READ_FAILED', 500); }
    if (!directory) throw new McpToolError('HANDOFF_NOT_CONFIGURED', 409);
    if (current) {
      if (current.jobId === jobId && current.libraryId === libraryId) return { attempt: { ...current } };
      throw new McpToolError('HANDOFF_BUSY', 409);
    }
    const source = jobId === undefined ? { libraryId } : { jobId };
    const attempt = { id: randomUUID(), state: 'sending', ...source };
    attempts.set(attempt.id, attempt);
    if (attempts.size > maxAttempts) attempts.delete(attempts.keys().next().value);
    current = attempt;
    void publish(attempt, source);
    return { attempt: { ...attempt } };
  }

  return { list, get, send };
}
