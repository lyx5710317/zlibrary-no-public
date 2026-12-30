export const bookFormats = ['EPUB', 'TXT', 'PDF', 'AZW3', 'MOBI', 'FB2'];

export function bookRoute(source, target) {
  if (source === target || !bookFormats.includes(source) || !bookFormats.includes(target)) return null;
  return source === 'EPUB' || target === 'EPUB' ? [source, target] : [source, 'EPUB', target];
}

// The same capabilities drive the picker and the MCP contract.
export function conversionTargets(capabilities) {
  const { pdfAvailable, kindleAvailable, epubPdfAvailable, epubAzw3Available } = capabilities;
  const canRead = { PDF: pdfAvailable, MOBI: kindleAvailable, AZW3: kindleAvailable };
  const canWrite = { PDF: epubPdfAvailable, MOBI: epubAzw3Available, AZW3: epubAzw3Available };
  const result = {};
  for (const source of bookFormats) {
    if (capabilities.available === false || (source in canRead && !canRead[source])) continue;
    result[source] = bookFormats.filter(target => bookRoute(source, target) && (!(target in canWrite) || canWrite[target]));
    if (source === 'EPUB') result[source].splice(1, 0, 'EPUB'); // layout only
  }
  return result;
}
