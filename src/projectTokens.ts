import {invoke} from '@tauri-apps/api/core'
import {Board} from './board'
import {archive,group,modeName,number as num,quick,standard,type Attempt,type Mode,type Pack,type Run} from './domain'
import type {Hub,Project} from './hub'
import {compareTokens} from './tokenCompare'
import {$,dialog,esc,icon,ko,modal,modeSelect,opt,t} from './ui'
import './projectTokens.css'

type Choice={project:Project,run:Run}

// This is a read-only view. Never enter or sync the project used as a source.
export function pickProjectTokens(hub:Hub){
 const runs=new Map(hub.runs().map(r=>[r.id,r]))
 const groups=hub.projects.map(project=>({
  project,rows:project.ids.flatMap(id=>{
   const run=runs.get(id)
   return run&&run.pack===project.pack&&hub.counts[id]?.total?[{project,run}]:[]
  })
 })).filter(g=>g.rows.length).sort((a,b)=>a.project.created-b.project.created)
 const choices=groups.flatMap(g=>g.rows)
 const packs=hub.packs.filter(p=>groups.some(g=>g.project.pack===p.hash))
 const preferred=packs.find(p=>p.hash===hub.pack.hash)??packs[0]
 const selected=new Map<string,Choice>()
 let hash=preferred?.hash,mode:Mode=quick
 const pickAll=()=>{
  selected.clear()
  for(const c of choices)if(c.run.pack===hash&&!selected.has(c.run.id))selected.set(c.run.id,c)
 }
 pickAll()
 function picker(){
  const title=t('프로젝트 간 토큰 비교','Compare project tokens')
  if(!preferred){
   dialog(title,'<div class="padded note">'+t('아직 채점한 문항이 없습니다. 벤치를 실행하거나 프로젝트에서 실행 기록을 불러오세요.','No scored questions yet. Run a benchmark or import a saved run in a project.')+'</div>')
   return
  }
  dialog(title,`<div class="pickInputs">
   <label class="grow">${t('같은 문제집으로 비교','Match by question pack')}<select id="matchPack">${packs.map(p=>opt(p.hash,p.name+' · '+num(p.count)+t('문항',' items')+(p.kind==='custom'?' · '+p.hash.slice(0,8):''),p.hash===hash)).join('')}</select></label>
   <label>${t('공통 평가 모드','Scoring mode')}<select id="matchMode">${modeSelect(mode,true)}</select></label>
   <div id="pickCustom" class="row">
    <label>${t('실행 횟수','Attempts')}<input id="pickCount" type="number" min="1" step="1" value="${mode.kind==='custom'?mode.count:3}"></label>
    <label>${t('최소 정답','Pass at')}<input id="pickNeed" type="number" min="1" step="1" value="${mode.kind==='custom'?mode.need:2}"></label>
   </div>
  </div>
  <div class="flow pickToolbar"><small id="pickHint"></small><div class="row">
   <button id="pickAll" class="bare tiny">${t('전체 선택','Select all')}</button>
   <button id="pickNone" class="bare tiny">${t('선택 해제','Clear')}</button></div></div>
  <div id="pickGroups"></div>
  <div id="pickMessage" class="errorMsg" role="alert" hidden></div>
  <div class="flow pickFoot"><div><strong id="pickLabel"></strong><small id="pickNote"></small></div>
  <button id="pickCompare" class="primary">${icon('ChartColumn')} ${t('비교 차트 열기','Open comparison')}</button></div>`,'projectTokenPicker')
  const box=$('#pickGroups'),btn=$<HTMLButtonElement>('#pickCompare'),error=$('#pickMessage')
  const select=$<HTMLSelectElement>('#matchMode'),count=$<HTMLInputElement>('#pickCount'),need=$<HTMLInputElement>('#pickNeed')
  const hint=$('#pickHint')
  function sync(){
   const all=[...selected.values()]
   const original=all.length>0&&all.every(c=>c.run.archive)
   select.querySelector<HTMLOptionElement>('[value=archive]')!.disabled=!original
   if(!original&&select.value==='archive')select.value='quick'
   const custom=select.value==='custom'
   $('#pickCustom').hidden=!custom
   mode=select.value==='standard'?standard:select.value==='archive'?archive:custom?
    {kind:'custom',count:count.valueAsNumber,need:need.valueAsNumber}:quick
   const valid=[mode.count,mode.need].every(n=>Number.isSafeInteger(n)&&n>0&&n<=4294967295)&&mode.need<=mode.count
   hint.textContent=mode.kind==='quick'?t('Quick은 각 문항의 첫 회차를 비교합니다.','Quick compares the first attempt at each question.'):
    original&&mode.kind==='archive'?t('원본 기록의 모든 회차를 사용합니다.','Use all recorded attempts.'):
    valid?mode.count+t('회 중 ',' attempts · ')+mode.need+t('회 이상 정답',' correct to pass'):t('횟수와 정답 기준을 확인하세요.','Check the attempt and pass counts.')
   const visible=groups.filter(g=>g.project.pack===hash)
   let shared=false
   visible.forEach((g,i)=>{
    const head=$<HTMLInputElement>('#pickGroup'+i)
    const n=g.rows.filter(c=>selected.get(c.run.id)===c).length
    head.indeterminate=n>0&&n<g.rows.length;head.checked=n===g.rows.length
    g.rows.forEach((c,j)=>{
     const input=$<HTMLInputElement>('#pickRun'+i+'_'+j)
     const owner=selected.get(c.run.id)
     input.checked=owner===c
     const note=input.parentElement!.querySelector<HTMLElement>('.alsoIn')!
     note.hidden=!owner||owner===c
     if(!note.hidden){note.textContent=t('선택됨 · ','Selected in ')+owner!.project.name;shared=true}
    })
   })
   $('#pickLabel').textContent=new Set(all.map(c=>c.project.id)).size+t('개 프로젝트 · ',' projects · ')+all.length+t('개 기록',' runs')
   $('#pickNote').textContent=all.length<2?t('기록을 두 개 이상 선택하세요.','Choose two or more runs.'):shared?t('여러 프로젝트에 있는 같은 기록은 한 번만 비교합니다.','Shared runs are counted once.'):t('저장된 결과만 사용합니다.','Saved results only.')
   btn.disabled=!valid||all.length<2
   error.hidden=true
  }
  function change(c:Choice,yes:boolean){
   if(yes)selected.set(c.run.id,c)
   else if(selected.get(c.run.id)===c)selected.delete(c.run.id)
  }
  function draw(){
   const visible=groups.filter(g=>g.project.pack===hash)
   const size=packs.find(p=>p.hash===hash)!.count
   box.innerHTML=visible.map(({project,rows},i)=>`<section>
    <label class="check"><input type="checkbox" id="pickGroup${i}"><strong class="clip grow">${esc(project.name)}</strong><small>${esc(modeName(project.mode))}</small></label>
    ${rows.map(({run:r},j)=>`<label class="check pickRow" title="${esc(r.model)}">
      <input type="checkbox" id="pickRun${i}_${j}">
      <span class="grow clip">${esc(ko&&r.label==='Official NVFP4'?'공식 NVFP4':r.label)}<small class="alsoIn"></small></span>
      <small>${esc(new Date(r.created).toLocaleString(ko?'ko-KR':'en-US'))}</small>
      <b>${num(hub.counts[r.id].byQuestion.filter(n=>n>0).length)} / ${num(size)}</b>
    </label>`).join('')}
   </section>`).join('')
   visible.forEach((g,i)=>{
    const toggle=$<HTMLInputElement>('#pickGroup'+i)
    toggle.onchange=()=>{g.rows.forEach(c=>change(c,toggle.checked));sync()}
    g.rows.forEach((c,j)=>{
     const input=$<HTMLInputElement>('#pickRun'+i+'_'+j)
     input.onchange=()=>{change(c,input.checked);sync()}
    })
   })
   sync()
  }
  $('#matchPack').onchange=e=>{hash=(e.target as HTMLSelectElement).value;pickAll();draw()}
  $('#pickAll').onclick=()=>{pickAll();sync()}
  $('#pickNone').onclick=()=>{selected.clear();sync()}
  select.onchange=count.oninput=need.oninput=sync
  btn.onclick=async()=>{
   const list=choices.filter(c=>selected.get(c.run.id)===c),target=hash,scoring=mode
   btn.disabled=true
   const content=$('.pickInputs')
   content.inert=box.inert=$('.pickToolbar').inert=true
   try{
    const pack=await invoke<Pack>('get_pack',{hash:target})
    if(pack.hash!==target)throw Error(t('문제집이 일치하지 않습니다.','Question pack mismatch.'))
    const lines=await Promise.all(list.map(async c=>group(c.run,await invoke<Attempt[]>('load_attempts',{id:c.run.id}),pack.items.length)))
    if(!btn.isConnected||!modal().open)return
    const projects=list.map(({project,run})=>{
     const duplicate=list.some(c=>c.project.id===project.id&&c.run.id!==run.id&&c.run.label===run.label)
     return project.name+(duplicate?' · '+new Date(run.created).toLocaleString():'')
    })
    compareTokens(new Board(pack,lines,scoring),{projects,back:picker})
   }catch(e){
    btn.disabled=false;content.inert=box.inert=$('.pickToolbar').inert=false
    error.hidden=false;error.textContent=String(e)
   }
  }
  draw()
 }
 picker()
}