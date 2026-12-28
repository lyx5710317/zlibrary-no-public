import { tr } from './i18n.js';
const active = new Set(['queued', 'running']);
const statusLabels = new Map([
  ['queued', tr('等待转换')], ['running', tr('正在转换')], ['completed', tr('已加入书库')],
  ['failed', tr('转换失败')], ['cancelled', tr('已取消')], ['interrupted', tr('已中断')],
]);
const previewLabels = new Map([
  ['queued', tr('等待试转')], ['running', tr('正在试转')], ['completed', tr('试转完成')], ['failed', tr('试转失败')],
]);
const exportLabels = new Map([
  ['queued', tr('等待导出')], ['running', tr('正在导出')], ['completed', tr('已导出')], ['failed', tr('导出失败')],
]);
const rerunLabels = new Map([
  ['queued', tr('等待重跑')], ['running', tr('正在重跑')], ['completed', tr('重跑完成')], ['failed', tr('重跑失败')],
]);
const resumeLabels = new Map([
  ['queued', tr('等待续转')], ['running', tr('正在续转')], ['completed', tr('续转完成，已加入书库')], ['failed', tr('续转失败')],
]);
const previewWarnings = new Map([
  ['EMPTY', tr('此页未识别到文字。')], ['PAGE_READ', tr('此页无法读取或识别。')],
]);
const aiFallbackReasons = new Map([['PROVIDER', tr('模型服务调用失败')], ['RESPONSE', tr('模型响应未通过校验')]]);

function batchLabel(job) {
  if (job.aiModel) {
    if (job.status === 'completed') return job.failedPages?.length ? tr('整理完成，部分页面未处理') : tr('整理完成');
    return statusLabels.get(job.status);
  }
  return job.status === 'completed' && job.failedPages?.length ? tr('重跑完成，部分页面失败')
    : rerunLabels.get(job.status) || statusLabels.get(job.status);
}

function batchProgress(job) {
  return job.progress ? tr`已尝试 ${job.progress.page} / ${job.progress.total} 页` : '';
}

function batchResult(job) {
  const succeeded = job.succeededPages || [];
  const failed = job.failedPages || [];
  const remaining = (job.pages?.length || 0) - succeeded.length - failed.length;
  const parts = [];
  if (succeeded.length) parts.push(tr`成功 ${succeeded.length} 页（${succeeded.join('、')}）`);
  if (failed.length) parts.push(tr`失败 ${failed.length} 页（${failed.join('、')}）`);
  if (remaining > 0 && !active.has(job.status)) parts.push(tr`未处理 ${remaining} 页`);
  return parts.join(' · ');
}

function pdfProgressLabel(progress, isPreview = false) {
  if (progress.phase === 'package') return tr('生成 EPUB');
  if (progress.phase === 'notes') return tr('识别注释');
  if (progress.phase === 'ai') return tr('AI 重排');
  if (progress.phase === 'ocr' && !isPreview) return tr('提取文字');
  return isPreview ? tr('已试转') : tr('已处理');
}

function unavailablePdfModelReason(model) {
  switch (model?.state) {
    case 'installed': return model.enabled ? tr('暂不可用') : tr('未启用');
    case 'available': return tr('未下载');
    case 'downloading': return tr('下载中');
    case 'paused': return tr('下载已暂停');
    case 'failed': return tr('下载失败');
    default: return tr('暂不可用');
  }
}

export {
  active, statusLabels, previewLabels, exportLabels, rerunLabels, resumeLabels,
  previewWarnings, aiFallbackReasons, batchLabel, batchProgress, batchResult, pdfProgressLabel, unavailablePdfModelReason,
};
