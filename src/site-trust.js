import { verify } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { atomicJson, siteUrl } from './utils.js';

export const defaultSite = 'https://zh.z-library.sk';
export const siteKinds = {primary:'主站',mirror:'镜像站',redirect:'跳转入口',unknown:'待分类'};
export const sitePriorities = {preferred:'推荐',normal:'普通',backup:'备用'};
export function validSiteMetadata(row) {
  return (row.kind === undefined || typeof row.kind === 'string' && Object.hasOwn(siteKinds,row.kind)) &&
    (row.priority === undefined || typeof row.priority === 'string' && Object.hasOwn(sitePriorities,row.priority));
}
const bundled = new URL('./sites.json', import.meta.url);
export const registryVerificationKey = `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAKOr9cIQoTlUtndthcHrRGRckcIUHWh5SYqGdnyl4ecI=
-----END PUBLIC KEY-----`;
const updateUrl = 'https://raw.githubusercontent.com/lyx5710317/zlibraryno-sites/main/sites.json';
const maximumBytes = 64 * 1024;
const refreshTimeout = 6000;
const date = /^\d{4}-\d{2}-\d{2}$/;

export function validRegistryDate(value) {
  return typeof value === 'string' && date.test(value) && Number.isFinite(Date.parse(value))
    && new Date(value).toISOString().slice(0, 10) === value;
}

function normalizeOrigin(value) {
  if (typeof value !== 'string' || !/^https:\/\/[^\s\\/?#]+\/?$/i.test(value.trim())) throw new Error('请输入完整的 HTTPS 网站根地址');
  const origin = siteUrl(value.trim());
  if (/[\x00-\x1f%＠@]/.test(value.trim()) || new URL(origin).hostname.split('.').some(label =>
    !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) throw new Error('请输入完整的 HTTPS 网站根地址');
  return origin;
}

// Only retain an origin. Never expose a path, query, userinfo or fragment from a blocked request.
export function redirectOrigin(source, location) {
  if (!location || /[\\\u0000-\u001f\u007f]/.test(location)) return;
  try {
    const raw = location.trim();
    if (!raw || /^(?:https?:)?\/\/[^/?#]*[@%]/i.test(raw) || /^\/{3}/.test(raw)) return;
    if (/^[a-z][\w+.-]*:/i.test(raw) && !/^https:\/\/[^/]/i.test(raw)) return;
    const url = new URL(raw, source);
    if (url.protocol !== 'https:' || url.username || url.password || url.port) return;
    return normalizeOrigin(url.origin);
  } catch { return; }
}

// Lists 74b746c and 43c6876 both predate the signed updatedAt field.
export function registryDate(manifest) {
  return manifest.updatedAt ?? ([2, 3].includes(manifest.version) ? '2026-12-27' : '日期未知');
}

export function signedRegistry(text, publicKey) {
  if (Buffer.byteLength(text) > maximumBytes) throw new Error('站点名单过大');
  const { manifest, signature } = JSON.parse(text);
  if (!manifest || typeof signature !== 'string' || !/^[A-Za-z0-9+/]{86}==$/.test(signature)
      || !verify(null, Buffer.from(JSON.stringify(manifest)), publicKey, Buffer.from(signature, 'base64'))) throw new Error('站点名单签名无效');
  const { version, expiresAt, sites, updatedAt } = manifest;
  if (updatedAt !== undefined && !validRegistryDate(updatedAt))
    throw new Error('名单更新日期无效');
  if (!Number.isSafeInteger(version) || version < 1 || !validRegistryDate(expiresAt) || !Array.isArray(sites) || !sites.length || sites.length > 256) throw new Error('站点名单格式无效');
  const entries = new Map();
  for (const site of sites) {
    if (!site || !validSiteMetadata(site) || normalizeOrigin(site.origin) !== site.origin || entries.has(site.origin)
        || !['verified', 'revoked', 'paused'].includes(site.status) || !validRegistryDate(site.reviewedAt) || site.reviewedAt >= expiresAt) throw new Error('站点名单包含无效记录');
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
    const details = entry ? { reviewedAt: entry.reviewedAt } : {};
    if (entry?.status === 'paused') return { origin, status: 'paused', message: '此站点已暂停使用，请选择其他地址。' };
    if (entry?.status === 'revoked') return { origin, ...details, status: 'revoked', message: '此站点已从可信名单撤销。' };
    if (demo) return { origin, status: 'demo', message: '演示模式使用本地数据。' };
    if (now() >= Date.parse(registry.expiresAt)) return { origin, status: 'expired', message: '站点名单已过期，请更新名单。' };
    if (entry) return { origin, ...details, status: 'verified', message: '地址已核验' };
    if (new URL(origin).hostname.split('.').some(label => label.startsWith('xn--'))) {
      return { origin, status: 'suspicious', message: '域名包含国际化字符，可能与常用地址相似。此地址尚未核验。' };
    }
    const host = new URL(origin).hostname;
    if ([...registry.entries.keys()].some(key => host.includes(new URL(key).hostname + '.'))) {
      return { origin, status: 'suspicious', message: '高风险 · 可信域名后还有其他域名，已阻止使用。' };
    }
    return { origin, status: 'unknown', message: '地址尚未收录，请选择已核验地址或申请核验。' };
  }

  function inspect(value) {
    const valid = !demo && now() < Date.parse(registry.expiresAt);
    const enabled = valid ? [...registry.entries.values()].filter(s => s.status === 'verified') : [];
    const rank = s => ({preferred:0,normal:1,backup:2})[s.priority ?? 'normal'];
    enabled.sort((a,b)=>rank(a)-rank(b));
    return { ...classify(value), version: registry.version, updatedAt: registryDate(registry.envelope.manifest), expiresAt: registry.expiresAt, checkedAt,
      alternatives: enabled.map(s => s.origin),
      directory: Object.fromEntries(enabled.map(s=>[s.origin,{kind:s.kind ?? 'unknown',priority:s.priority ?? 'normal'}])) };
  }

  function mirror(from, target, version = registry.version) {
    if (registry.version !== version || from === target) return;
    const source = classify(from), destination = classify(target);
    if (source.status !== 'verified' || source.origin !== from ||
        destination.status !== 'verified' || destination.origin !== target) return;
    return { from, target, version };
  }

  async function head(origin, signal) {
    let network, networkOk = false;
    try {
      const response = await fetchSite(origin, { method: 'HEAD', redirect: 'manual', credentials: 'omit', signal });
      const code = response.status;
      if (code >= 300 && code < 400) {
        const target = [301, 302, 303, 307, 308].includes(code)
          ? redirectOrigin(origin, response.headers.get('location')) : undefined;
        if (target && target !== origin) return { target, networkOk: false };
        if (target !== origin) return { network: '异常跳转 · 目标不明或跨站，已停止检测。', networkOk: false, failed: true };
        networkOk = true;
        network = 'HTTPS 正常 · 站内跳转';
      } else {
        networkOk = response.ok;
        network = response.ok ? 'HTTPS 连接正常' : ({
          401: '登录已过期或需要登录', 403: '访问受限，请在登录页检查网页验证', 517: '请完成网页验证',
          429: '请求过于频繁，请稍后重试', 503: '连接检测返回 503，网页仍可能打开，请在登录页确认'
        })[code] || 'HTTPS 已连接，站点返回 HTTP ' + code;
      }
    } catch (error) {
      const code = error.cause?.code || error.code || '';
      if (/CERT|TLS|SSL|SELF_SIGNED|UNABLE_TO_VERIFY/.test(code)) network = '证书或安全连接校验失败，请勿登录。';
      else if (/ENOTFOUND|EAI_AGAIN/.test(code)) network = '无法解析站点地址，请检查 DNS';
      else if (error.name === 'TimeoutError' || /TIMEDOUT|TIMEOUT/.test(code)) network = '站点连接超时，请稍后重试';
      else if (/ENETUNREACH|ENETDOWN/.test(code)) network = '网络不可达，请检查设备连接';
      else network = '连接失败，请检查网络或稍后重试。';
      return { network, networkOk, failed: true };
    }
    return { network, networkOk };
  }

  async function probe(value) {
    const origin = requireVerified(value);
    if (demo) return inspect(value);
    const version = registry.version;
    const signal = AbortSignal.timeout(5000);
    const first = await head(origin, signal);
    const { target } = first;
    // At most one extra unauthenticated HEAD to the signed root, never to Location itself.
    const next = target && mirror(origin, target, version) ? await head(target, signal) : null;
    const result = inspect(origin);
    if (result.status !== 'verified' || version !== registry.version) return result;
    if (!target) return { ...result, ...first };
    const offer = mirror(origin, target, version);
    if (!offer || next?.target) return { ...result, networkOk: false, redirectOrigin: target,
      network: offer ? '目标再次跳转，已停止检测' : '异常跳转 · 目标未通过核验，已阻止' };
    return { ...result, networkOk: false, redirectOrigin: target, mirror: next.failed ? undefined : offer,
      network: next.network, targetOk: next.networkOk };
  }

  function requireVerified(value) {
    const result = classify(value);
    if (!['verified', 'demo'].includes(result.status)) {
      throw Object.assign(new Error(result.message + ' 请在「账号」检查地址。'), { code: 'SITE_NOT_VERIFIED' });
    }
    return result.origin;
  }

  const stamp = path.join(dataDir, 'sites-last-check.json');
  let checkedAt = null;
  if (!demo) {
    try {
      const record = JSON.parse(await readFile(stamp, 'utf8'));
      if (record.signature === registry.envelope.signature && Number.isSafeInteger(record.time) && record.time > 0 && record.time <= now()) checkedAt = record.time;
    } catch { /* No successful check for this version yet. */ }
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
      } else {
        await atomicJson(file, next.envelope);
        registry = next;
      }
      checkedAt = now();
      await atomicJson(stamp, { signature: next.envelope.signature, time: checkedAt }).catch(() => {});
    })().finally(() => { updating = undefined; });
    return updating;
  }
  return { inspect, requireVerified, refresh, probe, mirror };
}
