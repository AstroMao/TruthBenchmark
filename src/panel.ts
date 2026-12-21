import {liveView} from './live'
import {scheduleLabel} from './community/rank.mjs'
import {LiveMetrics} from './metrics'
import {invoke} from '@tauri-apps/api/core'
import {Attempt,color,counted,Detail,langSource,Line,Mode,number as num,Pack,score} from './domain'
import {$,esc,t,ko,btn,verdict,icon} from './ui'
type Ref={line:Line,idx:number,rep:number,content:Detail}
type Options={lines:Line[],idx:number,pack:Pack,mode:Mode,active:Ref[],clickModel:(n:number)=>void}
function row(name:string,value:string){return '<div class="metric"><span>'+esc(name)+'</span><b>'+esc(value)+'</b></div>'}
function time(ms?:number|null){return ms==null?'—':ms>=1000?num(ms/1000,2)+' s':num(ms)+' ms'}
const label=(a:Line)=>a.run.label==='Official NVFP4'?t('공식 NVFP4','Official NVFP4'):a.run.label
const unattempted=()=>t('풀지 않음','Not attempted')
const empty=()=>t('내용 없음','No content')
function phase(a?:Attempt){
 if(a?.status!=='running')return ''
 if(a.note==='채점 중'||a.note==='Grading')return t('채점 중','Grading')
 if(a.note==='저장 중'||a.note==='Saving')return t('저장 중','Saving')
 return ''
}
export class Inspector {
 tab='questions'
 selected=0
 rep=-1
 gen=0
 previous=''
 expanded=false
 scope='total'
 trends=new LiveMetrics()
 private answerKey=''
 private live?:Detail
 reset(){this.gen++;this.answerKey='';this.live=undefined;this.rep=-1}
 draw(s:Options,force=false){
  const {lines,idx,pack,mode}=s
  const panel=$('#asideBody')
  if(!panel||!lines.length||!pack.items[idx]){
   this.reset()
   panel?.replaceChildren()
   return
  }
  if(!lines[this.selected])this.selected=0
  const base=JSON.stringify([this.tab,pack.hash,idx,ko,mode,lines.map(x=>[x.run.id,x.run.label])])
  if(this.tab==='questions'){
   this.questions(s,panel,base)
   return
  }
  const key=[base,this.scope,lines.map(x=>x.items.reduce((n,r)=>n+r.filter(counted).length,0)).join('-'),lines.map(x=>x.items[idx].map(r=>r.status).join(',')).join()].join(':')
  if(!force&&key===this.previous&&$('#trendBox')){
   this.trends.render($('#trendBox'),lines,mode,idx,false);return
  }
  const oldScroll=panel.scrollTop
  const same=key===this.previous
  this.gen++
  this.previous=key
  const buckets=lines.map(x=>(this.scope==='total'?x.items:[x.items[idx]]).flatMap(v=>v.slice(0,mode.count)).filter(counted))
  const speed=(b:Attempt[])=>{const usable=b.filter(x=>x.decode_tps&&x.tokens);return usable.length?usable.reduce((s,x)=>s+x.tokens!,0)/usable.reduce((s,x)=>s+x.tokens!/x.decode_tps!,0):null}
  const max=Math.max(1,...buckets.map(b=>speed(b)??0))
  panel.innerHTML='<section id="trendBox" class="box"></section><div class="flow sectionHead"><button class="tiny '+(this.scope==='total'?'active':'bare')+'" id="total">'+t('전체 기록','All results')+'</button><button class="tiny '+(this.scope==='one'?'active':'bare')+'" id="one">'+t('선택 문항','This question')+' · '+(idx+1)+'</button></div>'+lines.map((x,i)=>{
   const bucket=buckets[i],d=speed(bucket)
   const median=(k:keyof Attempt)=>{const u=bucket.map(v=>v[k]).filter((v):v is number=>typeof v==='number').sort((a,b)=>a-b);return u.length?(u[(u.length-1)>>1]+u[u.length>>1])/2:null}
   const sum=(k:string)=>bucket.reduce((s,a)=>s+Number(a.more?.[k]||0),0)
   const accepted=sum('draft_accepted'),proposed=sum('draft_proposed')
   const tk=bucket.filter(v=>v.tokens!=null)
   const pf=median('prefill_tps')
   const colorCode=color(x,i)
   return `<section class="box" style="--c:${colorCode}"><div class="sectionHead"><span class="name" style="color:var(--c)">${esc(label(x))}</span><small>${num(bucket.length)}${t('건',' runs')}</small></div>${d!=null?'<div class="bigNum">'+num(d,1)+'<small>tok/s · '+t('디코드','Decode')+'</small></div><div class="meter"><b style="width:'+d/max*100+'%"></b></div>':''}
   ${row(t('요청 방식','Request schedule'),scheduleLabel(x.run.settings,t))}
   ${row(t('생성 토큰 합계','Generated tokens'),tk.length?num(tk.reduce((s,a)=>s+a.tokens!,0)):'—')}
   ${row(t('정답 · 오답 · 한도','Correct · Wrong · Limit'),['pass','fail','limit'].map(k=>bucket.filter(a=>a.status===k).length).join(' / '))}
   ${row(t('프리필 중앙값','Median prefill'),pf==null?'—':num(pf,1)+' tok/s')}
   ${row(t('첫 출력 중앙값','Median first output'),time(median('first_ms')))}
   ${row(t('응답 시간 중앙값','Median latency'),time(median('elapsed_ms')))}
   ${proposed?row(t('초안 수락률','Draft acceptance'),num(100*accepted/proposed,1)+'%')+row(t('채택 / 제안','Accepted / offered'),num(accepted)+' / '+num(proposed)):''}
   ${d!=null?'<div class="hint">'+t('디코드 기준','Decode source')+' · '+esc([...new Set(bucket.filter(a=>a.decode_tps).map(a=>a.source))].join(' / '))+'</div>':''}</section>`
  }).join('')+'<p class="hint">'+t('— 는 기록에 없는 측정값입니다.','— indicates a measurement was unavailable.')+'</p>'
  this.trends.cursor=null
  this.trends.render($('#trendBox'),lines,mode,idx,true)
  $('#total').onclick=()=>{this.scope='total';this.draw(s)}
  $('#one').onclick=()=>{this.scope='one';this.draw(s)}
  panel.scrollTop=same?oldScroll:0
 }
 private questions(s:Options,panel:HTMLElement,key:string){
  const {lines,idx,pack,mode}=s, q=pack.items[idx]
  // Keep the question, scroll position and focused model button across live updates.
  if(key!==this.previous||!panel.querySelector('#prompt')){
   this.previous=key
   this.answerKey=''
   this.live=undefined
   panel.innerHTML=`<div class="overline">${esc(langSource(q,idx,ko))}</div><div class="qTitle">${esc(ko?q.ko:q.en)}</div>
    <div class="qa ${this.expanded?'open':''}" id="prompt">${esc(q.prompt)}</div><div class="flow"><button id="expandQ" class="tiny bare"></button>${btn('copyQ','Copy',t('질문 복사','Copy question'))}</div>
    <div class="answers">${lines.map((x,i)=>`<button data-answer="${i}" style="--c:${color(x,i)}"><span class="name"><i class="dot"></i><span class="clip">${esc(label(x))}</span></span><span class="row"><small></small><span class="verdict"></span></span></button>`).join('')}</div>
    <div class="flow answerHeader"><h3>${t('답변과 채점','Answer & grading')}</h3><small>${esc(q.grader)}</small></div>
    <div class="attempts"></div>
    <div class="evidence" id="judge"></div>
    <div id="scrubAnswer" hidden></div>
    <details id="reason" hidden><summary>${t('추론 보기','Reasoning')}</summary><div class="qa" id="think"></div></details>
    <div id="answer" class="qa answer"></div>`
   const prompt=$('#prompt'),expand=$('#expandQ'),copy=$('#copyQ')
   const caption=()=>{expand.innerHTML=(this.expanded?t('접기','Collapse'):t('질문 펼치기','Full question'))+icon(this.expanded?'ChevronUp':'ChevronDown',14)}
   caption()
   expand.onclick=()=>{this.expanded=!this.expanded;prompt.classList.toggle('open',this.expanded);caption()}
   copy.onclick=async()=>{await navigator.clipboard.writeText(q.prompt);copy.innerHTML=icon('Check')}
   panel.scrollTop=0
  }
  const top=panel.scrollTop
  const active=s.active.filter(p=>p.idx===idx&&p.rep<mode.count)
  panel.querySelectorAll<HTMLElement>('[data-answer]').forEach((el,i)=>{
   const line=lines[i], row=line.items[idx], v=score(row,mode)
   const slot=active.find(p=>p.line===line)
   const missing=!slot&&!row.slice(0,mode.count).some(a=>a&&a.status!=='waiting')
   const status=slot?'running':v.status
   const badge=el.querySelector<HTMLElement>('.verdict')!, count=el.querySelector('small')!
   const text=missing?unattempted():phase(slot&&row[slot.rep])||verdict(status)
   const tokens=missing?'':num(v.tokens)
   el.classList.toggle('chosen',this.selected===i)
   el.setAttribute('aria-pressed',String(this.selected===i))
   if(count.textContent!==tokens)count.textContent=tokens
   if(badge.textContent!==text||!badge.classList.contains(status)){
    badge.className='verdict '+status;badge.textContent=text
   }
   el.onclick=()=>{this.selected=i;this.rep=-1;s.clickModel(this.selected)}
  })
  const line=lines[this.selected], row=line.items[idx].slice(0,mode.count)
  const slot=active.find(p=>p.line===line)
  let last=-1
  row.forEach((a,i)=>{if(a&&a.status!=='waiting')last=i})
  if(!row[this.rep]||row[this.rep].status==='waiting')this.rep=-1
  const rep=this.rep<0?(slot?.rep??last):this.rep
  const a=row[rep]?liveView(row[rep]):undefined, detail=slot?.rep===rep?slot.content:undefined
  const attempts=panel.querySelector<HTMLElement>('.attempts')!
  const buttons=row.map((v,j)=>v&&v.status!=='waiting'?'<button class="'+(j===rep?'on':'')+'" data-rep="'+j+'">'+(j+1)+t('회','')+' <span class="'+v.status+'">'+esc(phase(v)||verdict(v.status))+'</span></button>':'').join('')
  if(attempts.innerHTML!==buttons)attempts.innerHTML=buttons
  attempts.querySelectorAll<HTMLElement>('[data-rep]').forEach(el=>el.onclick=()=>{this.rep=Number(el.dataset.rep);this.draw(s)})
  const note=a&&(!ko&&a.note_en?a.note_en:a.note), stage=phase(a)
  const judge=a?[
   stage||verdict(a.status),a.tokens!=null?num(a.tokens)+' '+t('토큰','tokens'):'',
   a.seed!=null?'Seed '+a.seed:'',a.first_ms!=null?'TTFT '+time(a.first_ms):'',
   a.decode_tps!=null?num(a.decode_tps,1)+' tok/s':''
  ].filter(Boolean).join('  ·  ')+(note&&!stage?'\n'+note:''):detail?verdict('running'):unattempted()
  if($('#judge').textContent!==judge)$('#judge').textContent=judge
  this.showAnswer(line.run.id,idx,rep,a,detail)
  // A shorter answer can clamp the scroll range even when the prompt stays mounted.
  if(top>0&&panel.scrollTop<top){
   const answer=$('#answer')
   const height=answer.offsetHeight+top-panel.scrollTop
   answer.style.minHeight=Math.min(height,panel.clientHeight)+'px'
   panel.scrollTop=top
  }
 }
 private showAnswer(id:string,idx:number,rep:number,a:Attempt|undefined,detail?:Detail){
  const key=JSON.stringify([id,idx,rep,a?.status])
  if(key===this.answerKey&&detail===this.live){
   if(detail)this.stream(detail)
   return
  }
  const current=++this.gen
  const committed=this.live&&!detail&&a&&counted(a)&&this.answerKey===JSON.stringify([id,idx,rep,'running'])
  this.answerKey=key
  this.live=detail
  const answer=$('#answer'),reason=$<HTMLDetailsElement>('#reason'),scrub=$('#scrubAnswer')
  const valid=()=>current===this.gen&&answer.isConnected
  const clear=()=>{
   reason.open=false;reason.hidden=true
   $('#think').textContent=''
   scrub.hidden=true;scrub.replaceChildren()
   answer.textContent=empty()
  }
  answer.style.minHeight=''
  scrub.parentElement?.querySelector('[data-public-grade]')?.remove()
  if(!committed)clear()
  if(detail){this.stream(detail);return}
  if(!a||a.status==='waiting'||a.status==='running')return
  if(a.published){
   const {detail:shared,regrade}=a.published
   if(!shared){answer.textContent=t('답변 비공개','Answer not shared');return}
   this.stream(shared);this.timeline(shared)
   if(regrade){
    const button=document.createElement('button')
    button.className='tiny';button.textContent=t('다시 채점','Regrade locally')
    button.onclick=async()=>{
     button.disabled=true
     try{button.textContent=await regrade()}catch(e){button.textContent=String(e);button.disabled=false}
    }
    scrub.after(button);button.dataset.publicGrade=''
   }
   return
  }
  if(!committed)answer.textContent=t('불러오는 중…','Loading…')
  invoke<Detail|null>('load_detail',{id,idx,rep}).then(d=>{
   if(!valid())return
   if(d){this.stream(d);this.timeline(d)}
   else clear()
  }).catch(e=>{if(valid()){clear();answer.textContent=String(e)}})
 }
 timeline(d:Detail){
  const points=d.points, holder=$('#scrubAnswer')
  if(!holder||!points||points.length<2)return
  const end=points[points.length-1][0]
  if(!Number.isFinite(end)||end<=0)return
  holder.hidden=false
  holder.innerHTML='<label>'+t('답변 재생 위치','Response position')+' <output></output></label><input type="range" min="0" step="1" aria-label="'+t('답변 재생 위치','Response position')+'">'
  const slider=holder.querySelector('input')!, clock=holder.querySelector('output')!
  slider.max=String(end);slider.value=String(end)
  clock.textContent=time(end)
  slider.oninput=()=>{
   if(!slider.isConnected)return
   const at=Number(slider.value)
   let left=0,right=points.length
   while(left<right){
    const middle=(left+right)>>>1
    if(points[middle][0]<=at)left=middle+1;else right=middle
   }
   const p=points[left-1]
   clock.textContent=time(at)+' / '+time(end)
   this.stream(at>=end?d:{text:d.text.slice(0,p?.[1]??0),reasoning:d.reasoning.slice(0,p?.[2]??0)})
  }
 }
 stream(d:Detail){
  const answer=$('#answer'),think=$('#think'),reason=$<HTMLDetailsElement>('#reason')
  if(!answer||!think||!reason)return
  if(d.reasoning){
   if(reason.hidden&&!d.text)reason.open=true
   reason.hidden=false
   if(think.textContent!==d.reasoning){
    const pinned=think.scrollHeight-think.clientHeight-think.scrollTop<30
    think.textContent=d.reasoning
    if(pinned)think.scrollTop=think.scrollHeight
   }
  }else{reason.hidden=true;think.textContent=''}
  const text=d.text||empty()
  if(answer.textContent!==text)answer.textContent=text
 }
}
