import {compareAnswers} from './compare'
import type {Board} from './board'
import {color,counted,langSource,modeName,number as num,palette,score,type Line} from './domain'
import {$,dialog,esc,icon,ko,modal,t,verdict} from './ui'
import './tokenCompare.css'
import {showOverview} from './tokenOverview'

function median(list:number[]){
 if(!list.length)return null
 const sorted=list.slice().sort((a,b)=>a-b),h=Math.floor(sorted.length/2)
 return sorted.length%2?sorted[h]:(sorted[h-1]+sorted[h])/2
}

type ProjectView={projects:string[],back:()=>void}
type Position={overview:boolean,values:string[],top:number,left:number}
export function compareTokens(board:Board,source?:ProjectView,position?:Position){
 board.pause()
 const {lines,pack,mode}=board
 let overview=position?.overview??!!source
 const series=(m:number)=>source?palette[m%palette.length]:color(lines[m],m)
 const title=(i:number)=>ko?pack.items[i].ko:pack.items[i].en
 const label=(l:Line)=>ko&&l.run.label==='Official NVFP4'?'공식 NVFP4':l.run.label
 const categories=Array.from(new Set(pack.items.map(q=>q.category)))
 const names:Record<string,string>={math:t('수학','Math'),code:t('코딩','Coding'),reason:t('과학 추론','Science'),ifeval:t('지시 이행','Instructions')}
 const category=(c:string)=>pack.kind==='truth200'&&Object.hasOwn(names,c)?names[c]:c
 const filters=[
  ['all',t('전체 문항','All questions')],['common',t('모두 채점 완료','All scored')],
  ['pass',t('모두 정답','All correct')],['split',t('정답이 갈린 문항','Split results')],
  ['fail',t('오답 포함','With errors')],['limit',t('한도 초과 포함','With token limits')]]
 const maxReps=lines.reduce((m,l)=>l.items.reduce((n,r)=>Math.max(n,Math.min(r.length,mode.count)),m),0)
 dialog(source?t('프로젝트 간 토큰 비교','Compare project tokens')+' · '+pack.name:t('토큰 비교','Token comparison'),`<section class="tokenView">
 <div class="tokenTools">
 <div class="tokenTabs" role="group" aria-label="${t('표시 방식','View')}">
 <button id="overviewTab">${icon('ChartColumn',15)}${t('한눈에 보기','Overview')}</button>
 <button id="tableTab">${icon('PanelsTopLeft',15)}${t('문항별 표','By question')}</button>
 </div>
 ${source?'<button id="pickAgain" class="tiny">'+icon('ArrowLeft',15)+' '+t('프로젝트 선택','Select projects')+'</button>':''}
 <select id="tokenCategory" aria-label="${t('분류','Category')}"><option value="">${t('전체 분야','All categories')}</option>${categories.map((c,i)=>'<option value="'+i+'">'+esc(category(c))+'</option>').join('')}</select>
 <select id="tokenFilter" aria-label="${t('결과','Outcome')}">${filters.map(([k,v])=>'<option value="'+k+'">'+v+'</option>').join('')}</select>
 <select id="tokenSort" aria-label="${t('정렬','Order')}"><option value="no">${t('문항 순','Question order')}</option><option value="gap">${t('토큰 차이 큰 순','Largest gap')}</option><option value="max">${t('가장 긴 답변 순','Most tokens')}</option></select>
 <select id="tokenRep" aria-label="${t('회차','Attempts')}" ${mode.count===1?'hidden':''}><option value="avg">${t('회당 평균','Per-attempt mean')}</option><option value="sum">${t('회차 합계','All attempts')}</option>${Array.from({length:maxReps},(_,n)=>'<option value="'+n+'">'+(n+1)+t('회차',' · attempt')+'</option>').join('')}</select>
 <input type="search" id="tokenSearch" placeholder="${t('번호 · 문항 검색','Find a question')}" autocomplete="off">
 <span class="grow"></span><button class="tiny" id="tokenHere" ${source?'hidden':''}>${icon('ArrowRight',14)} #${board.idx+1}</button>
 </div>
 <div class="tokenCaption"><b id="tokenCount"></b><small id="tokenBasis"></small></div>
 <div class="tokenOverview" hidden></div>
 <div class="tokenScroll"><table><thead></thead><tbody></tbody></table></div>
 </section>`,'tokenDialog')
 const root=$('.tokenView'),scroll=$('.tokenScroll'),head=$('.tokenScroll thead'),body=$('.tokenScroll tbody')
 const graph=$('.tokenOverview')
 const field=(id:string)=>$<HTMLInputElement>('#token'+id)
 if(source)$('#pickAgain').onclick=source.back
 const controls=['Category','Filter','Sort','Rep','Search'].map(field)
 if(position)controls.forEach((c,i)=>c.value=position.values[i])
 const cache=new Map<number,HTMLTableRowElement>()
 let chartKey=''
 function render(){
  graph.hidden=!overview;scroll.hidden=overview
  $('#overviewTab').setAttribute('aria-pressed',String(overview))
  $('#tableTab').setAttribute('aria-pressed',String(!overview))
  $('#tokenHere').hidden=!!source||overview
  field('Sort').hidden=overview
  const rep=field('Rep').value,which=field('Filter').value,sort=field('Sort').value,cat=field('Category').value
  const search=field('Search').value.trim().toLowerCase().replace(/^#/,'')
  const byRep=rep!=='avg'&&rep!=='sum'
  const entries=pack.items.flatMap((q,i)=>{
   if(cat!==''&&q.category!==categories[+cat])return []
   if(search&&!((/^\d+$/.test(search))?i+1===Number(search):[q.ko,q.en,q.id,q.source,q.source_id].join(' ').toLowerCase().includes(search)))return []
   const cells=lines.map(line=>{
    const row=line.items[i],sample=byRep?row[+rep]:undefined
    const result=byRep?{status:sample?.status??'waiting',tokens:sample?.tokens??null}:score(row,mode)
    const observed=(byRep?[sample]:row.slice(0,mode.count)).filter(x=>x&&(counted(x)||x.status==='running'))
    const done=['pass','fail','limit'].includes(result.status)
    const tokens=observed.length>0&&observed.every(v=>v?.tokens!=null)
     ?observed.reduce((sum,a)=>sum+a!.tokens!,0)/(rep==='avg'?observed.length:1):null
    return {status:result.status,tokens,done,limit:observed.some(x=>x?.status==='limit'),partial:!done&&observed.length>0}
   })
   const complete=cells.every(v=>v.done),common=complete&&cells.every(v=>v.tokens!=null)
   const pass=cells.filter(v=>v.status==='pass').length
   if((which==='common'&&!complete)||(which==='pass'&&pass!==cells.length)||(which==='split'&&!(complete&&pass&&pass<cells.length))||
    (which==='fail'&&!cells.some(v=>v.status==='fail'))||(which==='limit'&&!cells.some(v=>v.limit)))return []
   const values=cells.flatMap(v=>v.tokens==null?[]:[v.tokens])
   const max=Math.max(0,...values),gap=common&&cells.length>1?max-Math.min(...values):null
   return [{i,cells,common,max,gap}]
  })
  if(!overview&&sort==='gap')entries.sort((a,b)=>(b.gap??-1)-(a.gap??-1)||a.i-b.i)
  if(!overview&&sort==='max')entries.sort((a,b)=>b.max-a.max||a.i-b.i)
  const shared=entries.filter(r=>r.common)
  $('#tokenCount').textContent=num(entries.length)+t('문항 중 ',' questions · ')+num(shared.length)+t('문항 집계',' comparable')
  $('#tokenBasis').textContent=modeName(mode)+' · '+(overview?
   t('모든 모델의 채점 결과와 토큰 수가 있는 문항 기준','Questions with scores and token counts for every model'):
   t('모두 채점되고 토큰 수가 있는 문항만 집계 · 막대는 문항 내 비교','Totals use shared, scored rows with token counts · Bars compare answers within a row'))
  const models=lines.map((line,m)=>{
   const values=shared.map(r=>r.cells[m].tokens!)
   const total=values.length?values.reduce((sum,n)=>sum+n,0):null
   return {name:label(line),project:source?.projects[m],color:series(m),total,mean:total==null?null:total/values.length,median:median(values),correct:shared.filter(r=>r.cells[m].status==='pass').length}
  })
  if(overview){
   const key=board.running?JSON.stringify(entries):''
   if(!key||chartKey!==key)showOverview(graph,{pack,category,models,entries,shared:shared.length,selected:position?.overview?board.idx:undefined})
   chartKey=key
   return
  }
  const header='<tr><th><strong>'+t('문항','Question')+'</strong><small>'+t('생성 토큰','Generated tokens')+'</small></th>'+models.map(l=>
   '<th style="--series:'+l.color+'">'+(l.project?'<small class="projectSource">'+esc(l.project)+'</small>':'')+'<div title="'+esc(l.name)+'">'+esc(l.name)+'</div><strong>'+num(l.total)+'</strong><small>'+t('평균 ','Mean ')+num(l.mean)+' · '+t('중앙값 ','Median ')+num(l.median)+'</small></th>'
  ).join('')+(lines.length>1?'<th>'+t('토큰 차이','Gap')+'<small>'+t('최대 − 최소','Max − min')+'</small></th>':'')+'</tr>'
  if(head.innerHTML!==header)head.innerHTML=header
  const keep=new Set(entries.map(v=>v.i))
  for(const [i,tr] of cache)if(!keep.has(i)){tr.remove();cache.delete(i)}
  if(!entries.length){body.innerHTML='<tr class="noTokens"><td colspan="'+(lines.length+2)+'">'+t('조건에 맞는 문항이 없습니다.','No matching questions.')+'</td></tr>';return}
  body.querySelector('.noTokens')?.remove()
  let next:Element|null=body.firstElementChild
  for(const {i,cells,max,gap} of entries){
   let tr=cache.get(i)
   if(!tr){
    tr=document.createElement('tr');tr.dataset.q=String(i);tr.classList.toggle('current',(!source||!!position)&&board.idx===i)
    cache.set(i,tr)
   }
   const key=JSON.stringify(cells)
   if(tr.dataset.key!==key){
    tr.dataset.key=key
    tr.innerHTML='<th><button data-open="0"><small>#'+(i+1)+' · '+esc(langSource(pack.items[i],i,ko))+'</small><span>'+esc(title(i))+'</span></button></th>'+cells.map((v,m)=>{
     const value=v.tokens,percent=max&&value!=null?100*value/max:0
     const state=v.status==='waiting'?(v.partial?t('일부 완료','Partial'):t('풀지 않음','Not attempted')):verdict(v.status)
     return '<td style="--series:'+series(m)+'"><button data-open="'+m+'" title="'+esc(label(lines[m])+' · #'+(i+1))+'"><div><b>'+num(value)+'</b><span class="verdict '+v.status+'">'+state+'</span></div><i><em style="width:'+percent+'%"></em></i></button></td>'
    }).join('')+(cells.length>1?'<td class="tokenGap">'+num(gap)+'</td>':'')
   }
   if(tr!==next)body.insertBefore(tr,next)
   next=tr.nextElementSibling
  }
 }
 const here=()=>{cache.get(board.idx)?.scrollIntoView({block:'center'})}
 $('#tokenHere').onclick=()=>{
  field('Filter').value='all';field('Category').value='';field('Search').value=''
  render();here()
 }
 $('#overviewTab').onclick=()=>{if(!overview){overview=true;render()}}
 $('#tableTab').onclick=()=>{if(overview){overview=false;render()}}
 root.onclick=e=>{
  const button=(e.target as Element).closest<HTMLButtonElement>('[data-open]')
  if(!button)return
  const idx=Number(button.closest<HTMLElement>('[data-q]')?.dataset.q)
  const m=Number(button.dataset.open)
  if(source){
   const view=overview?graph:scroll
   const saved={overview,values:controls.map(c=>c.value),top:view.scrollTop,left:view.scrollLeft}
   board.idx=idx
   const rep=field('Rep').value
   compareAnswers(board,{projects:source.projects,m,rep:/^\d+$/.test(rep)?Number(rep):undefined,
    back:()=>compareTokens(board,source,saved)})
   return
  }
  modal().close();board.openTarget({kind:'history',idx,m})
 }
 root.querySelectorAll('input,select').forEach(control=>control.addEventListener('input',()=>{render();scroll.scrollTop=graph.scrollTop=0}))
 render()
 if(position){const view=overview?graph:scroll;view.scrollTop=position.top;view.scrollLeft=position.left}
 else if(!source)here()
 if(board.running){
  const watch=window.setInterval(()=>{
   if(!root.isConnected||!modal().open){clearInterval(watch);return}
   render()
   if(!board.running)clearInterval(watch)
  },600)
  modal().addEventListener('close',()=>clearInterval(watch),{once:true})
 }
}