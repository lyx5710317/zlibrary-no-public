const active = new Set(['queued', 'running']);
const statusLabels = new Map([
  ['queued', '等待转换'], ['running', '正在转换'], ['completed', '已加入书库'],
  ['failed', '转换失败'], ['cancelled', '已取消'], ['interrupted', '已中断'],
]);
const previewLabels = new Map([
  ['queued', '等待试转'], ['running', '正在试转'], ['completed', '试转完成'], ['failed', '试转失败'],
]);
const exportLabels = new Map([
  ['queued', '等待导出'], ['running', '正在导出'], ['completed', '已导出'], ['failed', '导出失败'],
]);
const rerunLabels = new Map([
  ['queued', '等待重跑'], ['running', '正在重跑'], ['completed', '重跑完成'], ['failed', '重跑失败'],
]);
const resumeLabels = new Map([
  ['queued', '等待续转'], ['running', '正在续转'], ['completed', '续转完成，已加入书库'], ['failed', '续转失败'],
]);
const previewWarnings = new Map([
  ['EMPTY', '此页未识别到文字。'], ['PAGE_READ', '此页无法读取或识别。'],
]);
const aiFallbackReasons = new Map([['PROVIDER', '模型服务调用失败'], ['RESPONSE', '模型响应未通过校验']]);

function batchLabel(job) {
  if (job.aiModel) {
    if (job.status === 'completed') return job.failedPages?.length ? '整理完成，部分页面未处理' : '整理完成';
    return statusLabels.get(job.status);
  }
  return job.status === 'completed' && job.failedPages?.length ? '重跑完成，部分页面失败'
    : rerunLabels.get(job.status) || statusLabels.get(job.status);
}

function batchProgress(job) {
  return job.progress ? `已尝试 ${job.progress.page} / ${job.progress.total} 页` : '';
}

function batchResult(job) {
  const succeeded = job.succeededPages || [];
  const failed = job.failedPages || [];
  const remaining = (job.pages?.length || 0) - succeeded.length - failed.length;
  const parts = [];
  if (succeeded.length) parts.push(`成功 ${succeeded.length} 页（${succeeded.join('、')}）`);
  if (failed.length) parts.push(`失败 ${failed.length} 页（${failed.join('、')}）`);
  if (remaining > 0 && !active.has(job.status)) parts.push(`未处理 ${remaining} 页`);
  return parts.join(' · ');
}

function pdfProgressLabel(progress, isPreview = false) {
  if (progress.phase === 'package') return '生成 EPUB';
  if (progress.phase === 'notes') return '识别注释';
  if (progress.phase === 'ai') return 'AI 重排';
  if (progress.phase === 'ocr' && !isPreview) return '提取文字';
  return isPreview ? '已试转' : '已处理';
}

function unavailablePdfModelReason(model) {
  switch (model?.state) {
    case 'installed': return model.enabled ? '暂不可用' : '未启用';
    case 'available': return '未下载';
    case 'downloading': return '下载中';
    case 'paused': return '下载已暂停';
    case 'failed': return '下载失败';
    default: return '暂不可用';
  }
}

export {
  active, statusLabels, previewLabels, exportLabels, rerunLabels, resumeLabels,
  previewWarnings, aiFallbackReasons, batchLabel, batchProgress, batchResult, pdfProgressLabel, unavailablePdfModelReason,
};
