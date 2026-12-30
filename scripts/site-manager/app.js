const $ = id => document.getElementById(id);
const token = location.hash.slice(1);
history.replaceState({},'','/');
let base, rows = [], notes = {}, issues = [], dirty = false, preview;
const kinds={unknown:'待分类',mirror:'镜像站',redirect:'跳转入口',primary:'主站'};
const priorities={normal:'普通',preferred:'推荐',backup:'备用'};
function observed(row,result) {
  if (!result) return;
  row.network=result.network;
  row.suggestion=result.kind;
  if (!row.reviewed && !row.manualKind && (!row.kind || row.kind==='unknown') && result.kind!=='unknown') {
    row.kind=result.kind;
    row.autoKind=true;
    draftChanged();
  }
}
let selected;
const statuses = {verified:'启用', paused:'暂停', revoked:'撤销'};
const notify = (msg,error=false,where='notice') => {
  const line=typeof where==='string'?$(where):where;
  line.textContent = msg;
  line.classList.toggle('error',error);
};
function updateNoteStatus() {
  const count = rows.filter(row=>row.noteChanged).length;
  notify(count ? '有 '+count+' 条本地备注待保存。' : '备注仅保存在本机。', false, 'notes-status');
}
function draftChanged() {
  dirty=true;
  notify('名单草稿有变更，请检查公开内容。',false,'review-status');
}
async function api(route,input = {}) {
  const response=await fetch('/'+route,{method:'POST',headers:{'Content-Type':'application/json','X-Manager':token},body:JSON.stringify(input)});
  const result=await response.json();
  if (!response.ok) throw Error(result.error);
  return result.data;
}
function handle(el,fn,where='notice') {
  el.onclick=async ()=>{
    el.disabled=true;
    try { await fn(); } catch(e) { notify(e.message,true,where); }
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
function button(label,fn,where) { return handle(element('button',label),fn,where); }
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
    selected=rows[present];
    render();
    $('sites').children[present].scrollIntoView({block:'center'});
    return notify('该地址已在草稿中，请复核现有记录');
  }
  rows.push({origin,status:'verified',source:'',fresh:true,manual:!origin,kind:'unknown',priority:'normal'});
  selected=rows.at(-1);
  draftChanged();
  render();
  $('sites').lastElementChild.querySelector('input').focus();
}
function render() {
  $('sites').replaceChildren();
  $('directory').replaceChildren();
  if (!rows.includes(selected)) selected=rows[0];
  $('version').textContent='上次更新 '+base.updatedAt;
  rows.forEach((row,i)=>{
    const card=element('article');
    card.hidden=row!==selected;
    const sample=element('div','','sample');
    const item=button('',()=>{selected=row;render();});
    item.setAttribute('aria-pressed',String(row===selected));
    $('directory').append(item);
    function refreshLabel() {
      const type=element('span',kinds[row.kind||'unknown'],'kind '+(row.kind||'unknown'));
      item.replaceChildren(element('strong',row.origin.replace(/^https:\/\//,'')||'新增站点'),type,
        element('span',statuses[row.status]+(row.reviewed?' · 已复核':'')));
      if(row.network)item.append(element('small',row.network));
      sample.replaceChildren(element('small','客户端显示预览'));
      const line=element('div','','row');
      if(row.status==='verified') {
        line.append(type.cloneNode(true),element('strong',row.origin||'待填写站点首页'));
        if (row.priority && row.priority!=='normal') line.append(element('span',priorities[row.priority]));
      } else line.textContent='该地址不会出现在可选站点中';
      sample.append(line);
    }
    refreshLabel();
    const top=element('div','','row');
    const sources=element('div','','row');
    const bottom=element('div','','row');
    const reviewed=element('input');
    reviewed.type='checkbox';
    reviewed.checked=!!row.reviewed;
    reviewed.onchange=()=>{row.reviewed=reviewed.checked;refreshLabel();draftChanged();};
    const change=(key,value)=>{
      row[key]=value;
      if(key==='source') delete row.reviewMethod;
      if(key==='origin') {
        if(row.note || row.noteChanged) {
          row.noteChanged=(row.note||'')!==(notes[noteKey(row.origin)]||'');
          updateNoteStatus();
        }
        row.network=row.suggestion='';
        if(row.autoKind) row.kind='unknown';
        row.autoKind=false;
        kind.value=row.kind;
        feedback.textContent='';
      }
      if(key==='kind') {row.manualKind=true;row.autoKind=false;}
      reviewed.checked=row.reviewed=false;
      refreshLabel();
      draftChanged();
    };
    const name=field('HTTPS 站点首页',row.origin,v=>change('origin',v.trim()));
    name.disabled=!row.fresh;
    const status=element('select');
    status.setAttribute('aria-label','状态');
    for (const [k,v] of Object.entries(statuses)) status.add(new Option(v,k));
    status.value=row.status;
    status.onchange=()=>change('status',status.value);
    const feedback=element('div','','feedback');
    feedback.setAttribute('role','status');
    const classification=element('div','','row classification');
    function select(label,key,options,initial) {
      const field=element('select');
      field.setAttribute('aria-label',label);
      for (const [k,v] of Object.entries(options)) field.add(new Option(v,k));
      field.value=row[key] || initial;
      field.onchange=()=>{change(key,field.value);showSuggestion();};
      const box=element('label',label+' ');
      box.append(field);
      classification.append(box);
      return field;
    }
    const kind=select('站点类型','kind',kinds,'unknown');
    select('推荐顺序','priority',priorities,'normal');
    function showSuggestion() {
      const suggested=row.suggestion;
      if (!suggested) return;
      const drift = suggested!=='unknown' && ((row.kind==='redirect') !== (suggested==='redirect')) && row.kind && row.kind!=='unknown';
      feedback.classList.toggle('drift',drift);
      feedback.textContent=(drift?'访问行为有变化，请复核。':'')+row.network+
        (suggested!=='unknown'?' · 建议类型为'+kinds[suggested]+'（候选）':'');
    }
    showSuggestion();
    top.append(name,status);
    if (row.manual) classification.append(button('检测首页',async()=>{
      const origin=row.origin.trim().replace(/\/$/,'').toLowerCase();
      if (!/^https:\/\/[a-z0-9.-]+$/.test(origin)) throw Error('请填写完整 HTTPS 首页');
      notify('正在检测首页…',false,feedback);
      const result=await api('detect',{origin,manual:true});
      if(!rows.includes(row)||row.origin.trim().replace(/\/$/,'').toLowerCase()!==origin)return;
      observed(row,result);
      render();
    },feedback));
    if (i) top.append(button('上移',()=>{rows.splice(i,1);rows.splice(i-1,0,row);draftChanged();render();}));
    if (row.fresh) top.append(button('移除草稿',()=>{rows.splice(i,1);draftChanged();updateNoteStatus();render();}));
    const check=element('label','已人工复核');
    check.prepend(reviewed);
    sources.append(field('公开审核依据（选填，可粘贴 HTTPS 公告）',row.reviewMethod === 'manual' ? '' : row.source,v=>change('source',v)),check);
    const memo=field('本地备注（不公开）',row.note,v=>{
      row.note=v;
      row.noteChanged=v!==(notes[noteKey(row.origin)]||'');
      updateNoteStatus();
    });
    memo.maxLength=500;
    bottom.append(memo,element('span',row.reviewedAt || '待复核'));
    card.append(top,classification,feedback,sources,bottom,sample);
    $('sites').append(card);
  });
}
function resetRows(list) {
  rows=list.map(item=>({...item,note:notes[item.origin]||''}));
  updateNoteStatus();
  render();
}
async function load() {
  notify('正在核验远端签名…');
  const data=await api('load');
  base=data;
  notes={...data.notes};
  for(const [key,value] of Object.entries(data.notes)) notes[noteKey(key)]??=value;
  $('expiry').value=base.manifest.expiresAt;
  resetRows(base.manifest.sites);
  $('add').disabled=false;
  $('save').disabled=$('review').disabled=$('expiry').disabled=false;
  notify('',false,'review-status');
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
function noteKey(origin) {
  return origin.trim().replace(/\/$/,'').toLowerCase();
}
function discard() {
  return !(dirty||rows.some(row=>row.noteChanged)) || confirm('放弃未发布的草稿和未保存备注？');
}
async function saveNotes() {
  const pending = rows.filter(row=>row.noteChanged);
  if (!pending.length) return;
  const next = {...notes};
  for (const row of pending) {
    const origin=noteKey(row.origin);
    if(!/^https:\/\/[a-z0-9.-]+$/.test(origin)) throw Error('请先填写完整地址');
    if(rows.some(other=>other!==row && noteKey(other.origin)===origin)) throw Error('地址重复，请检查草稿后再保存备注');
    next[origin]=row.note;
  }
  const start = base;
  await api('notes',next);
  if (start!==base) return;
  notes=next;
  for (const row of pending) row.noteChanged=(next[noteKey(row.origin)]||'')!==row.note;
}
handle($('load'),()=>discard()&&load());
handle($('fetch'),queue);
handle($('add'),()=>add());
handle($('save'),async()=>{
  await saveNotes();
  if(rows.some(row=>row.noteChanged)) updateNoteStatus();
  else notify('备注已保存在本机，未发布名单。',false,'notes-status');
},'notes-status');
$('expiry').oninput=draftChanged;
handle($('probe'),async()=>{
  notify('仅检测已发布且有效的地址，不访问候选站点…');
  const start=base;
  const results=new Map(await api('probe'));
  if(start!==base)return;
  rows.forEach(row=>{if(!row.fresh) observed(row,results.get(row.origin));});
  render();
  const different=rows.filter(row=>row.suggestion && row.suggestion!=='unknown' && row.kind && row.kind!=='unknown' &&
    ((row.kind==='redirect') !== (row.suggestion==='redirect')));
  if(different.length){selected=different[0];render();}
  notify(different.length?'有 '+different.length+' 个站点的访问行为与登记类型不同，请复核。':'检测完成。分类建议需人工复核，连接正常不表示地址可信');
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
        draftChanged();
        notify('已载入 '+old.updatedAt+' 的地址和状态。请逐条复核变更并确认有效期');
      }));
    $('log').append(el);
  }
});
const draft=()=>({sha:base.sha,version:base.manifest.version,expiresAt:$('expiry').value,
  sites:rows.map(({origin,status,kind,priority,source,reviewed})=>({origin,status,kind,priority,source,reviewed}))});
function renderPreview(current, next) {
  const previous=new Map(current.sites.map((row,i)=>[row.origin,{row,i}]));
  const counts={新增:0,变更:0,撤销:0};
  const fields=[
    ['状态',row=>statuses[row.status]],
    ['类型',row=>kinds[row.kind||'unknown']],
    ['顺序',row=>priorities[row.priority||'normal']],
    ['依据',row=>row.reviewMethod==='manual'?'维护者人工核验':row.source],
    ['复核',row=>row.reviewedAt],
  ];
  $('changes').replaceChildren();
  let position=0;
  for (const [index,row] of next.sites.entries()) {
    const old=previous.get(row.origin);
    const changes=[];
    if (old) {
      if (old.i!==position && old.i!==index) changes.push('位置 '+(old.i+1)+' → '+(index+1));
      position++;
    }
    for (const [name,value] of fields) {
      if (old && value(old.row)===value(row)) continue;
      changes.push(name+' '+(old?value(old.row)+' → ':'')+value(row));
    }
    if (!changes.length) continue;
    const action=!old?'新增':old.row.status!=='revoked' && row.status==='revoked'?'撤销':'变更';
    counts[action]++;
    const item=element('li');
    item.append(element('strong',action+' · '+row.origin),element('p',changes.join('　')));
    $('changes').append(item);
  }
  $('change-count').textContent=Object.entries(counts).map(([name,count])=>name+' '+count).join('　');
  $('expiry-change').textContent='到期日（UTC） '+(current.expiresAt===next.expiresAt
    ? next.expiresAt+'（未变更）' : current.expiresAt+' → '+next.expiresAt);
  $('full-preview').open=false;
  $('payload').textContent=JSON.stringify(next,null,2);
}
let reviewedDraft;
handle($('review'),async()=>{
  if (!base) return;
  const input=draft();
  const start=base;
  notify('正在核对公开名单…',false,'review-status');
  const checked=await api('preview',input);
  if(start!==base || JSON.stringify(input)!==JSON.stringify(draft())) throw Error('名单已变更，请重新检查发布内容。');
  reviewedDraft=input;
  preview=checked;
  renderPreview(base.manifest,preview);
  notify('已生成公开预览，尚未发布。',false,'review-status');
  $('preview').showModal();
  $('changes').parentElement.scrollTop=0;
},'review-status');
handle($('cancel'),()=>$('preview').close());
handle($('publish'),async()=>{
  $('preview').close();
  const main=document.querySelector('main');
  main.inert=true;
  try {
    notify('正在核对版本并签名，完成前请勿关闭…',false,'review-status');
    await saveNotes();
    if(JSON.stringify(reviewedDraft)!==JSON.stringify(draft())) throw Error('名单已变更，请重新检查发布内容。');
    const result=await api('publish',{...reviewedDraft,confirmed:JSON.stringify(preview)});
    dirty=false;
    await load();
    notify('已发布并回读验证 · 更新于 '+result.updatedAt+'。请在 GitHub 回复并关闭对应申请。',false,'review-status');
  } finally {
    main.inert=false;
    $('review').focus({preventScroll:true});
  }
},'review-status');
window.onbeforeunload=e=>{if(dirty||rows.some(row=>row.noteChanged)){e.preventDefault();e.returnValue=true;}};
try { await load(); await queue(); } catch(e) { notify(e.message,true); }
