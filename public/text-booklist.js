import { serviceText, tr } from './i18n.js';
// Keep input revisions, selected editions and preview state local to the text importer.
export function installTextBooklist({
  current, commit, showWorkflowResult, refresh, api, task, setDisabled, notice, toast, filters, escapeHtml,
  editionKey, isKnownEdition, checkKnownEditions, editionMetadata, localEditionBadge, statuses,
}) {
  const $ = selector => document.querySelector(selector);
  const $$ = selector => document.querySelectorAll(selector);
  const choices = new Map();
  const text = $('#booklist-text');
  const importDialog = $('#booklist-import-dialog');
  let importRevision = 0, appended = false, retained = new Map();
  let matchingId = null, preview = false, textStale = false, textRevision = 0, matchSignature = '';

  function syncControls() {
    const running = !!current()?.running;
    setDisabled('#download-matches', textStale || preview || !choices.size || running);
    for (const selector of ['#match-list', '#parse-list']) setDisabled(selector, running);
  }

  function invalidateMatches() {
    textRevision++;
    appended = false;
    retained.clear();
    $('#text-ready').hidden = true;
    $('#text-changed').textContent = tr('书单或筛选已更改，请重新匹配版本。');
    $('#text-changed').hidden = !(preview || matchingId || current());
    textStale = true;
    preview = false;
    choices.clear();
    $('#text-results').hidden = true;
    matchingRowSignatures.clear();
    matchSignature = '';
    $('#match-results').replaceChildren();
    $('#download-matches').disabled = true;
  }
  async function importText(read) {
    const request = ++importRevision;
    const revision = textRevision;
    const outdated = () => request !== importRevision || revision !== textRevision ||
      $('#view-booklist').hidden || $('#text-import').hidden;
    try {
      const contents = await read();
      if (typeof contents !== 'string' || outdated()) return;
      if (!contents.trim()) throw new Error(tr('书单内容为空'));
      await api('booklist/parse', { text: contents });
      if (outdated()) return;
      let action = 'replace';
      if (text.value.trim() || choices.size || !$('#text-results').hidden) {
        importDialog.returnValue = 'cancel';
        importDialog.querySelector('[value="append"]').hidden = !text.value.trim();
        importDialog.showModal();
        await new Promise(resolve => importDialog.addEventListener('close', resolve, { once: true }));
        action = importDialog.returnValue;
        if (outdated() || !['append', 'replace'].includes(action)) return;
      }
      if (action === 'append') {
        const data = await api('booklist/parse', { text: text.value, append: contents });
        if (outdated()) return;
        text.value = data.text;
        textRevision++;
        appended = true;
        $('#text-ready').hidden = true;
        $('#text-changed').textContent = tr('已追加书目。重新匹配后会保留相同版本的勾选。');
        $('#text-changed').hidden = false;
      } else {
        text.value = contents;
        invalidateMatches();
        toast(tr('已读取书单，可预览或匹配版本。'));
      }
      text.focus({ preventScroll: true });
    } catch (error) {
      if (!outdated()) toast(serviceText(error.message), true);
    }
  }
  $('#booklist-text').addEventListener('input', invalidateMatches);
  $('#list-filters').addEventListener('input', invalidateMatches);
  $('#booklist-file').onchange = async event => {
    const file = event.target.files[0]; if (!file) return;
    event.target.value = '';
    if (file.size > 1024 * 1024) return toast(tr('书单不能超过 1 MB'), true);
    await importText(() => file.text());
  };
  function beginReview() {
    // Server-generated entry IDs change on every match. Only restore editions
    // explicitly chosen for the same query before an append.
    const saved = new Map(retained);
    if (appended && current()?.id === matchingId) {
      for (const entry of current().entries) {
        const selected = choices.get(String(entry.id));
        if (selected) saved.set(entry.query, new Set(selected.keys()));
      }
    }
    invalidateMatches();
    retained = saved;
  }
  $('#parse-list').onclick = () => task($('#parse-list'), async () => {
    beginReview();
    const revision = textRevision;
    const data = await api('booklist/parse', { text: $('#booklist-text').value });
    if (revision !== textRevision) return;
    $('#text-changed').hidden = true;
    preview = true;
    notice('#match-message', tr('已去重，点击「匹配版本」开始查找。'));
    $('#match-meta').textContent = tr`已导入 ${data.entries.length} 本，等待匹配`;
    $('#text-results').hidden = false;
    $('#match-results').innerHTML = data.entries.map((entry, i) => tr`<div class="match-row"><span class="row-number">${String(i + 1).padStart(2, '0')}</span><div class="row-body"><h3>${escapeHtml(entry.title || entry.isbn)}</h3><p>${escapeHtml([entry.author, entry.isbn].filter(Boolean).join(' · '))}</p></div><span class="status-pill">待匹配</span></div>`).join('');
  });
  $('#match-list').onclick = () => task($('#match-list'), async () => {
    beginReview();
    const revision = textRevision;
    const result = await api('booklist/match', { text: $('#booklist-text').value, filters: filters('#list-filters') });
    if (revision !== textRevision) return void refresh();
    textStale = false;
    $('#text-changed').hidden = true;
    preview = false;
    commit(result);
    renderMatching(result);
    await refresh();
  });
  $('#stop-match').onclick = () => task($('#stop-match'), async () => { const result = await api('booklist/stop', {}); toast(serviceText(result.message)); });

  const matchingRowSignatures = new Map();
  function matchingBooks() {
    return [...new Map([...choices.values()].flatMap(versions => [...versions])).values()];
  }
  function updateMatchingSummary(job) {
    const counts = job.entries.reduce((accumulator, entry) => {
      if (entry.candidates.length > 1) accumulator.ambiguous++;
      if (entry.status === 'missing') accumulator.missing++;
      if (entry.candidates.some(isKnownEdition)) accumulator.local++;
      return accumulator;
    }, { ambiguous: 0, missing: 0, local: 0 });
    const selected = matchingBooks().length;
    const status = job.running ? tr('正在匹配') : job.cancelled ? tr('匹配已停止') : job.error ? tr('已保留部分结果') : tr('本轮匹配结束');
    $('#match-meta').textContent = [status, tr`${job.done} / ${job.entries.length} 本`, counts.ambiguous && tr`${counts.ambiguous} 条有多个候选`, counts.missing && tr`${counts.missing} 条未匹配`, counts.local && tr`${counts.local} 条有本地版本`, tr`已确认 ${selected} 个版本`].filter(Boolean).join(' · ');
    const submit = $('#download-matches');
    setDisabled('#download-matches', !selected || job.running);
    submit.textContent = selected ? tr`下载所选（${selected}）` : tr('下载所选版本');
  }

  function renderMatching(job) {
    if ($('#view-booklist').hidden) return;
    $('#stop-match').hidden = !job?.running;
    syncControls();
    if (preview) return;
    $('#text-results').hidden = !job || textStale;
    if (!job || textStale) return;
    const container = $('#match-results');
    if (job.id !== matchingId) {
      choices.clear(); matchingId = job.id;
      matchingRowSignatures.clear(); matchSignature = '';
      container.replaceChildren();
    }
    notice('#match-message', job.error ? tr`${serviceText(job.error)}。可以确认已找到的版本。` : job.cancelled ? tr('已停止后续匹配，可以确认已找到的版本。') : '', !!job.error);
    const signature = JSON.stringify(job);
    if (signature === matchSignature) return updateMatchingSummary(job);
    matchSignature = signature;
    job.entries.forEach((entry, index) => {
      const rowSignature = JSON.stringify([entry, entry.status === 'pending' && job.running]);
      if (matchingRowSignatures.get(entry.id) === rowSignature) return;
      matchingRowSignatures.set(entry.id, rowSignature);
      const label = entry.candidates.length > 1 ? tr`${entry.candidates.length} 个候选 · 可多选`
        : entry.status === 'missing' ? tr('未匹配')
        : entry.status === 'pending' && !job.running ? tr('本轮未匹配')
        : statuses[entry.status];
      const previousKeys = retained.get(entry.query);
      if (previousKeys && entry.candidates.length) {
        const restored = new Map(entry.candidates.map(book => [editionKey(book), book]).filter(([key]) => previousKeys.has(key)));
        if (restored.size) choices.set(String(entry.id), restored);
        retained.delete(entry.query);
      }
      const selected = choices.get(String(entry.id));
      const options = entry.candidates.map((book, candidate) => `<label class="edition-option"><input type="checkbox" data-match-id="${escapeHtml(entry.id)}" data-match-index="${candidate}" ${selected?.has(editionKey(book)) ? 'checked' : ''}><span><strong>${escapeHtml(book.title)}</strong><small>${escapeHtml([book.author, editionMetadata(book)].filter(Boolean).join(' · '))}</small></span>${localEditionBadge(book)}</label>`).join('');
      const row = `<div class="match-row match-review-row"><div class="match-entry"><div class="row-body"><h3>${escapeHtml(entry.title || entry.isbn)}</h3><p>${escapeHtml(serviceText(entry.error) || [entry.author, entry.isbn].filter(Boolean).join(' · '))}</p></div><span class="status-pill status-${escapeHtml(entry.status)}">${escapeHtml(label)}</span></div>${options ? tr`<fieldset class="edition-options"><legend>选择 ${escapeHtml(entry.title || entry.isbn)} 的版本</legend>${options}</fieldset>` : ''}</div>`;
      const previous = container.children[index];
      if (previous) previous.outerHTML = row;
      else container.insertAdjacentHTML('beforeend', row);
    });
    if (!job.running) retained.clear();
    updateMatchingSummary(job);
    void checkKnownEditions(job.entries.flatMap(entry => entry.candidates));
  }
  $('#match-results').onchange = event => {
    const id = event.target.dataset.matchId;
    const job = current();
    if (id === undefined || !job || job.id !== matchingId) return;
    const book = job.entries.find(entry => String(entry.id) === id)?.candidates[Number(event.target.dataset.matchIndex)];
    if (!book) return;
    const selected = choices.get(id) || new Map();
    if (event.target.checked) selected.set(editionKey(book), { ...book }); else selected.delete(editionKey(book));
    if (selected.size) choices.set(id, selected); else choices.delete(id);
    updateMatchingSummary(job);
  };
  $('#download-matches').onclick = () => task($('#download-matches'), async () => {
    const job = current();
    const books = matchingBooks();
    if (textStale || preview || !job || job.id !== matchingId || job.running || !books.length) return;
    const revision = textRevision;
    const submitted = new Map([...choices].map(([id, versions]) => [id, new Map(versions)]));
    const result = await api('booklist/match-download', { matchId: job.id, books: books.map(book => ({ url: book.url })) });
    if (revision !== textRevision || current()?.id !== job.id) return;
    const failed = new Set(result.failedUrls);
    for (const [id, versions] of submitted) {
      const live = choices.get(id);
      if (!live) continue;
      for (const [key, book] of versions) {
        if (live.get(key) === book && !failed.has(book.url)) live.delete(key);
      }
      if (!live.size) choices.delete(id);
    }
    const rows = new Map(job.entries.map(entry => [String(entry.id), entry]));
    for (const input of $$('#match-results [data-match-id]:checked')) {
      const { matchId, matchIndex } = input.dataset;
      input.checked = !!choices.get(matchId)?.has(editionKey(rows.get(matchId).candidates[matchIndex]));
    }
    showWorkflowResult('text-ready', result);
    updateMatchingSummary(job);
    await refresh();
  });

  return {
    syncControls, importText, renderMatching,
    hasDraft: () => !!(text.value.trim() || choices.size),
    updateKnown() {
      const job = current();
      if (!textStale && !preview && job && job.id === matchingId) updateMatchingSummary(job);
    },
  };
}
