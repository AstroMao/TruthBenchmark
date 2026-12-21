import {liveView} from './live'
import {Attempt,Line,Mode,color,counted,number as num} from './domain'
import {esc,t,ko} from './ui'

const measures=['decode_tps','prefill_tps','first_ms'] as const
type Metric=typeof measures[number]
const value=(a:Attempt|null|undefined,m:Metric)=>{
 const n=a?.status==='running'?liveView(a)[m]:a?.[m]
 return n!=null&&Number.isFinite(n)&&n>=0?n:null
}
function metricLabel(m:Metric){
 return m==='decode_tps'?t('디코드','Decode'):m==='prefill_tps'?t('프리필','Prefill'):'TTFT'
}
function display(v:number|null,m:Metric){
 return v==null?'—':num(v,m==='first_ms'?0:1)+(m==='first_ms'?' ms':' tok/s')
}
function summary(row:Attempt[],mode:Mode,metric:Metric){
 const points=row.slice(0,mode.count).filter(a=>counted(a)||a.status==='running')
 const v=points.map(a=>value(a,metric)).filter((x):x is number=>x!==null)
 return v.length?v.reduce((a,b)=>a+b,0)/v.length:null
}
function trace(values:(number|null)[],max:number,tint:string){
 const x=(i:number)=>8+288*i/Math.max(1,values.length-1)
 const y=(v:number)=>101-88*v/max
 let paths='',dots='',last=-1,open=false
 values.forEach((v,i)=>{
  if(v===null){open=false;return}
  const px=x(i).toFixed(2),py=y(v).toFixed(2)
  if(!open&&values[i+1]==null)dots+='<circle cx="'+px+'" cy="'+py+'" r="2.6" fill="'+tint+'"/>'
  paths+=(open?'L':'M')+px+','+py
  open=true;last=i
 })
 return (paths?'<path fill="none" stroke="'+tint+'" stroke-width="1.8" stroke-linejoin="round" d="'+paths+'"/>':'')+dots+
 (last<0?'':'<circle cx="'+x(last)+'" cy="'+y(values[last]!)+'" r="3.5" stroke="#14181c" stroke-width="1.5" fill="'+tint+'"/>')
}
export class LiveMetrics{
 metric:Metric='decode_tps'
 cursor:number|null=null
 stamp=0
 render(host:HTMLElement,lines:Line[],mode:Mode,idx:number,force:boolean){
  if(!force&&performance.now()-this.stamp<240)return
  this.stamp=performance.now()
  const n=lines[0].items.length
  const name=(l:Line)=>esc(ko&&l.run.label==='Official NVFP4'?'공식 NVFP4':l.run.label)
  const modeKey=mode.kind+'/'+mode.count
  if(host.dataset.mode!==modeKey){
   host.dataset.mode=modeKey
   host.innerHTML=`<div class="trendTabs">${measures.map(m=>'<button type="button" class="tiny bare" data-metric="'+m+'">'+metricLabel(m)+'</button>').join('')}</div>
    <div class="trendHead flow"><b></b><small></small></div>
    <svg viewBox="0 0 304 110" class="trend" role="img"></svg>
    <div class="flow trendAxis"><small>#1</small><small></small></div>
    <div class="trendKey"></div><div class="watchValues"></div>`
  }
  const svg=host.querySelector<SVGSVGElement>('svg')!
  const draw=()=>{
   const m=this.metric
   host.querySelectorAll<HTMLButtonElement>('[data-metric]').forEach(b=>b.classList.toggle('active',b.dataset.metric===m))
   const series=lines.map(line=>line.items.map(r=>summary(r,mode,m)))
   const at=this.cursor??idx
   const peak=series.reduce((best,s)=>s.reduce<number>((p,v)=>Math.max(p,v??0),best),0)
   const x=8+288*at/Math.max(1,n-1)
   host.querySelector('.trendHead b')!.textContent=t('문항별 평균','Mean by question')+' · '+metricLabel(m)
   host.querySelector('.trendHead small')!.textContent=peak?display(peak,m):'—'
   host.querySelector('.trendAxis small:last-child')!.textContent='#'+n
   svg.setAttribute('aria-label',metricLabel(m))
   svg.innerHTML='<path d="M8 13H296 M8 57H296 M8 101H296" stroke="#36414d" stroke-dasharray="3 4"/>'+
    series.map((s,i)=>trace(s,peak||1,color(lines[i],i))).join('')+
    '<path d="M'+x+' 6V105" stroke="#dbe6f3" opacity=".65"/>'+
    series.map((s,i)=>s[at]==null?'':'<circle cx="'+x+'" cy="'+(101-88*s[at]!/(peak||1))+'" r="3.8" fill="'+color(lines[i],i)+'" stroke="#101419"/>').join('')+
    (series.some(s=>s.some(v=>v!==null))?'':'<text x="152" y="50" text-anchor="middle" fill="#aab5c5" font-size="12">'+t('아직 측정값이 없습니다','No measurements yet')+'</text>')
   host.querySelector('.trendKey')!.innerHTML=lines.map((line,i)=>'<div class="flow"><span class="clip" style="color:'+color(line,i)+'">#'+(at+1)+' · '+name(line)+'</span><strong>'+display(series[i][at],m)+'</strong></div>').join('')
   host.querySelector('.watchValues')!.innerHTML=lines.map((line,i)=>{
    if(!line.live)return ''
    return line.items.flatMap(r=>r.filter(a=>a?.status==='running')).map(a=>liveView(a)).map(live=>'<div class="liveNumbers"><div class="flow"><strong style="color:'+color(line,i)+'">'+name(line)+'</strong><small>'+t('실시간','Live')+' #'+(live.idx+1)+'</small></div><div>'+measures.map(k=>'<span>'+metricLabel(k)+'<b>'+(value(live,k)==null?(k==='prefill_tps'&&live.first_ms!=null?t('종료 후','On finish'):t('측정 중','Measuring')):display(value(live,k),k))+'</b></span>').join('')+'</div><small>'+(live.tokens==null?t('토큰 집계 대기','Awaiting usage'):num(live.tokens)+t(' 토큰',' tokens'))+' · '+esc(live.source==='server'?t('서버 실측','Server metrics'):t('수신 시각 기준','Client timing'))+'</small></div>').join('')
   }).join('')
  }
  host.querySelectorAll<HTMLButtonElement>('[data-metric]').forEach(b=>b.onclick=()=>{this.metric=b.dataset.metric as Metric;draw()})
  svg.onpointermove=e=>{
   const r=svg.getBoundingClientRect()
   const q=Math.round(Math.max(0,Math.min(1,((e.clientX-r.left)*304/r.width-8)/288))*(n-1))
   if(this.cursor!==q){this.cursor=q;draw()}
  }
  svg.onpointerleave=()=>{this.cursor=null;draw()}
  draw()
 }
}