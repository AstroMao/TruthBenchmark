import {unpack,validate,aggregate,stable} from './check.mjs'
const esc=s=>String(s??'—').replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;')
const fmt=(n,d=1)=>Number.isFinite(n)?n.toLocaleString('en-US',{maximumFractionDigits:d}):'—'
const col={accuracy:'Accuracy %',decode:'Decode tok/s',prefill:'Prefill tok/s',tokens:'Tokens',perCorrect:'Tokens / correct',tts:'TTS s',ttft:'TTFT ms',duration:'Run min',size:'Size GB'}
const value=(r,k)=>k==='size'?(r.header.profile.file?.bytes??r.header.profile.sizeBytes)/1e9:k==='duration'&&r.duration!=null?r.duration/60000:r[k]
const model=p=>[p.name,p.quant,p.bpw?'('+p.bpw.toFixed(2)+' bpw)':''].filter(Boolean).join(' ')
const mode=h=>h.mode.kind+' '+h.mode.need+'/'+h.mode.count
const options=(arr)=>arr.map(x=>'<option>'+esc(x)+'</option>').join('')
const color=['#37e0b2','#62ccff','#b6e775','#ffb15d','#d9afff']
export async function rankings(host,read,actions={}){
 host.classList.add('tbRanks')
 const el=s=>host.querySelector(s)
 host.innerHTML='<p>Loading rankings…</p>'
 try{
 const {records,updated}=await read('rankings')
 if(!Array.isArray(records))throw Error('Invalid rankings')
 const groups=aggregate(records.filter(x=>!x.flags.length))
 const unique=f=>options([...new Set(records.map(f).filter(Boolean))].sort())
 host.innerHTML='<div class="rkTitle"><span>COMMUNITY &nbsp; / &nbsp; TRUTH 200</span><small>'+esc(new Date(updated).toLocaleString())+'</small></div>'+
 '<div class="rkStats">'+[[groups.length,'Configurations'],[records.length,'Runs'],[new Set(records.map(x=>x.uid)).size,'Contributors'],[records.filter(x=>x.flags.length).length,'Under review']].map(([n,k])=>'<div><strong>'+n+'</strong>'+k+'</div>').join('')+'</div>'+
 '<div class="rkTools"><input placeholder="Model or hash" type="search"><select id="filterMode"><option value="">All modes</option>'+unique(r=>mode(r.header))+'</select><select id="filterGPU"><option value="">All GPUs</option>'+unique(r=>r.header.profile.hardware?.gpu)+'</select><select id="filterEngine"><option value="">All engines</option>'+unique(r=>r.header.profile.engine)+'</select><select id="filterLevel"><option value="">Ranked</option>'+options(['Community','Checked','Cross-reported','Legacy','Under review'])+'</select><select id="sortBy">'+Object.entries(col).map(([k,v])=>'<option value="'+k+'">'+v+'</option>').join('')+'</select><button id="watch" disabled>Compare</button></div><div id="rkList"></div><div id="rkPanel"></div>'
 const chosen=new Map(),panel=el('#rkPanel')
 const show=()=>{
 const q=el('input').value.toLowerCase(),k=el('#sortBy').value,l=el('#filterLevel').value
 const match=(sel,v)=>!el(sel).value||el(sel).value===v
 const list=(l==='Under review'?records.filter(r=>r.flags.length).map(r=>({...r,level:l,users:1,runs:1})):groups).filter(r=>{
  const p=r.header.profile
  return (!l||r.level===l)&&[p.family,p.name,p.quant,p.file?.sha].join(' ').toLowerCase().includes(q)&&match('#filterMode',mode(r.header))&&match('#filterGPU',p.hardware?.gpu)&&match('#filterEngine',p.engine)
 }).sort((a,b)=>!Number.isFinite(value(a,k))?1:!Number.isFinite(value(b,k))?-1:(value(a,k)-value(b,k))*(['accuracy','decode','prefill'].includes(k)?-1:1))
 const cols=[...new Set([k,'accuracy','decode','tts','perCorrect'])]
 el('#rkList').innerHTML=list.length?'<table><thead><tr><th></th><th>Model · weights</th>'+cols.map(c=>'<th>'+col[c]+'</th>').join('')+'<th>Runs</th></tr></thead><tbody>'+list.map((r,i)=>{
 const p=r.header.profile
 return '<tr><td><input type="checkbox" aria-label="Select run" '+(chosen.has(r.issue)?'checked':'')+'></td><td><button>'+esc(model(p))+'</button><small>'+esc([p.block==='MoE'?'MoE experts':p.block==='Dense'?'Dense FFN':'',p.engine,p.hardware?.gpu,mode(r.header),r.header.legacy?'Legacy · v'+r.header.app:r.level].filter(Boolean).join(' · '))+'</small></td>'+cols.map(c=>'<td>'+fmt(value(r,c))+'</td>').join('')+'<td>'+r.runs+'</td></tr>'
 }).join('')+'</tbody></table>':'<div class="rkEmpty"><b>'+(records.length?'No matching runs':'No public runs yet')+'</b><p>Completed Truth 200 runs appear here after validation.</p></div>'
 host.querySelectorAll('tbody tr').forEach((tr,i)=>{
 const r=list[i]
 tr.querySelector('input').onchange=e=>{if(e.target.checked)chosen.set(r.issue,r);else chosen.delete(r.issue);el('#watch').disabled=!chosen.size}
 tr.querySelector('button').onclick=()=>{
 const runs=records.filter(x=>x.key===r.key)
 panel.innerHTML='<h3>'+esc(model(r.header.profile))+'</h3><p>Size '+(Number.isFinite(value(r,'size'))?fmt(value(r,'size'),2)+' GB':'—')+' · SHA-256 <code style="overflow-wrap:anywhere">'+esc(r.header.profile.file?.sha)+'</code></p><p>'+r.users+' contributor(s) · '+esc(col[k])+' · median '+fmt(value(r,k))+' · mean '+fmt(k==='size'?value(r,k):k==='duration'&&r.durationMean!=null?r.durationMean/60000:r[k+'Mean'])+'</p><div class="rkTools">'+runs.map(x=>'<button>#'+x.issue+' · '+esc(x.user)+' · '+x.accuracy+'% '+esc(x.flags.join(', '))+'</button>').join('')+'</div><div id="rkDetail"></div>'
 panel.querySelectorAll('.rkTools button').forEach((btn,j)=>btn.onclick=()=>play(el('#rkDetail'),[runs[j]]))
 play(el('#rkDetail'),[r])
 }
 })
 }
 for(const f of host.querySelectorAll('.rkTools input,.rkTools select'))f.oninput=show
 el('#watch').onclick=()=>play(panel,[...chosen.values()])
 show()
 let serial=0
 async function play(box,rs){
 const id=++serial
 box.innerHTML='<p>Loading replay…</p>'
 try{
 const data=await Promise.all(rs.map(async r=>{
 const g=await read(r.gist+'/'+r.rev),run=await unpack(g.files,r.sha)
 const checked=await validate(run)
 if(checked.fingerprint!==r.fingerprint||stable(run.header)!==stable(r.header))throw Error('Run changed')
 return run
 }))
 if(id!==serial)return
 box.innerHTML='<div class="rkTools"><button id="rkPlay">▶ Replay</button><input id="rkQ" type="range" min="1" max="200" value="1"><b id="rkN"></b><select id="rkRep">'+options(Array.from({length:Math.max(...rs.map(r=>r.header.mode.count))},(_,i)=>i+1))+'</select></div><div id="rkBars"></div><div id="rkInspect"></div>'
 const get=s=>box.querySelector(s)
 let timer
 const update=(frac=1)=>{
 const i=+get('#rkQ').value-1,j=+get('#rkRep').value-1
 get('#rkN').textContent=['Math','Coding','Science','Instructions'][Math.floor(i/50)]+' · '+(i+1)+' / 200'
 const arr=data.map(({rows,header:h})=>{
 const q=rows.slice(i*h.mode.count,(i+1)*h.mode.count)
 const a=q[j]
 const prefix=rows.slice(0,i*h.mode.count)
 const cum=prefix.every(x=>x.tokens!=null)&&q.every(x=>x.tokens!=null)?(prefix.reduce((v,x)=>v+x.tokens,0)+q.reduce((v,x)=>v+x.tokens,0)*frac)/h.mode.count:null
 return {cum,a}
 })
 const max=Math.max(1,...data.map(d=>d.rows.reduce((n,x)=>n+(x.tokens||0),0)/d.header.mode.count))
 get('#rkBars').innerHTML=arr.map(({cum,a},n)=>'<div style="--t:'+color[n%5]+'"><strong>'+esc(model(rs[n].header.profile))+'</strong> &nbsp; '+fmt(cum,0)+' tokens · '+(a?esc(a.status)+' · +'+fmt(a.tokens)+' · '+fmt(a.elapsed_ms/1000)+'s':'—')+'<div class="rkTrack"><div style="width:'+((cum||0)/max*100)+'%"></div></div></div>').join('')
 if(frac!==1)return
 get('#rkInspect').innerHTML=arr.map(({a},n)=>'<article><b>'+esc(model(rs[n].header.profile))+' · #'+rs[n].issue+'</b> &nbsp; '+rs[n].correct+'/200 · '+rs[n].areas.join(' / ')+'<p>'+esc(rs[n].flags.join(' · '))+'</p>'+(a?'<div class="rkTools"><input type="range" min="0" max="'+Math.ceil(a.elapsed_ms)+'" value="'+Math.ceil(a.elapsed_ms)+'" '+(!a.points?'disabled':'')+'><small></small></div><pre class="rkText"></pre><details><summary>Metrics &amp; settings</summary><pre>'+esc(JSON.stringify({...rs[n].header,question:{...a,points:undefined,answer:undefined}},null,2))+'</pre></details>':'')+(actions.reproduce?'<button class="copyConfig">Use settings</button>':'<button class="copyConfig">Download settings</button>')+(actions.regrade&&a?.answer&&a.status!=='limit'?'<button class="regrade">Regrade locally</button>':'')+'</article>').join('')
 get('#rkInspect').querySelectorAll('article').forEach((art,n)=>{
 const {a}=arr[n],r=rs[n]
 art.querySelector('.copyConfig').onclick=()=>{
 if(actions.reproduce)return actions.reproduce(r)
 const url=URL.createObjectURL(new Blob([JSON.stringify(r.header,null,2)],{type:'application/json'})),l=document.createElement('a')
 l.href=url;l.download='Truth-'+r.issue+'.json';l.click();setTimeout(()=>URL.revokeObjectURL(url),3000)
 }
 if(!a)return
 const slider=art.querySelector('input')
 slider.oninput=()=>{
 const end=+slider.value>=a.elapsed_ms,p=a.points?.findLast(x=>x[0]<=+slider.value)
 art.querySelector('small').textContent=fmt(+slider.value/1000)+' s · '+fmt(end?a.tokens:p?.[1])+' tokens'
 art.querySelector('.rkText').textContent=a.answer==null?'Answer not shared':a.answer.slice(0,end?a.answer.length:p?.[2]??0)
 }
 slider.oninput()
 const b=art.querySelector('.regrade')
 if(b)b.onclick=async()=>{b.disabled=true;try{b.textContent=await actions.regrade(a)}catch(e){b.textContent=String(e)}}
 })
 }
 const pause=()=>{clearInterval(timer);timer=null;get('#rkPlay').textContent='▶ Replay'}
 get('#rkQ').oninput=get('#rkRep').oninput=()=>{pause();update()}
 get('#rkPlay').onclick=()=>{
 if(timer){pause();update();return}
 const q=get('#rkQ');if(+q.value===200)q.value=1
 get('#rkPlay').textContent='Ⅱ Pause';get('#rkInspect').innerHTML=''
 let frame=0
 timer=setInterval(()=>{if(!box.isConnected||id!==serial){clearInterval(timer);return}
 if(frame===5){if(+q.value===200){pause();update();return}q.value=+q.value+1;frame=0}
 update(++frame/5)
 },40)
 }
 update()
 box.scrollIntoView({block:'nearest'})
 }catch(e){box.textContent=String(e)}
 }
 }catch(e){host.textContent=String(e)}
}
