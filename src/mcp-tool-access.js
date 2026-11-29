export const defaultMcpPermissions = Object.freeze({
  libraryRead: true, taskRead: true, previewText: false, conversionWrite: false,
});
export const legacyMcpPermissions = Object.freeze({
  libraryRead: true, taskRead: true, previewText: true, conversionWrite: true,
});

export function parseMcpPermissions(value) {
  const keys = Object.keys(defaultMcpPermissions);
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== keys.length
      || !keys.every(key => Object.hasOwn(value, key) && typeof value[key] === 'boolean')) return null;
  return Object.fromEntries(keys.map(key => [key, value[key]]));
}

const requiredPermission = new Map([
  ['get_app_capabilities', null], ['search_library', 'libraryRead'], ['get_library_book', 'libraryRead'], ['list_conversion_jobs', 'taskRead'],
  ['get_conversion_job', 'taskRead'], ['preview_conversion', 'conversionWrite'],
  ['submit_conversion', 'conversionWrite'], ['cancel_conversion', 'conversionWrite'],
]);

export function mcpCanUseTool(name, args, permissions) {
  if (!requiredPermission.has(name)) return false;
  const permission = requiredPermission.get(name);
  return (!permission || permissions[permission]) && (name !== 'get_conversion_job' || !args?.previewText || permissions.previewText);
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
});
