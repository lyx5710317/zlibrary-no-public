import { createServer } from 'node:http';
import { once } from 'node:events';
import { buffer } from 'node:stream/consumers';
import { randomUUID } from 'node:crypto';
import yazl from 'yazl';
import { createBridge } from '../scripts/pwa-bridge.mjs';

async function sampleEpub() {
  const zip = new yazl.ZipFile();
  const bytes = buffer(zip.outputStream);
  const add = (file, payload) => zip.addBuffer(Buffer.from(payload), file, { compress: false });
  add('mimetype', 'application/epub+zip');
  add('META-INF/container.xml', '<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="book.opf" media-type="application/oebps-package+xml"/></rootfiles></container>');
  add('book.opf', '<package xmlns="http://www.idpf.org/2007/opf" version="3.0"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>海边来信</dc:title></metadata><manifest><item id="a" href="a.xhtml" media-type="application/xhtml+xml"/><item id="b" href="b.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="a"/><itemref idref="b"/></spine></package>');
  const page = (heading, text) => '<html xmlns="http://www.w3.org/1999/xhtml"><head><title>' + heading +
    '</title></head><body><h1>' + heading + '</h1><p>' + text + '</p><script>external()</script></body></html>';
  add('a.xhtml', page('第一章　潮声', '天刚亮，潮水把一只蓝色信封送到岸边。'));
  add('b.xhtml', page('第二章　回信', '我沿着栈桥走到尽头，把回信交给了风。'));
  zip.end();
  return bytes;
}

export async function sampleDesktop() {
  const bytes = await sampleEpub();
  const site = 'https://catalog.invalid';
  const book = { title: '海边来信', author: '演示样书', year: '2026', language: '中文', format: 'EPUB',
    url: site + '/book/21/sample', size: '2 KB' };
  const job = { id: randomUUID(), book, status: 'completed', bytes: bytes.length, filename: 'sample.epub',
    createdAt: '2026-12-27', finishedAt: '2026-12-27' };
  const queue = { jobs: [], paused: false };
  const sent = [];
  const server = createServer(async (req, res) => {
    const json = data => res.end(JSON.stringify(data));
    if (req.url === '/api/search/book-details') {
      const input = JSON.parse(await buffer(req));
      if (input.url !== book.url) return res.writeHead(400).end();
      return json({ details: { publisher: '演示书坊', description: '一本两章的本地样书。', private: 'private' } });
    }
    if (req.url === '/api/state') return json({ settings: { site }, queue, private: 'private' });
    if (req.url === '/api/queue/add') {
      sent.push(JSON.parse(await buffer(req)));
      queue.jobs.push(job);
      return json({ added: 1, skipped: 0 });
    }
    if (req.url === '/api/files/' + job.id) return res.writeHead(200, { 'Content-Length': bytes.length }).end(bytes);
    return res.writeHead(404).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const bridge = createBridge({
    locate: async () => ({ port: server.address().port, pid: process.pid, profile: 'test' }),
    act: async () => 'logged-in',
    search: async () => ({ source: 'website', page: 1, books: [book] }),
  });
  return { job, queue, sent, bytes, bridge, close: () => server.close() };
}
