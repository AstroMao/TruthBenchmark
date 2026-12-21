import {invoke} from '@tauri-apps/api/core'
import {listen} from '@tauri-apps/api/event'
import {baseURL} from './profiles'
import {version} from '../package.json'
import type {Run,Pack,Line,Mode,Attempt,Detail} from './domain'
import {$,t,icon,dialog,esc,toast,modal} from './ui'
import {cleanSettings,PACK,sample,compress,digest,legacyAnswers,legacyReport,modelProfile} from './community/format.mjs'
import {validate,stable,unpack} from './community/check.mjs'
import {rankings} from './community/rank.mjs'
import './community/rank.css'
import './community.css'

const pref='truth:community:1', job='truth:send:', receipt='truth:submitted:'
type Profile={model:string,server:string,public:Record<string,any>}
type Preferences={automatic?:boolean,enabled:boolean,user:string,answers:boolean,profiles:Profile[]}
const read=(key:string)=>JSON.parse(localStorage.getItem(key)||'null')
const prefs=():Preferences=>read(pref)??{enabled:false,user:'',answers:false,automatic:true,profiles:[]}
const keys=(pre:string)=>Object.keys(localStorage).filter(x=>x.startsWith(pre))
const gh=(action:string,payload:any={})=>invoke<any>('community_github',{action,payload})
const serverKey=(url:string)=>digest(url.trim().replace(/\/+$/,''))
const update=(enabled:boolean)=>invoke('community_enabled',{enabled})
const status=(id:string,msg:string)=>{const j=read(job+id);if(j)localStorage.setItem(job+id,JSON.stringify({...j,msg}))}
const active=new Set<string>()
let epoch=0
const clean=(v:string)=>v.length<=160&&!/[<>\\\n\r]|:\/\/|bearer |sk-|gh[pousr]_/i.test(v)
async function reserve(id:string){
 const j=read(job+id)
 if(!j||j.gist||!prefs().enabled||read(receipt+id))return
 if(await gh('account')!==j.user)throw Error('GitHub account changed')
 if(read(job+id)?.header.nonce!==j.header.nonce||!prefs().enabled)return
 const r=await gh('begin',{data:JSON.stringify(j.header)})
 const current=read(job+id)
 if(current&&r.user===current.user)localStorage.setItem(job+id,JSON.stringify({...current,gist:r.gist,online:!current.finished&&!current.offline,msg:''}))
}
const discoveries=new Map<string,Promise<{profile:Record<string,any>}>>()
function discover(server:string,url:string,model:string,key:string){
 const id=JSON.stringify([server,model,key])
 let req=discoveries.get(id)
 if(!req){
  req=invoke<{profile:Record<string,any>}>('community_discover',{url,key,model}).finally(()=>discoveries.delete(id))
  discoveries.set(id,req)
 }
 return req
}
export function pendingCommunityRun(id:string){
 const entry=read(job+id)
 return !!entry&&!entry.finished&&prefs().enabled
}

export async function beginCommunity(pack:Pack,line:Line,url:string,resume:boolean,mode:Mode,lanes:number,apiKey=''){
 const c=prefs(),r=line.run
 if(read(receipt+r.id)||!c.enabled||pack.kind!=='truth200'||pack.hash!==PACK||!r.settings||r.archive)return
 if(r.imported||r.settings.start!==0||r.settings.end!==199||!c.user)return
 const ticket=epoch
 const server=await serverKey(baseURL(url)),override=c.profiles.find(x=>x.model===r.model&&x.server===server)
 const key=job+r.id
 if(!override&&!c.automatic){if(resume&&read(key))localStorage.removeItem(key);return}
 if(resume&&!read(key))return
 try{
 let profile
 if(override){
  for(const f of [override.public.file,override.public.binary])if(f&&!(await invoke('community_unchanged',{sha:f.sha})))throw Error(t('파일 변경 · 설정에서 파일을 다시 선택하세요.','File changed. Select it again in Settings.'))
  profile=visibleProfile(override.public)
 }else{
  toast(t('모델·실행 장치 확인 중 · 처음에는 파일 해시 계산에 시간이 걸려요.','Detecting hardware and model. The first file hash may take a moment.'))
  const info=await discover(server,url,r.model,apiKey)
  profile=visibleProfile(info.profile)
  if(profile.file&&Number.isSafeInteger(info.profile.params)&&info.profile.params>0)profile.params=info.profile.params
  if(profile.file&&profile.params)profile.bpw=Number((8*profile.file.bytes/profile.params).toFixed(5))
  if(!profile.name||!profile.engine)throw Error('No public model metadata')
 }
 if(ticket!==epoch||!prefs().enabled)return
 if(resume){
  const prev=read(key)
  if(prev&&!prev.finished&&(prev.user!==c.user||prev.server!==server||stable(prev.header.mode)!==stable(mode)||stable(prev.header.profile)!==stable(profile))){
   localStorage.removeItem(key);toast(t('실행 환경이 달라 자동 등록을 취소했습니다.','Environment changed. Automatic submission cancelled.'))
  }
  return
 }
 const settings=cleanSettings(r.settings)
 if(settings.execution==='independent')Object.assign(settings,{lanes})
 const header={schema:1,app:version,grader:'truth200/'+version,nonce:crypto.randomUUID(),pack:PACK,mode,profile,settings,answers:c.answers,parent:pendingRecipe&&stable(pendingRecipe.header.settings)===stable(settings)&&stable(pendingRecipe.header.mode)===stable(mode)?pendingRecipe.issue:null}
 if(ticket!==epoch||!prefs().enabled)return
 localStorage.setItem(key,JSON.stringify({user:c.user,header,server,created:Date.now(),msg:''}))
 if(!navigator.onLine){const j=read(key);localStorage.setItem(key,JSON.stringify({...j,offline:true}));return}
 await reserve(r.id)
 }catch(e){if(resume)localStorage.removeItem(key);status(r.id,String(e));toast(t('커뮤니티 등록 대기 · ','Community pending · ')+String(e))}
}
export function finishCommunity(line:Line){
 const id=line.run.id,j=read(job+id)
 if(!j||j.finished||!prefs().enabled)return
 if(!complete(line)||line.run.mode.count!==j.header.mode.count)return
 localStorage.setItem(job+id,JSON.stringify({...j,finished:Date.now()}))
 void transmit(id)
}
async function transmit(id:string){
 if(active.has(id)||!navigator.onLine||!prefs().enabled)return
 let j=read(job+id)
 if(!j?.finished||j.user!==prefs().user||j.header.answers&&!prefs().answers)return
 active.add(id)
 const stamp=epoch
 try{
 if(!j.gist)await reserve(id)
 j=read(job+id)
 if(!j?.gist||stamp!==epoch)return
 const attempts=await invoke<Attempt[]>('load_attempts',{id})
 const rows=[]
 for(const a of attempts.sort((a,b)=>a.idx-b.idx||a.rep-b.rep)){
 if(stamp!==epoch)return
 const d=await invoke<Detail>('load_detail',{id,idx:a.idx,rep:a.rep})
 rows.push(await sample(a,d,j.header.answers))
 }
 const data={header:j.header,online:!!j.online,rows,duration:j.finished-j.created}
 await validate(data)
 const {data:encoded,sha,size}=await compress(data)
 if(await gh('account')!==j.user)throw Error('GitHub account changed')
 if(stamp!==epoch||!prefs().enabled||!read(job+id))return
 const issue=await gh('finish',{gist:j.gist,data:encoded,sha})
 localStorage.setItem(receipt+id,JSON.stringify({issue,size,name:j.header.profile.name}))
 localStorage.removeItem(job+id)
 toast(t('월드 랭킹 등록 접수 #','World ranking submission #')+issue)
 }catch(e){status(id,String(e));toast(t('월드 랭킹 등록 대기 · ','Submission pending · ')+String(e))}finally{active.delete(id)}
}
async function retry(){
 if(!prefs().enabled)return
 for(const k of keys(job)){
 const j=read(k)
 if(!j)continue
 const id=k.slice(job.length)
 if(read(receipt+id)){localStorage.removeItem(k);continue}
 if(!j.finished&&!j.gist&&!j.offline&&Date.now()-j.created<300000)continue
 if(!j.finished&&!active.has(id)){
 const rows=await invoke<Attempt[]>('load_attempts',{id}).catch(()=>[])
 if(rows.length===200*j.header.mode.count&&rows.every(a=>['pass','limit','fail'].includes(a.status))){
 localStorage.setItem(k,JSON.stringify({...j,finished:Date.now()}))
 }
 }
 await transmit(id)
 }
}
export async function startCommunity(){
 await update(prefs().enabled)
 window.addEventListener('online',()=>void retry())
 window.setInterval(()=>void retry(),300000)
 await retry()
}
export let pendingRecipe:any
export function consumeRecipe(){pendingRecipe=undefined}
type PublicRow=Omit<Attempt,'note'|'published'> & {answer?:string,points?:[number,number|null,number][]}
type PublicProfile={name:string,quant?:string,bpw?:number,sizeBytes?:number,file?:{sha:string,bytes:number},engine?:string,hardware?:{gpu?:string}}
export type PublishedResult={
 record:{issue:number,user:string,header:{profile:PublicProfile,pack:string,mode:Mode,settings:Run['settings'],app:string}},
 run:{rows:PublicRow[]}
}
export function publicAttempts({record,run}:PublishedResult):Attempt[]{
 return run.rows.map(({answer,points,...row})=>{
  const detail:Detail|null=answer===undefined?null:{text:answer,reasoning:'',points:points?.map(([at,n,len])=>[at,len,0,n])}
  const regrade=answer&&row.status!=='limit'?async()=>{
   const v=await invoke<{correct:boolean,note:string}>('grade_answer',{idx:row.idx,answer,pack:PACK})
   return (v.correct?'✓ ':'✗ ')+v.note
  }:undefined
  return {...row,note:'',more:row,published:{mode:record.header.mode,detail,regrade}}
 })
}
export function useRankingSettings(r:PublishedResult['record']){
 pendingRecipe=r
 modal().close()
 toast(t('다음 Truth 200 새 실행에 적용 · 서버와 모델을 선택하세요.','Applied to the next new Truth 200 setup. Choose your server and model.'))
}
export function communityRanks(openBoard:(entries:PublishedResult[],valid:()=>boolean)=>Promise<void>,previous?:HTMLElement){
 dialog(t('커뮤니티 랭킹','Community rankings'),'<div class="padded" id="communityRanks"></div>','rankDialog')
 const head=$('.rankDialog .dialogHead h2')
 head.insertAdjacentHTML('beforebegin','<div class="rkBrand"><i class="mark"><b></b><b></b><b></b></i>Truth Benchmark</div>')
 head.insertAdjacentHTML('afterend','<strong class="rkPack">TRUTH 200</strong>')
 if(previous){$('#communityRanks').replaceWith(previous);return}
 void rankings($('#communityRanks'),(resource:string)=>invoke('community_read',{resource}),{
 t,openBoard
 })
}
const field=(k:string,name:string,v:any='')=>'<label>'+esc(name)+'<input id="cs-'+k+'" maxlength="160" value="'+esc(v)+'"></label>'
const blockSelect=(id:string)=>'<label>'+t('주 가중치','Main weights')+'<select id="cs-'+id+'"><option value="">—</option><option value="MoE">MoE experts</option><option value="Dense">Dense FFN</option></select></label>'
function legacyForm(){
 return '<details id="cs-legacy"><summary>'+t('기존 기록 등록 · Legacy','Publish a previous run · Legacy')+'</summary><section class="stack">'+
 '<small>'+t('선택한 기록 한 건의 설정과 문항별 측정값, 답변 해시를 GitHub에 공개합니다. 추론 원문은 제외합니다.','Publish one run’s settings, metrics and answer hashes on GitHub. Reasoning stays private.')+'</small>'+
 '<label class="check"><input type="checkbox" id="cs-oldanswers">'+t('이 기록의 최종 답변도 공개 · 과학 추론 제외','Share final answers for this run · excludes GPQA')+'</label>'+
 '<small>'+t('이미 등록한 기록은 기존 점수에 답변만 추가합니다. 공개한 원문은 GitHub 이력에 남습니다.','Previously submitted runs keep their scores. Published text remains in GitHub history.')+'</small>'+
 '<select id="cs-oldrun"></select><div class="pair cmGrid">'+field('oldversion',t('당시 앱 버전','Original app version'))+field('oldname',t('공개 모델명','Public model name'))+blockSelect('oldblock')+field('oldquant',t('주 양자화 형식','Primary format'))+field('oldbpw','bpw')+field('oldbytes',t('파일 크기 (bytes)','Size (bytes)'))+field('oldsha','SHA-256')+'</div>'+
 '<div class="flow"><button id="cs-oldfile">'+t('모델 파일로 확인','Read model file')+'</button><button id="cs-oldpreview">'+t('공개 내용 확인','Review submission')+'</button></div><pre id="cs-oldout" role="status" style="white-space:pre-wrap;overflow-wrap:anywhere;max-height:240px;overflow:auto"></pre>'+
 '<button class="primary" id="cs-oldpost" hidden>'+t('이 기록만 공개','Publish only this run')+'</button></section></details>'
}
function bindLegacy(selected?:Run,onSubmit?:()=>Promise<void>,expectedUser?:string){
 const el=(key:string)=>$<HTMLInputElement>('#cs-old'+key)
 const box=$<HTMLDetailsElement>('#cs-legacy'),out=el('out'),post=el('post')
 let prepared:any,parts=1,busy=false,seq=0
 const reset=()=>{seq++;prepared=null;post.hidden=true;out.textContent=''}
 const fill=(r:Run)=>{
  el('name').value=legacyName(r)
  el('version').value=r.app||''
  for(const k of ['quant','bpw','sha','bytes','block'])el(k).value=''
  parts=1
 }
 el('run').onchange=()=>{el('answers').checked=false;reset();if(el('run').value)fill(runs[Number(el('run').value)])}
 box.oninput=e=>{if(e.target===el('sha')||e.target===el('bytes'))parts=1;reset()}
 let runs:Run[]=[]
 box.ontoggle=async()=>{
  if(!box.open||runs.length)return
  try{
   runs=(await invoke<Run[]>('list_runs')).filter(r=>r.pack===PACK&&!r.archive&&r.settings)
   el('run').innerHTML='<option value="">'+t('실행 기록 선택','Choose a saved run')+'</option>'+runs.map((r,i)=>'<option value="'+i+'">'+esc(r.label)+' · '+esc(new Date(r.created).toLocaleString())+'</option>').join('')
  }catch(e){out.textContent=String(e)}
 }
 el('file').onclick=async()=>{
  if(busy)return
  reset();busy=true;out.textContent='SHA-256 …'
  try{
   const f=await invoke<any>('community_file',{engine:false})
   if(f){el('sha').value=f.sha;el('bytes').value=String(f.bytes);parts=f.parts}
   out.textContent=''
  }catch(e){out.textContent=String(e)}finally{busy=false}
 }
 el('preview').onclick=async()=>{
  if(busy)return
  reset();busy=true
  const ticket=seq
  try{
   const r=runs[Number(el('run').value)]
   if(!r||!el('run').value)throw Error('Select a saved run')
   const include=el('answers').checked
   const existing=read(receipt+r.id)
   if(existing&&!include)throw Error(t('이미 등록된 기록입니다. 답변 공개를 선택하면 원문만 추가할 수 있습니다.','Already registered. Select answer sharing to add text.'))
   const attempts=await invoke<Attempt[]>('load_attempts',{id:r.id})
   if(attempts.length!==200*r.mode.count||attempts.some(a=>!['pass','fail','limit'].includes(a.status)))throw Error(t('200문항을 모두 완료한 기록을 선택하세요.','Select a complete Truth 200 run.'))
   const rows:Record<string,any>[]=[],texts:string[]=[]
   for(const a of attempts.sort((a,b)=>a.idx-b.idx||a.rep-b.rep)){
    if(ticket!==seq||!box.isConnected)return
    out.textContent=(rows.length+1)+' / '+attempts.length
    const d=await invoke<Detail>('load_detail',{id:r.id,idx:a.idx,rep:a.rep})
    rows.push(await sample(a,d,false))
    if(include)texts.push(d.text)
   }
   const user=await gh('account')
   if(expectedUser&&expectedUser!==user)throw Error(t('GitHub 계정이 변경됐습니다.','GitHub account changed.'))
   const output=await digest(stable(rows.map(x=>x.answerHash)))
   const index=await invoke<{records:any[]}>('community_read',{resource:'rankings'})
   const prior=index.records.find(v=>v.user===user&&v.header.legacy&&(existing?v.issue===existing.issue:v.output===output))
   if(existing&&!prior)throw Error(t('기존 공개 기록과 계정을 확인하세요.','Check the original submission and GitHub account.'))
   let report:ReturnType<typeof legacyReport>,encoded
   if(prior){
    if(!include||prior.sharedAnswers)throw Error(t('이미 등록된 기록입니다.','Already registered.'))
    const g=await invoke<any>('community_read',{resource:prior.gist+'/'+prior.rev})
    report=await unpack(g.files,prior.sha)
    const check=await validate(report)
    const baseRows:Record<string,unknown>[]=report.rows
    if(check.fingerprint!==prior.fingerprint||check.output!==output||check.sharedAnswers||stable(report.header)!==stable(prior.header)||
      rows.some((x,i)=>['idx','rep','status','tokens','elapsed_ms','answerHash'].some(k=>x[k]!==baseRows[i]?.[k])))throw Error(t('기존 기록과 일치하지 않습니다.','Original result mismatch.'))
   }else{
    const app=el('version').value.trim().replace(/^v/,'')
    const name=el('name').value.trim(),quant=el('quant').value.trim(),block=el('block').value
    if(!name||!clean(name)||!/^\d+\.\d+\.\d+$/.test(app))throw Error(t('공개할 모델명과 당시 앱 버전을 확인하세요.','Check the public name and original version.'))
    const sha=el('sha').value.toLowerCase().trim(),bytes=Number(el('bytes').value)
    const profile:any={name,block,quant}
    if(el('bpw').value)profile.bpw=Number(el('bpw').value)
    if(sha)profile.file={sha,bytes,parts}
    else if(el('bytes').value)profile.sizeBytes=bytes
    if(r.settings?.execution==='independent'&&!r.settings.lanes)throw Error(t('독립 실행 수가 남아 있지 않습니다.','Independent lane count is unavailable.'))
    report=legacyReport(r,app,profile,rows)
    encoded=await compress(report)
   }
   const stats=await validate(report)
   const attachment=include?await legacyAnswers(report.rows,texts):null
   if(ticket!==seq||!box.isConnected)return
   const h=report.header
   out.textContent='@'+user+' · Legacy · v'+h.app+' · '+stats.correct+'/200 · '+(stats.tokens??'—')+' tokens\n'+
    (attachment?t('공개할 최종 답변 ','Final answers to publish ')+attachment.count:t('답변 비공개','No answers'))+'\n'+
    JSON.stringify({profile:h.profile,mode:h.mode,settings:h.settings,flags:stats.flags},null,2)
   if(attachment){
    const detail=document.createElement('details'),summary=document.createElement('summary')
    summary.textContent=t('공개할 답변 확인','Review answer text')
    detail.append(summary)
    for(const [i,text] of attachment.entries as [number,string][])detail.append('\n#'+(rows[i].idx+1)+' · '+(rows[i].rep+1)+'\n'+text+'\n')
    out.append(detail)
   }
   if(selected)post.classList.add('primary')
   post.textContent=prior?t('기존 기록에 답변 추가','Add answers to existing run'):t('이 기록 등록하기','Submit this run')
   prepared={user,encoded,id:r.id,header:h,prior,extra:attachment?.data??'',count:attachment?.count??0}
   post.hidden=false
  }catch(e){out.textContent=String(e)}finally{busy=false}
 }
 post.onclick=async()=>{
  const j=prepared
  if(!j||busy)return
  busy=true;box.inert=true;post.disabled=true
  try{
   if(await gh('account')!==j.user||(!j.prior&&read(receipt+j.id)))throw Error('Check account and submissions')
   await update(true)
   if(j.prior){
    const {issue,gist,sha,rev}=j.prior
    await gh('append_answers',{issue,gist,sha,rev,extra:j.extra})
    localStorage.setItem(receipt+j.id,JSON.stringify({...read(receipt+j.id),issue,name:j.header.profile.name,answers:j.count}))
    reset();out.textContent='GitHub · TruthBenchmark-Results #'+issue;return
   }
   if(!j.gist){
    const g=await gh('begin',{data:JSON.stringify(j.header)})
    if(g.user!==j.user)throw Error('GitHub account changed')
    j.gist=g.gist
   }
   const {data,sha,size}=j.encoded
   const issue=await gh('finish',{gist:j.gist,data,sha,extra:j.extra})
   localStorage.setItem(receipt+j.id,JSON.stringify({issue,size,name:j.header.profile.name}))
   reset();out.textContent=t('월드 랭킹 등록 접수 #','World ranking submission #')+issue
   if(selected&&box.isConnected){
    const link=$<HTMLInputElement>('#worldAuto')
    if(link){link.disabled=true;await onSubmit?.()}
    box.querySelectorAll('button,input,select').forEach(x=>x.setAttribute('disabled',''))
   }
  }catch(e){out.textContent=String(e)}finally{
   busy=false;box.inert=false;post.disabled=false
   await update(prefs().enabled)
  }
 }
 if(selected){
  runs=[selected];box.open=true
  el('run').innerHTML='<option value="0">'+esc(selected.label)+'</option>'
  fill(selected)
  const grid=box.querySelector('.cmGrid')!
  const more=document.createElement('details')
  more.innerHTML='<summary>'+t('모델 정보 보완','Edit model details')+'</summary>'
  box.querySelector('summary')!.textContent=t('완료한 벤치 한 건','One completed run')
  grid.before(more)
  more.append(grid,el('file'))
  if(!el('version').value||!el('name').value){
   more.open=true
   out.textContent=t('기록에 없는 모델명이나 앱 버전을 입력한 후 공개 내용을 확인하세요.','Fill in missing name or version, then review the submission.')
  }
  else el('preview').click()
 }
}

function visibleProfile(p:Record<string,any>){
 const out:any=modelProfile(p)
 for(const key of ['engine','version','commit','cuda','kv','draft','context','binary','hardware'])if(p[key]!=null)out[key]=p[key]
 return out
}
const noOffers='truth:world:no-offers'
const shown=new Set<string>()
const legacyName=(r:Run)=>{
 const raw=r.model.trim()
 if(!clean(raw)||raw.startsWith('/')||raw.includes('..')||raw.split('/').length>2||/github_pat_|[\x00-\x1f]|[\\:@]|[.](gguf|bin|basalt|safetensors)$/i.test(raw))return ''
 const id=raw.split('/').at(-1)||''
 return /^[\p{L}\p{N} .+_()-]{1,100}$/u.test(id)?id:''
}
const ready=(r:Run)=>r.pack===PACK&&!r.archive&&!r.imported&&!!r.settings&&r.mode.kind!=='archive'&&
 (r.settings.start??0)===0&&(r.settings.end??199)===199&&!read(receipt+r.id)&&!read(job+r.id)
function complete(line:Line){
 return line.items.length===200&&line.items.every(row=>row.length===line.run.mode.count&&
   Array.from(row).every(a=>a&&['pass','fail','limit'].includes(a.status)))
}
const promptAllowed=()=>!prefs().enabled&&!localStorage.getItem(noOffers)
const cliNote=()=>t('GitHub CLI가 없으면 로그인할 때 자동으로 준비합니다.','If needed, GitHub CLI is prepared during sign-in.')
async function signIn(button:HTMLButtonElement,out:HTMLElement){
 button.disabled=true
 out.textContent=t('GitHub 연결 확인 중…','Checking GitHub…')
 let stop:undefined|(()=>void)
 try{
  stop=await listen<string>('community-login-code',({payload})=>{
   if(!/^[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(payload))return
   out.textContent=t('github.com/login/device 에 입력할 코드 ','Enter at github.com/login/device ')+payload
  })
  const user=await invoke<string>('community_login')
  if(!user)throw Error(t('로그인을 확인하세요.','Check login.'))
  out.textContent=''
  button.textContent='GitHub · @'+user
  return user
 }finally{stop?.();button.disabled=false}
}
async function savePreferences(p:Preferences){
 const before=prefs()
 if(p.enabled&&!p.user)throw Error(t('먼저 GitHub에 로그인하세요.','Sign in to GitHub first.'))
 epoch++
 await update(p.enabled)
 localStorage.setItem(pref,JSON.stringify(p))
 if(!p.enabled||before.user!==p.user||before.answers&&!p.answers)
   for(const k of keys(job))localStorage.removeItem(k)
}
export function offerAfterRun(lines:Line[]){
 if(!promptAllowed()||modal().open)return
 const runs=lines.filter(l=>ready(l.run)&&complete(l)&&!shown.has(l.run.id)).map(l=>l.run)
 if(runs.length)offer(runs)
}
let askedAtRanking=false
export async function offerOnRanking(open:()=>void){
 if(askedAtRanking||!promptAllowed()){open();return}
 askedAtRanking=true
 try{
  const [runs,counts]=await Promise.all([invoke<Run[]>('list_runs'),invoke<Record<string,{byQuestion:number[],detached?:boolean}>>('project_counts')])
  if(modal().open)return
  const available=runs.filter(r=>{
   const c=counts[r.id]
   return ready(r)&&c&&!c.detached&&c.byQuestion.length===200&&c.byQuestion.every(n=>n===r.mode.count)
  }).sort((a,b)=>b.created-a.created)
  if(available.length&&available.every(r=>shown.has(r.id))){open();return}
  offer(available,open)
 }catch{open()}
}
function offer(runs:Run[],next?:()=>void){
 const has=!!runs.length
 const title=has?t('월드 랭킹에 등록할까요?','Submit to the world rankings?'):t('월드 랭킹에 참여할까요?','Join the world rankings?')
 dialog(title,`<section class="padded stack worldInvite">
 <div class="worldBanner">${icon('Globe2',25)} TRUTH 200 <b>WORLD RANKINGS</b></div>
 ${has?`<select id="worldPick" aria-label="${t('등록할 기록','Run to submit')}">${runs.map((r,i)=>'<option value="'+i+'">'+esc(r.label)+' · '+esc(new Date(r.created).toLocaleString())+'</option>').join('')}</select>`:''}
 <p>${has?t('완료한 기록 하나를 선택하세요. GitHub 연결 후 공개할 내용을 확인할 수 있어요.','Choose one finished run. Connect GitHub to review it before publishing.'):t('GitHub를 연결하면 다음 Truth 200부터 결과를 자동 등록할 수 있어요.','Connect GitHub to submit future full Truth 200 runs automatically.')}</p>
 <label class="check"><input type="checkbox" id="worldMute">${t('다시 묻지 않기','Don’t ask again')}</label>
 <div class="flow"><button id="worldLater">${next?t('랭킹만 보기','Just view rankings'):t('나중에','Not now')}</button>
 <button class="primary" id="worldGo">${t('확인','Continue')}</button></div></section>`,'small')
 const root=$('.worldInvite')
 const mute=()=>{if($<HTMLInputElement>('#worldMute').checked)localStorage.setItem(noOffers,'1')}
 const leave=()=>{if(!root.isConnected)return;mute();modal().close();next?.()}
 $('#worldLater').onclick=leave
 $('#closeModal').onclick=leave
 modal().oncancel=e=>{e.preventDefault();leave()}
 $('#worldGo').onclick=()=>{
  mute()
  const selected=has?runs[Number($<HTMLSelectElement>('#worldPick').value)]:undefined
  joinWorld(selected,next)
 }
 runs.forEach(r=>shown.add(r.id))
}
function joinWorld(run?:Run,next?:()=>void){
 dialog(t('월드 랭킹 등록','World rankings'),`<section class="padded stack worldJoin cm">
 <div class="worldBanner">${icon('Globe2',25)} TRUTH 200 <b>WORLD RANKINGS</b></div>
 <button id="worldAuth" class="primary">${t('GitHub 연동하기','Connect GitHub')}</button>
 <small>${cliNote()}</small><strong id="worldStatus" role="status"></strong>
 <div id="worldReady" class="stack" hidden>
 ${run?legacyForm():''}
 <label class="check"><input type="checkbox" id="worldAuto" ${run?'':'checked'}>${t('다음 전체 벤치부터 자동 등록','Automatically submit future full runs')}</label>
 <small>${scopeNote()}</small>
 <button id="worldLink" ${run?'hidden':''}>${t('월드 랭킹 연동 켜기','Enable world rankings')}</button>
 </div><button id="worldClose">${next?t('랭킹 보기','View rankings'):t('닫기','Close')}</button></section>`,'small')
 const root=$('.worldJoin'),auth=$<HTMLButtonElement>('#worldAuth'),out=$('#worldStatus')
 const done=()=>{modal().close();next?.()}
 $('#worldClose').onclick=done
 $('#closeModal').onclick=done
 modal().oncancel=e=>{e.preventDefault();done()}
 let user=''
 async function apply(){
  if(!root.isConnected||!user||!$<HTMLInputElement>('#worldAuto').checked)return
  const p=prefs()
  await savePreferences({...p,enabled:true,user,automatic:true,answers:false})
  toast(t('다음 전체 벤치부터 자동 등록합니다.','Automatic submission is on for new full runs.'))
 }
 if(!run)$('#worldAuto').onchange=()=>{$<HTMLButtonElement>('#worldLink').disabled=!$<HTMLInputElement>('#worldAuto').checked}
 $('#worldLink').onclick=async()=>{try{await apply();done()}catch(e){out.textContent=String(e)}}
 auth.onclick=async()=>{
  try{
   user=await signIn(auth,out)
   if(!root.isConnected||!modal().open)return
   auth.disabled=true;auth.classList.remove('primary')
   $('#worldReady').hidden=false
   if(run)bindLegacy(run,apply,user)
  }catch(e){out.textContent=String(e)}
 }
}
function scopeNote(){
 return t('새 Truth 200 전체 실행은 시작할 때 GitHub 계정, 모델명·용량·해시, 실행 환경과 설정을 공개하고 완료 시 문항별 측정값과 답변 해시를 등록합니다. 원격 장비 등 확인하지 못한 정보는 생략합니다.',
 'New full Truth 200 runs publish your GitHub account, model name, size, hashes, hardware and settings at start, then metrics and answer hashes at completion. Unavailable details are omitted.')
}

export function communitySettings(records:Run[]){
 const p=prefs()
 const models=[...new Set(records.map(r=>r.model))]
 const fields={name:t('공개 모델명','Public model name'),quant:t('주 양자화 형식','Main weight format'),bpw:'bpw',params:t('파라미터 수 · 개','Parameter count'),engine:t('엔진','Engine'),version:t('엔진 버전','Engine version'),commit:'Commit',cuda:'CUDA',kv:'KV',draft:'MTP / DFlash',context:'Context'}
 const receiptRows=keys(receipt).map(k=>read(k)).map(x=>'#'+Number(x.issue)+' · '+esc(x.name)+' · '+Math.ceil(x.size/1024)+' KiB')
 dialog(t('설정','Settings'),'<section class="stack padded cm"><div class="flow"><strong>'+t('월드 랭킹','World rankings')+'</strong><button id="cs-auth">GitHub · '+esc(p.user||t('로그인','Sign in'))+'</button></div>'+
 '<small>'+cliNote()+'</small><div id="cs-login" role="status"></div>'+
 '<label class="check"><input id="cs-enabled" type="checkbox" '+(p.enabled?'checked':'')+'>'+t('월드 랭킹 연동 · 결과 자동 등록','World rankings · auto-submit results')+'</label>'+
 '<div id="cs-sharing" class="stack"><small>'+scopeNote()+'</small>'+
 '<label class="check"><input type="checkbox" id="cs-answer" '+(p.answers?'checked':'')+'>'+t('최종 답변과 재생 시점도 공개 · 추론 및 GPQA 답변 제외','Also publish answers and replay points · excludes reasoning and GPQA answers')+'</label>'+
 '<details><summary>'+t('자동 감지 및 공개 정보 설정','Detection and public profile overrides')+'</summary><div class="stack">'+
 '<label class="check"><input id="cs-auto" type="checkbox" '+((p.automatic??!p.enabled)?'checked':'')+'>'+t('공개 프로필이 없는 모델도 자동 감지 · 끄면 아래 프로필만 등록','Auto-detect unlisted models · turn off for listed profiles only')+'</label>'+
 '<small>'+t('자동 감지 시 서버의 모델 ID에서 공개 이름을 가져옵니다. 수동 프로필이 있으면 그 정보만 사용합니다.','Detection uses the server model ID for the public name. A matching manual profile overrides detection.')+'</small>'+
 '<select id="cs-profile"><option value="-1">'+t('새 공개 프로필','New public profile')+'</option>'+p.profiles.map((x,i)=>'<option value="'+i+'">'+esc(x.public.name+' · '+x.public.engine)+'</option>').join('')+'</select>'+
 '<div class="pair">'+field('url',t('서버 주소 · 로컬 매칭용','Base URL · private match'))+field('model',t('모델 ID · 로컬 매칭용','Model ID · private match'))+'</div><datalist id="cs-models">'+models.map(m=>'<option value="'+esc(m)+'"></option>').join('')+'</datalist>'+
 '<div class="pair cmGrid">'+Object.entries(fields).map(([k,n])=>field(k,n)).join('')+blockSelect('block')+'</div>'+
 '<div class="stack">'+['file','binary','hardware'].map((k,i)=>'<div class="flow"><button id="cs-'+k+'">'+[t('모델 파일 · 분할 선택','Model files / shards'),t('엔진 파일','Engine binary'),t('이 PC 사양 선택','Select local hardware')][i]+'</button><span id="cs-'+k+'-out"></span></div>').join('')+'</div>'+
 '<div class="flow"><button id="cs-clear">'+t('선택 정보 초기화','Clear attachments')+'</button><button id="cs-profile-save">'+t('프로필 등록·갱신','Add / update profile')+'</button></div><pre id="cs-preview"></pre></div></details></div>'+
 '<label class="check"><input type="checkbox" id="cs-mute" '+(localStorage.getItem(noOffers)?'checked':'')+'>'+t('랭킹 등록 제안 숨기기','Hide submission invitations')+'</label>'+
 '<div id="cs-msg" role="status"></div><div class="flow"><button id="cs-retry">'+t('재전송','Retry')+'</button><button class="primary" id="cs-save">'+t('설정 저장','Save settings')+'</button></div>'+
 legacyForm()+'<details><summary>'+t('등록 기록','Submissions')+'</summary>'+[...receiptRows,...keys(job).map(k=>{const j=read(k);return esc(j.header.profile.name+' · '+(j.msg||(j.finished?'Queued':'In progress')))})].join('<br>')+'</details></section>')
 const input=(k:string)=>$<HTMLInputElement>('#cs-'+k),msg=(s:unknown)=>input('msg').textContent=String(s)
 bindLegacy()
 const enabled=input('enabled')
 enabled.onchange=()=>{input('sharing').hidden=!enabled.checked}
 enabled.onchange(new Event('change'))
 input('model').setAttribute('list','cs-models')
 const attachments:any={}
 const refresh=()=>{
 for(const k of ['file','binary','hardware']){
 const x=attachments[k]
 input(k+'-out').textContent=x?k==='hardware'?x.gpu:((x.bytes/1e9).toFixed(2)+' GB · '+x.sha.slice(0,12)):'—'
 }
 input('preview').textContent=JSON.stringify(p.profiles.map(x=>visibleProfile(x.public)),null,2)
 }
 refresh()
 input('profile').onchange=()=>{
 const x=p.profiles[+input('profile').value]
 input('model').value=x?.model||'';input('url').value='';input('url').placeholder=x?t('기존 주소 유지','Keep existing URL'):'http://127.0.0.1:8080/v1'
 for(const k of [...Object.keys(fields),'block'])input(k).value=x?.public[k]??''
 for(const k of ['file','binary','hardware'])attachments[k]=x?.public[k]
 refresh()
 }
 input('clear').onclick=()=>{for(const k of Object.keys(attachments))delete attachments[k];refresh()}
 const connect=async()=>{p.user=await signIn($<HTMLButtonElement>('#cs-auth'),input('login'))}
 input('auth').onclick=async()=>{try{await connect();msg('')}catch(e){input('login').textContent=String(e)}}
 for(const k of ['file','binary','hardware'])input(k).onclick=async()=>{
 try{
 input(k).disabled=true;msg(k==='hardware'?'…':'SHA-256 …')
 const x=await invoke<any>(k==='hardware'?'community_hardware':'community_file',{engine:k==='binary'})
 if(x&&k==='hardware'){
 const g=x.gpu
 if(!Array.isArray(g)||!g.length)throw Error('No GPU')
 const pick=document.createElement('select')
 pick.innerHTML='<option value="">'+t('실행 GPU 선택','Choose inference GPU')+'</option>'+g.map((v:string,i:number)=>'<option value="'+i+'">'+esc(v)+'</option>').join('')
 pick.onchange=()=>{if(pick.value){attachments.hardware={...x,gpu:g[+pick.value]};refresh();msg('')}}
 input('msg').replaceChildren(pick)
 }else{if(x)attachments[k]=x;refresh();msg('')}
 }catch(e){msg(e)}finally{input(k).disabled=false}
 }
 input('profile-save').onclick=async()=>{
 try{
 const idx=+input('profile').value,model=input('model').value.trim(),url=input('url').value.trim()
 const data:any={...attachments,block:input('block').value}
 for(const k of Object.keys(fields)){
 const v=input(k).value.trim()
 if(!clean(v))throw Error('Public fields must not contain secrets or paths')
 if(v)data[k]=(k==='params'||k==='bpw')?Number(v.replaceAll(',','')):v
 }
 if(!model||!data.name||!data.engine||(!url&&idx<0))throw Error('Base URL · Model ID · Public name · Engine')
 if(data.params!==undefined&&(!Number.isSafeInteger(data.params)||data.params<=0))throw Error('Parameter count')
 if(data.bpw!=null&&(!Number.isFinite(data.bpw)||data.bpw<=0))throw Error('Invalid bpw')
 if(!data.bpw&&data.params&&data.file)data.bpw=Number((data.file.bytes*8/data.params).toFixed(5))
 visibleProfile(data)
 const server=url?await serverKey(baseURL(url)):p.profiles[idx].server
 if(p.profiles.some((x,i)=>i!==idx&&x.model===model&&x.server===server))throw Error('Duplicate profile')
 p.profiles[idx<0?p.profiles.length:idx]={server,model,public:data}
 const select=$<HTMLSelectElement>('#cs-profile')
 if(idx<0)select.add(new Option(data.name,String(p.profiles.length-1)))
 select.value=String(idx<0?p.profiles.length-1:idx);select.selectedOptions[0].textContent=data.name
 refresh();msg(t('공개 정보를 확인하고 설정을 저장하세요.','Review and save settings.'))
 }catch(e){msg(e)}
 }
 input('save').onclick=async()=>{
 try{
 p.enabled=enabled.checked;p.answers=p.enabled&&input('answer').checked;p.automatic=input('auto').checked
 if(p.enabled&&!p.user)await connect()
 if(!enabled.isConnected||!modal().open)return
 if(p.enabled&&!p.automatic&&!p.profiles.length)throw Error(t('자동 감지를 켜거나 공개 프로필을 등록하세요.','Enable detection or add a public profile.'))
 await savePreferences(p)
 if(input('mute').checked)localStorage.setItem(noOffers,'1')
 else localStorage.removeItem(noOffers)
 modal().close()
 }catch(e){msg(e)}
 }
 input('retry').onclick=async()=>{await retry();communitySettings(records)}
}
