import {Channel,invoke} from '@tauri-apps/api/core'
import type {Pack} from './domain'
import {$,icon,mark,t} from './ui'
import './bootstrap.css'

type Event = {step:number,detail:string}
export async function prepareLibrary():Promise<Pack>{
 const pending=await invoke<boolean>('public_setup')
 if(!pending){
  try{return await invoke<Pack>('get_pack')}
  catch(e){
   if(!String(e).includes('Truth 200 integrity check failed')||!await invoke<boolean>('public_build'))throw e
  }
 }
 const parts=['AIME 2025 · 2024','LiveCodeBench','GPQA Diamond','IFEval']
 const labels=[...parts,t('원본 대조','Verification'),t('채점기','Grader'),'Truth 200']
 $('#app').innerHTML=`<main class="firstStart"><section>
  <div class="firstBrand">${mark} Truth Benchmark</div>
  <h1>Truth 200</h1><p>${t('원본에서 200문항을 한 번만 받아 이 PC에 저장합니다.','Prepare the 200 questions from their original sources once on this PC.')}</p>
  <div class="firstParts">${parts.map((name,i)=>'<div><span>'+name+'</span><strong>50</strong><small>'+[t('수학','Math'),t('코딩','Coding'),t('과학 추론','Science'),t('지시 이행','Instructions')][i]+'</small></div>').join('')}</div>
  <div class="firstLegal">${t('Hugging Face와 GPQA 연구진의 GitHub에서 문제를 받고, GitHub와 PyPI에서 채점 구성 요소를 받습니다. GPQA 예제는 온라인에 공개하지 마세요.','Downloads tasks from Hugging Face and the GPQA authors’ GitHub, and grading components from GitHub and PyPI. Please keep GPQA examples offline.')}</div>
  <div class="firstState" role="status"><div class="flow"><b id="firstLabel"></b><span id="firstDetail"></span></div><progress id="firstProgress" max="7" value="0"></progress></div>
  <p role="alert" class="firstError" hidden></p>
  <div class="firstActions"><button class="primary" id="firstGo">${icon('Download')}${t('원본에서 200문항 받기','Prepare from sources')}</button>
  <button id="firstFile">${icon('FolderOpen')}${t('기존 Truth 200 열기','Use local Truth 200')}</button></div>
  <small>${t('기존 파일을 선택해도 첫 채점기 설치에는 인터넷이 필요합니다.','A network connection is needed for initial grader setup even with a local pack.')}</small>
 </section></main>`
 const go=$<HTMLButtonElement>('#firstGo'),file=$<HTMLButtonElement>('#firstFile'),error=$('.firstError')
 const bar=$<HTMLProgressElement>('#firstProgress')
 return new Promise(resolve=>{
  const install=async(fromFile:boolean)=>{
   go.disabled=file.disabled=true;error.hidden=true
   $('#firstLabel').textContent=t('준비 중','Preparing');$('#firstDetail').textContent=''
   bar.removeAttribute('value')
   const events=new Channel<Event>()
   events.onmessage=({step,detail})=>{
    if(!bar.isConnected)return
    bar.value=step===7?7:step-.5
    $('#firstLabel').textContent=labels[step-1]||'Truth 200'
    $('#firstDetail').textContent=detail
   }
   try{
    if(!await invoke<boolean>('prepare_truth',{fromFile,events})){
     bar.value=0;$('#firstLabel').textContent=''
     return
    }
    resolve(await invoke<Pack>('get_pack'))
   }catch(reason){
    $('#firstLabel').textContent=t('준비 중단','Setup incomplete')
    error.textContent=String(reason);error.hidden=false
    go.textContent=t('다시 받기','Retry')
   }finally{go.disabled=file.disabled=false}
  }
  go.onclick=()=>void install(false)
  file.onclick=()=>void install(true)
 })
}
