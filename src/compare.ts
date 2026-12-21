import {invoke} from '@tauri-apps/api/core'
import type {Board} from './board'
import {color,counted,Detail,langSource,number as num,score,modeName,palette} from './domain'
import {$,btn,dialog,esc,icon,ko,modal,t,verdict} from './ui'

type Filter='split'|'limit'|'wrong'|'all'
const stamp=(s:string)=>'<span class="verdict '+s+'">'+verdict(s)+'</span>'

type External={projects:string[],m:number,rep?:number,back:()=>void}
export function compareAnswers(board:Board,external?:External){
 board.pause()
 const {pack,lines,mode}=board
 let idx=board.idx,active:Filter=external?'all':'split',term='',filtered:number[]=[]
 const reps=new Map<number,number>(), versions=new Map<number,number>()
 const getView=(m:number,i:number)=>{
  const row=lines[m].items[i],rep=external?.rep
  return rep===undefined?score(row,mode):{status:row[rep]?.status??'waiting'}
 }
 const scores=(i:number)=>lines.map((_,m)=>getView(m,i))
 const split=(ss:string[])=>ss.includes('pass')&&ss.includes('fail')
 const status=(i:number)=>scores(i).map(v=>v.status)
 const options:[Filter,string][]=[['split',t('정답이 갈린 문항','Split decisions')],['wrong',t('오답 포함','With errors')],['limit',t('한도 초과 포함','Token limits')],['all',t('전체 문항','All questions')]]
 if(lines.length<2||!pack.items.some((_,i)=>split(status(i))))active='all'
 dialog(t('답변 비교','Compare answers'),`<div class="inspection">
  <aside><div class="reviewFilters">
   ${external?'<button class="tiny" id="backToTokens">'+icon('ArrowLeft',14)+' '+t('토큰 비교로','Back to tokens')+'</button>':''}
   <select id="showWhich" aria-label="${t('결과 필터','Result filter')}">${options.map(([k,label])=>'<option value="'+k+'" '+(k===active?'selected':'')+'>'+label+'</option>').join('')}</select>
   <input id="reviewSearch" type="search" placeholder="${t('번호 · 질문 검색','Number or question')}">
   <div class="flow"><small id="reviewCount"></small><div class="row">${btn('revPrev','ChevronLeft',t('이전','Previous'))}${btn('revNext','ChevronRight',t('다음','Next'))}</div></div>
  </div><div class="questionIndex"></div></aside>
  <section class="reviewPage"><div id="reviewHead"></div><div id="columns"></div></section>
 </div>`,'review')
 const index=$('.questionIndex'),columns=$('#columns'),head=$('#reviewHead')
 if(external)$('#backToTokens').onclick=external.back
 const matches=(i:number)=>{
  const ss=status(i)
  return active==='all'||(active==='split'?split(ss):ss.includes(active==='limit'?'limit':'fail'))
 }
 function renderColumn(m:number){
  const line=lines[m],cell=columns.children[m] as HTMLElement
  if(!cell)return
  const view=getView(m,idx)
  const records=line.items[idx].slice(0,mode.count).filter(a=>a&&(external?.rep===undefined||a.rep===external.rep))
  const a=records.find(v=>v.rep===reps.get(m))||records.find(v=>v.status===view.status)||records.find(counted)||records[0]
  if(a)cell.dataset.attempt=String(a.rep)
  const label=ko&&line.run.label==='Official NVFP4'?'공식 NVFP4':line.run.label
  const count=records.filter(counted).length,passed=records.filter(x=>x.status==='pass').length
  const detail=board.active.find(v=>v.line===line&&v.idx===idx&&v.rep===a?.rep)?.content
  const serial=(versions.get(m)||0)+1
  versions.set(m,serial)
  cell.style.setProperty('--series',external?palette[m%palette.length]:color(line,m))
  cell.innerHTML=`<div class="colHeading">${external?'<small class="projectSource">'+esc(external.projects[m])+'</small>':''}<div class="flow"><strong>${esc(label)}</strong>${stamp(view.status)}</div>
   <div class="flow"><small>${esc(modeName(mode))} · ${t('정답 ','Passed ')}${passed} / ${count}</small>
   ${records.length?'<select class="rep" aria-label="'+esc(label)+'">'+records.map(v=>'<option value="'+v.rep+'" '+(v===a?'selected':'')+'>'+(v.rep+1)+t('회','')+' · '+verdict(v.status)+'</option>').join('')+'</select>':''}</div></div>
   <div class="grounds"><div class="flow"><b>${t('채점 근거','Grading evidence')}</b><small>${esc(pack.items[idx].grader)}</small></div><p>${esc(a?(!ko&&a.note_en?a.note_en:a.note)||verdict(a.status):t('아직 채점하지 않았습니다.','Not graded yet.'))}</p></div>
   <div class="flow answerLabel"><b>${t('모델 답변','Response')}</b><small>${a?.tokens!=null?num(a.tokens)+t(' 토큰',' tokens'):''}</small></div>
   <div class="reviewText"><div class="written"></div><details hidden><summary>${t('추론 보기','Reasoning')}</summary><div class="thoughts"></div></details></div>`
  const choose=cell.querySelector<HTMLSelectElement>('.rep')
  if(choose)choose.onchange=()=>{reps.set(m,+choose.value);renderColumn(m)}
  const show=(d:Detail|null)=>{
   if(!cell.isConnected||versions.get(m)!==serial)return
   cell.querySelector<HTMLElement>('.written')!.textContent=d?.text||(d?t('최종 답변 없음','No final answer'):t('답변 원문이 저장되지 않았습니다.','Response text not saved.'))
   if(d?.reasoning){
    const fold=cell.querySelector('details')!
    fold.hidden=false;fold.open=!d.text
    cell.querySelector<HTMLElement>('.thoughts')!.textContent=d.reasoning
   }
  }
  if(!a){
   cell.querySelector<HTMLElement>('.written')!.textContent=t('내용 없음','No response')
   return
  }
  if(a.published){
   show(a.published.detail??{text:t('답변 비공개','Answer not shared'),reasoning:''})
   return
  }
  if(detail){show(detail);return}
  cell.querySelector<HTMLElement>('.written')!.textContent=t('불러오는 중…','Loading…')
  invoke<Detail|null>('load_detail',{id:line.run.id,idx,rep:a.rep}).then(show).catch(e=>{
   if(cell.isConnected&&versions.get(m)===serial)cell.querySelector<HTMLElement>('.written')!.textContent=String(e)
  })
 }
 function focus(i:number,scroll=true){
  idx=i;reps.clear()
  index.querySelectorAll('button').forEach(b=>b.classList.toggle('chosen',Number(b.dataset.review)===idx))
  if(scroll)index.querySelector('.chosen')?.scrollIntoView({block:'nearest'})
  $<HTMLButtonElement>('#revPrev').disabled=filtered.indexOf(idx)<=0
  $<HTMLButtonElement>('#revNext').disabled=idx<0||filtered.indexOf(idx)>=filtered.length-1
  columns.replaceChildren()
  if(i<0){
   head.textContent=t('조건에 맞는 문항이 없습니다.','No questions match this filter.')
   return
  }
  const q=pack.items[i]
  head.innerHTML=`<div class="flow"><div class="overline">#${i+1} &nbsp; / &nbsp; ${esc(langSource(q,i,ko))}</div><button id="atBoard" class="tiny bare">${icon('ArrowUpRight',15)} ${t('보드에서 열기','Open on board')}</button></div><h3>${esc(ko?q.ko:q.en)}</h3><div class="reviewPrompt">${esc(q.prompt)}</div>`
  if(external)$('#atBoard').remove()
  else $('#atBoard').onclick=()=>{modal().close();board.openTarget({kind:'history',m:board.panel.selected,idx:i})}
  columns.style.setProperty('--cols',String(lines.length))
  lines.forEach((_,m)=>{columns.append(document.createElement('section'));renderColumn(m)})
  if(external)columns.children[external.m]?.scrollIntoView({block:'nearest',inline:'nearest'})
 }
 function refresh(){
  filtered=pack.items.map((_,i)=>i).filter(i=>matches(i)&&(!term||[String(i+1),pack.items[i].ko,pack.items[i].en,pack.items[i].source,pack.items[i].prompt].some(x=>x?.toLocaleLowerCase().includes(term))))
  $('#reviewCount').textContent=num(filtered.length)+' / '+num(pack.items.length)+t('문항',' questions')
  index.innerHTML=filtered.map(i=>{
   const q=pack.items[i]
   return '<button type="button" data-review="'+i+'"><span class="flow"><b>#'+String(i+1).padStart(3,'0')+'</b><span class="vote">'+status(i).map((s,m)=>'<i class="'+s+'" title="'+esc(lines[m].run.label)+' · '+verdict(s)+'">'+(s==='pass'?'✓':s==='fail'?'×':s==='limit'?'Ⅱ':'·')+'</i>').join('')+'</span></span><span class="reviewTitle">'+esc(ko?q.ko:q.en)+'</span></button>'
  }).join('')
  focus(filtered.includes(idx)?idx:filtered[0]??-1)
 }
 index.onclick=e=>{const b=(e.target as HTMLElement).closest<HTMLElement>('[data-review]');if(b)focus(Number(b.dataset.review),false)}
 $('#revPrev').onclick=()=>focus(filtered[filtered.indexOf(idx)-1])
 $('#revNext').onclick=()=>focus(filtered[filtered.indexOf(idx)+1])
 $('#showWhich').onchange=e=>{active=(e.target as HTMLSelectElement).value as Filter;refresh()}
 $('#reviewSearch').oninput=e=>{term=(e.target as HTMLInputElement).value.trim().toLocaleLowerCase();refresh()}
 refresh()
 if(board.running){
  let key=''
  const watch=window.setInterval(()=>{
   if(!index.isConnected||!modal().open){clearInterval(watch);return}
   const now=lines.map(l=>l.items.map(row=>row.map(a=>a.status).join(',')).join('/')).join('|')
   if(now!==key&&key){
    const next=pack.items.some((_,i)=>matches(i)!==filtered.includes(i))
    if(next&&!term||idx<0&&!term)refresh()
    else if(idx>=0)lines.forEach((_,i)=>{if(columns.children[i]?.querySelector('.verdict.running')||columns.children[i]?.querySelector('.verdict.waiting'))renderColumn(i)})
   }
   key=now
   if(idx>=0)lines.forEach((line,m)=>{
    const live=board.active.find(v=>v.line===line&&v.idx===idx)
    if(!live||String(live.rep)!==(columns.children[m] as HTMLElement|undefined)?.dataset.attempt)return
    const cell=columns.children[m]
    if(!cell)return
    cell.querySelector('.written')!.textContent=live.content.text
    if(live.content.reasoning){cell.querySelector('details')!.hidden=false;cell.querySelector('.thoughts')!.textContent=live.content.reasoning}
   })
   if(!board.running)clearInterval(watch)
  },500)
 }
}