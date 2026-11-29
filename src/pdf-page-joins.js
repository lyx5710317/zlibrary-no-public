const cjk = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;
const startsCjk = /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;
const heading = /^(?:第\s*[零〇一二三四五六七八九十百千万萬\d]+\s*[章节節卷部篇回]|(?:chapter|part|section)\s+(?:\d+|[ivxlcdm]+)\b)/iu;

function continuation(left, right) {
  const tail = left.slice(left.lastIndexOf('\n') + 1).trim();
  const head = right.split('\n', 1)[0].trim();
  if (head.length < 5 || tail.length < 8 || heading.test(head) || /^[（(［\[【#>*•\d]/u.test(head)) return null;
  if (/[，、]$/u.test(tail) && cjk.test(tail) && startsCjk.test(head) && (/[,，、。！？；]/u.test(head) || head.length >= 16)) return '';
  if (/\p{Ll}$/u.test(tail) && /^\p{Ll}/u.test(head) && /\p{L}+\s+\p{L}+\s+\p{L}+/u.test(tail)) return ' ';
  return null;
}

function canJoin(left, right) {
  return left.pdfPage.review_status === 'unreviewed' && right.pdfPage.review_status === 'unreviewed'
    && !left.pdfPage.quality.warning && !right.pdfPage.quality.warning
    && left.pdfPage.extraction === right.pdfPage.extraction
    && left.pdfPage.layout === right.pdfPage.layout && left.pdfPage.language === right.pdfPage.language;
}

export function joinPdfPageParagraphs(sections, characterLimit, signal) {
  for (let index = 1; index < sections.length; index++) {
    signal?.throwIfAborted();
    const left = sections[index - 1];
    const right = sections[index];
    const previous = left.blocks.at(-1);
    const next = right.blocks[0];
    if (previous?.type !== 'paragraph' || next?.type !== 'paragraph' || previous.locators || !canJoin(left, right)) continue;
    const first = previous.text.trimEnd();
    const second = next.text.trimStart();
    if (first.length + second.length > characterLimit) continue;
    const separator = continuation(first, second);
    if (separator === null || first.length + second.length + separator.length > characterLimit) continue;

    left.blocks[left.blocks.length - 1] = { ...previous, text: first + separator + second, locators: [previous.locator, next.locator] };
    right.blocks[0] = {
      type: 'quality', text: '', excludeFromCorpus: true,
      markdown: `> 本页开头接续在第 ${previous.locator.page} 页的段落中。`,
    };
  }
}
