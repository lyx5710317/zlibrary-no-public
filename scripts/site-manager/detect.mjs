import { request } from 'node:https';
import { resolve4 } from 'node:dns/promises';
import { isIPv4 } from 'node:net';
import { redirectOrigin } from '../../src/site-trust.js';
import { candidate } from './review.mjs';

// Only for a homepage explicitly entered by the operator. Never follow a Location.
// Resolve once, connect to the selected public IPv4, verify TLS against the original name.
export function publicAddress(address) {
  if (!isIPv4(address)) return false;
  const [a,b,c] = address.split('.').map(Number);
  return ![0,10,127].includes(a) && a < 224 &&
    !(a===100 && b>=64 && b<=127) && !(a===169 && b===254) &&
    !(a===172 && b>=16 && b<=31) && !(a===192 && [0,168].includes(b)) &&
    !(a===192 && b===88 && c===99) && !(a===198 && (b===18 || b===19 || b===51 && c===100)) &&
    !(a===203 && b===0 && c===113);
}

export function observation(origin, code, location) {
  const target = [301,302,303,307,308].includes(code) ? redirectOrigin(origin,location) : null;
  if (target && target!==origin) return {kind:'redirect',target,network:'HTTP '+code+' · 跳转至 '+target};
  if (code===200) return {kind:'mirror',network:'HTTP 200 · 首页响应正常，仍需确认是否独立提供服务'};
  return {kind:'unknown',network:'HTTP '+code+' · 仅凭本次响应无法判断类型'};
}

export async function detect(origin) {
  if (!origin || candidate(origin)!==origin) throw Error('请先填写规范的 HTTPS 首页地址');
  const hostname=new URL(origin).hostname;
  const signal=AbortSignal.timeout(6500);
  try {
    const addresses=await Promise.race([resolve4(hostname),new Promise((_,reject)=>
      signal.addEventListener('abort',()=>reject(Error()),{once:true}))]);
    if (!addresses.length || !addresses.every(publicAddress)) throw Error();
    return await new Promise((resolve,reject)=>{
      const req=request({hostname:addresses[0],servername:hostname,headers:{Host:hostname},
        agent:false,method:'HEAD',signal},res=>{
        res.resume();
        resolve(observation(origin,res.statusCode,res.headers.location));
      });
      req.on('error',reject);
      req.end();
    });
  } catch {
    return {kind:'unknown',network:'未能建立安全的公网连接，类型待确认'};
  }
}
