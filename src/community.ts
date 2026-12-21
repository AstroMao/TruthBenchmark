import {invoke} from '@tauri-apps/api/core'
import {baseURL} from './profiles'
import {version} from '../package.json'
import type {Run,Pack,Line,Mode,Attempt,Detail} from './domain'
import {$,t,dialog,esc,toast,modal} from './ui'
import {cleanSettings,PACK,sample,compress,digest} from './community/format.mjs'
import {validate,stable} from './community/check.mjs'
import {rankings} from './community/rank.mjs'
import './community/rank.css'
import './community.css'

const pref='truth:community:1', job='truth:send:', receipt='truth:submitted:'
type Profile={model:string,server:string,public:Record<string,any>}
type Preferences={enabled:boolean,user:string,answers:boolean,profiles:Profile[]}
const read=(key:string)=>JSON.parse(localStorage.getItem(key)||'null')
const prefs=():Preferences=>read(pref)??{enabled:false,user:'',answers:false,profiles:[]}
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
 if(!j||j.gist||!prefs().enabled)return
 if(await gh('account')!==j.user)throw Error('GitHub account changed')
 if(!read(job+id))return
 const r=await gh('begin',{data:JSON.stringify(j.header)})
 const current=read(job+id)
 if(current&&r.user===current.user)localStorage.setItem(job+id,JSON.stringify({...current,gist:r.gist,online:!current.finished&&!current.offline,msg:''}))
}
export async function beginCommunity(pack:Pack,line:Line,url:string,resume:boolean,mode:Mode,lanes:number){
 const c=prefs(),r=line.run
 if(!c.enabled||pack.kind!=='truth200'||pack.hash!==PACK||!r.settings||r.archive)return
 const server=await serverKey(url),profile=c.profiles.find(x=>x.model===r.model&&x.server===server)
 const key=job+r.id
 if(!profile){if(resume&&read(key))localStorage.removeItem(key);return}
 try{
 for(const f of [profile.public.file,profile.public.binary])if(f&&!(await invoke('community_unchanged',{sha:f.sha})))throw Error(t('파일 변경 · 설정에서 파일을 다시 선택하세요.','File changed. Select it again in Settings.'))
 if(resume){
 const prev=read(key)
 if(prev&&!prev.finished&&(prev.server!==server||stable(prev.header.mode)!==stable(mode)||stable(prev.header.profile)!==stable(profile.public)))localStorage.removeItem(key)
 return
 }
 if(r.settings.start!==0||r.settings.end!==199)return
 const settings=cleanSettings(r.settings)
 if(settings.execution==='independent')Object.assign(settings,{lanes})
 const header={schema:1,app:version,grader:'truth200/'+version,nonce:crypto.randomUUID(),pack:PACK,mode,profile:profile.public,settings,answers:c.answers,parent:pendingRecipe&&stable(pendingRecipe.header.settings)===stable(settings)&&stable(pendingRecipe.header.mode)===stable(mode)?pendingRecipe.issue:null}
 if(!prefs().enabled)return
 localStorage.setItem(key,JSON.stringify({user:c.user,header,server,created:Date.now(),msg:''}))
 if(!navigator.onLine){const j=read(key);localStorage.setItem(key,JSON.stringify({...j,offline:true}));return}
 await reserve(r.id)
 }catch(e){if(resume)localStorage.removeItem(key);status(r.id,String(e));toast(t('커뮤니티 등록 대기 · ','Community pending · ')+String(e))}
}
export function finishCommunity(line:Line){
 const id=line.run.id,j=read(job+id)
 if(!j||j.finished||!prefs().enabled)return
 if(line.items.length!==200||line.items.some(row=>row.length!==j.header.mode.count||row.some(x=>!x||!['pass','fail','limit'].includes(x.status))))return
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
 }catch(e){status(id,String(e))}finally{active.delete(id)}
}
async function retry(){
 if(!prefs().enabled)return
 for(const k of keys(job)){
 const j=read(k)
 if(!j)continue
 const id=k.slice(job.length)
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
export function communityRanks(){
 dialog(t('커뮤니티 랭킹','Community rankings'),'<div class="padded" id="communityRanks"></div>','rankDialog')
 void rankings($('#communityRanks'),(resource:string)=>invoke('community_read',{resource}),{
 reproduce:(r:any)=>{
 
 pendingRecipe=r
 modal().close()
 toast(t('다음 Truth 200 새 실행에 적용 · 서버와 모델을 선택하세요.','Applied to the next new Truth 200 setup. Choose your server and model.'))
 },
 regrade:async(a:any)=>{
 const v=await invoke<{correct:boolean,note:string}>('grade_answer',{idx:a.idx,answer:a.answer,pack:PACK})
 return (v.correct?'✓ ':'✗ ')+v.note
 }
 })
}
const field=(k:string,name:string,v:any='')=>'<label>'+esc(name)+'<input id="cs-'+k+'" maxlength="160" value="'+esc(v)+'"></label>'
export function communitySettings(records:Run[]){
 const p=prefs()
 const models=[...new Set(records.map(r=>r.model))]
 const fields={name:t('공개 모델명','Public model name'),family:t('원본 모델','Model family'),quant:t('양자화 형식','Quantization'),params:t('파라미터 수 · 개','Parameter count'),engine:t('엔진','Engine'),version:t('엔진 버전','Engine version'),commit:'Commit',cuda:'CUDA',kv:'KV',draft:'MTP / DFlash',experts:'Experts',context:'Context',options:t('공개 최적화 옵션','Public optimizations')}
 const receiptRows=keys(receipt).map(k=>read(k)).map(x=>'#'+Number(x.issue)+' · '+esc(x.name)+' · '+Math.ceil(x.size/1024)+' KiB')
 dialog(t('설정','Settings'),'<section class="stack padded cm"><div class="flow"><strong>Community Rankings</strong><label class="check"><input id="cs-enabled" type="checkbox" '+(p.enabled?'checked':'')+'>'+t('결과 자동 등록','Submit automatically')+'</label></div>'+
 '<small>'+t('아래에 등록한 서버·모델에서 새로 시작한 Truth 200 전체 실행만 공유합니다. GitHub 계정, 공개 설정, 문항별 측정값이 공개 Gist와 Issues에 게시됩니다. 끄면 대기 중인 등록도 취소됩니다.','Only new full Truth 200 runs on listed servers and models are eligible. Your GitHub identity, public settings and metrics appear on public Gists and Issues. Turning off cancels pending submissions.')+'</small>'+
 '<div id="cs-sharing" class="stack"><div class="flow"><button id="cs-auth">GitHub · '+esc(p.user||t('연결 확인','Check login'))+'</button><code>gh auth login -h github.com -s gist</code></div>'+
 '<label class="check"><input type="checkbox" id="cs-answer" '+(p.answers?'checked':'')+'>'+t('최종 답변과 재생 시점도 공개 · 추론 및 GPQA 답변 제외','Also publish answers and replay points · excludes reasoning and GPQA answers')+'</label>'+
 '<select id="cs-profile"><option value="-1">'+t('새 공개 프로필','New public profile')+'</option>'+p.profiles.map((x,i)=>'<option value="'+i+'">'+esc(x.public.name+' · '+x.public.engine)+'</option>').join('')+'</select>'+
 '<div class="pair">'+field('url',t('서버 주소 · 로컬 매칭용','Base URL · private match'))+field('model',t('모델 ID · 로컬 매칭용','Model ID · private match'))+'</div><datalist id="cs-models">'+models.map(m=>'<option value="'+esc(m)+'"></option>').join('')+'</datalist>'+
 '<div class="pair cmGrid">'+Object.entries(fields).map(([k,n])=>field(k,n)).join('')+'</div>'+
 '<div class="stack">'+['file','binary','hardware'].map((k,i)=>'<div class="flow"><button id="cs-'+k+'">'+[t('모델 파일 · 분할 선택','Model files / shards'),t('엔진 파일','Engine binary'),t('이 PC 사양 선택','Select local hardware')][i]+'</button><span id="cs-'+k+'-out"></span></div>').join('')+'</div>'+
 '<div class="flow"><button id="cs-clear">'+t('선택 정보 초기화','Clear attachments')+'</button><button id="cs-profile-save">'+t('프로필 등록·갱신','Add / update profile')+'</button></div><pre id="cs-preview"></pre></div>'+
 '<div id="cs-msg" role="status"></div><div class="flow"><button id="cs-retry">'+t('재전송','Retry')+'</button><button class="primary" id="cs-save">'+t('설정 저장','Save settings')+'</button></div>'+
 '<details><summary>'+t('등록 기록','Submissions')+'</summary>'+[...receiptRows,...keys(job).map(k=>{const j=read(k);return esc(j.header.profile.name+' · '+(j.msg||(j.finished?'Queued':'In progress')))})].join('<br>')+'</details></section>')
 const input=(k:string)=>$<HTMLInputElement>('#cs-'+k),msg=(s:unknown)=>input('msg').textContent=String(s)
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
 input('preview').textContent=JSON.stringify(p.profiles.map(x=>x.public),null,2)
 }
 refresh()
 input('profile').onchange=()=>{
 const x=p.profiles[+input('profile').value]
 input('model').value=x?.model||'';input('url').value='';input('url').placeholder=x?t('기존 주소 유지','Keep existing URL'):'http://127.0.0.1:8080/v1'
 for(const k of Object.keys(fields))input(k).value=x?.public[k]??''
 for(const k of ['file','binary','hardware'])attachments[k]=x?.public[k]
 refresh()
 }
 input('clear').onclick=()=>{for(const k of Object.keys(attachments))delete attachments[k];refresh()}
 input('auth').onclick=async()=>{try{p.user=await gh('account');input('auth').textContent='GitHub · '+p.user;msg('')}catch(e){msg(e)}}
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
 const data:any={...attachments}
 for(const k of Object.keys(fields)){
 const v=input(k).value.trim()
 if(!clean(v))throw Error('Public fields must not contain secrets or paths')
 if(v)data[k]=k==='params'?Number(v.replaceAll(',','')):v
 }
 if(!model||!data.name||!data.engine||(!url&&idx<0))throw Error('Base URL · Model ID · Public name · Engine')
 if(data.params!==undefined&&(!Number.isSafeInteger(data.params)||data.params<=0))throw Error('Parameter count')
 if(data.params&&data.file)data.bpw=Number((data.file.bytes*8/data.params).toFixed(5))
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
 const before=prefs()
 p.enabled=enabled.checked;p.answers=input('answer').checked
 if(p.enabled&&(!p.user||!p.profiles.length))throw Error(t('GitHub 연결과 공개 프로필 등록이 필요합니다.','Connect GitHub and add a public profile.'))
 epoch++
 await update(p.enabled)
 localStorage.setItem(pref,JSON.stringify(p))
 if(!p.enabled||before.user!==p.user||before.answers&&!p.answers)for(const k of keys(job))localStorage.removeItem(k)
 modal().close()
 }catch(e){msg(e)}
 }
 input('retry').onclick=async()=>{await retry();communitySettings(records)}
}
