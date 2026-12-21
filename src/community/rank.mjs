import {unpack,validate,stable,median,aggregate} from './check.mjs'
const esc=s=>String(s??'—').replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;')
const fmt=(n,d=1)=>Number.isFinite(n)?n.toLocaleString('en-US',{maximumFractionDigits:d}):'—'
const pct=n=>Number.isFinite(n)?n.toFixed(1)+'%':'—'
const weight=p=>[p.quant,Number.isFinite(p.bpw)?p.bpw.toFixed(2)+' bpw':''].filter(Boolean).join(' · ')
const model=p=>[p.name,weight(p)].filter(Boolean).join(' · ')
const value=(r,k)=>k==='size'?r.size:k==='duration'&&r.duration!=null?r.duration/60000:r[k]
const size=p=>(p.file?.bytes??p.sizeBytes)/1e9
const icon=path=>'<svg width="17" height="17" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" viewBox="0 0 24 24"><path d="'+path+'"/></svg>'
const fold=icon('M9 5l7 7-7 7')
const norm=x=>String(x||'').normalize('NFKC').trim().toLowerCase()
function lineage(p){
 const family=p.family?.trim()||p.name.trim().split(/[ _/–-]/)[0]
 return [norm(family)!==norm(p.name)?family:null,p.name.trim(),p.quant,p.bpw?p.bpw.toFixed(2)+' bpw':null].filter(Boolean)
}
function treeOf(rows){
 const root={children:new Map(),rows:[],path:[]}
 for(const r of rows){
  let node=root
  node.rows.push(r)
  for(const name of lineage(r.header.profile)){
   const key=norm(name)
   if(!node.children.has(key))node.children.set(key,{name,path:[...node.path,name],children:new Map(),rows:[]})
   node=node.children.get(key)
   node.rows.push(r)
  }
 }
 return root
}
function summarize(rows,individual){
 const key=r=>{
  const {profile:p,mode,legacy,app,grader}=r.header
  return individual?r.issue:stable([lineage(p).map(norm),p.block,mode,legacy?'legacy/'+app:grader])
 }
 return [...Map.groupBy(rows,key).values()].map(group=>{
  const sum=k=>group.reduce((n,r)=>n+r[k],0)
  const correct=sum('correct'),total=200*group.length
  const r={...group[0],group,correct,total,accuracy:100*correct/total,
   areas:[0,1,2,3].map(i=>group.reduce((n,r)=>n+r.areas[i],0))}
  for(const k of ['tokens','decode','prefill','tts','ttft','duration','perCorrect','size']){
   const vals=group.map(x=>k==='size'?size(x.header.profile):x[k])
   r[k]=vals.every(Number.isFinite)?(k==='tokens'?sum(k)/group.length:median(vals)):null
  }
  return r
 })
}
export async function rankings(host,read,actions={}){
 const t=actions.t||((ko,en)=>en)
 const col={accuracy:t('정답률','Accuracy'),decode:t('디코드','Decode'),prefill:t('프리필','Prefill'),tokens:t('생성 토큰','Tokens'),perCorrect:t('정답당 토큰','Tokens / correct'),tts:t('응답 시간','Response time'),ttft:t('첫 토큰','First token'),duration:t('전체 시간','Duration'),size:t('용량','Size')}
 const units={decode:'tok/s',prefill:'tok/s',tts:t('초','s'),ttft:'ms',duration:t('분','min'),size:'GB'}
 const modes={quick:t('빠른 평가','Quick'),standard:t('표준 평가','Standard'),custom:t('사용자 지정','Custom')}
 const mode=h=>modes[h.mode.kind]+(h.mode.kind==='custom'?' '+h.mode.need+'/'+h.mode.count:'')
 const legacy=h=>h.legacy?t('이전 기록','Legacy')+' · v'+h.app:''
 const levels={Community:t('일반 등록','Community'),Checked:t('검증 완료','Checked'),'Cross-reported':t('교차 확인','Cross-reported'),Legacy:t('이전 기록','Legacy'),review:t('검토 중','Under review')}
 const option=([v,label])=>'<option value="'+esc(v)+'">'+esc(label)+'</option>'
 const options=arr=>arr.map(x=>option([x,x])).join('')
 const el=s=>host.querySelector(s)
 host.classList.add('tbRanks')
 host.textContent=t('랭킹을 불러오는 중…','Loading rankings…')
 try{
 const {records,updated}=await read('rankings')
 if(!Array.isArray(records))throw Error('Invalid rankings')
 const ok=records.filter(x=>!x.flags.length)
 const badges=new Map(aggregate(ok).map(r=>[r.key,r.level]))
 const root=treeOf(records)
 const all=t('전체 모델','All models')
 const search=t('모델명, 양자화 형식, bpw 검색','Search model, format or bpw')
 const unique=f=>options([...new Set(records.map(f).filter(Boolean))].sort())
 const filter=(id,title,items)=>'<select id="'+id+'" aria-label="'+title+'">'+option(['',title])+items+'</select>'
 host.innerHTML='<div class="rkLayout"><aside><div class="rkEyebrow">'+t('등록 모델','Models')+'</div><nav id="rkTree"></nav></aside>'+
 '<section class="rkContent"><div class="rkActions"><label class="rkSearch">'+icon('M17 17l4 4M10.5 3a7.5 7.5 0 1 0 .01 0')+'<input type="search" placeholder="'+search+'" aria-label="'+search+'"></label>'+
 '<button id="rkToggle" aria-expanded="false">'+icon('M3 7h5m4 0h9M3 17h10m4 0h4M8 5h4v4H8zM13 15h4v4h-4z')+'<span>'+t('필터','Filters')+'</span></button><button id="watch" disabled></button></div>'+
 '<div class="rkTools" id="rkFilters" hidden>'+filter('filterMode',t('전체 평가 모드','All modes'),unique(r=>mode(r.header)))+filter('filterGPU',t('전체 GPU','All GPUs'),unique(r=>r.header.profile.hardware?.gpu))+filter('filterEngine',t('전체 엔진','All engines'),unique(r=>r.header.profile.engine))+filter('filterLevel',t('전체 등록 유형','All ranked'),Object.entries(levels).map(option).join(''))+'<button id="rkReset">'+t('초기화','Reset')+'</button></div>'+
 '<div class="rkHeading"><div><small id="rkTrail"></small><h3 id="rkScope"></h3></div><select id="sortBy" aria-label="'+t('순위 기준','Rank by')+'">'+Object.entries(col).map(([k,v])=>option([k,v+t(' 순',' ranking')])).join('')+'</select></div>'+
 '<div class="rkOrder">'+['accuracy','decode','prefill','tokens','size'].map(k=>'<button data-sort="'+k+'">'+col[k]+'</button>').join('')+
 '<button id="reverse"></button></div><div class="rkBounds"><b>'+t('모델 용량','Model size')+'</b>'+
 ['min','max'].map((k,i)=>'<label><input type="number" step="any" min="0" id="gb'+k+'" placeholder="'+(i?t('최대','Max'):t('최소','Min'))+'" aria-label="'+(i?t('최대 용량 GB','Maximum GB'):t('최소 용량 GB','Minimum GB'))+'"> GB '+(i?t('이하','max'):t('이상','min'))+'</label>').join('')+
 '<button id="clearSize">'+t('제한 없음','Any size')+'</button></div>'+
 '<div id="rkPanel" role="status"></div><div id="rkList"></div><div class="rkStamp">Truth 200 · '+t('갱신','Updated')+' '+esc(new Date(updated).toLocaleString(t('ko-KR','en-US')))+'</div></section></div>'
 let selected=root,serial=0,comparison=new Map(),current=[],descending=true,busy=false
 const panel=el('#rkPanel'),watch=el('#watch'),filters=el('#rkFilters'),query=el('.rkSearch input')
 const nodes=[],closed=new Set()
 function tree(){
  nodes.length=0
  function item(n,depth){
   const id=nodes.push(n)-1,has=n!==root&&n.children.size>0
   if(depth===1&&root.children.size>5&&!n.visited){closed.add(n);n.visited=true}
   const open=!closed.has(n)
   return '<div class="rkBranch"><div class="rkNode '+(n===selected?'active':'')+'">'+
    (has?'<button class="rkFold" data-fold="'+id+'" aria-label="'+esc(n.name)+'" aria-expanded="'+open+'">'+fold+'</button>':'')+
    '<button data-node="'+id+'" aria-pressed="'+(n===selected)+'">'+(n===root?icon('M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z'):has?'':'<i></i>')+esc(n.name||all)+'</button></div>'+
    (open&&n.children.size?'<div class="rkKids">'+[...n.children.values()].sort((a,b)=>a.name.localeCompare(b.name,undefined,{numeric:true})).map(k=>item(k,depth+1)).join('')+'</div>':'')+'</div>'
  }
  el('#rkTree').innerHTML=item(root,0)
 }
 el('#rkTree').onclick=e=>{
  const btn=e.target.closest('button');if(!btn)return
  if(btn.hasAttribute('data-fold')){
   const n=nodes[+btn.dataset.fold];closed.has(n)?closed.delete(n):closed.add(n)
  }else{
   selected=nodes[+btn.dataset.node];closed.delete(selected);query.value='';show()
  }
  tree()
 }
 const comparisonLabel=()=>{
  watch.textContent=t('비교하기','Compare')+(comparison.size?' ('+comparison.size+')':'')
  watch.disabled=busy||comparison.size<2
 }
 const counts=r=>fmt(r.correct,0)+' / '+fmt(r.total,0)
 const order=el('#sortBy'),min=el('#gbmin'),max=el('#gbmax')
 const choose=k=>{
  descending=k===order.value?!descending:['accuracy','decode','prefill'].includes(k)
  order.value=k;show()
 }
 function show(){
  serial++;busy=false;panel.replaceChildren()
  const words=norm(query.value).split(/\s+/),k=el('#sortBy').value,level=el('#filterLevel').value
  const lo=min.value===''?0:min.valueAsNumber,hi=max.value===''?Infinity:max.valueAsNumber
  const invalid=!min.validity.valid||!max.validity.valid||lo>hi
  const direction=descending?' ↓':' ↑'
  el('#reverse').textContent=descending?t('내림차순 ↓','Descending ↓'):t('오름차순 ↑','Ascending ↑')
  for(const button of el('.rkOrder').querySelectorAll('[data-sort]')){
   const key=button.dataset.sort
   button.setAttribute('aria-pressed',String(key===k))
   button.textContent=col[key]+(key===k?direction:'')
  }
  const match=(sel,v)=>!el(sel).value||el(sel).value===v
  const rows=selected.rows.filter(r=>{
   const p=r.header.profile
   const gb=Number(size(p).toFixed(2))
   if(invalid||((min.value||max.value)&&!(gb>=lo&&gb<=hi)))return false
   const text=norm([model(p),p.family,p.engine,p.hardware?.gpu,p.file?.sha,r.user].join(' '))
   return (level==='review'?r.flags.length:!r.flags.length&&(!level||badges.get(r.key)===level))&&words.every(w=>text.includes(w))&&match('#filterMode',mode(r.header))&&match('#filterGPU',p.hardware?.gpu)&&match('#filterEngine',p.engine)
  })
  const individual=selected!==root&&!selected.children.size
  const high=descending
  current=summarize(rows,individual).sort((a,b)=>{
   const x=value(a,k),y=value(b,k)
   return !Number.isFinite(x)?Number.isFinite(y)?1:0:!Number.isFinite(y)?-1:high?y-x:x-y
  })
  const keep=new Set([...comparison.keys()])
  comparison.clear()
  for(const item of current)if(keep.has(item.issue))comparison.set(item.issue,item)
  el('#rkTrail').textContent=[all,...selected.path.slice(0,-1)].join('  /  ')
  el('#rkTrail').hidden=selected===root
  el('#rkScope').textContent=(selected.name||all)+(individual?t(' · 기록별 순위',' · Run ranking'):t(' · 모델 순위',' · Model ranking'))
  const side=['accuracy','tokens'].includes(k)?'decode':k,other='tokens'
  const measure=(r,key)=>'<div class="rkNumber '+(key===k?'chosen':'')+'">'+fmt(value(r,key),key==='size'?2:key==='tokens'?0:1)+'<small>'+esc(units[key]||'')+'</small></div>'
  let rank=0
  const body=current.map((r,i)=>{
   const p=r.header.profile,v=value(r,k)
   if(!i||v!==value(current[i-1],k))rank=i+1
   const ident=individual?'@'+r.user+' · #'+r.issue:weight(p)
   return '<div class="rkEntry" data-row="'+i+'"><div class="rkRow">'+
    '<b class="rkPlace '+(rank===1&&Number.isFinite(v)?'first':'')+'">'+(Number.isFinite(v)?rank:'—')+'</b>'+
    '<div class="rkName"><strong>'+esc(individual?model(p):p.name)+'</strong><span>'+esc([ident,Number.isFinite(r.size)?fmt(r.size,2)+' GB':''].filter(Boolean).join(' · '))+'</span><small>'+esc([mode(r.header),legacy(r.header)].filter(Boolean).join(' · '))+'</small></div>'+
    '<div class="rkAccuracy '+(k==='accuracy'?'chosen':'')+'"><b>'+pct(r.accuracy)+'</b><small>'+counts(r)+'</small><div><i style="width:'+r.accuracy+'%"></i></div></div>'+
    measure(r,side)+measure(r,other)+'<div class="rkGo"><label class="rkPick"><input type="checkbox" aria-label="'+esc(t('비교 선택 ','Compare ')+model(p))+'" '+(comparison.has(r.issue)?'checked':'')+'></label><button type="button" class="rkBench">'+t('벤치 보기','Bench')+'</button></div></div></div>'
  }).join('')
  const labels=[t('순위','Rank'),individual?t('모델 / 등록자','Model / user'):t('모델 / 양자화','Model / format'),'accuracy',side,other,t('선택 / 보기','Select / view')]
  el('#rkList').innerHTML=body?'<div class="rkRow rkHead">'+labels.map(x=>col[x]?'<button data-sort="'+x+'" aria-pressed="'+(x===k)+'">'+col[x]+(x===k?direction:'')+'</button>':'<span>'+x+'</span>').join('')+'</div>'+body:
   '<p class="rkEmpty">'+(invalid?t('최소·최대 용량을 확인하세요.','Check the size range.'):records.length?t('조건에 맞는 모델이 없습니다.','No matching models.'):t('등록된 모델이 없습니다.','No models yet.'))+'</p>'
  const num=[...filters.querySelectorAll('select')].filter(s=>s.value).length
  el('#rkToggle span').textContent=t('필터','Filters')+(num?' · '+num:'')
  comparisonLabel()
 }

 const cache=new Map()
 async function load(r){
  if(cache.has(r.issue))return cache.get(r.issue)
  const g=await read(r.gist+'/'+r.rev),run=await unpack(g.files,r.sha)
  const checked=await validate(run)
  if(checked.fingerprint!==r.fingerprint||stable(run.header)!==stable(r.header)||checked.correct!==r.correct||checked.tokens!==r.tokens)
   throw Error(t('랭킹과 기록이 일치하지 않습니다.','Result does not match ranking.'))
  const entry={record:r,run}
  cache.set(r.issue,entry)
  return entry
 }
 async function open(groups){
  if(busy)return
  const id=++serial
  busy=true;comparisonLabel()
  panel.textContent=t('문항별 기록을 확인하고 있습니다…','Checking question results…')
  try{
   const entries=[]
   for(const group of groups)for(const r of group.group){
    entries.push(await load(r))
    if(id!==serial||!host.isConnected||!host.closest('dialog')?.open)return
   }
   await actions.openBoard(entries,()=>id===serial&&!!host.closest('dialog')?.open)
   panel.textContent=''
  }catch(e){
   if(id===serial)panel.textContent=t('기록을 열지 못했습니다. ','Could not open the run. ')+String(e)
  }finally{if(id===serial){busy=false;comparisonLabel()}}
 }
 el('#rkList').onclick=e=>{
  const by=e.target.closest('[data-sort]')
  if(by){choose(by.dataset.sort);return}
  const bench=e.target.closest('.rkBench')
  if(bench)void open([current[+bench.closest('[data-row]').dataset.row]])
 }
 el('#rkList').onchange=e=>{
  if(!e.target.matches('.rkPick input[type=checkbox]'))return
  const r=current[+e.target.closest('[data-row]').dataset.row]
  if(e.target.checked)comparison.set(r.issue,r);else comparison.delete(r.issue)
  comparisonLabel()
 }
 watch.onclick=()=>open(current.filter(r=>comparison.has(r.issue)))
 el('.rkOrder').onclick=e=>{const b=e.target.closest('button');if(b)choose(b.dataset.sort||order.value)}
 order.oninput=()=>{descending=['accuracy','decode','prefill'].includes(order.value);show()}
 el('#rkToggle').onclick=()=>{filters.hidden=!filters.hidden;el('#rkToggle').setAttribute('aria-expanded',String(!filters.hidden))}
 el('#clearSize').onclick=()=>{min.value=max.value='';show()}
 el('#rkReset').onclick=()=>{filters.querySelectorAll('select').forEach(s=>s.value='');query.value=min.value=max.value='';selected=root;tree();show()}
 for(const control of [query,min,max,...filters.querySelectorAll('select')])control.oninput=show
 tree();show()
 }catch(e){host.textContent=t('랭킹을 불러오지 못했습니다.','Could not load rankings.')+' '+String(e)}
}
