import { serviceText, tr, locale } from './i18n.js';
function queueStatusCount(queue, status) {
  return queue.summary?.[status] ?? queue.jobs.filter(job => job.status === status).length;
}
function queueControlState(queue) {
  const queued = queueStatusCount(queue, 'queued');
  const running = queueStatusCount(queue, 'running');
  const pending = queued + running;
  if (queue.recovery) return { title: tr('下载记录已恢复，等待确认'), description: serviceText(queue.recovery.message), pending };
  if (queue.autoPause) return { title: queue.autoPause.manual ? tr('已手动保持暂停') : queue.autoPause.kind === 'quota' ? tr('下载额度已满，已自动暂停') : tr('网站限制请求，已自动暂停'), description: (queue.autoPause.manual ? tr('不会自动恢复，请手动继续。') : queue.quotaRecovery?.enabled && queue.autoPause.kind === 'quota' ? (serviceText(queue.quotaRecovery.message) || tr('等待检查额度恢复')) + '。' + (queue.quotaRecovery.nextCheckAt ? tr('下次检查：') + new Date(queue.quotaRecovery.nextCheckAt).toLocaleString(locale) + '。' : '') : serviceText(queue.autoPause.message)) + (running ? tr('已有 ') + running + tr(' 本正在处理，已接收字节的文件会继续保存。') : tr('等待任务已保留，不会自动按本机日期恢复。')), pending };
  if (queue.paused) return { title: tr('总队列已暂停'), description: queue.error ? tr('发生异常后队列已暂停，请先处理错误提示，再继续下载。') : pending ? tr`还有 ${pending} 本待下载。登录验证不会自动开始，请点击“继续全部下载”。` : queue.manualPause ? tr('手动暂停已保留。新任务会排队，开启队列后才会下载。') : tr('暂无待下载任务，添加书单或书籍后即可开始。'), pending };
  if (running) return { title: tr`正在下载 · ${running} 本处理中`, description: tr`队列已开启，最多同时处理 ${queue.concurrency || 1} 本。单独暂停的书单仍保持暂停。`, pending };
  if (queued && !queue.jobs.some(job => job.status === 'queued' && (!job.sources?.length || job.sources.some(source => (source.state || 'active') === 'active')))) {
    return { title: tr('待下载书单均已暂停'), description: tr('总队列已经开启。请在需要下载的书单上点击“继续本书单”，其他暂停书单不会启动。'), pending };
  }
  return { title: pending ? tr('下载队列已开启') : tr('暂无待下载任务'), description: pending ? tr('待下载任务会按顺序处理；单独暂停的书单不会自动恢复。') : tr('可以添加新的书单或书籍。已完成的文件会保留，不会自动重新下载。'), pending };
}
function batchStatus(batch, queue) {
  if (batch.state === 'cancelled') return tr('已取消');
  if (batch.state === 'paused') return tr('本书单已暂停');
  if (batch.running) return tr('下载中');
  if (batch.queued) return queue.autoPause ? (queue.autoPause.kind === 'quota' ? tr('等待额度恢复') : tr('等待限制解除')) : queue.paused ? tr('随总队列暂停') : tr('排队中');
  return batch.failed ? tr('完成，有失败') : tr('下载完成');
}
function queueResumeState(queue) {
  const pending = queueStatusCount(queue, 'queued') + queueStatusCount(queue, 'running');
  return { disabled: !queue.paused || (!pending && !queue.recovery && !queue.manualPause), label: queue.recovery && !pending ? tr('确认恢复并开启队列') : queue.manualPause && !pending ? tr('开启下载队列') : tr('继续全部下载') };
}
const batchResumeLabel = queue => queue.paused ? tr('解除本书单暂停') : tr('继续本书单');
function queuedJobMessage(job, batch, queue) {
  if (job.status === 'failed') {
    const stages = { starting: tr('下载启动'), transferring: tr('文件传输'), saving: tr('文件保存') };
    if (Object.hasOwn(stages, job.failureStage)) return `${stages[job.failureStage]} · ${serviceText(job.message)}`;
  }
  if (job.status !== 'queued') return serviceText(job.message);
  if (queue.autoPause) return serviceText(queue.autoPause.message) + (batch?.state === 'paused' ? tr('本书单也保持暂停。') : '');
  if (batch?.state === 'paused') return queue.paused ? tr('本书单和总队列均已暂停。解除本书单暂停后，还需开启顶部总队列。') : tr('本书单已暂停，点击“继续本书单”即可恢复。');
  if (queue.paused) return tr('总队列已暂停，请在下载管理顶部点击“继续全部下载”。');
  return tr('已加入队列，等待空闲下载位置。');
}

export { queueStatusCount, queueControlState, batchStatus, queueResumeState, batchResumeLabel, queuedJobMessage };
