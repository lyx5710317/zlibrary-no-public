// Nothing from an Issue is accepted as a trust decision or fetched as a web address.
import { sign } from 'node:crypto';
import { siteKinds, sitePriorities, validSiteMetadata, validRegistryDate, registryDate, signedRegistry, registryVerificationKey } from '../../src/site-trust.js';
import { siteUrl } from '../../src/utils.js';

export const repo = 'lyx5710317/zlibraryno-sites';
export const day = () => new Date().toISOString().slice(0, 10);

// Existing desktop and Android releases require an HTTPS source for every row.
export const manualSource = 'https://github.com/'+repo+'/blob/main/README.md#manual-review';

export function renderList(readme, manifest) {
  const start = '<!-- verified-sites:start -->', end = '<!-- verified-sites:end -->';
  const [before, rest, duplicate] = readme.split(start);
  const parts = rest?.split(end);
  if (duplicate !== undefined || parts?.length !== 2 || before.includes(end)) throw Error('README 名单区域标记异常，未发布');
  const sites = manifest.sites.filter(row => row.status === 'verified');
  const lines = [start, '', '## 已核验站点', '',
    '更新日期 **'+registryDate(manifest)+'** · 已核验 **'+sites.length+'** 个地址 · 有效期至 **'+manifest.expiresAt+' 00:00 UTC**', ''];
  if (sites.length) {
    lines.push('| 推荐顺序 | 站点首页 | 类型 | 最近复核日期 |','| --- | --- | --- | --- |');
    sites.forEach(({origin,reviewedAt,kind,priority})=>{
      if (candidate(origin)!==origin || !validRegistryDate(reviewedAt)) throw Error('地址或复核日期异常');
      lines.push('| '+sitePriorities[priority ?? 'normal']+' | ['+origin+']('+origin+') | '+siteKinds[kind ?? 'unknown']+' | '+reviewedAt+' |');
    });
  } else lines.push('暂无已核验且启用的站点。');
  return before+lines.join('\n')+'\n\n'+end+parts[1];
}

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
  if (draft?.version !== current.version || !Array.isArray(draft.sites)) throw Error('版本已变更，请重新加载');
  const expiresAt = draft.expiresAt;
  if (!draft.sites.length || draft.sites.length > 256) throw Error('名单须包含 1 至 256 条记录');
  if (!validRegistryDate(expiresAt) || expiresAt <= today) throw Error('请选择未来的有效期');
  const seen = new Set();
  const sites = draft.sites.map(row => {
    if (!row || (row.source != null && typeof row.source !== 'string')) throw Error('地址记录格式有误');
    const origin = candidate(row.origin);
    const status = row.status;
    if (!origin || seen.has(origin) || !['verified','paused','revoked'].includes(status)) throw Error('地址格式、状态或重复记录有误');
    seen.add(origin);
    const previous = current.entries.get(origin);
    const entered = row.source?.trim() || '';
    const source = entered || manualSource;
    if (source !== manualSource) {
      if (source.length > 1024 || !source.startsWith('https://') || /[?#\\\s]/.test(source))
        throw Error('请填写公开 HTTPS 公告，或留空使用人工核验');
      const link = new URL(source);
      if (!candidate(link.origin) || link.username || link.password || source.split('/')[2].includes('@'))
        throw Error('请提供不含账号、参数和片段的公开 HTTPS 来源');
    }
    if (!validSiteMetadata(row)) throw Error('站点类型或推荐顺序无效');
    const kind = row.kind ?? 'unknown', priority = row.priority ?? 'normal';
    const changed = !previous || previous.status !== status || previous.source !== source ||
      (previous.kind ?? 'unknown') !== kind || (previous.priority ?? 'normal') !== priority;
    if (changed && row.reviewed !== true) throw Error('变更必须逐条人工复核');
    return {origin, status, kind, priority, source, ...(source === manualSource ? {reviewMethod:'manual'} : {}), reviewedAt: changed || row.reviewed ? today : previous.reviewedAt};
  });
  if ([...current.entries.keys()].some(k => !seen.has(k))) throw Error('必须保留历史地址，请改为暂停或撤销');
  // Compare against the complete draft, including rows added later and reactivated sites.
  const hosts = [...seen].map(url => url.slice(8) + '.');
  for (const { origin, status } of sites) {
    if (status === 'verified' && hosts.some(host => origin.includes(host))) throw Error('疑似仿冒地址，禁止加入');
  }
  return {version:current.version + 1, updatedAt:today, expiresAt, sites};
}

export function publication(head,manifest,text,readme) {
  return {
    query: 'mutation Publish($input: CreateCommitOnBranchInput!) { createCommitOnBranch(input:$input) { commit { oid } } }',
    variables: {input:{
      branch:{repositoryNameWithOwner:repo,branchName:'main'}, expectedHeadOid:head,
      message:{headline:'发布经人工审核的站点名单 · '+registryDate(manifest)},
      fileChanges:{additions:[['sites.json',text],['README.md',renderList(readme,manifest)]]
        .map(([path,body])=>({path,contents:Buffer.from(body).toString('base64')}))}
    }}
  };
}

export function seal(manifest, key, publicKey = registryVerificationKey) {
  const signature = sign(null, Buffer.from(JSON.stringify(manifest)), key).toString('base64');
  const text = JSON.stringify({manifest,signature},null,2) + '\n';
  signedRegistry(text,publicKey);
  return text;
}
