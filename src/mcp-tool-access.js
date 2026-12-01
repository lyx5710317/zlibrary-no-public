export const defaultMcpPermissions = Object.freeze({
  libraryRead: true, taskRead: true, previewText: false, conversionWrite: false,
  downloadRead: true, handoffRead: true, sourceSearch: false, downloadWrite: false, handoffWrite: false,
  pdfText: false, pdfEnhanceWrite: false, pdfApiWrite: false,
});
export const legacyMcpPermissions = Object.freeze({
  ...defaultMcpPermissions, previewText: true, conversionWrite: true,
});
const previousPermissionKeys = ['libraryRead', 'taskRead', 'previewText', 'conversionWrite'];
const previousDeliveryKeys = [...previousPermissionKeys, 'downloadRead', 'handoffRead', 'sourceSearch', 'downloadWrite', 'handoffWrite'];

export function parseMcpPermissions(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const keys = Object.keys(defaultMcpPermissions);
  const hasBooleans = fields => Object.keys(value).length === fields.length
    && fields.every(key => Object.hasOwn(value, key) && typeof value[key] === 'boolean');
  if (hasBooleans(previousPermissionKeys)) {
    return { ...defaultMcpPermissions, ...value, downloadRead: value.taskRead, handoffRead: value.taskRead };
  }
  if (hasBooleans(previousDeliveryKeys)) return { ...defaultMcpPermissions, ...value };
  if (!hasBooleans(keys)) return null;
  return Object.fromEntries(keys.map(key => [key, value[key]]));
}

const requiredPermission = new Map([
  ['get_app_capabilities', null], ['search_library', 'libraryRead'], ['get_library_book', 'libraryRead'], ['list_conversion_jobs', 'taskRead'],
  ['get_conversion_job', 'taskRead'], ['preview_conversion', 'conversionWrite'],
  ['submit_conversion', 'conversionWrite'], ['cancel_conversion', 'conversionWrite'],
  ['get_pdf_workspace', 'taskRead'], ['get_pdf_page_text', 'pdfText'],
  ['rerun_pdf_pages', 'conversionWrite'], ['rebuild_pdf_epub', 'conversionWrite'],
  ['apply_pdf_page_joins', 'pdfEnhanceWrite'], ['enhance_pdf_pages_with_api', 'pdfApiWrite'],
  ['list_download_jobs', 'downloadRead'], ['get_download_job', 'downloadRead'],
  ['list_calibreno_handoffs', 'handoffRead'], ['get_calibreno_handoff', 'handoffRead'],
  ['search_source_books', 'sourceSearch'], ['get_source_search', 'sourceSearch'],
  ['enqueue_download', 'downloadWrite'], ['send_to_calibreno', 'handoffWrite'],
]);

export function mcpCanUseTool(name, args, permissions) {
  if (!requiredPermission.has(name)) return false;
  const permission = requiredPermission.get(name);
  return (!permission || permissions[permission])
    && (name !== 'get_conversion_job' || !args?.previewText || permissions.previewText)
    && (name !== 'get_pdf_page_text' || permissions.taskRead);
}

export function mcpClientName(name) {
  if (typeof name !== 'string') return undefined;
  return name.replace(/[\p{Cc}\p{Cf}]/gu, '').trim().slice(0, 80) || undefined;
}

export const mcpErrorMessages = Object.freeze({
  INVALID_ARGUMENTS: '工具参数无效，请通过 tools/list 核对工具定义。',
  PERMISSION_DENIED: '此操作需要授权。请在桌面版「AI配置 → MCP 连接」检查权限。',
  BOOK_NOT_FOUND: '找不到该书籍。请用 search_library 按书名查找，或核对书库 ID。',
  JOB_NOT_FOUND: '找不到书库转换任务。请用 list_conversion_jobs 按书名查找，或核对任务 ID。',
  PREVIEW_UNAVAILABLE: '请用 preview_conversion 完成书库 PDF 的离线试转，再提交全书转换。',
  SOURCE_UNAVAILABLE: '源文件无法读取。请在书库中检查文件，必要时重新关联。',
  FORMAT_UNSUPPORTED: '所选格式组合不支持。请用 get_app_capabilities 查看可用的源格式和目标格式。',
  CONVERTER_UNAVAILABLE: '所需的离线转换组件不可用，请检查桌面应用的安装。',
  QUEUE_FULL: '转换队列已满。请查看当前任务，等待一些任务结束后再提交。',
  REQUEST_CONFLICT: '此请求 ID 已用于不同参数。请查询原有任务，或使用新请求 ID 提交。',
  PAGE_SELECTION_INVALID: '试转页码无效。请检查物理页码范围，试转最多选择 20 页。',
  JOB_FINISHED: '该转换任务已结束。可查询任务状态和结果。',
  JOB_FAILED: '转换未完成，请在桌面版「转换与导出」查看任务详情。',
  PDF_WORKSPACE_UNAVAILABLE: 'PDF 工作区尚不可用。请在桌面版检查逐页结果、页码或任务状态。',
  PDF_ENHANCEMENT_CONFLICT: 'PDF 页面已变更或不适合合段。请重新读取该页后再试。',
  PDF_API_UNAVAILABLE: 'PDF 整理 API 配置不可用或已变更，请在桌面检查并重新查询应用能力。',
  DOWNLOAD_JOB_NOT_FOUND: '找不到下载任务。请用 list_download_jobs 按书名查找。',
  DOWNLOAD_QUEUE_UNAVAILABLE: '下载队列暂不可用，请在桌面「下载管理」查看。',
  DOWNLOAD_FAILED: '下载未完成，请在桌面「下载管理」查看任务详情。',
  SOURCE_SEARCH_NOT_FOUND: '找不到这次查找，请重新提交书源搜索。',
  SOURCE_SEARCH_BUSY: '书源正在处理其他操作，请完成后重新搜索。',
  SOURCE_CANDIDATE_EXPIRED: '该版本候选已过期或书源已变更，请重新搜索并选择。',
  SOURCE_SEARCH_FAILED: '书源搜索失败，请在桌面核对站点和连接状态。',
  SOURCE_LOGIN_REQUIRED: '请在桌面使用已配置的浏览器登录书源后重试。',
  SOURCE_VERIFICATION_REQUIRED: '书源需要在桌面完成浏览器验证。',
  SOURCE_ACCESS_DENIED: '当前书源拒绝访问，请在桌面确认站点状态。',
  HANDOFF_UNAVAILABLE: '此模式无法发送到 CalibreNo，请使用支持交接的桌面版。',
  HANDOFF_NOT_CONFIGURED: '请先在桌面「发送记录」选择 CalibreNo 待整理文件夹。',
  HANDOFF_NOT_FOUND: '找不到交接记录，请按书库或下载任务查询发送记录。',
  HANDOFF_ATTEMPT_NOT_FOUND: '找不到本次发送状态。请按书库或下载任务查询已发布的交接记录。',
  HANDOFF_BUSY: '另一册正在发送到 CalibreNo，请稍候。',
  HANDOFF_READ_FAILED: '暂时无法读取本地 CalibreNo 交接记录。',
  HANDOFF_SOURCE_UNAVAILABLE: '请完成下载或在书库重新关联文件后发送。',
  HANDOFF_SEND_FAILED: '交接文件未发布，请在桌面检查待整理目录、文件格式和磁盘空间。',
});

export class McpToolError extends Error {
  constructor(code, status) {
    super(mcpErrorMessages[code]);
    this.code = code;
    this.status = status;
  }
}
