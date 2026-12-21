import {unpack,validate,stable,median,aggregate} from './check.mjs'
const esc=s=>String(s??'—').replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;')
const fmt=(n,d=1)=>Number.isFinite(n)?n.toLocaleString('en-US',{maximumFractionDigits:d}):'—'
const pct=n=>Number.isFinite(n)?n.toFixed(1)+'%':'—'
const value=(r,k)=>k==='size'?r.size:k==='duration'&&r.duration!=null?r.duration/60000:r[k]
const size=p=>(p.file?.bytes??p.sizeBytes)/1e9
const icon=path=>'<svg width="17" height="17" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" viewBox="0 0 24 24"><path d="'+path+'"/></svg>'
const fold=icon('M9 5l7 7-7 7')
const norm=x=>String(x||'').normalize('NFKC').trim().toLowerCase()

// These fields are a view of a public profile. Keep the submitted header intact for
// replay validation. Match only trailing format labels, leaving model derivatives alone.
const profileLabels=new WeakMap()
const modelKey=s=>norm(s).replace(/[\s_:–—-]+/g,'-').replace(/^([a-z]+)-(?=\d)/,'$1')
const searchKey=s=>norm(s).replace(/[\s_·:()–—-]+/g,'')
const formatName=q=>q.toUpperCase().replace(/[-\s]+/g,'_').replace(/^FP(16|32)$/,'F$1')
const formatSuffix=/[\s_.:·(+-]+((?:I|T)?Q[1-8](?:[_-](?:K(?:[_-](?:XXS|XS|S|M|L|XL))?|[01]|XXS|XS|S|M|L|NL))?|(?:NV|MX)?FP[48]|BF16|FP?(?:16|32)|INT[48]|NF4|(?:AWQ|GPTQ)(?:[-_](?:INT)?[248](?:BIT)?)?|EXL2|[248]BIT)\)?$/i
const packSuffix=/[\s_.:·(-]+(QB\d+(?:[\s_-]+R\d+)?|GSQ(?:[\s_-]+RCO)?|UD)\)?$/i
const bpwSuffix=/[\s_:·(-]+(\d{1,3}(?:\.\d+)?)\s*bpw\)?$/i
const ggufSuffix=/(?:-\d{5}-of-\d{5})?[\s_.:-]+GGUF$/i
function modelParts(p){
 if(profileLabels.has(p))return profileLabels.get(p)
 const raw=p.name.normalize('NFKC').trim().replace(/[–—]/g,'-')
 const slash=raw.lastIndexOf('/')
 let name=raw.slice(slash+1).trim()||raw,format='',pack='',bits
 for(;;){
  const m=ggufSuffix.exec(name)||bpwSuffix.exec(name)||formatSuffix.exec(name)||packSuffix.exec(name)
  if(!m||!m.index)break
  if(m[1]){
   if(bpwSuffix.test(m[0]))bits??=Number(m[1])
   else if(packSuffix.test(m[0]))pack||=m[1].toUpperCase().replace(/[\s_]+/g,'-')
   else format||=formatName(m[1])
  }
  name=name.slice(0,m.index).trim()
 }
 name=name.replace(/^meta[-_ ]+llama(?=[\s_.:-]|$)/i,'Llama').replace(/^deep[\s_-]*seek(?=[\s_.:-]|$)/i,'DeepSeek')
 const family=name.split(/[\s_–—:-]+/)[0].replace(/^([a-z]+)\d+(?:\.\d+)*$/i,'$1')||name
 const quant=p.quant?formatName(p.quant):format
 const bpw=p.bpw??(bits||null)
 // A GGUF pack label such as Q4_K_M may be more specific than the primary
 // tensor type Q4_K. Keep the variant visible without printing both names.
 const variant=/^Q[2-8]_K$/.test(quant)&&format.startsWith(quant+'_')?format:quant
 const tag=[pack,variant].filter(Boolean).join(' · ')
 const bitsLabel=Number.isFinite(bpw)?bpw.toFixed(2)+' bpw':''
 const path=[norm(family)!==norm(name)?family:null,name,quant,bitsLabel,pack,variant!==quant?variant:null].filter(Boolean)
 const full=[name,tag,bitsLabel].filter(Boolean).join(' · ')
 const identity=[modelKey(name),quant,pack,variant,bpw,
  p.file?.sha||[norm(raw.slice(0,slash+1)),p.sizeBytes,p.params,format&&format!==variant?format:null]]
 const parts={family,name,tag,bitsLabel,path,full,identity}
 profileLabels.set(p,parts)
 return parts
}
const model=p=>modelParts(p).full

// Tied scores keep their shared place. Missing measurements have no rank.
function cardTier(place){
 if(!place||place>10)return 'line'
 return place<=3?String(place):'medium'
}
const emblems=[
 'M12 3l10 18-10-6-10 6zM8 13l4-7 4 7',
 'M2 12c0-9 10-9 14-3l3 5M22 12c0 9-10 9-14 3l-3-5M2 12c0 8 6 7 10 0s10-8 10 0',
 'M12 2C11 9 9 11 2 12c7 1 9 3 10 10 1-7 3-9 10-10-7-1-9-3-10-10Z',
 'M3 12 12 2l9 10-9 10ZM3 12h18M12 2v20',
 'M2 8l10-5 10 5-10 5zM2 12l10 5 10-5M2 16l10 5 10-5',
 'M3 18C3 7 12 7 21 3c0 13-4 17-18 15Zm0 3L16 10',
 'M3 7l9-5 9 5v10l-9 5-9-5zM3 7l9 5 9-5M12 12v10',
 'M4 2c0 10 16 10 16 20M20 2C20 12 4 12 4 22M6 5h12M6 19h12'
].map(icon)
function emblem(p){
 const {name,family}=modelParts(p)
 if(/^mistral\b/i.test(name))return '<svg viewBox="0 0 10 10"><path fill="#ffc033" d="M0 0h2v2H0zm8 0h2v2H8z"/><path fill="#ff9015" d="M0 2h4v2H0zm6 0h4v2H6z"/><path fill="#ff5e0a" d="M0 4h10v2H0zM0 6h2v4H0zm4 0h2v2H4zm4 0h2v4H8z"/></svg>'
 // A stable decorative glyph per family, independent of place and sort order.
 let index=0
 for(const char of norm(family))index=(index*31+char.codePointAt(0))>>>0
 return emblems[index%emblems.length]
}
function treeOf(rows){
 const root={children:new Map(),rows:[],path:[]}
 for(const r of rows){
  let node=root
  node.rows.push(r)
  for(const name of modelParts(r.header.profile).path){
   const key=modelKey(name)
   if(!node.children.has(key))node.children.set(key,{name,path:[...node.path,name],children:new Map(),rows:[]})
   node=node.children.get(key)
   node.rows.push(r)
  }
 }
 return root
}
// Simultaneous requests or independent runs, separate from repetitions per question.
function scheduleKey(s){
 const {execution,concurrency:n,lanes}=s||{}
 if(execution==='independent')return Number.isSafeInteger(lanes)&&lanes>0?'independent:'+lanes:'unknown'
 if(execution==='parallel'&&Number.isSafeInteger(n)&&n>1)return 'parallel:'+n
 if((execution==='serial'||execution==='parallel')&&n===1)return 'serial'
 return 'unknown'
}
export function scheduleLabel(s,t){
 const [kind,n]=scheduleKey(s).split(':')
 if(kind==='independent')return t('독립','Independent')+' ×'+n
 if(kind==='parallel')return t('다중','Parallel')+' ×'+n
 if(kind==='serial')return t('단일 요청','Single')
 return t('방식 미기록','Not recorded')
}
function summarize(rows,individual){
 const key=r=>{
  const {profile:p,mode,legacy,app,grader}=r.header
  return individual||(!p.file&&norm(p.name)==='unnamed model')?r.issue:stable([modelParts(p).identity,p.block,mode,scheduleKey(r.header.settings),legacy?'legacy/'+app:grader])
 }
 return [...Map.groupBy(rows,key).values()].map(group=>{
  const sum=k=>group.reduce((n,r)=>n+r[k],0)
  const correct=sum('correct'),total=200*group.length
  const r={...group[0],group,correct,total,accuracy:100*correct/total,
   areas:[0,1,2,3].map(i=>group.reduce((n,r)=>n+r.areas[i],0))}
  for(const k of ['tokens','outputRate','inputRate','decode','prefill','tts','ttft','duration','perCorrect','size']){
   const vals=group.map(x=>k==='size'?size(x.header.profile):x[k])
   r[k]=vals.every(Number.isFinite)?(k==='tokens'?sum(k)/group.length:median(vals)):null
  }
  return r
 })
}
export async function rankings(host,read,actions={}){
 const t=actions.t||((ko,en)=>en)
 const col={accuracy:t('정답률','Accuracy'),outputRate:t('합산 출력','Total output'),inputRate:t('합산 입력','Total input'),decode:t('요청당 디코드','Decode / req'),prefill:t('요청당 프리필','Prefill / req'),tokens:t('생성 토큰','Tokens'),perCorrect:t('정답당 토큰','Tokens / correct'),tts:t('응답 시간','Response time'),ttft:t('첫 토큰','First token'),duration:t('전체 시간','Duration'),size:t('용량','Size')}
 const units={outputRate:'tok/s',inputRate:'tok/s',decode:'tok/s',prefill:'tok/s',tts:t('초','s'),ttft:'ms',duration:t('분','min'),size:'GB'}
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
 const search=t('모델명, 양자화, 기여자 검색','Search model, format or contributor')
 const unique=f=>options([...new Set(records.map(f).filter(Boolean))].sort())
 const filter=(id,title,items)=>'<select id="'+id+'" aria-label="'+title+'">'+option(['',title])+items+'</select>'
 const sliders=icon('M3 7h5m4 0h9M3 17h10m4 0h4M8 5h4v4H8zM13 15h4v4h-4z')
 const down=icon('M5 9l7 7 7-7'),person=icon('M3 21a9 8 0 0 1 18 0ZM12 2a4.5 4.5 0 1 0 .01 0')
 const compareIcon=icon('M3 3h13v13H3zM8 16v5h13V8h-5')
 const bench=t('벤치 보기','View bench')+' '+icon('M5 19 18 6M7 6h11v11')
 const settingsLabel=t('실행 설정','Settings')
 const schedule=s=>scheduleLabel(s,t)
 const scheduleTag=s=>{
  const kind=scheduleKey(s).split(':')[0]
  const label=schedule(s)
  const title=kind==='independent'?t('동시 실행한 독립 벤치 수','Independent runs in parallel'):kind==='parallel'?t('동시 문항 수 설정','Concurrent question setting'):t('요청 방식','Request schedule')
  return '<span class="rkSchedule" data-exec="'+kind+'" title="'+esc(title+' · '+label)+'">'+esc(label)+'</span>'
 }
 const pick=t('모델 선택','Models')
 const tabs=['accuracy','outputRate','inputRate','decode','prefill','tokens','size']
 host.innerHTML=`<section class="rkContent">
 <div class="rkTop">
 <div class="rkActions">
 <button id="rkModels" aria-expanded="false" aria-controls="rkTree">${icon('M2 7l10-5 10 5-10 5zM2 12l10 5 10-5M2 17l10 5 10-5')}<span>${pick}</span>${down}</button>
 <label class="rkSearch">${icon('M17 17l4 4M10.5 3a7.5 7.5 0 1 0 .01 0')}<input type="search" placeholder="${search}" aria-label="${search}"></label>
 <button id="rkToggle" aria-expanded="false" aria-controls="rkFilters">${sliders}<span>${t('필터','Filters')}</span></button>
 <button id="watch" disabled></button></div>
 <div class="rkOrder">${tabs.map(k=>'<button data-sort="'+k+'">'+col[k]+'</button>').join('')}<button id="rkExtra" hidden></button></div>
 </div>
 <div class="rkBasis" hidden></div>
 <nav id="rkTree" hidden aria-label="${pick}"></nav>
 <div id="rkFilters" hidden>
 <div class="rkTools">
 ${filter('filterMode',t('전체 평가 모드','All modes'),unique(r=>mode(r.header)))}
 ${filter('filterSchedule',t('전체 요청 방식','All schedules'),unique(r=>schedule(r.header.settings)))}
 ${filter('filterGPU',t('전체 GPU','All GPUs'),unique(r=>r.header.profile.hardware?.gpu))}
 ${filter('filterEngine',t('전체 엔진','All engines'),unique(r=>r.header.profile.engine))}
 ${filter('filterLevel',t('전체 등록 유형','All ranked'),Object.entries(levels).map(option).join(''))}
 <select id="sortBy" aria-label="${t('순위 기준','Rank by')}">${Object.entries(col).map(([k,v])=>option([k,v+t(' 순',' ranking')])).join('')}</select>
 <button id="reverse"></button></div>
 <div class="rkBounds"><b>${t('모델 용량','Model size')}</b>
 ${['min','max'].map((k,i)=>'<label><input type="number" step="any" min="0" id="gb'+k+'" placeholder="'+(i?t('최대','Max'):t('최소','Min'))+'" aria-label="'+(i?t('최대 용량 GB','Maximum GB'):t('최소 용량 GB','Minimum GB'))+'"> GB '+(i?t('이하','max'):t('이상','min'))+'</label>').join('')}
 <button id="clearSize">${t('제한 없음','Any size')}</button><button id="rkReset">${t('초기화','Reset')}</button></div></div>
 <div id="rkPanel" role="status"></div><div id="rkList"></div>
 <div class="rkStamp">${t('갱신','Updated')} ${esc(new Date(updated).toLocaleString(t('ko-KR','en-US')))}</div></section>`
 let selected=root,serial=0,comparison=new Map(),current=[],descending=true,busy=false
 const panel=el('#rkPanel'),watch=el('#watch'),filters=el('#rkFilters'),query=el('.rkSearch input')
 const nodes=[],closed=new Set(),menu=el('#rkTree'),modelButton=el('#rkModels')
 function menuOpen(open){
  menu.hidden=!open
  modelButton.setAttribute('aria-expanded',String(open))
 }
 modelButton.onclick=()=>menuOpen(menu.hidden)
 host.onkeydown=e=>{
  if(e.key==='Escape'&&!menu.hidden){e.preventDefault();menuOpen(false);modelButton.focus()}
 }
 host.addEventListener('click',e=>{
  if(!menu.hidden&&!e.composedPath().includes(menu)&&!modelButton.contains(e.target))menuOpen(false)
 })
 host.addEventListener('focusin',e=>{if(!menu.contains(e.target)&&!modelButton.contains(e.target))menuOpen(false)})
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
   selected=nodes[+btn.dataset.node];closed.delete(selected);query.value='';menuOpen(false);modelButton.focus();show()
  }
  tree()
 }
 const comparisonLabel=()=>{
  watch.innerHTML=compareIcon+t('비교하기','Compare')+(comparison.size?' ('+comparison.size+')':'')
  watch.disabled=busy||comparison.size<2
 }
 const counts=r=>fmt(r.correct,0)+' / '+fmt(r.total,0)
 const gear=icon('M10 2h4l.7 2.6 2 .9L19 4.2l2.8 3-1.3 2.3.8 1.6 1.7.4v3.1l-2.5.9-.9 1.8 1.2 2.2-2.8 2.4-2.5-1.4-1.4.5-.6 2H10l-.7-2.3-1.8-.8-2.2 1.2-2.8-2.9 1.3-2.3-.7-1.8L1 13.4v-3.2l2.5-.9.8-1.7L3.2 5.5l2.6-2.2 2.3 1.5L10 4zM12 8a4 4 0 1 0 .01 0')
 function pickButton(on,line){
  const label=on?t('비교 선택됨','Selected'):t('비교에 추가','Compare')
  return `<button class="rkPick" aria-pressed="${on}" aria-label="${label}" title="${label}">${icon(on?'M4 12l5 5L20 6':'M4 12h16M12 4v16')}${line?'':label}</button>`
 }
 function flatStats(p,r,k){
  const {bitsLabel,tag}=modelParts(p)
  const other=({inputRate:'prefill',outputRate:'decode',prefill:'inputRate',decode:'outputRate'})[k]||'decode'
  const fields=[tag,bitsLabel,metric(r,'size'),metric(r,other)?col[other]+' '+metric(r,other):null]
  if(k==='size')fields[2]=pct(r.accuracy)
  return '<div class="rkInline">'+scheduleTag(r.header.settings)+fields.map(x=>'<span title="'+esc(x||'—')+'">'+esc(x||'—')+'</span>').join('')+'</div>'
 }
 function metric(r,k){
  const n=value(r,k)
  return Number.isFinite(n)?fmt(n,k==='size'?2:k==='tokens'?0:1)+' '+(k==='tokens'?t('토큰','tokens'):units[k]||''):''
 }
 const order=el('#sortBy'),min=el('#gbmin'),max=el('#gbmax')
 const choose=k=>{
  descending=k===order.value?!descending:['accuracy','outputRate','inputRate','decode','prefill'].includes(k)
  order.value=k;show()
 }
 function show(){
  serial++;busy=false;panel.replaceChildren()
  const words=norm(query.value).replace(/^@/,'').split(/\s+/).map(w=>[w,searchKey(w)]),k=el('#sortBy').value,level=el('#filterLevel').value
  const lo=min.value===''?0:min.valueAsNumber,hi=max.value===''?Infinity:max.valueAsNumber
  const invalid=!min.validity.valid||!max.validity.valid||lo>hi
  const extra=el('#rkExtra')
  extra.hidden=tabs.includes(k)
  extra.dataset.sort=k
  const basis=el('.rkBasis')
  basis.hidden=!['inputRate','outputRate','prefill','decode'].includes(k)
  basis.textContent=k==='inputRate'||k==='outputRate'?t('전체 벤치 시간 기준 · 동시 요청 포함','Tokens per second over the entire run, including concurrent requests'):t('요청별 처리 시간 기준','Based on per-request processing time')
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
   const text=norm([model(p),p.name,modelParts(p).family,p.engine,p.hardware?.gpu,p.file?.sha,r.user,schedule(r.header.settings)].join(' '))
   const compact=searchKey(text)
   return (level==='review'?r.flags.length:!r.flags.length&&(!level||badges.get(r.key)===level))&&words.every(([w,q])=>text.includes(w)||(q&&compact.includes(q)))&&match('#filterMode',mode(r.header))&&match('#filterSchedule',schedule(r.header.settings))&&match('#filterGPU',p.hardware?.gpu)&&match('#filterEngine',p.engine)
  })
  const individual=selected!==root&&!selected.children.size
  const high=descending
  current=summarize(rows,individual).sort((a,b)=>{
   const x=value(a,k),y=value(b,k)
   return !Number.isFinite(x)?Number.isFinite(y)?1:0:!Number.isFinite(y)?-1:high?y-x:x-y
  })
  const keep=new Set([...comparison.values()].map(x=>x.group.map(r=>r.issue).join(',')))
  comparison.clear()
  for(const item of current)if(keep.has(item.group.map(r=>r.issue).join(',')))comparison.set(item.issue,item)
  el('#rkModels span').textContent=selected.name||pick
  modelButton.title=selected.path.join(' / ')||all
  const peak=current.reduce((max,r)=>Math.max(max,value(r,k)||0),0)
  let rank=0
  const body=current.map((r,i)=>{
   const p=r.header.profile,v=value(r,k)
   if(!i||v!==value(current[i-1],k))rank=i+1
   const place=Number.isFinite(v)?rank:0
   const tier=cardTier(place),line=tier==='line'
   const users=[...new Set(r.group.map(x=>x.user))]
   const owner='@'+users[0]+(users.length>1?t(' 외 '+(users.length-1)+'명',' +'+(users.length-1)):'')
   const {name,tag,bitsLabel}=modelParts(p)
   const pair={inputRate:'prefill',outputRate:'decode',prefill:'inputRate',decode:'outputRate'}
   const other=pair[k]||(r.outputRate!=null?'outputRate':'decode')
   const rate=metric(r,other)
   const info=[tag,k==='size'?null:metric(r,'size'),rate?col[other]+' '+rate:null,k==='tokens'?null:metric(r,'tokens')].filter(Boolean)
   const caption=k==='accuracy'?counts(r):col[k]+' · '+t('정답률 ','Accuracy ')+pct(r.accuracy)
   const score=k==='accuracy'?pct(v):metric(r,k)||'—'
   const fraction=k==='accuracy'?v:peak?v/peak*100:0
   const small=k!=='accuracy'
   return `<article class="rkEntry" data-row="${i}" data-tier="${tier}">
    <div class="rkRow">
    <b class="rkPlace" data-length="${String(place).length}">${place?'#'+place:'—'}</b>
    <div class="rkShield" aria-hidden="true">${emblem(p)}</div>
    <div class="rkName"><div class="rkTitle"><strong title="${esc(model(p))}">${esc(name)}</strong>${!line&&bitsLabel?'<b>'+bitsLabel+'</b>':''}</div>
    ${line?flatStats(p,r,k):`<div class="rkStats">${scheduleTag(r.header.settings)}${info.map(x=>'<span>'+esc(x)+'</span>').join('')}</div>
    <div class="rkGauge"><i style="width:${fraction||0}%"></i></div>`}</div>
    <div class="rkAccuracy${small?' compact':''}" aria-label="${esc(col[k]+' '+score)}" title="${esc(col[k]+' · '+score+' · '+counts(r))}"><b>${esc(score)}</b>${line?'':'<span>'+esc(caption)+'</span>'}</div>
    <div class="rkGo">
     <button class="rkOwner" aria-expanded="false" title="${esc(t('기여자별 기록','Contributor runs')+' · '+owner)}">${person}<span>${esc(owner)}</span></button>
     <button class="rkSettings" aria-expanded="false" title="${settingsLabel}" aria-label="${settingsLabel}">${line?gear:sliders+settingsLabel+down}</button>
     ${pickButton(comparison.has(r.issue),line)}
     <button class="rkBench">${bench}</button>
    </div></div>
    <section class="rkDetails" hidden></section></article>`
  }).join('')
  el('#rkList').innerHTML=body||'<p class="rkEmpty">'+(invalid?t('최소·최대 용량을 확인하세요.','Check the size range.'):records.length?t('조건에 맞는 모델이 없습니다.','No matching models.'):t('등록된 모델이 없습니다.','No models yet.'))+'</p>'
  const num=[...filters.querySelectorAll('select:not(#sortBy),input')].filter(s=>s.value).length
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
    if(id!==serial||!host.isConnected||(host.closest('dialog')&&!host.closest('dialog').open))return
   }
   await actions.openBoard(entries,()=>id===serial&&(!host.closest('dialog')||host.closest('dialog').open))
   panel.textContent=''
  }catch(e){
   if(id===serial)panel.textContent=t('기록을 열지 못했습니다. ','Could not open the run. ')+String(e)
  }finally{if(id===serial){busy=false;comparisonLabel()}}
 }
 const byIssue=new Map(records.map(r=>[r.issue,r]))
 const byUser=Map.groupBy(records,r=>r.uid??norm(r.user))
 function publicSettings(r){
  const {header:h}=r,p=h.profile,s=h.settings||{},hw=p.hardware||{},x=s.extra||{}
  const missing=t('미기록','Not recorded')
  const yes=b=>b==null?null:b?t('켜짐','On'):t('꺼짐','Off')
  const block=(name,pairs)=>'<section><h4>'+name+'</h4><dl>'+pairs.filter(([,v])=>v!=null&&v!=='').map(([label,v])=>'<div><dt>'+esc(label)+'</dt><dd>'+esc(v)+'</dd></div>').join('')+'</dl></section>'
  return '<div class="rkFacts">'+
   block(t('벤치마크','Benchmark'),[
    [t('평가 모드','Mode'),mode(h)],[t('앱 버전','Version'),legacy(h)||'v'+h.app],
    [t('요청 방식','Request schedule'),schedule(s)],
    ...['outputRate','decode','inputRate','prefill'].map(key=>[col[key],metric(r,key)||'—']),
    [t('토큰 한도','Max tokens'),fmt(x.max_completion_tokens??s.max_tokens,0)],
    [t('시작 시드','Base seed'),x.seed===false||x.seed===null?t('미전송','Not sent'):s.seed]
   ])+block(t('샘플링','Sampling'),[
    [t('온도','Temperature'),s.temperature],['Top P',s.top_p],['Top K',x.top_k],['Min P',x.min_p],
    [t('추론 강도','Reasoning effort'),x.reasoning_effort],[t('추론','Thinking'),yes(x.chat_template_kwargs?.enable_thinking)],
    [t('반복 페널티','Repeat penalty'),x.repetition_penalty??x.repeat_penalty],
    [t('빈도 페널티','Frequency penalty'),x.frequency_penalty],[t('존재 페널티','Presence penalty'),x.presence_penalty],
    [t('스트리밍','Streaming'),yes(x.stream)]
   ])+block(t('실행 환경','Environment'),[
    ['GPU',hw.gpu||missing],[t('엔진','Engine'),[p.engine,p.version].filter(Boolean).join(' ')||missing],
    ['KV',p.kv||missing],[t('초안','Draft'),p.draft],[t('문맥 길이','Context'),p.context],
    ['CUDA',p.cuda],['CPU',hw.cpu],['RAM',hw.ram?fmt(hw.ram/2**30)+' GiB':null],['OS',hw.os]
   ])+'</div>'
 }
 function runLine(r,expanded=false){
  const p=r.header.profile
  return `<div class="rkRun" data-issue="${r.issue}">
   <div class="rkRunHead"><div><strong>${esc(model(p))}</strong>
   <small>${scheduleTag(r.header.settings)} #${r.issue} · ${esc(mode(r.header))} · ${esc([p.hardware?.gpu,p.engine].filter(Boolean).join(' · ')||'v'+r.header.app)}</small></div>
   <div><strong>${pct(r.accuracy)}</strong> <small>${r.correct} / 200</small></div>
   <div>${esc(metric(r,'decode')||'—')}<small>${esc(metric(r,'tokens')||'—')}</small></div>
   <button class="rkConfig" aria-expanded="${expanded}">${settingsLabel}${down}</button>
   <button class="rkBench">${bench}</button></div>
   <div class="rkConfigBox" ${expanded?'':'hidden'}>${expanded?publicSettings(r):''}</div></div>`
 }
 function details(row,button,group){
  const box=row.querySelector('.rkDetails'),config=button.matches('.rkSettings')
  const close=button.getAttribute('aria-expanded')==='true'
  for(const btn of row.querySelectorAll('.rkGo [aria-expanded]'))btn.setAttribute('aria-expanded',String(btn===button&&!close))
  box.hidden=close;box.replaceChildren()
  if(close)return
  const users=Map.groupBy(group,r=>r.uid??norm(r.user))
  const title=config?settingsLabel:t('기여자별 기록','Contributor runs')
  const single=config&&group.length===1
  const owner=user=>'<div class="rkUser">'+person+'@'+esc(user)+'</div>'
  box.innerHTML='<div class="rkDetailHead"><strong>'+title+'</strong>'+(single?owner(group[0].user):'')+'<button class="rkDismiss" aria-label="'+t('닫기','Close')+'">×</button></div>'+
   (single?publicSettings(group[0]):[...users].map(([uid,own])=>{
    const all=byUser.get(uid).filter(r=>!!r.flags.length===!!own[0].flags.length)
    const chosen=new Set(own.map(r=>r.issue))
    const more=all.filter(r=>!chosen.has(r.issue))
    return owner(own[0].user)+
     own.map(r=>runLine(r,config&&r===group[0])).join('')+
     (!config&&more.length?'<details><summary>'+t('이 기여자의 다른 기록','Other runs by this contributor')+' ('+more.length+')</summary>'+more.map(r=>runLine(r)).join('')+'</details>':'')
   }).join(''))
  const extra=box.getBoundingClientRect().bottom-host.getBoundingClientRect().bottom
  if(extra>0)host.scrollTop+=Math.max(0,Math.min(extra+14,row.getBoundingClientRect().top-host.getBoundingClientRect().top))
 }
 el('#rkList').onclick=e=>{
  const btn=e.target.closest('button')
  if(!btn)return
  const row=btn.closest('[data-row]'),r=current[+row.dataset.row]
  const run=btn.closest('.rkRun'),record=run&&byIssue.get(Number(run.dataset.issue))
  if(btn.matches('.rkBench'))void open([record?{group:[record]}:r])
  else if(btn.matches('.rkPick')){
   const on=!comparison.has(r.issue)
   if(on)comparison.set(r.issue,r);else comparison.delete(r.issue)
   const focused=btn===document.activeElement
   btn.outerHTML=pickButton(on,row.dataset.tier==='line')
   if(focused)row.querySelector('.rkPick').focus({preventScroll:true})
   comparisonLabel()
  }else if(btn.matches('.rkOwner,.rkSettings'))details(row,btn,r.group)
  else if(btn.matches('.rkDismiss')){
   const trigger=row.querySelector('.rkGo [aria-expanded=true]')
   details(row,trigger,r.group);trigger.focus()
  }else if(btn.matches('.rkConfig')){
   const box=run.querySelector('.rkConfigBox')
   if(box.hidden&&!box.hasChildNodes())box.innerHTML=publicSettings(record)
   box.hidden=!box.hidden
   btn.setAttribute('aria-expanded',String(!box.hidden))
  }
 }
 watch.onclick=()=>open(current.filter(r=>comparison.has(r.issue)))
 el('.rkOrder').onclick=e=>{const b=e.target.closest('button');if(b)choose(b.dataset.sort||order.value)}
 order.oninput=()=>{descending=['accuracy','outputRate','inputRate','decode','prefill'].includes(order.value);show()}
 el('#rkToggle').onclick=()=>{filters.hidden=!filters.hidden;el('#rkToggle').setAttribute('aria-expanded',String(!filters.hidden))}
 el('#reverse').onclick=()=>choose(order.value)
 el('#clearSize').onclick=()=>{min.value=max.value='';show()}
 el('#rkReset').onclick=()=>{filters.querySelectorAll('select:not(#sortBy)').forEach(s=>s.value='');query.value=min.value=max.value='';selected=root;tree();show()}
 for(const control of [query,min,max,...filters.querySelectorAll('select:not(#sortBy)')])control.oninput=show
 tree();show()
 }catch(e){host.textContent=t('랭킹을 불러오지 못했습니다.','Could not load rankings.')+' '+String(e)}
}
