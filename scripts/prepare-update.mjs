import { parseArgs } from 'node:util';
import { execFileSync } from 'node:child_process';
import { readFileSync, existsSync, statSync, createReadStream, writeFileSync, renameSync } from 'node:fs';
import path from 'node:path';
import { createHash, sign } from 'node:crypto';
import { readFeed, compareVersions, repository, updateFile } from '../src/update-feed.js';

const { values } = parseArgs({ options: Object.fromEntries(
  ['tag','directory','desktop','android','version','code','mirror'].map(k => [k, { type: 'string' }])) });
const { tag, directory, desktop, android, mirror } = values;
if (!/^v\d+\.\d+\.\d+$/.test(tag) || !(desktop || android)) throw Error('Specify a release and platform notes');
const remote = JSON.parse(execFileSync('gh', ['release','view',tag,'--repo',repository,
  '--json','tagName,isDraft,publishedAt,assets'], { encoding: 'utf8' }));
if (remote.isDraft || !remote.publishedAt || remote.tagName !== tag) throw Error('Publish and verify the release first');
const file = 'updates.json';
const previous = existsSync(file) ? readFeed(readFileSync(file,'utf8')) : { sequence: 0, targets: {} };
const targets = { ...previous.targets };
for (const platform of ['win32-x64','darwin-arm64','android']) {
  const mobile = platform === 'android';
  const notes = mobile ? android : desktop;
  if (!notes) continue;
  const version = mobile ? values.version : tag.slice(1);
  const code = mobile ? Number(values.code) : undefined;
  const name = updateFile(platform, version);
  const input = path.join(directory, name);
  const size = statSync(input).size;
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(input)) hash.update(chunk);
  const sha256 = hash.digest('hex');
  if (!remote.assets.some(a => a.name === name && a.size === size && a.digest === 'sha256:' + sha256))
    throw Error('GitHub asset missing or digest differs: ' + name);
  const old = targets[platform];
  if (old && (compareVersions(version, old.version) < 0 ||
      (version === old.version ? sha256 !== old.sha256 || code !== old.code : mobile && code <= old.code)))
    throw Error('Version rollback or replacement of a published binary: ' + name);
  targets[platform] = { tag, version, code, date: remote.publishedAt.slice(0, 10), notes, size, sha256, mirror };
}
const payload = JSON.stringify({ format: 1, sequence: previous.sequence + 1, targets });
const key = Buffer.from(readFileSync(0, 'utf8').trim(), 'base64');
const signature = sign(null, Buffer.from(payload), { key, type: 'pkcs8', format: 'der' }).toString('base64');
const result = JSON.stringify({ payload, signature }, null, 2) + '\n';
readFeed(result);
writeFileSync(file + '.tmp', result, { flag: 'wx' });
renameSync(file + '.tmp', file);
console.log('Verified and signed ' + file + ' locally. Review before publishing.');
