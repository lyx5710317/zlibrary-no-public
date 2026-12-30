import { serviceText, tr } from './i18n.js';
const minSources = 2;
const maxSources = 20;
const pdfPageSize = 20;
const ebookFormats = new Set(['EPUB', 'TXT', 'FB2']);

export function createCorpusPicker({ dialog, getView, renderView, request, submit, pickDirectory, hasDirectoryPicker, createNode, notice, clearNotice }) {
  const openButton = dialog.querySelector('#conversion-open-corpus');
  const form = dialog.querySelector('#conversion-corpus-form');
  const field = id => form.querySelector('#conversion-corpus-' + id);
  const back = field('back');
  const kind = field('source-kind');
  const formatLabel = field('format-label');
  const format = field('format');
  const query = field('query');
  const queryLabel = field('query-label');
  const search = field('search');
  const sourceList = field('sources');
  const sourceStatus = field('source-status');
  const count = field('count');
  const submitHelp = field('submit-help');
  const chosenList = field('selected');
  const navigation = field('navigation');
  const previous = field('previous');
  const pageNumber = field('page');
  const next = field('next');
  const excludeReview = field('exclude-review');
  const deduplicate = field('deduplicate');
  const validation = field('validation');
  const directory = field('directory');
  const destination = field('destination');
  const submitButton = field('submit');

  function render(view) {
    const state = view.corpus;
    openButton.hidden = !hasDirectoryPicker || view.available === false || view.exportAvailable === false;
    openButton.disabled = !view.exportAvailable || view.busy;
    form.hidden = !state;
    if (!state) return;
    const blocked = view.busy || !view.exportAvailable;
    const countText = tr`已选 ${state.selected.size} / ${maxSources} 本`;
    if (count.textContent !== countText) count.textContent = countText;
    chosenList.hidden = state.selected.size === 0;
    submitHelp.hidden = state.selected.size >= minSources;
    const isPdf = kind.value === 'pdf';
    formatLabel.hidden = isPdf;
    const queryTitle = isPdf ? tr('PDF 标题') : tr('书名或作者');
    if (queryLabel.textContent !== queryTitle) queryLabel.textContent = queryTitle;
    for (const control of [back, kind, format, query, search, excludeReview, deduplicate, validation, directory, ...chosenList.querySelectorAll('button')]) {
      control.disabled = blocked;
    }
    for (const input of sourceList.querySelectorAll('input')) {
      input.disabled = blocked || state.loading || (state.selected.size >= maxSources && !input.checked);
    }
    sourceList.setAttribute('aria-busy', String(state.loading));
    previous.disabled = blocked || state.loading || state.page <= 1;
    next.disabled = blocked || state.loading || state.page >= state.pages;
    navigation.hidden = state.pages <= 1;
    const pageText = tr`第 ${state.page} / ${state.pages} 页`;
    if (pageNumber.textContent !== pageText) pageNumber.textContent = pageText;
    directory.textContent = state.destination ? tr('更改保存目录…') : tr('选择保存目录…');
    destination.textContent = state.destination?.label || tr('请选择保存目录');
    submitButton.disabled = blocked || state.selected.size < minSources || !state.destination;
  }

  function bookLabel(title, detail) {
    const label = createNode('span', 'corpus-book');
    const name = createNode('span', 'corpus-book-title', title);
    name.title = title;
    label.append(name, createNode('small', 'corpus-book-meta', detail));
    return label;
  }

  function syncChosen(view, state) {
    for (const input of sourceList.querySelectorAll('input[data-corpus-source]')) {
      input.checked = state.selected.has(`${input.dataset.corpusSource}:${input.value}`);
    }
    chosenList.replaceChildren(...[...state.selected.values()].map(item => {
      const row = createNode('li', '');
      const remove = createNode('button', 'button small', tr('移除'));
      remove.type = 'button';
      remove.setAttribute('aria-label', tr`移除 ${item.title}`);
      remove.addEventListener('click', () => {
        const index = [...state.selected.keys()].indexOf(item.key);
        state.selected.delete(item.key);
        syncChosen(view, state);
        const buttons = chosenList.querySelectorAll('button');
        (buttons[index] || buttons[buttons.length - 1] || search).focus();
      });
      row.append(bookLabel(item.title, item.detail), remove);
      return row;
    }));
    renderView(view);
  }

  function showSources(view, state, items) {
    sourceList.replaceChildren(...items.map(({ id, title, detail }) => {
      const row = createNode('li', '');
      const label = createNode('label', '');
      const input = createNode('input', '');
      const sourceKind = state.kind;
      const key = `${sourceKind}:${id}`;
      input.type = 'checkbox';
      input.dataset.corpusSource = sourceKind;
      input.value = id;
      input.checked = state.selected.has(key);
      input.addEventListener('change', () => {
        if (input.checked && state.selected.size < maxSources) {
          state.selected.set(key, { key, title, detail, source: sourceKind === 'pdf' ? { pdfJobId: id } : { libraryId: id } });
        } else if (!input.checked) {
          state.selected.delete(key);
        }
        syncChosen(view, state);
      });
      label.append(input, bookLabel(title, detail));
      row.append(label);
      return row;
    }));
  }

  async function readSources(view, target = 1) {
    const state = view.corpus;
    state.read?.abort();
    const read = new AbortController();
    state.read = read;
    state.loading = true;
    const isCurrent = () => getView() === view && view.corpus === state && !read.signal.aborted;
    const { kind, format, query } = state;
    sourceList.replaceChildren();
    notice(sourceStatus, tr('正在读取来源…'));
    renderView(view);
    try {
      let items;
      if (kind === 'pdf') {
        const sources = await request('/corpus-pdfs', undefined, read.signal);
        if (!Array.isArray(sources.items)) throw new Error(tr('暂时无法读取已处理的 PDF。'));
        const term = query.normalize('NFKC').toLowerCase();
        const matching = sources.items.filter(item => item?.title?.normalize('NFKC').toLowerCase().includes(term));
        if (!isCurrent()) return;
        state.pages = Math.max(1, Math.ceil(matching.length / pdfPageSize));
        state.page = Math.min(target, state.pages);
        items = matching.slice((state.page - 1) * pdfPageSize, state.page * pdfPageSize)
          .map(item => ({ id: item.id, title: item.title, detail: tr`PDF · ${item.pageCount} 页` }));
      } else {
        const parameters = new URLSearchParams({ query, format, page: target });
        const response = await fetch('/api/library?' + parameters, { signal: read.signal });
        const result = await response.json();
        if (!isCurrent()) return;
        if (!response.ok || !Array.isArray(result?.items)) throw new Error(serviceText(result?.error) || tr('暂时无法读取本地书库。'));
        state.page = result.page;
        state.pages = result.pages;
        items = result.items.filter(item => item.availability === 'available' && ebookFormats.has(item.format))
          .map(item => ({ id: item.id, title: item.title, detail: [item.format, item.author].filter(Boolean).join(' · ') }));
      }
      showSources(view, state, items);
      notice(sourceStatus, items.length ? '' : (kind === 'pdf' ? tr('没有符合条件的已处理 PDF。') : tr('本页没有可导出的书籍。')));
    } catch (error) {
      if (isCurrent()) notice(sourceStatus, serviceText(error.message), true);
    } finally {
      if (isCurrent()) {
        state.loading = false;
        renderView(view);
      }
    }
  }

  function close(view) {
    view.corpus?.read?.abort();
    view.corpus = null;
    view.requests.delete('corpus');
  }

  function applySearch() {
    const view = getView();
    if (!view?.corpus || view.busy) return;
    Object.assign(view.corpus, { kind: kind.value, format: format.value, query: query.value.trim(), page: 1, pages: 1 });
    void readSources(view);
  }

  function open(view) {
    if (!view?.exportAvailable || view.busy || view.corpus) return;
    form.reset();
    view.corpus = { kind: kind.value, format: format.value, query: '', page: 1, pages: 1, selected: new Map() };
    view.destination = null;
    chosenList.replaceChildren();
    clearNotice();
    void readSources(view);
    kind.focus();
  }
  back.addEventListener('click', () => {
    const view = getView();
    if (!view?.corpus || view.busy) return;
    close(view);
    view.section = 'jobs';
    clearNotice();
    renderView(view);
    openButton.focus();
  });
  kind.addEventListener('change', () => {
    query.value = '';
    applySearch();
  });
  format.addEventListener('change', applySearch);
  search.addEventListener('click', applySearch);
  query.addEventListener('keydown', event => {
    if (event.key !== 'Enter') return;
    event.preventDefault();
    if (!event.isComposing) applySearch();
  });
  for (const [button, step] of [[previous, -1], [next, 1]]) button.addEventListener('click', () => {
    const view = getView();
    if (view?.corpus && !button.disabled) void readSources(view, view.corpus.page + step);
  });
  directory.addEventListener('click', () => {
    const state = getView()?.corpus;
    if (state) void pickDirectory(directory, submitButton, state);
  });
  form.addEventListener('submit', event => {
    event.preventDefault();
    const view = getView();
    const state = view?.corpus;
    if (!state || submitButton.disabled) return;
    submit(view, 'corpus', {
      destinationId: state.destination.selectionId,
      sources: [...state.selected.values()].map(item => item.source),
      excludeReview: excludeReview.checked, deduplicate: deduplicate.checked, validationPercent: Number(validation.value),
    }, submitButton, '/corpus');
  });
  function forgetBooks(view, ids) {
    const state = view.corpus;
    for (const id of ids) state.selected.delete('library:' + id);
    syncChosen(view, state);
  }
  function resume(view) {
    void readSources(view, view.corpus.page);
  }
  return { render, open, close, resume, forgetBooks };
}
