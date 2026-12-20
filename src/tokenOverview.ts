import type {Pack,Status} from './domain'
import {number as num} from './domain'
import {esc,icon,ko,t,verdict} from './ui'
import './tokenOverview.css'

export type TokenEntry={
 i:number
 common:boolean
 cells:{tokens:number|null,status:Status,partial:boolean}[]
}
type Series={name:string,project?:string,color:string,total:number|null,mean:number|null,median:number|null,correct:number}
type Chart={pack:Pack,category:(key:string)=>string,models:Series[],entries:TokenEntry[],shared:number,selected?:number}
const state=(c:TokenEntry['cells'][number])=>c.status==='waiting'?(c.partial?t('일부 완료','Partial'):t('풀지 않음','Not attempted')):verdict(c.status)

export function showOverview(host:HTMLElement,{pack,category,models,entries,shared,selected}:Chart){
 const byIndex=new Map(entries.map(r=>[r.i,r]))
 const groups:{start:number,end:number,key:string}[]=[]
 for(const [i,q] of pack.items.entries()){
  const last=groups[groups.length-1]
  if(!last||last.key!==q.category)groups.push({key:q.category,start:i,end:i+1})
  else last.end=i+1
 }
 // Keep source positions stable when a result filter hides questions.
 const visible=groups.filter(g=>pack.items.slice(g.start,g.end).some((_,j)=>byIndex.has(g.start+j)))
 const columns=visible.map(g=>'minmax('+Math.max(112,(g.end-g.start)*4)+'px,'+(g.end-g.start)+'fr)').join(' ')
 const max=Math.max(1,...models.map(m=>m.total??0))
 const name=(i:number)=>ko?pack.items[i].ko:pack.items[i].en
 const selectedEntry=selected===undefined?undefined:byIndex.get(selected)
 const focusQ=selectedEntry?.i??entries.reduce((v,r)=>Math.min(v,r.i),Infinity)
 const legend=(s:string,text:string)=>'<span><i class="resultDot" data-status="'+s+'"></i>'+text+'</span>'
 const renderCell=(i:number,m:number)=>{
  const row=byIndex.get(i)
  if(!row)return '<i class="filteredTile"></i>'
  const c=row.cells[m]
  return '<button class="resultTile" data-open="'+m+'" data-q="'+i+'" data-status="'+c.status+'"'+
    (row.common?'':' data-omitted')+' tabindex="'+(i===focusQ&&m===0?'0':'-1')+'" aria-label="'+
    esc(models[m].name+' · #'+(i+1)+' · '+name(i)+' · '+state(c)+' · '+num(c.tokens))+'"></button>'
 }
 if(!entries.length){
  host.innerHTML='<p class="overviewEmpty">'+t('조건에 맞는 문항이 없습니다.','No matching questions.')+'</p>'
  return
 }
 host.innerHTML=`<div class="ovCard ovTotals">
  <div class="ovRow ovHeader">
   <span>${t('모델','Model')}</span><span>${t('누적 생성 토큰','Cumulative tokens')}</span>
   <span class="ovAvg">${t('평균','Mean')}</span><span class="ovMid">${t('중앙값','Median')}</span>
   <span>${t('정답 수','Correct')}</span><span>${t('정답률','Accuracy')}</span>
  </div>
  ${models.map((l,m)=>{
   const pct=shared?l.correct*100/shared:0
   return `<div class="ovRow ovData" style="--series:${l.color}">
    <div class="ovLabel" title="${esc([l.project,l.name].filter(Boolean).join(' · '))}">
     ${l.project?'<small class="clip">'+esc(l.project)+'</small>':''}<b class="clip">${esc(l.name)}</b>
    </div>
    <div class="ovBar"><strong>${num(l.total)}</strong>
     <div class="ovTrack"><i style="width:${100*(l.total??0)/max}%" ${l.total?'':'hidden'}></i></div>
    </div>
    <div class="ovNumber" data-value="${m}">${num(l.mean)}</div><div class="ovNumber" data-grade="${m}">${num(l.median)}</div>
    <div class="ovNumber ovRight">${shared?num(l.correct)+' <small>/ '+num(shared)+'</small>':'—'}</div>
    <div class="ovAccuracy"><strong>${shared?num(pct,1)+'%':'—'}</strong>
      <div class="ovTrack"><i style="width:${pct}%"></i></div></div>
   </div>`
  }).join('')}
 </div>
 <div class="ovCard ovMatrix">
  <div class="flow ovHeading"><b>${num(pack.items.length)+t('문항 채점표',' questions')}</b>
   <div class="ovLegend">${legend('pass',t('정답','Correct'))}${legend('fail',t('오답','Incorrect'))}${legend('limit',t('한도 초과','Token limit'))}
   ${shared<entries.length?legend('waiting',t('집계 제외','Excluded')):''}</div>
  </div>
  <div class="ovGridWrap">
   <div class="ovGrid" style="grid-template-columns:var(--ov-label) ${columns}">
    <span></span>${visible.map(g=>'<div class="ovGroup"><b class="clip" title="'+esc(category(g.key))+'">'+esc(category(g.key))+'</b><small>'+(g.start+1)+(g.start+1===g.end?'':' – '+g.end)+'</small></div>').join('')}
    ${models.map((l,m)=>'<span class="ovName clip" style="color:'+l.color+'" title="'+esc(l.name)+'">'+esc(l.name)+'</span>'+
      visible.map(g=>'<div class="ovBand">'+Array.from({length:g.end-g.start},(_,j)=>renderCell(g.start+j,m)).join('')+'</div>').join('')
    ).join('')}
   </div>
  </div>
  <div class="ovHint"></div>
 </div>`
 const hint=host.querySelector<HTMLElement>('.ovHint')!
 const avg=host.querySelector<HTMLElement>('.ovAvg')!,mid=host.querySelector<HTMLElement>('.ovMid')!
 const values=host.querySelectorAll<HTMLElement>('[data-value]'),grades=host.querySelectorAll<HTMLElement>('[data-grade]')
 let current:number|undefined
 function preview(row?:TokenEntry){
  if(current===row?.i&&hint.childElementCount)return
  if(current!==undefined)host.querySelectorAll('[data-q="'+current+'"]').forEach(el=>el.classList.remove('highlight'))
  current=row?.i
  if(row)host.querySelectorAll('[data-q="'+row.i+'"]').forEach(el=>el.classList.add('highlight'))
  avg.textContent=row?t('이번 문항','This question'):t('평균','Mean')
  mid.textContent=row?t('판정','Result'):t('중앙값','Median')
  models.forEach((l,m)=>{
   const c=row?.cells[m]
   values[m].textContent=num(c?c.tokens:l.mean)
   grades[m].innerHTML=c?'<span class="verdict '+c.status+'">'+state(c)+'</span>':num(l.median)
  })
  hint.innerHTML=row?'<b>#'+(row.i+1)+'</b><span class="clip">'+esc(name(row.i))+'</span>'+
    (!row.common?'<small>'+t('집계 제외','Excluded')+'</small>':''):
    icon('ChartColumn',14)+'<span>'+t('문항에 마우스를 올리면 토큰 수와 판정이 표시됩니다. 클릭하면 답변을 비교합니다.','Hover to see tokens and results. Click to compare answers.')+'</span>'
 }
 const tile=(e:Event)=>(e.target as Element).closest<HTMLButtonElement>('.resultTile')
 const grid=host.querySelector<HTMLElement>('.ovGrid')!
 grid.onpointerover=e=>{const b=tile(e);if(b)preview(byIndex.get(Number(b.dataset.q)))}
 grid.onpointerleave=()=>preview()
 grid.addEventListener('focusin',e=>{const b=tile(e);if(b)preview(byIndex.get(Number(b.dataset.q)))})
 grid.addEventListener('focusout',()=>preview())
 grid.onkeydown=e=>{
  const b=tile(e)
  if(!b||!['ArrowLeft','ArrowRight','ArrowUp','ArrowDown'].includes(e.key))return
  e.preventDefault()
  let i=Number(b.dataset.q),m=Number(b.dataset.open)
  if(e.key==='ArrowUp'||e.key==='ArrowDown')m+=e.key==='ArrowUp'?-1:1
  else do{i+=e.key==='ArrowRight'?1:-1}while(i>=0&&i<pack.items.length&&!byIndex.has(i))
  const next=grid.querySelector<HTMLButtonElement>('[data-open="'+m+'"][data-q="'+i+'"]')
  if(next){b.tabIndex=-1;next.tabIndex=0;next.focus()}
 }
 preview(selectedEntry)
}
