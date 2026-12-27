// Nothing from an Issue is accepted as a trust decision or fetched as a web address.
import { sign } from 'node:crypto';
import { signedRegistry, registryVerificationKey } from '../../src/site-trust.js';
import { siteUrl } from '../../src/utils.js';

export const repo = 'lyx5710317/zlibraryno-sites';
export const day = () => new Date().toISOString().slice(0, 10);
export function candidate(raw) {
  if (typeof raw !== 'string' || raw.length > 265 || !/^https:\/\/[a-z0-9.-]+\/?$/i.test(raw.trim())) return null;
  try {
    const url = siteUrl(raw.trim());
    if (url !== raw.trim().toLowerCase().replace(/\/$/, '') || url.length > 261 ||
        url.slice(8).split('.').some(label => label.startsWith('xn--') || !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) return null;
    return url;
  } catch { return null; }
}

export function requests(issues) {
  return issues.filter(it => !it.pull_request && Number.isSafeInteger(it.number) && it.number > 0 &&
    it.title.startsWith('申请核验站点')).map(it => ({
    number: it.number, origin: candidate(it.title.slice('申请核验站点'.length).trim())
  }));
}

export function prepare(current, draft, today = day()) {
  if (draft.version !== current.version || !Array.isArray(draft.sites)) throw Error('版本已变更，请重新加载');
  const expiresAt = draft.expiresAt;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(expiresAt) || expiresAt <= today ||
      new Date(expiresAt).toISOString().slice(0, 10) !== expiresAt) throw Error('请选择未来的有效期');
  const seen = new Set();
  const sites = draft.sites.map(row => {
    const origin = candidate(row.origin);
    const status = row.status;
    if (!origin || seen.has(origin) || !['verified','paused','revoked'].includes(status)) throw Error('地址格式、状态或重复记录有误');
    seen.add(origin);
    const previous = current.entries.get(origin);
    const source = row.source?.trim();
    if (!source || source.length > 1024) throw Error('需要可公开查证的 HTTPS 公告链接');
    const link = new URL(source);
    if (!candidate(link.origin) || link.username || link.password || link.search || link.hash ||
        !source.startsWith('https://') || source.includes('\\')) throw Error('请提供不含账号、参数和片段的公开 HTTPS 来源');
    const changed = !previous || previous.status !== status || previous.source !== source;
    if (changed && row.reviewed !== true) throw Error('变更必须逐条人工复核');
    if (!previous && status === 'verified' && [...current.entries.keys(), ...seen].some(s => origin.includes(s.slice(8) + '.')))
      throw Error('疑似仿冒地址，禁止加入');
    return {origin, status, source, reviewedAt: changed || row.reviewed ? today : previous.reviewedAt};
  });
  if ([...current.entries.keys()].some(k => !seen.has(k))) throw Error('必须保留历史地址，请改为暂停或撤销');
  if (!sites.length || sites.length > 256) throw Error('名单须包含 1 至 256 条记录');
  return {version:current.version + 1, expiresAt, sites};
}

export function seal(manifest, key, publicKey = registryVerificationKey) {
  const signature = sign(null, Buffer.from(JSON.stringify(manifest)), key).toString('base64');
  const text = JSON.stringify({manifest,signature},null,2) + '\n';
  signedRegistry(text,publicKey);
  return text;
}
