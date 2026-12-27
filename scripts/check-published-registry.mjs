// Read-only release check. Do not write remote data to the app's registry cache.
import { readFile } from 'node:fs/promises';
import { registryDate, registryVerificationKey, signedRegistry } from '../src/site-trust.js';

const filename = 'sites.json';
const repo = 'lyx5710317/zlibraryno-sites';
const local = signedRegistry(await readFile(new URL('../src/' + filename, import.meta.url), 'utf8'), registryVerificationKey);
if (Date.now() >= Date.parse(local.expiresAt)) throw new Error('本机签名名单已过期');
const sources = [
  ['GitHub Raw', `https://raw.githubusercontent.com/${repo}/main/${filename}`, {}],
  ['GitHub Contents', `https://api.github.com/repos/${repo}/contents/${filename}?ref=main`, { Accept: 'application/vnd.github.raw+json' }],
];

for (const [name, url, headers] of sources) {
  try {
    const response = await fetch(url, { headers: { ...headers, 'Cache-Control': 'no-cache' },
      signal: AbortSignal.timeout(15000), redirect: 'error' });
    if (response.status !== 200 || !response.body) {
      await response.body?.cancel();
      throw new Error(`HTTP ${response.status}`);
    }
    const data = [];
    let size = 0;
    for await (const block of response.body) {
      size += block.length;
      if (size > 65536) throw new Error('名单超过 64 KB');
      data.push(block);
    }
    const remote = signedRegistry(Buffer.concat(data).toString('utf8'), registryVerificationKey);
    if (remote.envelope.signature !== local.envelope.signature) throw new Error('远端与本机签名不一致');
    console.log(`${name} · HTTP 200 · ${registryDate(remote.envelope.manifest)} · ${remote.expiresAt} UTC · 签名一致`);
  } catch (error) {
    console.error(`${name} · ${error.message}`);
    process.exitCode = 1;
  }
}
