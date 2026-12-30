import { mkdir, writeFile, readFile } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { buffer } from 'node:stream/consumers';
import yazl from 'yazl';
import { PNG } from 'pngjs';
import { shrink } from './export-app-icons.mjs';
import { createSiteTrust, defaultSite } from '../src/site-trust.js';
import { buildSearchUrl } from '../src/utils.js';
import { extractBooksDom } from '../src/book-extract.js';
import { sameSearchPath } from '../src/search-page.js';
import { downloadCandidates } from '../src/download-link.js';
import { accessScreen } from '../src/site-access.js';
import { downloadLimitFromText, downloadLimitError } from '../src/download-limit.js';
import { startPanel } from '../pwa/iphone/panel.js';
import { makeCatalog } from '../pwa/iphone/catalog.js';
import { sampleBook } from './pwa-sample.mjs';
import { locateDesktop } from './pwa-bridge.mjs';

function sampleRequest(base64) {
  return async address => {
    const url = new URL(address);
    if (url.origin !== 'https://sample.invalid') throw new Error('演示版不联网。');
    const html = body => new Response(body, { headers: { 'Content-Type': 'text/html' } });
    if (url.pathname.startsWith('/s/')) {
      const query = decodeURIComponent(url.pathname.slice(3));
      const ext = url.searchParams.get('extensions[]');
      const lang = url.searchParams.get('languages[]');
      const found = '岛上的两盏灯 ZlibraryNo'.includes(query) && (!ext || ext === 'epub') && (!lang || lang === 'chinese');
      return html('<div id="searchResultBox">' + (found ?
        '<z-bookcard href="/book/1/light" title="岛上的两盏灯" author="ZlibraryNo" extension="epub" language="中文" year="2026"></z-bookcard>'
        : '<span class="no-results">没有结果</span>') + '</div>');
    }
    if (url.pathname === '/book/1/light') return html('<a href="/dl/1/sample">下载 EPUB</a>');
    if (url.pathname !== '/dl/1/sample') throw new Error('样书地址无效。');
    return new Response(Uint8Array.from(atob(base64), c => c.charCodeAt(0)), { headers: { 'Content-Type': 'application/epub+zip' } });
  };
}

export async function buildIphone() {
  const desktop = await locateDesktop();
  const trust = await createSiteTrust({ dataDir: desktop?.dir || fileURLToPath(new URL('../.data/live', import.meta.url)) });
  const { status, expiresAt } = trust.inspect(defaultSite);
  if (status !== 'verified') throw new Error('站点名单已过期或站点已撤销，无法导出。');
  const asset = path => readFile(new URL('../pwa/' + path, import.meta.url), 'utf8');
  const icon = PNG.sync.read(await readFile(new URL('../desktop/app-icon.png', import.meta.url)));
  const dataUri = 'data:image/png;base64,' + PNG.sync.write(shrink(icon, 102)).toString('base64');
  const markup = (await asset('iphone/panel.html')).replace('{{appIcon}}', dataUri);
  const css = (await asset('send.css')) + '\n' + (await asset('iphone/panel.css'));
  const delivery = (await asset('delivery.js')).replace(/^export /gm, '');
  const shared = [buildSearchUrl, extractBooksDom, sameSearchPath, downloadCandidates, accessScreen,
    downloadLimitError, downloadLimitFromText, makeCatalog, startPanel].join('\n\n');
  const sample = (await sampleBook()).file.toString('base64');
  const bundle = options => [
    '(() => {', "'use strict';", delivery, shared,
    'const sample = ' + JSON.stringify(sample) + ';',
    'startPanel({ ...' + JSON.stringify({ markup, css }) + ', sample, ' + options + ' });', '})();',
  ].join('\n');
  const live = [
    '// ==UserScript==',
    '// @name         ZlibraryNo 下载与传书',
    '// @namespace    ZlibraryNo',
    '// @version      0.2.0',
    '// @description  在当前站点内搜书、下载并打开 iPhone 系统分享。',
    '// @match        ' + defaultSite + '/*',
    '// @run-at       document-end',
    '// @inject-into  content',
    '// @noframes',
    '// @grant        none',
    '// ==/UserScript==',
    bundle('site: ' + JSON.stringify(defaultSite) + ', expiresAt: ' + JSON.stringify(expiresAt)),
  ].join('\n');
  const demo = bundle('demo: true, site: "https://sample.invalid", expiresAt: "2099-01-01", request: (' +
    sampleRequest + ')(sample)');
  const preview = '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">' +
    '<title>ZlibraryNo · 本地样书演示</title></head><body><script>' +
    demo.replace(/<\/script/gi, '<\\/script') + '</script></body></html>';
  return { live, preview, expiresAt };
}

// Only package these three generated files. Never serve arbitrary files from out/.
export async function iphonePackage() {
  const { live, preview, expiresAt } = await buildIphone();
  const guide = await readFile(new URL('../docs/IPHONE_SAFARI.md', import.meta.url), 'utf8');
  const zip = new yazl.ZipFile();
  const files = [['ZlibraryNo.user.js', live], ['preview.html', preview],
    ['README.txt', guide + '\n本包站点名单到期日为 ' + expiresAt + '。\n']];
  for (const [name, body] of files) zip.addBuffer(Buffer.from(body), name, { mtime: new Date('2026-12-27T00:00:00Z') });
  const contents = buffer(zip.outputStream);
  zip.end();
  return { files, expiresAt, archive: await contents };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const destination = new URL('../out/iphone/', import.meta.url);
  const { files, expiresAt, archive } = await iphonePackage();
  await mkdir(destination, { recursive: true });
  for (const [name, body] of files) await writeFile(new URL(name, destination), body);
  await writeFile(new URL('../ZlibraryNo-iPhone.zip', destination), archive);
  console.log('iPhone Safari 版已生成', fileURLToPath(destination), '站点名单有效期至', expiresAt);
}
