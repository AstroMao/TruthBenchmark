import {createElement,Activity,ChartNoAxesCombined,SquareTerminal,PanelsTopLeft,Library,Settings2,Plus,Play,Pause,SkipBack,SkipForward,ChevronsRight,PanelRight,Scan,Video,Download,Upload,ChevronDown,ChevronLeft,ChevronRight,Check,X,Clock3,CircleCheck,History,ArrowUpRight,ArrowRight,FolderOpen,Link2,Server,RefreshCw,TriangleAlert,FileText,Search,Square,Globe2,CircleStop,BookOpen,Radio,Layers,MonitorPlay,Ellipsis,RotateCcw,Maximize,Minimize,Braces,Unplug,Trash2,NotebookText,Copy,ChevronUp,ChartColumn,ArrowLeft} from 'lucide'
import {Mode,modeName} from './domain'
const icons={Activity,ChartNoAxesCombined,SquareTerminal,PanelsTopLeft,Library,Settings2,Plus,Play,Pause,SkipBack,SkipForward,ChevronsRight,PanelRight,Scan,Video,Download,Upload,ChevronDown,ChevronLeft,ChevronRight,Check,X,Clock3,CircleCheck,History,ArrowUpRight,ArrowRight,FolderOpen,Link2,Server,RefreshCw,TriangleAlert,FileText,Search,Square,Globe2,CircleStop,BookOpen,Radio,Layers,MonitorPlay,Ellipsis,RotateCcw,Maximize,Minimize,Braces,Unplug,Trash2,NotebookText,Copy,ChevronUp,ChartColumn,ArrowLeft}
export const icon=(i:keyof typeof icons,size=17)=>{const s=createElement(icons[i]);s.setAttribute('width',String(size));s.setAttribute('height',String(size));s.setAttribute('aria-hidden','true');return s.outerHTML}
export const $=<T extends HTMLElement=HTMLElement>(s:string)=>document.querySelector<T>(s)!
export const esc=(s:unknown)=>String(s??'').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;').replace(/'/g,'&#39;')
export let ko=(localStorage.getItem('truth-lang')??(navigator.language.startsWith('ko')?'ko':'en'))==='ko'
export function language(k:boolean){ko=k; document.documentElement.lang=k?'ko':'en';localStorage.setItem('truth-lang',k?'ko':'en')}
export const t=(a:string,b:string)=>ko?a:b
export function verdict(status:string){return ({pass:t('정답','Correct'),fail:t('오답','Incorrect'),limit:t('한도 초과','Token limit'),running:t('생성 중','Generating'),waiting:t('대기','Waiting'),error:t('오류','Error')} as Record<string,string>)[status]||status}
export function opt(a:string|number,label:string|number,chosen=false){return '<option value="'+esc(a)+'" '+(chosen?'selected':'')+'>'+esc(label)+'</option>'}
export const modeSelect=(m:Mode,orig:boolean)=>opt('quick','Quick',m.kind==='quick')+opt('standard','Standard',m.kind==='standard')+opt('custom',m.kind==='custom'?modeName(m):'Custom',m.kind==='custom')+(orig?opt('archive',t('원본 기록','Original'),m.kind==='archive'):'')
export const mark='<i class="mark"><b></b><b></b><b></b></i>'
export const btn=(id:string,ico:keyof typeof icons,title:string,cls='')=>'<button id="'+id+'" class="icon '+cls+'" aria-label="'+esc(title)+'" title="'+esc(title)+'">'+icon(ico)+'</button>'
let timer=0
export function toast(message:unknown){const el=$('#toast');el.textContent=String(message).slice(0,600);el.classList.add('show');clearTimeout(timer);timer=window.setTimeout(()=>el.classList.remove('show'),5200)}
export const modal=()=> $<HTMLDialogElement>('#modal')
export function dialog(title:string,body:string,cls=''){
 let d=modal();d.className=cls;d.innerHTML='<div class="dialogHead"><h2>'+esc(title)+'</h2>'+btn('closeModal','X',t('닫기','Close'))+'</div>'+body
 $('#closeModal').onclick=()=>d.close();d.oncancel=null
 if(!d.open)d.showModal()
}
export function custom(m:Mode,apply:(x:Mode)=>void){
 const count=m.kind==='custom'?m.count:3,need=m.kind==='custom'?m.need:2
 dialog(t('사용자 지정 평가','Custom scoring'),`<form id="customMode" class="padded stack"><div class="row"><strong>Custom</strong>${modeHelp('custom')}</div><div class="pair"><label>${t('문항당 실행 횟수','Attempts per question')}<input type="number" required min="1" name="count" value="${count}"></label><label>${t('정답으로 인정할 최소 횟수','Minimum correct attempts')}<input type="number" required min="1" name="need" value="${need}"></label></div><button class="primary">${t('적용','Apply')}</button></form>`,'small')
 $<HTMLFormElement>('#customMode').onsubmit=e=>{e.preventDefault();const f=new FormData($<HTMLFormElement>('#customMode'));const count=Number(f.get('count')),need=Number(f.get('need'));if(need>count||!Number.isSafeInteger(count)||count>4294967295)return toast(t('실행 횟수와 정답 기준을 확인하세요.','Check the number of attempts and threshold.'));modal().close();apply({kind:'custom',count,need})}
}

type HelpMode='quick'|'standard'|'custom'|'archive'|'all'
export function modeHelp(kind:HelpMode='all'){
 const title=t('평가 방식 안내','Scoring help')
 return '<button type="button" class="modeHelp" data-help="'+kind+'" aria-label="'+title+'" title="'+title+'">?</button>'
}
function showModeHelp(el:HTMLElement){
 const scope=el.dataset.help
 const explanations=[
  ['quick','Quick',t('문항당 한 번 풉니다. 기록이 여러 개면 첫 회차만 봅니다.','One answer per question. Only the first attempt counts.')],
  ['standard','Standard',t('문항당 세 번 풉니다. 두 번 이상 맞히면 정답입니다.','Three attempts per question. Two or more correct answers count as a pass.')],
  ['custom','Custom',t('반복 횟수와 최소 정답 횟수를 직접 정합니다. 예를 들어 3/5는 다섯 번 중 세 번 이상 맞혀야 합니다.','Set the number of attempts and required passes. For example, 3/5 requires at least three correct answers in five attempts.')],
  ['archive',t('원본 기록','Original'),t('보관한 전체 회차로 집계합니다. 두 번 이상 맞히면 정답입니다.','Uses all archived attempts. At least two correct answers count as a pass.')]
 ]
 const box=document.createElement('div')
 box.className='scoreHelp';box.popover='auto'
 box.innerHTML=explanations.filter(([k])=>scope==='all'||scope===k).map(([,title,body])=>'<strong>'+title+'</strong><p>'+body+'</p>').join('')+'<footer>'+t('모드만 바꾸면 저장된 답변으로 다시 계산합니다. 부족한 회차는 ‘이어서 실행’을 눌러야 요청합니다.','Changing modes only recalculates stored results. Choose Resume to request missing attempts.')+'</footer>'
 const parent=el.closest('dialog')||document.body
 parent.append(box)
 box.addEventListener('toggle',()=>{if(!box.matches(':popover-open'))box.remove()})
 box.showPopover()
 const rect=el.getBoundingClientRect()
 box.style.left=Math.max(10,Math.min(rect.left-16,innerWidth-box.offsetWidth-12))+'px'
 box.style.top=Math.max(10,rect.bottom+box.offsetHeight+12<innerHeight?rect.bottom+7:rect.top-box.offsetHeight-7)+'px'
}
document.addEventListener('click',e=>{
 const el=(e.target as HTMLElement).closest<HTMLElement>('button.modeHelp')
 if(!el)return
 e.preventDefault();e.stopPropagation();showModeHelp(el)
},true)
