const $ = id => document.getElementById(id);
const token = location.hash.slice(1);
history.replaceState({},'','/');
let base, rows = [], notes = {}, issues = [], dirty = false, preview;
const statuses = {verified:'启用', paused:'暂停', revoked:'撤销'};
const notify = (msg,error=false) => {
  $('notice').textContent = msg;
  $('notice').classList.toggle('error',error);
};
async function api(route,input = {}) {
  const response=await fetch('/'+route,{method:'POST',headers:{'Content-Type':'application/json','X-Manager':token},body:JSON.stringify(input)});
  const result=await response.json();
  if (!response.ok) throw Error(result.error);
  return result.data;
}
function handle(el,fn) {
  el.onclick=async ()=>{
    el.disabled=true;
    try { await fn(); } catch(e) { notify(e.message,true); }
    finally { el.disabled=false; }
  };
  return el;
}
function element(tag,text='',className='') {
  const el=document.createElement(tag);
  el.textContent=text;
  el.className=className;
  return el;
}
function button(label,fn) { return handle(element('button',label),fn); }
function field(hint,value,change) {
  const input=element('input','','wide');
  input.placeholder=hint;
  input.setAttribute('aria-label',hint);
  input.value=value || '';
  input.oninput=()=>change(input.value);
  return input;
}
function add(origin='') {
  if (!base) return;
  const present=rows.findIndex(item=>origin && item.origin===origin);
  if (present>=0) {
    $('sites').children[present].scrollIntoView({block:'center'});
    return notify('该地址已在草稿中，请复核现有记录');
  }
  rows.push({origin,status:'verified',source:'',fresh:true});
  dirty=true;
  render();
  $('sites').lastElementChild.querySelector('input').focus();
}
function render() {
  $('sites').replaceChildren();
  $('version').textContent='上次更新 '+base.updatedAt;
  rows.forEach((row,i)=>{
    const card=element('article');
    const top=element('div','','row');
    const sources=element('div','','row');
    const bottom=element('div','','row');
    const reviewed=element('input');
    reviewed.type='checkbox';
    reviewed.checked=!!row.reviewed;
    reviewed.onchange=()=>{row.reviewed=reviewed.checked;dirty=true;};
    const change=(key,value)=>{
      row[key]=value;
      if(key==='source') delete row.reviewMethod;
      reviewed.checked=row.reviewed=false;
      dirty=true;
    };
    const name=field('HTTPS 站点首页',row.origin,v=>change('origin',v.trim()));
    name.disabled=!row.fresh;
    const status=element('select');
    status.setAttribute('aria-label','状态');
    for (const [k,v] of Object.entries(statuses)) status.add(new Option(v,k));
    status.value=row.status;
    status.onchange=()=>change('status',status.value);
    top.append(name,status);
    if (i) top.append(button('上移',()=>{rows.splice(i,1);rows.splice(i-1,0,row);dirty=true;render();}));
    if (row.fresh) top.append(button('移除草稿',()=>{rows.splice(i,1);dirty=true;render();}));
    const check=element('label','已人工复核');
    check.prepend(reviewed);
    sources.append(field('公开审核依据（选填，可粘贴 HTTPS 公告）',row.reviewMethod === 'manual' ? '' : row.source,v=>change('source',v)),check);
    const memo=field('本地备注（不公开）',row.note,v=>{row.note=v;row.noteChanged=true;});
    memo.maxLength=500;
    bottom.append(memo,element('span',row.reviewedAt || '待复核'),element('span',row.network || ''));
    card.append(top,sources,bottom);
    $('sites').append(card);
  });
}
function resetRows(list) {
  rows=list.map(item=>({...item,note:notes[item.origin]||''}));
  render();
}
async function load() {
  notify('正在核验远端签名…');
  const data=await api('load');
  base=data;
  notes=data.notes;
  $('expiry').value=base.manifest.expiresAt;
  resetRows(base.manifest.sites);
  dirty=false;
  notify('已验证公开名单 · 更新于 '+base.updatedAt+' · 到期日 '+base.manifest.expiresAt+' UTC');
}
async function queue() {
  issues=await api('requests');
  $('total').textContent=issues.length;
  $('queue').replaceChildren();
  for (const item of issues) {
    const line=element('div','','row request');
    const link=element('a','#'+item.number+' ↗');
    link.target='_blank';
    link.rel='noreferrer';
    link.href='https://github.com/lyx5710317/zlibraryno-sites/issues/'+item.number;
    line.append(link,element('span',item.origin||'格式不符，请在 GitHub 检查','wide'));
    if (item.origin) line.append(button('加入待审草稿',()=>add(item.origin)));
    $('queue').append(line);
  }
  if(!issues.length) $('queue').append(element('p','暂无待处理的申请'));
}
function discard() {
  return !(dirty||rows.some(row=>row.noteChanged)) || confirm('放弃未发布的草稿和未保存备注？');
}
async function saveNotes() {
  for (const row of rows) if (row.noteChanged) {
    if(!row.origin.startsWith('https://')) throw Error('请先填写完整地址');
    notes[row.origin]=row.note;
  }
  await api('notes',notes);
  rows.forEach(row=>{row.noteChanged=false;});
}
handle($('load'),()=>discard()&&load());
handle($('fetch'),queue);
handle($('add'),()=>add());
handle($('save'),async()=>{await saveNotes();notify('备注仅保存在本机');});
$('expiry').oninput=()=>{dirty=true;};
handle($('probe'),async()=>{
  notify('仅检测已发布且有效的地址，不访问候选站点…');
  const results=new Map(await api('probe'));
  rows.forEach(row=>{row.network=results.get(row.origin);});
  render();
  notify('检测完成。连接正常不表示地址可信');
});
handle($('history'),async()=>{
  const commits=await api('history');
  $('log').replaceChildren();
  for(const item of commits) {
    const el=element('div','','row request');
    el.append(element('span',item.time.slice(0,19).replace('T',' ')+' UTC · '+item.sha.slice(0,7),'wide'),
      button('恢复为草稿',async()=>{
        if (!base || !discard()) return;
        const old=await api('restore',{sha:item.sha});
        const list=old.sites.map(entry=>({...entry}));
        for(const entry of base.manifest.sites) {
          if(!list.some(e=>e.origin===entry.origin)) list.push({...entry,status:'revoked'});
        }
        resetRows(list);
        dirty=true;
        notify('已载入 '+old.updatedAt+' 的地址和状态。请逐条复核变更并确认有效期');
      }));
    $('log').append(el);
  }
});
const draft=()=>({sha:base.sha,version:base.manifest.version,expiresAt:$('expiry').value,
  sites:rows.map(({origin,status,source,reviewed})=>({origin,status,source,reviewed}))});
handle($('review'),async()=>{
  if (!base) return;
  preview=await api('preview',draft());
  $('payload').textContent=JSON.stringify(preview,(key,value)=>key==='version'?undefined:key==='reviewMethod' && value==='manual'?'维护者人工核验':value,2);
  $('preview').showModal();
});
handle($('cancel'),()=>$('preview').close());
handle($('publish'),async()=>{
  $('preview').close();
  notify('正在核对版本并签名，完成前请勿关闭…');
  await saveNotes();
  const result=await api('publish',{...draft(),confirmed:JSON.stringify(preview)});
  dirty=false;
  await load();
  notify('已发布并回读验证 · 更新于 '+result.updatedAt+'。请在 GitHub 回复并关闭对应申请。');
});
window.onbeforeunload=e=>{if(dirty||rows.some(row=>row.noteChanged)){e.preventDefault();e.returnValue=true;}};
try { await load(); await queue(); } catch(e) { notify(e.message,true); }
