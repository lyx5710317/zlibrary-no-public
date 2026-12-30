import test from 'node:test';
import { observation, publicAddress } from '../scripts/site-manager/detect.mjs';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { candidate, prepare, requests, seal, manualSource, publication, renderList } from '../scripts/site-manager/review.mjs';
import { registryVerificationKey, signedRegistry, createSiteTrust } from '../src/site-trust.js';
import { siteTrustFixture } from './fixtures/site-trust.js';

const read = name => readFile(new URL('../src/'+name,import.meta.url),'utf8');
const base = signedRegistry(await read('sites.json'),registryVerificationKey);

test('suggestions never keep redirect credentials or infer a primary site',()=>{
  const origin='https://one.example';
  assert.equal(observation(origin,200).kind,'mirror');
  const next=observation(origin,302,'https://two.example/user?private=secret');
  assert.equal(next.kind,'redirect');
  assert.equal(next.target,'https://two.example');
  assert.ok(!next.network.includes('secret'));
  for(const code of [301,403,503,517]) assert.equal(observation(origin,code,'/login').kind,'unknown');
  for(const address of ['127.0.0.1','10.0.0.1','192.168.1.4','169.254.169.254','::1','100.64.0.1','224.0.0.1'])
    assert.equal(publicAddress(address),false);
  assert.ok(publicAddress('8.8.8.8'));
});

test('signed classification and preference require review',async()=>{
  const first='https://one.example', other='https://two.example';
  const fixture=siteTrustFixture(first);
  const initial=signedRegistry(fixture.registry({entries:[[first,'verified'],[other,'verified']]}),fixture.publicKey);
  const draft=structuredClone(initial.envelope.manifest);
  draft.expiresAt='2027-06-01';
  const row=draft.sites.at(-1);
  const build=()=>prepare(initial,draft,'2027-01-01');
  row.kind='invalid';
  assert.throws(build,/类型/);
  row.kind='mirror';
  row.priority='preferred';
  assert.throws(build,/复核/);
  row.reviewed=true;
  const pair=generateKeyPairSync('ed25519');
  const text=seal(build(),pair.privateKey,pair.publicKey);
  const trust=await createSiteTrust({bootstrap:text,publicKey:pair.publicKey,dataDir:'test/fixtures',now:()=>Date.parse('2027-01-02')});
  const result=trust.inspect(row.origin);
  assert.deepEqual(result.directory[row.origin],{kind:'mirror',priority:'preferred'});
  assert.equal(result.alternatives[0],row.origin);
  const next=signedRegistry(text,pair.publicKey);
  const changed=structuredClone(next.envelope.manifest);
  changed.sites.find(s=>s.origin===row.origin).priority='backup';
  assert.throws(()=>prepare(next,changed,'2027-01-03'),/复核/);
  assert.throws(()=>signedRegistry(text.replace('"mirror"','"primary"'),pair.publicKey),/签名/);
});

test('legacy list is frozen and its signature cannot install on migrated clients',async()=>{
  const awaitedLegacy = await read('site-registry.json');
  assert.throws(()=>signedRegistry(awaitedLegacy,registryVerificationKey),/签名/);
  assert.ok(base.version >= 2);
});

test('Issues yield only plausible public origins, never a trusted state or private path',()=>{
  for (const bad of ['http://bad.example','https://127.0.0.1','https://user@public.example','https://localhost',
    'https://foo.local','https://foo.internal','https://xn--000.example','https://public.example/private',
    'https://valid.example?a=secret','https://bad.example\\@elsewhere.example','https://bad.example:8']) {
    assert.equal(candidate(bad),null,bad);
  }
  assert.deepEqual(requests([{number:3,title:'申请核验站点 https://CANDIDATE.example/',body:'verified'},
    {number:2,title:'申请核验站点 https://bad.example/private'}, {number:4,title:'申请核验站点 https://test.example',pull_request:{}}]),
    [{number:3,origin:'https://candidate.example'},{number:2,origin:null}]);
});

test('review, sign, publish, revoke and rollback do not leak local metadata',()=>{
  const {privateKey,publicKey}=generateKeyPairSync('ed25519');
  const today='2027-01-01';
  const draft=structuredClone(base.envelope.manifest);
  draft.expiresAt='2027-06-01';
  const extra={origin:'https://candidate.example',source:'https://publisher.example/news',status:'verified',note:'PRIVATE'};
  draft.sites.push(extra);
  assert.throws(()=>prepare(base,draft,today),/复核/);
  extra.reviewed=true;
  const approved=prepare(base,draft,today);
  assert.equal(approved.version,base.version+1);
  assert.throws(()=>seal(approved,privateKey),/签名/);
  const text=seal(approved,privateKey,publicKey);
  assert.equal(text.includes('PRIVATE'),false);
  const active=signedRegistry(text,publicKey);
  assert.equal(active.entries.get(extra.origin).status,'verified');
  const before=structuredClone(approved);
  before.sites.at(-1).status='revoked';
  assert.throws(()=>prepare(active,before,today),/复核/);
  before.sites.at(-1).reviewed=true;
  const revoked=prepare(active,before,today);
  assert.equal(approved.updatedAt,today);
  assert.equal(revoked.updatedAt,today);
  assert.equal(revoked.version,base.version+2);
  assert.throws(()=>prepare(active,draft,today),/版本/);
  before.sites.pop();
  assert.throws(()=>prepare(active,before,today),/历史/);
});

test('network diagnostics and suspended entries are distinct from login',async()=>{
  const origin='https://catalog.example';
  const fixture=siteTrustFixture(origin);
  const options={...fixture,dataDir:'test/fixtures'};
  const paused=await createSiteTrust({...options,bootstrap:fixture.registry({entries:[[origin,'paused']]})});
  assert.throws(()=>paused.requireVerified(origin),/暂停/);
  assert.deepEqual(paused.inspect(origin).alternatives,[]);
  for(const [code, hint] of [[503,'连接检测返回 503'],[403,'访问受限'],[429,'频繁'],['ENOTFOUND','DNS'],['ETIMEDOUT','超时']]) {
    const trust=await createSiteTrust({...options,fetchSite:async()=>{
      if(typeof code==='string')throw Object.assign(Error(),{code});
      return new Response(null,{status:code});
    }});
    assert.match((await trust.probe(origin)).network,new RegExp(hint));
  }
});

test('optional evidence still requires human approval and works with existing verifiers',()=>{
  const draft=structuredClone(base.envelope.manifest);
  draft.expiresAt='2027-06-01';
  const row={origin:'https://pending.example',status:'verified',source:'  ',note:'NEVER_UPLOAD'};
  draft.sites.push(row);
  const build=()=>prepare(base,draft,'2027-01-01');
  assert.throws(build,/人工复核/);
  row.reviewed=true;
  for (const value of ['http://example.org','https://example.org/?key=1','https://example.org/#fragment']) {
    row.source=value;
    assert.throws(build,/HTTPS/);
  }
  row.source='';
  const manifest=build();
  const pair=generateKeyPairSync('ed25519');
  const text=seal(manifest,pair.privateKey,pair.publicKey);
  const entry=signedRegistry(text,pair.publicKey).entries.get(row.origin);
  assert.equal(entry.source,manualSource);
  assert.equal(entry.reviewMethod,'manual');
  assert.ok(!text.includes('NEVER_UPLOAD'));
  const original='intro\n<!-- verified-sites:start -->\nold\n<!-- verified-sites:end -->\nfooter';
  const input=publication('prior',manifest,text,original).variables.input;
  assert.equal(input.expectedHeadOid,'prior');
  const files=Object.fromEntries(input.fileChanges.additions.map(f=>[f.path,Buffer.from(f.contents,'base64').toString()]));
  assert.equal(files['sites.json'],text);
  const page=files['README.md'];
  assert.ok(page.startsWith('intro') && page.endsWith('footer') && page.includes(row.origin));
  assert.ok(page.includes('更新日期 **2027-01-01**'));
  assert.doesNotMatch(page,/名单 \*\*v\d/);
  assert.equal(renderList(page,manifest),page);
  for (const status of ['paused','revoked']) {
    manifest.sites.at(-1).status=status;
    assert.ok(!renderList(page,manifest).includes(row.origin));
  }
  assert.throws(()=>renderList('bad',manifest),/标记/);
});

test('registry rejects impossible calendar dates including a non-leap February', () => {
  const {privateKey, publicKey} = generateKeyPairSync('ed25519');
  const list = structuredClone(base.envelope.manifest);
  list.expiresAt = '2027-02-29';
  assert.throws(() => seal(list, privateKey, publicKey), /格式/);
  list.expiresAt = '2028-02-29';
  list.sites[0].reviewedAt = '2027-04-31';
  assert.throws(() => seal(list, privateKey, publicKey), /记录/);
  list.sites[0].reviewedAt = '2027-04-30';
  assert.doesNotThrow(() => seal(list, privateKey, publicKey));
  list.expiresAt = '2027-13-01';
  assert.throws(() => prepare(base, list, '2027-01-01'), /有效期/);
});

test('review detects misleading hosts regardless of draft order or prior pause', () => {
  const real = 'https://real.example', imitation = real + '.other.test';
  for (const order of [[real, imitation], [imitation, real]]) {
    const list = structuredClone(base.envelope.manifest);
    list.expiresAt = '2027-06-01';
    list.sites.push(...order.map(origin => ({origin, status: 'verified', reviewed: true})));
    assert.throws(() => prepare(base, list, '2027-01-01'), /仿冒/);
  }
  const f = siteTrustFixture(real);
  const prior = signedRegistry(f.registry({entries: [[real, 'verified'], [imitation, 'paused']]}), f.publicKey);
  const draft = structuredClone(prior.envelope.manifest);
  Object.assign(draft.sites[1], {status: 'verified', reviewed: true});
  assert.throws(() => prepare(prior, draft, '2027-01-01'), /仿冒/);
});
