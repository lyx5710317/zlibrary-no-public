import { randomUUID } from 'node:crypto';
import { validMcpArguments } from './mcp-stdio.js';

export async function callMcpTool(input, { library, conversions }) {
  const { name, arguments: args = {} } = input ?? {};
  if (!validMcpArguments(name, args)) throw new Error('MCP 工具或参数无效。');
  if (name === 'search_library') {
    const { query = '', format = '', page = 1 } = args;
    const books = await library.list({ query, format, page });
    return {
      page: books.page, pages: books.pages, total: books.total,
      items: books.items.map(({ id, title, author, year, language, format, availability }) =>
        ({ id, title, author, year, language, format, availability })),
    };
  }
  if (name === 'preview_conversion') {
    return conversions.start({ ...args, format: 'EPUB', requestId: args.requestId ?? randomUUID() });
  }
  if (name === 'submit_conversion') {
    if (args.previewJobId) {
      const preview = await conversions.job(args.previewJobId);
      if (!preview?.preview || preview.local || preview.aiModel) throw new Error('请选择书库中的本地规则试转。');
    }
    return conversions.start({ ...args, format: args.format ?? 'EPUB', requestId: args.requestId ?? randomUUID() });
  }
  const job = await conversions.job(args.id);
  if (!job || job.local || job.format === 'EXPORT' || job.format === 'PDF_PAGE') throw new Error('找不到书库转换任务。');
  if (name === 'cancel_conversion') return conversions.cancel({ id: args.id });
  if (!args.previewText || !job.preview || job.status !== 'completed') return { job };
  const preview = await conversions.previewResult(job.id);
  return {
    job,
    preview: preview?.pages.slice(0, 5).map(({ page, text, ocr, warning }) => ({
      page, text: text.slice(0, 1200), truncated: text.length > 1200, ocr, ...(warning && { warning }),
    })) || [],
    previewHasMorePages: (preview?.pages.length || 0) > 5,
  };
}
