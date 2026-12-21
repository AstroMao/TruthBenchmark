import {invoke} from '@tauri-apps/api/core'
import {archive, Mode, modeName, number as num, Pack, PackInfo, quick, Run, standard, palette} from './domain'
import {$,dialog,esc,icon,ko,language,mark,modal,modeHelp,t,toast} from './ui'
import {removeProjectProfiles} from './profiles'
import {pickProjectTokens} from './projectTokens'
import {communitySettings} from './community'
import {footer,aboutApp} from './about'
import {refreshUpdates} from './updates'
import './hub.css'

export type Project={id:string;name:string;created:number;updated:number;pack:string;ids:string[];mode:Mode}
type Counts=Record<string,{total:number;byQuestion:number[];correct:number[];detached?:boolean}>
const save=(project:Project)=>invoke<void>('save_project',{project})
const title=(runs:Run[])=>{
 if(runs.every(r=>r.archive))return 'Qwen4-35B-A3B'
 const first=runs[0].model.split(/[-_ ]+/)
 const divergent=first.findIndex((part,i)=>runs.some(x=>x.model.split(/[-_ ]+/)[i]!==part))
 const same=first.slice(0,divergent<0?first.length:divergent)
 return runs.length===1?runs[0].label:same.join(' ')||runs.map(r=>r.label).join(' · ')
}
const localName=(r:Run)=>ko&&r.label==='Official NVFP4'?'공식 NVFP4':r.label
function make(name:string,mode:Mode,pack:string,runs:Run[]=[],created=Date.now()):Project{
 return {id:crypto.randomUUID(),name,ids:runs.map(r=>r.id),pack,mode,created,updated:created}
}
export class Hub {
 onRanks:()=>void=()=>{}
 current?:Project
 packs:PackInfo[]=[]
 projects:Project[]=[]
 counts:Counts={}
 filter='all'
 search=''
 sort='date'
 timer=0
 write:Promise<void>=Promise.resolve()
 deleting=false
 private edits=0
 private failedWrites=new Set<string>()
 get updateIdle(){return !this.current&&!this.deleting&&!this.edits&&!this.busy()}
 async waitForWrites(){
  let pending:Promise<void>
  do{pending=this.write;await pending}while(pending!==this.write)
  if(this.failedWrites.size)throw Error(t('저장하지 못한 프로젝트가 있습니다.','Some project changes could not be saved.'))
 }
 constructor(public pack:Pack,public runs:()=>Run[],public open:(ids:string[],m:Mode)=>Promise<void>,private busy:()=>boolean=()=>false){}
 async load(){
  await this.write
  this.packs=await invoke<PackInfo[]>('list_packs')
  this.projects=await invoke<Project[]>('list_projects')
  this.counts=await invoke<Counts>('project_counts')
  const old=this.runs().filter(r=>!this.counts[r.id]?.detached&&!this.projects.some(p=>p.ids.includes(r.id))&&(r.archive||this.counts[r.id]?.total))
  const groups=new Map<string,Run[]>()
  for(const run of old){
   const key=run.pack+':'+(run.archive?'reference':run.created+'-'+modeName(run.mode))
   if(!groups.has(key))groups.set(key,[])
   groups.get(key)!.push(run)
  }
  for(const group of groups.values()){
   if(!group[0].archive)group.sort((a,b)=>a.label.localeCompare(b.label))
   const p=make(title(group),group[0].archive?archive:group[0].mode,group[0].pack,group,group[0].created)
   await save(p);this.projects.push(p)
  }
 }
 sync(ids:string[],mode:Mode){
  const p=this.current
  if(!p||JSON.stringify([ids,mode.kind,mode.count,mode.need])===JSON.stringify([p.ids,p.mode.kind,p.mode.count,p.mode.need]))return
  p.ids=ids;p.mode=mode;p.updated=Math.max(p.updated,Date.now())
  const snapshot=structuredClone(p)
  this.write=this.write.then(async()=>{
   try{await save(snapshot);this.failedWrites.delete(snapshot.id)}
   catch(e){this.failedWrites.add(snapshot.id);toast(e)}
  })
 }
 async enter(p:Project){
  if(this.deleting||this.current||this.busy())return
  clearInterval(this.timer)
  this.current=p
  try{
   if(this.pack.hash!==p.pack)this.pack=await invoke<Pack>('select_pack',{hash:p.pack})
   await this.open(p.ids,p.mode)
  }catch(e){this.current=undefined;this.show();toast(e)}
 }
 remove(p:Project){
  if(this.deleting||this.current||this.busy()||!$('#rows'))return
  const id=p.id,updated=p.updated
  dialog(t('프로젝트 삭제','Delete project'),`<section class="padded stack removeProject">
   <strong>${esc(p.name)}</strong>
   <p>${t('프로젝트와 이 프로젝트의 서버 연결을 삭제할까요?','Delete this project and its server profiles?')}</p>
   <p class="note">${t('실행 기록과 답변은 그대로 남습니다. 다른 프로젝트에도 영향을 주지 않습니다.','Saved runs, answers, and other projects will be kept.')}</p>
   <div role="alert" class="errorMsg" id="deleteError" hidden></div>
   <div class="row end">
    <button type="button" id="keepProject">${t('취소','Cancel')}</button>
    <button type="button" class="danger" id="confirmDeleteProject">${icon('Trash2',15)}${t('프로젝트 삭제','Delete project')}</button>
   </div></section>`,'small')
  const d=modal(),keep=$<HTMLButtonElement>('#keepProject'),remove=$<HTMLButtonElement>('#confirmDeleteProject')
  const close=$<HTMLButtonElement>('#closeModal'),error=$('#deleteError')
  keep.onclick=()=>d.close();keep.focus()
  d.oncancel=e=>{if(this.deleting)e.preventDefault()}
  remove.onclick=async()=>{
   if(this.deleting)return
   this.deleting=true
   keep.disabled=close.disabled=remove.disabled=true
   error.hidden=true
   try{
    await this.write
    if(this.current||this.busy()||!$('#rows')||p.updated!==updated)throw Error(t('실행 중이거나 프로젝트가 변경되었습니다.','A run is active or the project changed.'))
    await invoke('delete_project',{id,updated})
    this.failedWrites.delete(id)
    this.projects=this.projects.filter(x=>x.id!==id)
    for(const run of p.ids)if(this.counts[run])this.counts[run].detached=true
    d.close()
    this.render()
    try{removeProjectProfiles(id)}catch{toast(t('프로젝트는 삭제됐지만 로컬 연결 정보를 지우지 못했습니다.','Project deleted. Local profiles could not be cleared.'));return}
    toast(t('프로젝트를 삭제했습니다.','Project deleted.'))
   }catch(e){
    error.textContent=String(e);error.hidden=false
   }finally{
    this.deleting=false
    keep.disabled=close.disabled=remove.disabled=false
   }
  }
 }
 edit(p?:Project){
  const titleText=p?t('프로젝트 이름 변경','Rename project'):t('새 프로젝트','New project')
  dialog(titleText,`<form id="projectForm" class="stack padded">
   <label>${t('프로젝트 이름','Project name')}<input id="projectName" autocomplete="off" required value="${esc(p?.name)}" placeholder="${t('모델 또는 비교할 주제','Model or comparison name')}"></label>
   ${p?'':`<div class="flow"><strong>${t('문제집','Question pack')}</strong><button id="loadPack" type="button" class="bare tiny">${icon('Upload',14)} JSON / JSONL</button></div>
   <select id="packChoice" required aria-label="${t('문제집','Question pack')}">${this.packOptions()}</select>
   <div class="row"><strong>${t('평가 방식','Scoring')}</strong>${modeHelp()}</div>
   <div class="choices">${['Quick','Standard','Custom'].map((name,i)=>`<label><input type="radio" name="policy" value="${i}" ${i===0?'checked':''}><span><b>${name} ${modeHelp((['quick','standard','custom'] as const)[i])}</b><small>${[t('문항당 1회','1 per question'),t('3회 중 2회','2 of 3'),t('직접 설정','Your rules')][i]}</small></span></label>`).join('')}</div>
   <div id="threshold" class="pair" hidden><label>${t('반복 횟수','Attempts')}<input id="times" type="number" min="1" max="4294967295" value="3"></label><label>${t('최소 정답 횟수','Required passes')}<input id="passes" type="number" min="1" value="2"></label></div>`}
   <div id="creationError" class="errorMsg"></div>
   <div class="row"><div class="grow"></div><button id="cancelProject" class="bare" type="button">${t('취소','Cancel')}</button><button class="primary" type="submit">${p?t('저장','Save'):t('프로젝트 만들기','Create project')}</button></div></form>`,'small')
  const input=$<HTMLInputElement>('#projectName'),form=$<HTMLFormElement>('#projectForm')
  input.focus();input.select()
  $('#cancelProject').onclick=()=>modal().close()
  const chosen=()=>Number(new FormData(form).get('policy'))
  if(!p)$('#loadPack').onclick=()=>this.importPack(true)
  if(!p)form.onchange=()=>{$('#threshold').hidden=chosen()!==2}
  form.onsubmit=async e=>{
   e.preventDefault()
   const name=input.value.trim(),error=$('#creationError')
   if(!name){error.textContent=t('이름을 입력하세요.','Enter a name.');return}
   const submit=$<HTMLButtonElement>('#projectForm [type=submit]');submit.disabled=true;this.edits++
   try{
    if(p){
     const changed={...p,name,updated:Math.max(p.updated,Date.now())};await save(changed);Object.assign(p,changed);modal().close();this.render();return
    }
    const mode:Mode=chosen()===0?quick:chosen()===1?standard:{kind:'custom',count:+$<HTMLInputElement>('#times').value,need:+$<HTMLInputElement>('#passes').value}
    if(!mode.need||mode.need>mode.count)throw Error(t('횟수와 정답 기준을 확인하세요.','Check the pass threshold.'))
    const hash=$<HTMLSelectElement>('#packChoice').value
    if(this.pack.hash!==hash)this.pack=await invoke<Pack>('select_pack',{hash})
    const project=make(name,mode,hash)
    await save(project);this.projects.unshift(project);modal().close();await this.enter(project)
   }catch(err){error.textContent=String(err)}finally{submit.disabled=false;this.edits--}
  }
 }
 packOptions(){
  return this.packs.map(p=>'<option value="'+esc(p.hash)+'" '+(p.hash===this.pack.hash?'selected':'')+'>'+esc(p.name)+' · '+num(p.count)+t('문항',' questions')+(p.kind==='custom'?' · '+p.hash.slice(0,7):'')+'</option>').join('')
 }
 async importPack(inForm=false){
  this.edits++
  try{
   const loaded=await invoke<Pack|null>('import_pack')
   if(!loaded)return
   this.pack=loaded;this.packs=await invoke<PackInfo[]>('list_packs')
   if(inForm&&$('#packChoice')){
    $('#packChoice').innerHTML=this.packOptions()
    if(!$<HTMLInputElement>('#projectName').value)$<HTMLInputElement>('#projectName').value=loaded.name
   }else this.edit()
  }catch(e){
   if(inForm&&$('#creationError'))$('#creationError').textContent=String(e)
   else toast(e)
  }finally{this.edits--}
 }
 show(){
  this.current=undefined;language(ko)
  $('#app').innerHTML=`<header class="hubHeader"><div class="brand">${mark} Truth Benchmark</div><div class="tools"><button class="bare" id="hubRanks">${icon('ChartNoAxesCombined',16)}${t('랭킹','Rankings')}</button><button id="hubSettings" class="bare">${icon('Settings2',16)}${t('설정','Settings')}</button><button class="bare" id="hubLang">${icon('Globe2',16)}${ko?'EN':'한국어'}</button></div></header>
   <main class="hub"><section class="hubContent">
    <div class="flow heading"><h1>${t('프로젝트','Projects')} <span>${this.projects.length}</span></h1><div class="row"><button id="hubTokens">${icon('ChartColumn',17)} ${t('프로젝트 간 토큰 비교','Compare project tokens')}</button><button id="importPack">${icon('Upload',16)} ${t('문제집 가져오기','Import pack')}</button><button id="createProject" class="primary">${icon('Plus',19)} ${t('새 프로젝트','New project')}</button></div></div>
    <div class="flow hubBar"><div class="row">${['all','open','done'].map((k,i)=>`<button data-filter="${k}" class="bare">${[t('전체','All'),t('진행 중','In progress'),t('완료','Completed')][i]}</button>`).join('')}</div>
    <div class="row"><label class="searchBox">${icon('Search',16)}<input id="searchProject" placeholder="${t('프로젝트 또는 모델 검색','Search projects or models')}" type="search" value="${esc(this.search)}"></label>
    <select id="order" aria-label="${t('정렬','Order')}"><option value="date">${t('최근 변경순','Recently updated')}</option><option value="name">${t('이름순','Name')}</option></select></div></div>
    <div class="hubGrid columnTitle"><span>${t('프로젝트 이름','Project name')}</span><span>${t('평가 모드','Mode')}</span><span>${t('진행률','Progress')}</span><span>${t('마지막 변경','Last updated')}</span><span></span></div>
    <div id="rows"></div></section></main>
   <footer class="appFoot"><span>${icon('MonitorPlay',15)} Windows x64</span><span>${this.packs.length} ${t('문제집','packs')}</span>${footer()}</footer>`
  $('#hubSettings').onclick=()=>communitySettings(this.runs())
  $('#hubRanks').onclick=this.onRanks
  $('#aboutApp').onclick=aboutApp
  $('#updateBadge').onclick=aboutApp
  refreshUpdates()
  $('#hubTokens').onclick=()=>pickProjectTokens(this)
  $('#importPack').onclick=()=>this.importPack()
  $('#createProject').onclick=()=>this.edit()
  $('#hubLang').onclick=()=>{language(!ko);this.show()}
  document.querySelectorAll<HTMLElement>('[data-filter]').forEach(b=>b.onclick=()=>{this.filter=b.dataset.filter!;this.render()})
  const order=$<HTMLSelectElement>('#order');order.value=this.sort
  order.onchange=()=>{this.sort=order.value;this.render()}
  $('#searchProject').oninput=e=>{this.search=(e.target as HTMLInputElement).value;this.render()}
  this.render()
  clearInterval(this.timer)
  this.timer=window.setInterval(async()=>{
   if(document.hidden||modal().open||!$('#rows'))return
   const latest=await invoke<Counts>('project_counts')
   if(JSON.stringify(latest)!==JSON.stringify(this.counts)){this.counts=latest;this.render()}
  },5000)
 }
 render(){
  if(!$('#rows'))return
  $('.hubContent .heading h1 span').textContent=String(this.projects.length)
  document.querySelectorAll<HTMLElement>('[data-filter]').forEach(b=>b.classList.toggle('active',b.dataset.filter===this.filter))
  const projects=[...this.projects].sort((a,b)=>this.sort==='name'?a.name.localeCompare(b.name):b.updated-a.updated)
  $('#rows').innerHTML=projects.map(p=>{
   const source=this.packs.find(x=>x.hash===p.pack)
   const runs=p.ids.map(id=>this.runs().find(r=>r.id===id)).filter((r):r is Run=>!!r)
   const done=runs.map(r=>this.counts[r.id]?.byQuestion.reduce((sum,n)=>sum+(p.mode.kind==='archive'?Number(n>0):Math.min(n,p.mode.count)),0)||0)
   const n=done.reduce((s,x)=>s+x,0),max=(source?.count??0)*runs.length*(p.mode.kind==='archive'?1:p.mode.count)
   const pct=max?100*n/max:0,complete=!!max&&n===max
   if((this.filter==='done'&&!complete)||(this.filter==='open'&&complete))return ''
   if(![p.name,source?.name??'',...runs.flatMap(r=>[r.model,r.label])].join(' ').toLowerCase().includes(this.search.trim().toLowerCase()))return ''
   const when=new Date(p.updated)
   const chart=runs.map((_,i)=>`<i style="--length:${Math.max(0,100*done[i]*runs.length/Math.max(1,max))}%;--tint:${palette[i%palette.length]}"></i>`).join('')
   return `<article class="hubGrid projectRow" data-id="${p.id}">
    <div class="projectTitle"><div class="mini" aria-hidden="true">${chart||icon('FolderOpen',24)}</div>
    <div class="grow"><button class="projectOpen clip" title="${esc(p.name)}">${esc(p.name)}</button><div class="clip tags"><span>${esc(source?.name||t('문제집 누락','Pack missing'))}</span>${runs.map((r,i)=>`<span style="--c:${palette[i%palette.length]}"><i class="dot"></i>${esc(localName(r))}</span>`).join('')||t('아직 실행 기록이 없습니다','No runs yet')}</div></div></div>
    <span class="hubMode">${p.mode.kind==='archive'?t('원본 기록','Original'):modeName(p.mode)} ${modeHelp(p.mode.kind)}</span>
    <div class="hubProgress ${complete?'graded':''}"><div class="flow"><b>${complete?icon('CircleCheck',15):''}${max?num(pct,Number(pct%1!==0))+'%':t('시작 전','New')}</b><small>${max?num(n)+' / '+num(max):''}</small></div><div><i style="width:${pct}%"></i></div></div>
    <time>${when.toLocaleDateString(ko?'ko-KR':'en-US',{month:'short',day:'numeric',year:'numeric'})} <small>${when.toLocaleTimeString(ko?'ko-KR':'en-US',{hour:'2-digit',minute:'2-digit'})}</small></time>
    <div class="projectActions">
     <button type="button" class="icon rename" title="${t('이름 변경','Rename')}" aria-label="${t('이름 변경','Rename')} · ${esc(p.name)}">${icon('Ellipsis',19)}</button>
     <button type="button" class="icon removeProjectButton" title="${t('프로젝트 삭제','Delete project')}" aria-label="${t('프로젝트 삭제','Delete project')} · ${esc(p.name)}">${icon('Trash2',16)}</button>
    </div>
   </article>`
  }).join('')||`<div class="noRuns">${icon('FolderOpen',35)}<h3>${this.projects.length?t('일치하는 프로젝트가 없습니다','No matching projects'):t('첫 프로젝트를 만들어 보세요','Create your first project')}</h3></div>`
  document.querySelectorAll<HTMLElement>('.projectRow').forEach(row=>{
   const p=projects.find(x=>x.id===row.dataset.id)!
   row.onclick=e=>{
    if(this.current||this.deleting||this.busy())return
    const target=e.target as Element
    if(target.closest('.removeProjectButton'))this.remove(p)
    else if(target.closest('.rename'))this.edit(p)
    else if(!target.closest('.projectActions,.modeHelp'))void this.enter(p)
   }
  })
 }
}
