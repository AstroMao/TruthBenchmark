import {invoke} from '@tauri-apps/api/core'
import {getCurrentWindow} from '@tauri-apps/api/window'
import type {Hub} from './hub'
import {$,icon,modal,t} from './ui'

type Release={version:string;bytes:number}
type Result={version:string;ok:boolean;message:string}
type Task='check'|'download'|'install'
const day=86_400_000,retry=1_800_000
const pref='truth-updates-auto',lastKey='truth-updates-last',retryKey='truth-updates-retry'
let hub:Hub|undefined,edition:Promise<boolean>|undefined
let enabled=false,auto=true,loaded=false,loading=false,onClose=false
let timer=0,last=0,retryAt=0,failed='',exitError=''
let target:Release|null=null,ready=false,failedInstall:Result|null=null,task:Task|undefined
const home=()=>!!hub?.updateIdle&&!!$('#rows')&&(!modal().open||!!$('#appUpdates'))
const delay=(ms:number)=>{
 clearTimeout(timer)
 if(auto&&!task&&$('#rows'))timer=window.setTimeout(()=>void tick(),Math.max(ms,0))
}
function persist(key:string,value:string){
 try{localStorage.setItem(key,value);return true}
 catch{failed=t('업데이트 설정을 저장할 수 없습니다.','Unable to save update preferences.');return false}
}
function due(){
 const now=Date.now()
 // Clock corrections must not disable updates indefinitely.
 if(retryAt>now&&retryAt<=now+retry)return retryAt-now
 if(retryAt||last>now||target&&!ready)return 0
 return Math.max(0,last+day-now)
}
function paint(){
 const badge=$<HTMLButtonElement>('#updateBadge'),panel=$('#appUpdates')
 if(!enabled)return
 const tag=target?'v'+target.version:''
 const action=task==='check'?t('업데이트 확인 중…','Checking…'):task==='download'?t('다운로드 중…','Downloading…'):task==='install'?t('설치 준비 중…','Preparing install…'):''
 const version=target?tag+' · '+(target.bytes/1048576).toFixed(1)+' MB':''
 const status=ready?t('설치 준비 완료','Ready to install'):target?t('새 버전','Available'):last?t('최신 버전입니다','Up to date'):t('업데이트','Updates')
 const notice=failedInstall?t('이전 설치 실패','Previous installation failed')+' · v'+failedInstall.version+' · '+failedInstall.message:''
 if(badge){
  badge.hidden=!target&&!failed&&!notice&&!task
  badge.classList.toggle('updateIssue',!!(failed||notice))
  badge.textContent=action||(notice?t('설치 실패','Install failed'):failed?t('업데이트 확인 필요','Check updates'):[tag,status].join(' · '))
  badge.title=t('업데이트 설정 열기','Open update settings')
 }
 if(!panel)return
 panel.hidden=false
 if(!$('#autoUpdates')){
  panel.innerHTML=`<div class="flow"><div class="updateInfo"><b id="updateState" role="status"></b><small id="updateVersion"></small></div>
   <div class="row"><button id="checkUpdates" class="tiny"></button><button id="applyUpdate" class="tiny primary" hidden></button></div></div>
   <label class="check"><input id="autoUpdates" type="checkbox">${t('자동 업데이트','Automatic updates')}</label>
   <p id="autoNote" class="note"></p><p id="updateError" role="status" hidden></p>`
  $('#checkUpdates').onclick=()=>void perform('check',true)
  $('#applyUpdate').onclick=()=>{if(ready)void install(false);else void perform('download',true)}
  $<HTMLInputElement>('#autoUpdates').onchange=e=>{
   const next=(e.target as HTMLInputElement).checked
   if(persist(pref,next?'on':'off'))auto=next
   clearTimeout(timer);paint()
   if(auto)delay(0)
  }
 }
 $('#updateState').textContent=action||(!loaded?t('저장된 업데이트 확인 중…','Checking saved updates…'):failed&&!target?t('업데이트 확인 실패','Could not check for updates'):status)
 $('#updateVersion').textContent=version
 const toggle=$<HTMLInputElement>('#autoUpdates'),check=$<HTMLButtonElement>('#checkUpdates'),apply=$<HTMLButtonElement>('#applyUpdate')
 toggle.checked=auto;toggle.disabled=task==='install'
 check.disabled=!!task||loading||!home()
 check.innerHTML=icon('RefreshCw',14)+(failed?t('다시 확인','Retry check'):t('업데이트 확인','Check for updates'))
 apply.hidden=!target;apply.disabled=check.disabled
 apply.textContent=ready?t('지금 설치 후 재시작','Install and restart'):failed?t('다시 다운로드','Retry download'):t('다운로드','Download')
 $('#autoNote').textContent=onClose
  ?t('하루 한 번 확인해 미리 내려받고, 프로젝트 홈에서 앱을 종료할 때 설치합니다.','Check daily, download in advance, and install when you quit from Projects.')
  :t('하루 한 번 확인해 미리 내려받습니다.','Check daily and download in advance.')
 const error=$('#updateError')
 error.textContent=[notice,failed,exitError].filter(Boolean).join('\n')
 error.hidden=!error.textContent
}

// Never open a dialog or interrupt a run. Home may have changed while a
// network request was in flight, so each phase has its own idle check.
async function perform(next:'check'|'download',manual=false){
 if(!enabled||!loaded||task||(!manual&&!auto)||!home()||(next==='download'&&!target))return
 task=next;failed='';paint()
 try{
  await hub!.waitForWrites()
  if(!home()||(!manual&&!auto))return
  if(next==='check'){
   const info=await invoke<Release|null>('check_update')
   ready=!!info&&ready&&info.version===target?.version
   target=info
   last=Date.now()
   // A release discovered but not downloaded is not a cached "up to date"
   // result. Recheck on next launch instead of losing an available update.
   persist(lastKey,info&&!ready?'0':String(last))
  }else{
   await invoke('download_update',{version:target!.version})
   ready=true
   persist(lastKey,String(last))
  }
  retryAt=0;persist(retryKey,'0')
 }catch(e){
  failed=(next==='check'?t('확인 실패','Check failed'):t('다운로드 실패','Download failed'))+' · '+String(e)
  retryAt=Date.now()+retry;persist(retryKey,String(retryAt))
 }finally{
  task=undefined;paint()
  delay(home()?due():15000)
 }
}
async function tick(){
 if(!enabled||!auto||!loaded||task)return
 if(!home()){delay(15000);return}
 const wait=due()
 if(wait){delay(wait);return}
 await perform(target&&!ready?'download':'check')
}

async function install(onExit:boolean){
 if(!enabled||!target||!ready||task||!home())return
 const version=target.version
 const app=$('#app'),dialog=modal()
 const prevent=(e:Event)=>e.preventDefault()
 task='install';clearTimeout(timer)
 app.inert=true;dialog.inert=true;dialog.addEventListener('cancel',prevent)
 paint()
 try{
  await hub!.waitForWrites()
  if(!home()||!ready||target?.version!==version)throw Error(t('작업이 끝난 뒤 다시 시도하세요.','Wait for the current operation to finish.'))
  await invoke('install_update',onExit?{version,onExit:true}:{version})
  // The native installer owns shutdown after a successful handoff.
 }catch(e){
  dialog.removeEventListener('cancel',prevent);dialog.inert=false;app.inert=false
  task=undefined
  failedInstall={ok:false,version,message:String(e)}
  failed='';ready=false;paint()
  if(onExit){
   // This was already a user-requested exit. Never re-enter the close handler.
   try{await getCurrentWindow().destroy()}catch(err){failed=String(err);paint()}
  }
 }
}
async function initialize(){
 if(loaded||loading)return
 if(!home()){
  clearTimeout(timer)
  if($('#rows'))timer=window.setTimeout(refreshUpdates,15000)
  return
 }
 loading=true
 try{
  edition??=invoke<boolean>('public_build')
  if(!await edition)return
  enabled=true
  auto=localStorage.getItem(pref)!=='off'
  last=Number(localStorage.getItem(lastKey))||0
  retryAt=Number(localStorage.getItem(retryKey))||0
  paint()
  try{
   await getCurrentWindow().onCloseRequested(event=>{
    if(task==='install'){event.preventDefault();return}
    if(!auto||task||!ready||!target||failedInstall?.version===target.version||!home())return
    event.preventDefault()
    return install(true)
   })
   onClose=true
  }catch(e){exitError=t('종료 시 자동 설치를 사용할 수 없습니다.','Install on exit unavailable.')+' '+String(e)}
  const result=await invoke<Result|null>('update_result')
  if(result&&!result.ok)failedInstall=result
  target=await invoke<Release|null>('staged_update')
  ready=!!target
 }catch(e){
  failed=String(e)
  if(!enabled){edition=undefined;return}
 }finally{
  loading=false;loaded=enabled
  paint()
  if(enabled)delay(1800)
 }
}
export function startUpdates(owner:Hub){
 hub=owner
 refreshUpdates()
}
export function refreshUpdates(){
 if(!hub||!$('#rows'))return
 if(!loaded){void initialize();paint();return}
 paint()
 if(auto)delay(1500)
}
