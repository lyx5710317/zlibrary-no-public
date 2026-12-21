import { verify } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { atomicJson, siteUrl } from './utils.js';

export const defaultSite = 'https://zh.z-library.sk';
const bundled = new URL('./site-registry.json', import.meta.url);
export const registryVerificationKey = `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAFlLtXqUM9t+zpi3YKcQ8wsk2WAgOot/Fh7UUpfrtjLo=
-----END PUBLIC KEY-----`;
const updateUrl = 'https://raw.githubusercontent.com/lyx5710317/zlibrary-no-public/main/src/site-registry.json';
const maximumBytes = 64 * 1024;
const refreshTimeout = 6000;
const date = /^\d{4}-\d{2}-\d{2}$/;

function normalizeOrigin(value) {
  if (typeof value !== 'string' || !/^https:\/\/[^\s\\/?#]+\/?$/i.test(value.trim())) throw new Error('请输入完整的 HTTPS 网站根地址');
  const origin = siteUrl(value.trim());
  if (/[\x00-\x1f%＠@]/.test(value.trim()) || new URL(origin).hostname.split('.').some(label =>
    !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) throw new Error('请输入完整的 HTTPS 网站根地址');
  return origin;
}

export function signedRegistry(text, publicKey) {
  if (Buffer.byteLength(text) > maximumBytes) throw new Error('站点名单过大');
  const { manifest, signature } = JSON.parse(text);
  if (!manifest || typeof signature !== 'string' || !/^[A-Za-z0-9+/]{86}==$/.test(signature)
      || !verify(null, Buffer.from(JSON.stringify(manifest)), publicKey, Buffer.from(signature, 'base64'))) throw new Error('站点名单签名无效');
  const { version, expiresAt, sites } = manifest;
  if (!Number.isSafeInteger(version) || version < 1 || typeof expiresAt !== 'string' || !date.test(expiresAt)
      || !Number.isFinite(Date.parse(expiresAt)) || !Array.isArray(sites) || sites.length > 256) throw new Error('站点名单格式无效');
  const entries = new Map();
  for (const site of sites) {
    if (!site || normalizeOrigin(site.origin) !== site.origin || entries.has(site.origin)
        || !['verified', 'revoked'].includes(site.status) || !date.test(site.reviewedAt)
        || !Number.isFinite(Date.parse(site.reviewedAt)) || site.reviewedAt >= expiresAt) throw new Error('站点名单包含无效记录');
    const source = new URL(site.source);
    if (source.protocol !== 'https:' || source.username || source.password) throw new Error('无效的站点核验来源');
    entries.set(site.origin, site);
  }
  return { version, expiresAt, entries, envelope: { manifest, signature } };
}

async function readUpdate(response) {
  if (!response.ok || !response.body) throw new Error('暂时无法获取站点名单');
  let size = 0;
  const chunks = [];
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > maximumBytes) throw new Error('站点名单过大');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export async function createSiteTrust({ dataDir, demo = false, fetchRegistry = fetch, now = Date.now,
  publicKey = registryVerificationKey, bootstrap, fetchSite = fetch,
} = {}) {
  const file = path.join(dataDir, 'site-registry.json');
  let registry = signedRegistry(bootstrap ?? await readFile(bundled, 'utf8'), publicKey);
  if (!demo) {
    try {
      const cached = signedRegistry(await readFile(file, 'utf8'), publicKey);
      if (cached.version > registry.version) registry = cached;
    } catch { /* Keep the bundled signature-checked registry if the cache cannot be read. */ }
  }

  function classify(value) {
    let origin;
    try { origin = normalizeOrigin(value); }
    catch { return { status: 'invalid', message: '请输入完整的 HTTPS 网站根地址。' }; }
    const entry = registry.entries.get(origin);
    const details = entry ? { reviewedAt: entry.reviewedAt, source: entry.source } : {};
    if (entry?.status === 'revoked') return { origin, ...details, status: 'revoked', message: '此站点已从可信名单撤销。' };
    if (demo) return { origin, status: 'demo', message: '演示模式使用本地数据。' };
    if (now() >= Date.parse(registry.expiresAt)) return { origin, status: 'expired', message: '站点名单已过期，请更新名单。' };
    if (entry) return { origin, ...details, status: 'verified', message: '已核验 · ZlibraryNo 可信名单' };
    if (new URL(origin).hostname.split('.').some(label => label.startsWith('xn--'))) {
      return { origin, status: 'suspicious', message: '域名包含国际化字符，可能与常用地址相似。此地址尚未核验。' };
    }
    const host = new URL(origin).hostname;
    if ([...registry.entries.keys()].some(key => host.includes(new URL(key).hostname + '.'))) {
      return { origin, status: 'suspicious', message: '高风险 · 可信域名后还有其他域名，已阻止使用。' };
    }
    return { origin, status: 'unknown', message: '待核验 · 名单未收录，暂不可用。请更新名单或选择下方地址。' };
  }

  function inspect(value) {
    const valid = !demo && now() < Date.parse(registry.expiresAt);
    return { ...classify(value), version: registry.version, expiresAt: registry.expiresAt,
      alternatives: valid ? [...registry.entries.values()].filter(s => s.status === 'verified').map(s => s.origin) : [] };
  }

  async function probe(value) {
    const origin = requireVerified(value);
    if (demo) return inspect(value);
    let network;
    try {
      const response = await fetchSite(origin, { method: 'HEAD', redirect: 'manual', credentials: 'omit',
        signal: AbortSignal.timeout(5000) });
      const code = response.status;
      if (code >= 300 && code < 400) {
        let same = false;
        try {
          const location = response.headers.get('location');
          const target = location && new URL(location, origin);
          same = target && target.origin === origin && !target.username && !target.password;
        } catch { /* Do not follow malformed destinations. */ }
        network = same ? 'HTTPS 正常 · 站内跳转' : '异常跳转 · 目标不明或跨站，已停止检测。';
      } else network = response.ok ? 'HTTPS 连接正常' : 'HTTPS 已连接，站点返回 HTTP ' + code;
    } catch (error) {
      network = /CERT|TLS|SSL|SELF_SIGNED/.test(error.cause?.code || error.code || '')
        ? '证书或安全连接校验失败，请勿登录。' : '连接失败，请检查网络或稍后重试。';
    }
    const result = inspect(value);
    return result.status === 'verified' ? { ...result, network } : result;
  }

  function requireVerified(value) {
    const result = classify(value);
    if (!['verified', 'demo'].includes(result.status)) {
      throw Object.assign(new Error(result.message + ' 请在「账号」检查地址。'), { code: 'SITE_NOT_VERIFIED' });
    }
    return result.origin;
  }

  let updating;
  function refresh() {
    if (demo) return Promise.resolve();
    updating ??= (async () => {
      const response = await fetchRegistry(updateUrl, { redirect: 'error', signal: AbortSignal.timeout(refreshTimeout) });
      const next = signedRegistry(await readUpdate(response), publicKey);
      if (next.version < registry.version) throw new Error('站点名单版本已回退');
      if (now() >= Date.parse(next.expiresAt)) throw new Error('站点名单已过期');
      if (next.version === registry.version) {
        if (next.envelope.signature !== registry.envelope.signature) throw new Error('同版本站点名单内容不同');
        return;
      }
      await atomicJson(file, next.envelope);
      registry = next;
    })().finally(() => { updating = undefined; });
    return updating;
  }
  return { inspect, requireVerified, refresh, probe };
}
