import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { candidate, prepare, requests, seal } from '../scripts/site-manager/review.mjs';
import { registryVerificationKey, signedRegistry, createSiteTrust } from '../src/site-trust.js';
import { siteTrustFixture } from './fixtures/site-trust.js';

const read = name => readFile(new URL('../src/'+name,import.meta.url),'utf8');
const base = signedRegistry(await read('sites.json'),registryVerificationKey);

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
  for(const [code, hint] of [[503,'暂时不可用'],[403,'访问受限'],[429,'频繁'],['ENOTFOUND','DNS'],['ETIMEDOUT','超时']]) {
    const trust=await createSiteTrust({...options,fetchSite:async()=>{
      if(typeof code==='string')throw Object.assign(Error(),{code});
      return new Response(null,{status:code});
    }});
    assert.match((await trust.probe(origin)).network,new RegExp(hint));
  }
});
