export const chapterIndexFile = 'index.md';
export const maxExportChapters = 5000;

export function exportChapterPath(number) {
  return `chapters/chapter-${String(number).padStart(6, '0')}.md`;
}
