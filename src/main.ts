import {scheduleLabel} from './community/rank.mjs'
import './style.css'
import {offerOnRanking,startCommunity,communityRanks,publicAttempts,useRankingSettings,type PublishedResult} from './community'
import {prepareLibrary} from './bootstrap'
import {Hub} from './hub'
import {startUpdates} from './updates'
import {invoke} from '@tauri-apps/api/core'
import {Board} from './board'
import {Session,setup} from './session'
import {archive,Attempt,remaining,group,modeName,Mode,Pack,quick,Run,standard} from './domain'
import {$,btn,custom,dialog,esc,icon,ko,language,mark,modal,t,toast} from './ui'
import {saveVideo, exportJob, progress} from './videoDialog'
import {compareTokens} from './tokenCompare'
import {compareAnswers} from './compare'
import './workbench.css'
let pack:Pack,board:Board,session:Session,records:Run[]=[],hub:Hub
const list=async()=>{records=await invoke<Run[]>('list_runs');return records}
const selected=()=>board.lines.map(x=>x.run.id)
let ranking:{local:Board,entries:PublishedResult[],list:HTMLElement,scroll:number,lang:boolean}|undefined
async function openRankingBoard(entries:PublishedResult[],valid:()=>boolean){
 if(!entries.length||ranking||board.running||exportJob)return
 const hash=entries[0].record.header.pack
 const questions=hub.pack.hash===hash?hub.pack:await invoke<Pack>('get_pack',{hash})
 if(!valid())return
 if(questions.hash!==hash||questions.items.length!==200)throw Error(t('Truth 200 문제집을 확인하세요.','Check the Truth 200 question pack.'))
 const same=new Set(entries.map(e=>e.record.header.profile.name)).size===1
 const names=entries.map(({record:{header:{profile:p}}})=>[same&&p.quant?'':p.name,p.quant,p.bpw?p.bpw.toFixed(2)+' bpw':''].filter(Boolean).join(' · '))
 const lines=entries.map((entry,i)=>{
  const {issue,header:h}=entry.record
  const label=names[i]+(names.indexOf(names[i])!==names.lastIndexOf(names[i])?' #'+issue:'')
  return group({id:'community-'+issue,label,model:h.profile.name,created:0,pack:hash,mode:h.mode,settings:h.settings,imported:true},publicAttempts(entry),200)
 })
 const list=$('#communityRanks')
 ranking={local:board,entries,list,scroll:list.scrollTop,lang:ko}
 const mode=lines.map(l=>l.run.mode).reduce((a,b)=>a.count>=b.count?a:b)
 board=new Board(questions,lines,mode);pack=questions;board.pos=200
 modal().close();list.remove()
 try{mount()}catch(error){await home();toast(String(error))}
}
function rankInfo(i:number){
 if(!ranking)return ''
 const {user,issue,header:{profile:p,app}}=ranking.entries[i].record
 const bytes=p.file?.bytes??p.sizeBytes
 const description=['@'+user,'#'+issue,'v'+app,p.engine,p.hardware?.gpu,bytes?(bytes/1e9).toFixed(2)+' GB':''].filter(Boolean).join(' · ')
 return '<p>'+esc(description)+'</p>'+(p.file?'<details><summary>'+t('파일 정보','File details')+'</summary><code style="overflow-wrap:anywhere">SHA-256 '+esc(p.file.sha)+'</code></details>':'')+
 '<button class="tiny" data-recipe="'+i+'">'+t('다음 벤치에 설정 적용','Use settings for next run')+'</button>'
}
async function openRecords(ids:string[],mode?:Mode){
 pack=hub.pack;board.pack=pack;board.projectId=hub.current?.id
 const picked=ids.map(id=>records.find(x=>x.id===id)).filter((v):v is Run=>!!v&&v.pack===pack.hash)
 const lines=await Promise.all(picked.map(async r=>group(r,await invoke<Attempt[]>('load_attempts',{id:r.id}),pack.items.length)))
 board.pause(); board.lines=lines;board.mode=mode??(lines.every(l=>l.run.archive)?archive:(lines[0]?.run.mode||quick))
 if(board.mode.kind==='archive'&&!lines.every(l=>l.run.archive))board.mode=quick
 board.panel.selected=0;board.pos=pack.items.length;board.pinned=false;board.panel.tab='questions';mount()
}
async function library(){
 board.pause()
 await list();records=records.filter(r=>r.pack===pack.hash)
 dialog(t('실행 기록','Run library'),`<section class="stack padded history"><div class="flow"><p class="note">${t('선택한 기록이 같은 문항 순서로 재생됩니다.','Selected runs play back in question order.')}</p><button id="import" class="tiny">${icon('Upload',14)} .truth ${t('불러오기','Import')}</button></div>
 ${records.map((r,i)=>`<div class="box row"><label class="check grow"><input type="checkbox" value="${i}" ${selected().includes(r.id)?'checked':''}><span class="grow"><strong>${esc(r.label)}</strong><br>${esc(modeName(r.mode))} · ${esc(scheduleLabel(r.settings,t))} &nbsp; · &nbsp; ${new Date(r.created).toLocaleString(ko?'ko-KR':'en-US')}<br>${esc(r.model)}${r.archive?' · '+t('기존 집계','Historical'):''}</span></label><button class="icon share" data-row="${i}" title="${t('원문 없이 공유 기록 저장','Share without original text')}">${icon('Download')}</button></div>`).join('')||'<p>'+t('저장된 기록이 없습니다.','No saved runs.')+'</p>'}
 <div class="flow"><button class="bare" id="clear">${t('선택 해제','Clear selection')}</button><button class="primary" id="open">${icon('Layers')}${t('선택한 기록 비교','Compare selection')}</button></div><div id="libStatus" class="hint"></div></section>`)
 const status=$('#libStatus')
 $('#clear').onclick=()=>document.querySelectorAll<HTMLInputElement>('.history input').forEach(x=>x.checked=false)
 $('#open').onclick=async()=>{
  const ids=Array.from(document.querySelectorAll<HTMLInputElement>('.history input:checked')).map(el=>records[+el.value].id)
  if(!ids.length){status.textContent=t('실행 기록을 선택하세요.','Select one or more runs.');return}
  try{await openRecords(ids,board.mode.kind==='archive'&&!ids.every(id=>records.find(r=>r.id===id)?.archive)?quick:board.mode);modal().close()}catch(e){status.textContent=String(e)}
 }
 document.querySelectorAll<HTMLElement>('.share').forEach(el=>el.onclick=async()=>{
  try{if(await invoke('export_record',{id:records[Number(el.dataset.row)].id}))status.textContent=t('판정과 측정값을 저장했습니다.','Saved scores and measurements.')}catch(e){status.textContent=String(e)}
 })
 $('#import').onclick=async()=>{try{const id=await invoke<string|null>('import_record',{pack:pack.hash});if(id){await library();let n=records.findIndex(x=>x.id===id);if(n>=0)$<HTMLInputElement>('.history input[value="'+n+'"]').checked=true}}catch(e){status.textContent=String(e)}}
}
function inferenceSummary(run:Run){
 const s=run.settings
 if(!s)return '<small>'+t('추론 설정 기록 없음','Inference settings not recorded')+'</small>'
 const x=s.extra??{},kwargs=x.chat_template_kwargs as Record<string,unknown>|undefined
 const flag=kwargs?.enable_thinking
 const fallback=t('서버 기본','Server default')
 const rows=[
  [t('생각 모드','Thinking'),flag===true?t('켜기','On'):flag===false?t('끄기','Off'):fallback],
  [t('추론 강도','Reasoning effort'),x.reasoning_effort??fallback],
  [t('최대 토큰','Max tokens'),x.max_completion_tokens??s.max_tokens],
  [t('기본 시드','Base seed'),x.seed===null||x.seed===false?t('생략','Omitted'):s.seed],
  ['Temperature',s.temperature],['Top P',s.top_p],['Top K',x.top_k??fallback],['Min P',x.min_p??fallback]
 ]
 return '<div class="inferSummary">'+rows.map(([k,v])=>'<small>'+esc(k)+'<b>'+esc(v??'—')+'</b></small>').join('')+'</div>'+
  '<details><summary>'+t('전체 설정','All settings')+' · JSON</summary><pre>'+esc(JSON.stringify(s,null,2))+'</pre></details>'
}
function settings(){
 dialog(t('실행 설정','Run settings'),`<div class="padded stack"><div class="flow"><h3>${esc(pack.name)} · ${esc(modeName(board.mode))}</h3>${ranking||board.running||exportJob?'':'<button class="tiny" id="setInference">'+icon('Settings2',15)+t('새 벤치 추론 설정','New run settings')+'</button>'}</div>
 ${board.lines.map((l,i)=>`<div class="box"><div class="sectionHead">${esc(l.run.label)} <small>${esc(modeName(l.run.mode))} · ${esc(scheduleLabel(l.run.settings,t))}</small></div><p class="note">${esc(l.run.model)}</p>
 ${inferenceSummary(l.run)}${rankInfo(i)}
 ${l.error?'<p class="errorMsg">'+esc(l.error)+'</p>':''}</div>`).join('')}
 <p class="hint">${t('문제팩','Question pack')} · ${esc(pack.hash.slice(0,16))} · ${pack.items.length}${t('문항',' questions')}</p></div>`)
 if(ranking)modal().querySelectorAll<HTMLButtonElement>('[data-recipe]').forEach(b=>b.onclick=()=>useRankingSettings(ranking!.entries[Number(b.dataset.recipe)].record))
 if($('#setInference'))$('#setInference').onclick=()=>setup(session,false)
}
function save(){saveVideo(board)}
async function home(){
 if(board.running||exportJob)return
 if(ranking){
  const {local,list:previous,scroll,lang}=ranking
  board.dispose();board=local;pack=local.pack;ranking=undefined
  hub.show();communityRanks(openRankingBoard,lang===ko?previous:undefined)
  if(lang===ko)previous.scrollTop=scroll
  return
 }
 board.pause();board.panel.gen++;await list();await hub.load();hub.show()
}
function mount(){
 language(ko)
 const open=board.lines.length>0
 $('#app').innerHTML=`<header><button class="bare" id="home" ${board.running||exportJob?'disabled':''}>${icon('ArrowLeft',16)} ${ranking?t('랭킹','Rankings'):t('프로젝트','Projects')}</button>
 <div class="sep"></div><button id="main" class="bare active backHome">${mark}<span class="clip">${esc(ranking?t('커뮤니티 벤치','Community benchmark'):hub.current?.name||'Truth Benchmark')}</span></button>
 <button id="library" class="bare">${icon('Library')}${t('실행 기록','Library')}</button>
 <div class="tools"><button id="lang" class="bare">${icon('Globe2',16)}${ko?'EN':'한국어'}</button><div class="sep"></div>
 <button id="export" ${!open?'disabled':''}>${icon('Video')}${progress||t('영상 저장','Export video')}</button>
 <button id="new" class="primary">${icon('Link2',17)}${t('서버 연결 · 실행','Connect & run')}</button></div></header>
 <div id="workspace" class="workspace"></div>`
 $('#home').onclick=()=>home().catch(toast)
 $('#library').onclick=()=>library().catch(toast)
 $('#new').onclick=()=>setup(session,board.lines.some(l=>!l.run.archive&&l.run.settings&&!(l.run as Run&{imported?:boolean}).imported&&remaining(l.items,board.mode.count).total>0))
 $('#export').onclick=save
 $('#main').onclick=()=>{if(open)$('#follow').click()}
 $('#lang').onclick=()=>{language(!ko);mount()}
 if(!ranking)hub.sync(selected(),board.mode)
 if(open){
  board.mount();$('#params').onclick=settings
  if(ranking){
   for(const id of ['new','library']){
    const button=$<HTMLButtonElement>('#'+id)
    button.style.display='none';button.disabled=true;button.onclick=null
   }
   const select=$<HTMLSelectElement>('#mode')
   select.disabled=true
   const mixed=board.lines.some(l=>l.run.mode.need!==board.mode.need||l.run.mode.count!==board.mode.count)
   select.selectedOptions[0].textContent=mixed?t('기록별 기준','Per run'):board.mode.kind==='quick'?t('빠른 평가','Quick'):board.mode.kind==='standard'?t('표준 평가','Standard'):modeName(board.mode)
  }
  $('#tokensCompare').onclick=()=>compareTokens(board)
  $('#compare').onclick=()=>compareAnswers(board)
 }
 else{
  $('#workspace').className='emptyProject'
  $('#workspace').innerHTML=`<section><div class="overline">${esc(pack.name)} &nbsp; / &nbsp; ${esc(modeName(board.mode))}</div>
   <h1>${esc(hub.current?.name||pack.name)}</h1>
   <div class="areas">${packAreas(pack)}</div>
   <div class="row"><button id="connect" class="primary">${icon('Link2')}${t('서버 연결 · 실행','Connect & run')}</button><button id="browse">${icon('Library')}${t('기존 기록 가져오기','Use saved results')}</button></div></section>`
  $('#connect').onclick=()=>setup(session,false);$('#browse').onclick=()=>library().catch(toast)
 }
}
function packAreas(p:Pack){
 const areas=new Map<string,number>()
 for(const q of p.items)areas.set(q.category,(areas.get(q.category)||0)+1)
 const labels:Record<string,string>={math:t('수학','Math'),code:t('코딩','Coding'),reason:t('과학 추론','Science'),ifeval:t('지시 이행','Instructions')}
 return [...areas].map(([cat,n])=>'<div>'+esc(p.kind==='truth200'?labels[cat]||cat:cat)+'<small>'+n+t('문항',' questions')+'</small></div>').join('')
}
async function init(){
 pack=await prepareLibrary()
 void startCommunity().catch(e=>toast(e))
 board=new Board(pack,[],quick)
 hub=new Hub(pack,()=>records,openRecords,()=>board.running||!!exportJob||session.starting||session.jobs.length>0)
 session=new Session(board,mount)
 hub.onRanks=()=>offerOnRanking(()=>communityRanks(openRankingBoard))
 board.onStop=(line,idx)=>session.stop(line,idx)
 board.onDrain=()=>session.setDrain()
 board.onLink=line=>setup(session,true,line)
 board.onResume=()=>setup(session,true)
 board.onMode=k=>{
  const use=(m:Mode)=>{board.mode=m;board.panel.reset();mount()}
  if(k==='custom'){ $<HTMLSelectElement>('#mode').value=board.mode.kind;custom(board.mode,use) }
  else use(k==='quick'?quick:k==='standard'?standard:archive)
 }
 const [action,...args]=await invoke<string[]>('startup_options')
 if(!action)await home()
 else{
  await list()
  const picked=args.filter(id=>records.some(r=>r.id===id))
  const ids=picked.length?picked:records.filter(r=>r.archive).map(r=>r.id)
  const ref=records.find(r=>ids.includes(r.id))
  if(ref&&ref.pack!==pack.hash)hub.pack=await invoke<Pack>("get_pack",{hash:ref.pack})
  await openRecords(ids)
 }
 if(action==='--view'){
   const q=args.find(x=>/^\d+$/.test(x));if(q)board.seek(Math.max(1,Math.min(pack.items.length,+q)))
   const k=args.find(x=>x==='quick'||x==='standard');if(k)board.onMode(k)
 }else if(action==='--video'){
   if(!board.complete)throw Error('Video requires complete records')
   save();$<HTMLSelectElement>('#videoLang').value=args.find(a=>['ko','en','both'].includes(a))||'both';$('#save').click()
 }
 window.onkeydown=e=>{
  if(!$('#race')||modal().open||e.target instanceof HTMLInputElement||e.target instanceof HTMLTextAreaElement||e.target instanceof HTMLSelectElement||!board.lines.length)return
  if(e.key==='ArrowLeft'||e.key==='ArrowRight'){e.preventDefault();$(e.key==='ArrowLeft'?'#prev':'#next').click()}
  if(e.code==='Space'&&!(e.target instanceof HTMLButtonElement)){e.preventDefault();$('#play').click()}
 }
 startUpdates(hub)
}
window.onunhandledrejection=e=>toast(e.reason)
init().catch(e=>{$('#app').innerHTML='<main class="empty">'+mark+'<h2>Truth Benchmark</h2><p>'+esc(e)+'</p></main>'})
