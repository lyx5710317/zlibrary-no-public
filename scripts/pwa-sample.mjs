import { buffer } from 'node:stream/consumers';
import yazl from 'yazl';
import { readEpubForExport } from '../src/read-epub-export.js';

// A fixed, self-contained book for checking transfer before connecting an account.
export async function sampleBook() {
  const title = '岛上的两盏灯';
  const pages = [
    ['第一章　靠岸', '船靠岸的时候，天还没有黑。阿岚把一盏灯放在窗台上，另一盏提在手里，沿着白色的石阶往下走。',
      '卖鱼的婆婆问她，今天又在等谁。她指了指海面。那里只有晚霞，和一条慢慢浮起来的银线。'],
    ['第二章　回家', '银线渐渐分成了两道。小船划开水面，船头站着一个戴草帽的孩子，手里也提着一盏灯。',
      '他抬头看见山坡上的窗户，又看见码头上的阿岚。两点暖光之间，那条回家的小路忽然清清楚楚。'],
  ];
  const zip = new yazl.ZipFile();
  const contents = buffer(zip.outputStream);
  // The installed sample and the desktop preview should be byte-identical.
  const add = (name, text) => zip.addBuffer(Buffer.from(text), name,
    { compress: false, mtime: new Date('2026-12-27T00:00:00Z') });
  const html = (name, body) => '<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" lang="zh-CN">' +
    '<head><title>' + name + '</title></head><body>' + body + '</body></html>';
  add('mimetype', 'application/epub+zip');
  add('META-INF/container.xml', '<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles>' +
    '<rootfile full-path="book.opf" media-type="application/oebps-package+xml"/></rootfiles></container>');
  add('book.opf', '<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="uid">' +
    '<metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:identifier id="uid">urn:uuid:308762af-482f-43b9-9d4a-906db026a31f</dc:identifier>' +
    '<dc:language>zh-CN</dc:language><dc:title>' + title + '</dc:title><meta property="dcterms:modified">2026-12-27T00:00:00Z</meta></metadata>' +
    '<manifest><item id="nav" href="nav.xhtml" properties="nav" media-type="application/xhtml+xml"/>' +
    pages.map((_, i) => '<item id="p' + i + '" href="' + i + '.xhtml" media-type="application/xhtml+xml"/>').join('') +
    '</manifest><spine>' + pages.map((_, i) => '<itemref idref="p' + i + '"/>').join('') + '</spine></package>');
  add('nav.xhtml', html('目录', '<nav epub:type="toc"><h1>目录</h1><ol>' +
    pages.map(([name], i) => '<li><a href="' + i + '.xhtml">' + name + '</a></li>').join('') + '</ol></nav>'));
  pages.forEach(([name, ...lines], i) => add(i + '.xhtml', html(name, '<h1>' + name + '</h1>' +
    lines.map(line => '<p>' + line + '</p>').join(''))));
  zip.end();
  const file = await contents;
  const { sections } = await readEpubForExport(file, { title, includeAssets: false });
  const chapters = sections.map(section => ({
    title: section.title, text: section.blocks.map(block => block.text).filter(Boolean).join('\n\n'),
  }));
  return { file, meta: { title, chapters, format: 'EPUB', bytes: file.length } };
}
