// Local operator tool only. Never route requests from public Issues to a network probe.
import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { registryDate, createSiteTrust, signedRegistry, registryVerificationKey } from '../../src/site-trust.js';
import { atomicJson } from '../../src/utils.js';
import { detect } from './detect.mjs';
import { signingKey } from './key.mjs';
import { prepare, requests, repo, seal, publication } from './review.mjs';

const root = join(process.env.LOCALAPPDATA, 'ZlibraryNo', 'SiteManager');
const notes = join(root, 'notes.json');
const keyFile = process.env.ZLIBRARYNO_SITE_KEY || 'D:/ZlibraryNo-Signing/sites-v2.pk8.dpapi';
const token = randomBytes(32).toString('hex');
const api = (route, payload, pages = false) => new Promise((resolve,reject) => {
  const args = ['api','--hostname','github.com',route === 'graphql' ? 'graphql' : 'repos/'+repo+'/'+route];
  if (pages) args.push('--paginate','--slurp');
  if (payload) args.push('-X','POST','--input','-');
  const job = execFile('gh', args, {windowsHide:true, timeout:45000, maxBuffer:16*1024*1024}, (error, out) => {
    if (error) return reject(Error('GitHub 请求失败，请核对 gh 登录、网络或远端版本。发布失败请先重新读取名单。'));
    try { resolve(JSON.parse(out)); } catch { reject(Error('GitHub 返回格式错误')); }
  });
  job.stdin.on('error',()=>{});
  job.stdin.end(payload ? JSON.stringify(payload) : '');
});
async function readList(ref = 'main') {
  const data = await api('contents/sites.json?ref='+ref);
  const text = Buffer.from(data.content, 'base64').toString();
  const registry = signedRegistry(text,registryVerificationKey);
  return {sha:data.sha, registry, text};
}

let busy = false;
async function handle(action, input) {
  if (action === 'load') {
    const [{sha,registry}, saved] = await Promise.all([readList(),readFile(notes,'utf8').catch(e=>{
      if(e.code==='ENOENT')return '{}'; throw e;
    })]);
    return {sha, updatedAt:registryDate(registry.envelope.manifest), manifest:registry.envelope.manifest, notes:JSON.parse(saved)};
  }
  if (action === 'requests') {
    const items = await api('issues?state=open&per_page=100',null,true);
    return requests(items.flat());
  }
  if (action === 'history') {
    return (await api('commits?path=sites.json&per_page=100')).map(item=>({
      sha:item.sha,time:item.commit.committer.date,summary:item.commit.message.split('\n')[0].slice(0,120)
    }));
  }
  if (action === 'restore' && /^[0-9a-f]{40}$/.test(input.sha)) {
    const manifest = (await readList(input.sha)).registry.envelope.manifest;
    return {...manifest, updatedAt:registryDate(manifest)};
  }
  if (action === 'notes') {
    if (typeof input !== 'object' || Array.isArray(input) || Object.values(input).some(s=>typeof s!=='string'||s.length>500))
      throw Error('每条本地备注最多 500 字');
    await atomicJson(notes,input,{mode:0o600});
    return true;
  }
  if (action === 'detect') {
    if (input.manual !== true) throw Error('仅允许手动填写的首页');
    const {registry} = await readList();
    if (registry.entries.has(input.origin)) throw Error('该地址已登记，请使用已发布站点检测');
    return detect(input.origin);
  }
  if (action === 'probe') {
    const {text,registry} = await readList();
    const trust = await createSiteTrust({bootstrap:text,dataDir:root});
    const results = [];
    for (const [origin,entry] of registry.entries) {
      if (entry.status !== 'verified') continue;
      const result = await trust.probe(origin);
      const target = result.redirectOrigin;
      results.push([origin, {
        kind:target ? 'redirect' : result.networkOk && result.network === 'HTTPS 连接正常' ? 'mirror' : 'unknown',
        network:target ? '跳转至 '+target+' · '+result.network : result.network
      }]);
    }
    return results;
  }
  if (action !== 'publish' && action !== 'preview') throw Error('未知操作');
  if (busy) throw Error('发布中，请稍候');
  busy = true;
  try {
    const head = (await api('git/ref/heads/main')).object.sha;
    const {sha,registry} = await readList(head);
    if (input.sha !== sha) throw Error('远端版本有变化，请重新载入');
    const manifest = prepare(registry,input);
    if (action === 'preview') return manifest;
    if (input.confirmed !== JSON.stringify(manifest)) throw Error('预览内容已改变，请重新审核');
    const text = seal(manifest,signingKey(keyFile));
    const readme = await api('contents/README.md?ref='+head);
    const payload = publication(head,manifest,text,Buffer.from(readme.content,'base64').toString());
    const result = await api('graphql',payload);
    const oid = result.data?.createCommitOnBranch?.commit?.oid;
    if (!oid) throw Error('无法确认发布结果，请先核对远端版本');
    const [check, page] = await Promise.all([readList(oid),api('contents/README.md?ref='+oid)]);
    if (check.text !== text || page.content.replace(/\s/g,'') !== payload.variables.input.fileChanges.additions[1].contents)
      throw Error('已提交但回读不一致，请先核对 GitHub');
    return {updatedAt:manifest.updatedAt, sha:oid};
  } finally {busy=false;}
}

const assets = new Map([['/', ['index.html','text/html']],['/app.js',['app.js','text/javascript']],['/app.css',['app.css','text/css']]]);
const server = createServer(async(req,res)=>{
  res.setHeader('Cache-Control','no-store');
  res.setHeader('Referrer-Policy','no-referrer');
  res.setHeader('Content-Security-Policy',"default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
  res.setHeader('X-Content-Type-Options','nosniff');
  const host = '127.0.0.1:'+server.address().port;
  try {
    if (req.headers.host !== host) throw Error('请求不允许');
    if (req.method==='GET' && assets.has(req.url)) {
      const [file, type] = assets.get(req.url);
      res.setHeader('Content-Type',type+'; charset=utf-8');
      res.end(await readFile(new URL(file,import.meta.url)));
      return;
    }
    if(req.method!=='POST'||req.headers.origin!=='http://'+host||req.headers['x-manager']!==token||
       req.headers['content-type']!=='application/json') throw Error('请用本地启动链接打开管理器');
    let size = 0;
    const chunks = [];
    for await (const chunk of req) {
      if ((size+=chunk.length)>1048576) throw Error('内容过长');
      chunks.push(chunk);
    }
    const data=await handle(req.url.slice(1), JSON.parse(Buffer.concat(chunks).toString()));
    res.setHeader('Content-Type','application/json');
    res.end(JSON.stringify({data}));
  } catch(e) {
    res.writeHead(400,{'Content-Type':'application/json'});
    res.end(JSON.stringify({error:e.message}));
  }
});
server.listen(0,'127.0.0.1',()=>{
  const url='http://127.0.0.1:'+server.address().port+'/#'+token;
  console.log('仅供本机使用，请勿转发。关闭窗口即停止服务。\n'+url);
  if (!process.argv.includes('--no-open')) execFile('explorer.exe',[url],{windowsHide:true},()=>{});
});
