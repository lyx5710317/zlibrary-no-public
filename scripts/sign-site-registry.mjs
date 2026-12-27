import { sign } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { registryVerificationKey, signedRegistry } from '../src/site-trust.js';
import { atomicJson } from '../src/utils.js';

const [draft, key] = process.argv.slice(2);
if (!draft || !key) throw new Error('用法：node scripts/sign-site-registry.mjs <名单草稿.json> <私钥.pem>');
const registryFile = fileURLToPath(new URL('../src/sites.json', import.meta.url));
const [current, candidate, privateKey] = await Promise.all([
  readFile(registryFile, 'utf8'), readFile(draft, 'utf8'), readFile(key),
]);
const { manifest } = JSON.parse(candidate);
manifest.updatedAt = new Date().toISOString().slice(0, 10);
const signature = sign(null, Buffer.from(JSON.stringify(manifest)), privateKey).toString('base64');
const next = signedRegistry(JSON.stringify({ manifest, signature }), registryVerificationKey);
if (next.version <= signedRegistry(current, registryVerificationKey).version) throw new Error('名单版本必须递增');
if (Date.now() >= Date.parse(next.expiresAt)) throw new Error('名单到期日必须晚于当前时间');
await atomicJson(registryFile, next.envelope);
console.log(`站点名单 ${manifest.updatedAt} 签名通过，有效期至 ${next.expiresAt}（UTC）。`);
