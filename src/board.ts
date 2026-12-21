import {liveView} from './live'
import {scheduleLabel} from './community/rank.mjs'
import {raceGridHit} from './race'
import {boardHit, rowTarget, type Target} from './navigation'
import {drawRace,makeTimeline,type RaceData} from './race'
import {color,counted,Detail,langSource,Line,Mode,number as num,Pack,results,doneCount} from './domain'
import {Inspector} from './panel'
import {$,t,ko,btn,esc,icon,modeHelp,modeSelect,toast} from './ui'
export class Board{
 projectId?:string
 get size(){return this.pack.items.length}
 pos=0
 idx=0
 panel=new Inspector()
 pinned=false
 private holdLive=false
 drain=false
 onDrain:()=>void=()=>{}
 speed=1
 playing=false
 raf=0
 wide=false
 active:{line:Line,idx:number,rep:number,content:Detail}[]=[]
 timeline?:ReturnType<typeof makeTimeline>
 onMode:(s:string)=>void=()=>{}
 onStop:(line?:Line,idx?:number)=>void=()=>{}
 onLink:(line:Line)=>void=()=>{}
 onResume:()=>void=()=>{}
 dispose(){this.pause();this.measured?.disconnect();this.panel.gen++}
 constructor(public pack:Pack,public lines:Line[],public mode:Mode){}
 get running(){return this.lines.some(l=>l.live)}
 get complete(){return this.lines.length>0&&this.lines.every(x=>doneCount(x,this.mode)===this.size)}
 get title(){
  if(this.lines.every(x=>x.run.archive))return 'Qwen4-35B-A3B'
  const names=[...new Set(this.lines.map(x=>x.run.model))]
  return names.length===1?names[0]:t('모델 비교','Model comparison')
 }
 data(video=false,english=!ko):RaceData{
  const focus=this.running&&(!this.pinned||this.holdLive)&&!video?this.idx:undefined
  const colors=new Set<string>()
  const models=this.lines.map((x,i)=>{
   let j=i,c=color(x,j)
   while(colors.has(c)&&!x.run.id.startsWith('ref-')&&j<i+8)c=color(x,++j)
   colors.add(c)
   return {name:!english&&x.run.label==='Official NVFP4'?'공식 NVFP4':x.run.label,color:c,
    schedule:video?undefined:scheduleLabel(x.run.settings,t),
    current:x.live&&!video?(this.holdLive&&this.pinned&&this.active.some(a=>a.line===x&&a.idx===this.idx)?this.idx:x.current):undefined,mode:x.live?'live' as const:'replay' as const}
  })
  return {title:this.lines.every(x=>x.run.archive)?'Qwen4-35B-A3B':(new Set(this.lines.map(x=>x.run.model))).size===1?this.lines[0].run.model:english?'Model comparison':'모델 비교',lang:english?'en':'ko',models,
   questions:this.pack.items.map((q,i)=>({id:q.id,category:q.category,source:langSource(q,i,!english),title:video&&!q.custom&&q.category==='reason'?'GPQA Diamond   ·   #'+(i-99):english?q.en:q.ko,emphasis:this.mode.kind==='archive'&&[67,93,134].includes(i)})),
   liveIndex:focus,results:this.lines.map(x=>results(x,this.mode).map((v,i)=>!x.live&&x.current===undefined&&focus!==undefined&&i>focus?{status:'waiting' as const,tokens:null}:v))}
 }
 mount(){
  this.measured?.disconnect();this.measured=undefined
  this.pause()
  const orig=this.lines.every(l=>l.run.archive)
  const host=$('#workspace')
  host.className='workspace'+(this.wide?' wide':'')
  host.innerHTML=`<main class="stage"><div class="bar"><span id="state" class="pill"></span><select aria-label="${t('평가 모드','Mode')}" id="mode">${modeSelect(this.mode,orig)}</select>${modeHelp()}<span class="summary grow" id="summary"></span>
  <button id="tokensCompare" class="tiny bare">${icon('ChartColumn',15)}${t('토큰 비교','Tokens')}</button><button id="compare" class="tiny bare">${icon('Layers',15)}${t('답변 비교','Compare answers')}</button><button class="tiny bare" id="params">${icon('Settings2',15)}${t('실행 설정','Settings')}</button>${btn('wide','PanelRight',t('상세 화면','Inspector'))}</div>
  <div class="screen"><section class="playerWrap"><canvas id="race" width="1920" height="1080"></canvas>
  <div class="player">${btn('prev','SkipBack',t('이전 문항','Previous'))}${btn('play','Play',t('재생 / 일시정지','Play / Pause'))}${btn('next','SkipForward',t('다음 문항','Next'))}
  <input id="track" class="track grow" aria-label="${t('문항 탐색','Scrub questions')}" type="range" min="0" max="${this.size}" step="1">
  <span class="time" id="time"></span><select id="speed" aria-label="${t('재생 속도','Playback speed')}">${[.1,.25,.5,1,2].map(x=>'<option value="'+x+'" '+(x===this.speed?'selected':'')+'>'+x+'×</option>').join('')}</select>
  ${btn('jumpEnd','ChevronsRight',t('최신 위치','Latest'))}${btn('full','Maximize',t('전체 화면','Fullscreen'))}</div></section></div>
  <div class="transport" id="transport"></div>
  </main><aside class="rail"><div class="tabs"><button id="questions">${icon('BookOpen',16)}${t('문항 상세','Question')}</button><button id="performance">${icon('Activity',16)}${t('성능','Metrics')}</button></div><div class="railNav row">${btn('backQ','ChevronLeft',t('이전','Previous'))}<input id="qNum" aria-label="${t('문항 번호','Question number')}" inputmode="numeric" maxlength="${String(this.size).length}"><small>/ ${this.size}</small>${btn('fwdQ','ChevronRight',t('다음','Next'))}<div class="grow"></div><button id="follow" class="tiny bare"></button></div><section class="railScroll" id="asideBody"></section></aside>`
  const cv=$<HTMLCanvasElement>('#race')
  const selectPos=(e:MouseEvent)=>{
   const d=cv.getBoundingClientRect(),x=(e.clientX-d.left)*1600/d.width,y=(e.clientY-d.top)*900/d.height
   return boardHit(x,y,this.lines,this.idx)??raceGridHit(x,y,this.pack.items,this.lines.length)
  }
  cv.onmousemove=e=>{const hit=selectPos(e);cv.style.cursor=hit?'pointer':'default';cv.title=hit?('#'+(hit.idx+1)+' · '+this.lines[hit.m].run.label+' · '+(ko?this.pack.items[hit.idx].ko:this.pack.items[hit.idx].en)):''}
  cv.onclick=e=>this.openTarget(selectPos(e))
  $('#prev').onclick=$('#backQ').onclick=()=>this.seek(Math.max(1,this.idx))
  $('#next').onclick=$('#fwdQ').onclick=()=>this.seek(Math.min(this.size,this.idx+2))
  $('#play').onclick=()=>this.playing?this.seek(this.pos):this.play()
  $<HTMLInputElement>('#track').oninput=e=>this.seek(+(e.target as HTMLInputElement).value)
  const input=$<HTMLInputElement>('#qNum')
  input.onkeydown=e=>{if(e.key==='Enter')input.blur()}
  input.onchange=()=>{this.seek(Math.min(this.size,Math.max(1,parseInt(input.value)||1)));input.value=String(this.idx+1)}
  $('#speed').onchange=e=>this.speed=Number((e.target as HTMLSelectElement).value)
  $('#wide').onclick=()=>{this.wide=!this.wide;host.classList.toggle('wide',this.wide)}
  $('#full').onclick=()=>document.fullscreenElement?document.exitFullscreen():$('.playerWrap').requestFullscreen().catch(toast)
  $('#follow').onclick=$('#jumpEnd').onclick=()=>{this.pause();this.holdLive=false;this.pinned=false;this.pos=this.size;this.panel.reset();this.draw(true)}
  for(const tab of ['questions','performance'])$('#'+tab).onclick=()=>{this.panel.tab=tab;this.draw(true)}
  $<HTMLSelectElement>('#mode').disabled=this.running
  $('#mode').onchange=e=>this.onMode((e.target as HTMLSelectElement).value)
  this.panel.reset();this.refresh();this.draw(true)
 }
 refresh(){
  if(!$('#transport'))return
  const run=this.running
  this.watchSize()
  const all=this.lines.map(l=>doneCount(l,this.mode))
  const target=this.lines.filter(l=>!l.run.archive&&!(l.run as any).imported).reduce((sum,l)=>sum+l.items.reduce((s,x)=>s+Math.max(0,this.mode.count-x.slice(0,this.mode.count).filter(counted).length),0),0)
  $('#state').className='pill'+(run?' live':'')
  $('#state').innerHTML=icon(run?'Radio':'History',15)+(run?t('실시간','Live'):t('저장 기록','Replay'))
  const independent=this.lines.some(l=>l.run.settings?.execution==='independent')
  $('#summary').innerHTML='<strong>'+this.lines.length+'</strong> '+(independent?t('벤치','runs'):t('모델','models'))+' &nbsp;·&nbsp; '+all.map(n=>num(n)+'/'+this.size).join(' · ')+' '+t('문항 완료','graded')
  $('#transport').innerHTML=this.lines.map((l,i)=>'<div class="runControls"><button type="button" class="legend tiny bare" data-track="'+i+'" style="--c:'+color(l,i)+'"><i class="dot"></i>'+esc(ko&&l.run.label==='Official NVFP4'?'공식 NVFP4':l.run.label)+' &nbsp;'+(l.live?((l.concurrency??1)>1?t('진행 중 ','Active ')+this.active.filter(a=>a.line===l).length:t('실시간','Live')+' #'+((l.current??0)+1)):(l.error?t('오류','Error'):t('기록','Saved')))+(l.live?'<span class="liveRate"></span>':'')+'</button></div>').join('')+'<div class="grow"></div>'+(run?'<button class="danger" id="stop">'+icon('CircleStop',15)+t('중지','Stop')+'</button>':target?'<button id="resume">'+icon('Play',14)+t('남은 ','Resume ')+num(target)+t('회 이어서 실행',' attempts')+'</button>':'')
  $('#transport').querySelectorAll<HTMLButtonElement>('[data-track]').forEach(el=>el.onclick=()=>this.openTarget(rowTarget(this.lines,Number(el.dataset.track),this.idx)))
  if(run)this.lines.forEach((line,i)=>{
   if(!line.live||(line.concurrency??1)<2)return
   const links=document.createElement('div')
   links.className='activeRequests'
   links.style.setProperty('--c',color(line,i))
   for(const slot of this.active.filter(a=>a.line===line)){
    const button=document.createElement('button')
    button.className='tiny bare requestChip'
    button.dataset.request=i+'-'+slot.idx
    button.innerHTML='#'+(slot.idx+1)+' <span class="liveRate"></span>'
    button.onclick=()=>this.openTarget({kind:'history',m:i,idx:slot.idx},true)
    const pair=document.createElement('span')
    pair.className='requestPair'
    const cancel=document.createElement('button')
    cancel.className='tiny bare requestStop'
    cancel.textContent=t('중지','Stop')
    cancel.title=line.run.label+' #'+(slot.idx+1)+t('만 중지',' · Stop this request only')
    cancel.setAttribute('aria-label',cancel.title)
    cancel.onclick=()=>{cancel.disabled=true;this.onStop(line,slot.idx)}
    pair.append(button,cancel)
    links.append(pair)
   }
   $('#transport [data-track="'+i+'"]').after(links)
  })
  if(!run)this.lines.forEach((line,i)=>{
   if(line.run.archive||!line.run.settings||(line.run as Line['run']&{imported?:boolean}).imported||all[i]===this.size)return
   const link=document.createElement('button')
   link.type='button';link.className='tiny bare lineLink'
   link.title=line.run.label+' · '+t('서버 연결','Connect server')
   link.setAttribute('aria-label',link.title)
   link.innerHTML=icon('Link2',15)+' '+t('연결','Connect')
   link.onclick=()=>this.onLink(line)
   $('#transport [data-track="'+i+'"]').after(link)
  })
  if($('#stop')){
   $('#stop').onclick=()=>this.onStop()
   if(this.lines.some(l=>(l.concurrency??1)>1))$('#stop').innerHTML=icon('CircleStop',15)+t('전체 중지','Stop all')
   const drain=document.createElement('button')
   drain.className='tiny stopAfter'
   drain.setAttribute('aria-pressed',String(this.drain))
   drain.innerHTML=icon('Pause',14)+(this.drain?t('중지 예약 취소','Keep running'):t('이번 문항 후 중지','Stop after current'))
   drain.title=t('진행 중인 답변까지만 채점하고 저장합니다.','Finish grading the active answers without starting another request.')
   drain.onclick=()=>this.onDrain()
   $('#stop').before(drain)
  }
  if(this.lines.filter(x=>x.live).length>1){
   $('#stop').innerHTML=icon('CircleStop',15)+t('전체 중지','Stop all')
   this.lines.forEach((line,i)=>{
    if(!line.live)return
    const stop=document.createElement('button')
    stop.className='tiny bare singleStop'
    stop.title=line.run.label+t(' 중지',' · Stop')
    stop.setAttribute('aria-label',stop.title)
    stop.innerHTML=icon('CircleStop',14)+t('중지','Stop')
    stop.onclick=()=>{stop.disabled=true;this.onStop(line)}
    $('#transport [data-track="'+i+'"]').parentElement!.append(stop)
   })
  }
  if($('#resume'))$('#resume').onclick=this.onResume
  $<HTMLSelectElement>('#mode').disabled=run
  $<HTMLButtonElement>('#export').disabled=!this.lines.length
  for(const id of ['new','library'])$<HTMLButtonElement>('#'+id).disabled=run
 }
 private measured?:ResizeObserver
 private watchSize(){
  if(this.measured)return
  const screen=$('#workspace .screen'),player=$('#workspace .playerWrap')
  this.measured=new ResizeObserver(()=>{
   if(!screen.isConnected||document.fullscreenElement)return
   player.style.maxWidth=Math.max(0,(screen.clientHeight-54)*16/9)+'px'
   player.style.minWidth='0'
  })
  this.measured.observe(screen)
 }
 private drawLiveRates(){
  for(const el of document.querySelectorAll<HTMLElement>('#transport .liveRate')){
   const button=el.parentElement!
   const [i,idx]=(button.dataset.request??button.dataset.track!).split('-').map(Number)
   const line=this.lines[i]
   const slots=this.active.filter(v=>v.line===line&&(idx==null||idx===v.idx))
   if(idx!=null)button.classList.toggle('chosen',i===this.panel.selected&&idx===this.idx)
   const current=slots.map(slot=>line.items[slot.idx]?.[slot.rep]).filter(a=>a?.status==='running').map(a=>liveView(a))
   if(idx==null&&(line.concurrency??1)>1){
    const generating=current.filter(a=>!a.note)
    const available=generating.filter(a=>a.decode_tps!=null&&Number.isFinite(a.decode_tps)&&a.decode_tps>0)
    const total=available.reduce((n,a)=>n+a.decode_tps!,0)
    const text=available.length&&available.length===generating.length
      ?t('합산 ','Total ')+num(total,1)+' tok/s':generating.length?t('측정 중','Measuring'):t('정리 중','Finishing')
    if(el.textContent!==text)el.textContent=text
    el.title=t('생성 중인 요청별 디코드 속도의 합','Sum of active request decode rates')
    continue
   }
   const a=current[0]
   // The inspector can be pinned to an old question. Each rate follows its own live request.
   const rate=a?.decode_tps
   const valid=rate!=null&&Number.isFinite(rate)&&rate>0
   el.hidden=idx==null&&!!a?.note&&a.first_ms==null
   const value=a?.note?(a.first_ms==null?t('재연결','Reconnecting'):a.note):valid?num(rate,1)+' tok/s':a?.first_ms==null?t('첫 토큰 대기','Waiting'):t('측정 중','Measuring')
   if(el.textContent!==value)el.textContent=value
   const detail=valid?(a?.source==='server'?t('서버 디코드 속도','Server decode rate'):t('수신 토큰 수와 생성 시간 기준','Received tokens over decode time')):t('서버가 전송한 토큰 수로 계산합니다.','Uses server-reported token counts.')
   if(el.title!==detail)el.title=detail
  }
 }
 draw(force=false){
  if(!$('#race'))return
  if(this.running)this.drawLiveRates()
  const prev=this.idx
  if(this.running&&!this.pinned){
   if(!this.lines[this.panel.selected]?.live){this.panel.selected=this.lines.findIndex(x=>x.live);this.panel.reset()}
   this.idx=this.lines[this.panel.selected].current??0;this.pos=this.idx+1
  }
  else this.idx=Math.max(0,Math.min(this.size-1,Math.ceil(this.pos)-1))
  if(prev!==this.idx)this.panel.reset()
  drawRace($<HTMLCanvasElement>('#race'),this.data(),this.pos)
  const tr=$<HTMLInputElement>('#track')
  tr.value=String(this.pos);tr.style.setProperty('--pct',this.pos/this.size*100+'%')
  $('#time').innerHTML='<strong>'+String(Math.ceil(this.pos)).padStart(3,'0')+'</strong> / '+this.size
  if(document.activeElement!==$('#qNum'))$<HTMLInputElement>('#qNum').value=String(this.idx+1)
  $('#follow').innerHTML=icon(this.running?'Radio':'ChevronsRight',14)+(this.running?(this.pinned?t('실시간 복귀','Follow live'):t('실시간','Live')):t('최종 결과','Summary'))
  for(const tab of ['questions','performance'])$('#'+tab).classList.toggle('active',this.panel.tab===tab)
  if(!this.playing||force||prev!==this.idx)this.panel.draw({lines:this.lines,idx:this.idx,pack:this.pack,mode:this.mode,active:this.active,clickModel:m=>{
   this.pause()
   this.panel.selected=m
   this.holdLive=this.running&&(!this.pinned||this.holdLive)
   this.pinned=true;this.pos=this.idx+1
   this.draw(true)
  }},force)
 }
 openTarget(hit:Target|null,holdLive=false){
  if(!hit)return
  this.pause()
  this.panel.selected=hit.m;this.panel.tab='questions';this.panel.reset()
  this.holdLive=holdLive;this.pinned=hit.kind==='history';this.pos=hit.idx+1
  if(this.wide)$('#wide').click()
  if(document.fullscreenElement)document.exitFullscreen().catch(toast)
  this.draw(true)
 }
 seek(p:number){this.pause();this.holdLive=false;this.pinned=true;this.pos=p;this.draw(true)}
 pause(){cancelAnimationFrame(this.raf);this.playing=false;if($('#play'))$('#play').innerHTML=icon('Play')}
 play(){
  const clock=makeTimeline(this.data())
  let frame=0,last=performance.now(),lastFrame=-1
  if(this.pos<this.size)while(frame<1199&&clock(frame)<this.pos)frame++
  this.holdLive=false;this.pinned=true;this.playing=true;$('#play').innerHTML=icon('Pause')
  const tick=(now:number)=>{
   frame+=(now-last)*.03*this.speed;last=now
   if(Math.floor(frame)!==lastFrame){lastFrame=Math.floor(frame);this.pos=clock(frame);this.draw()}
   if(frame<1199)this.raf=requestAnimationFrame(tick)
   else {this.pause();this.draw(true)}
  };tick(last)
 }
}