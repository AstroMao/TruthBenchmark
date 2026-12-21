import {PACK,shareable,digest,cleanSettings,modelProfile} from './format.mjs'
const assert=(ok,msg='Invalid run')=>{if(!ok)throw Error(msg)}
const num=x=>Number.isFinite(x)&&x>=0&&x<=Number.MAX_SAFE_INTEGER
const int=x=>num(x)&&Number.isSafeInteger(x)
const hex=x=>typeof x==='string'&&/^[0-9a-f]{64}$/.test(x)
const label=x=>typeof x==='string'&&x.length<=160&&!/[\x00-\x1f<>\\\u202a-\u202e\u2066-\u2069]/.test(x)
const keys=(o,set)=>assert(o&&typeof o==='object'&&!Array.isArray(o)&&Object.keys(o).every(k=>set.includes(k)),'Unexpected fields')
export function stable(o){return JSON.stringify(o,(_,v)=>v&&typeof v==='object'&&!Array.isArray(v)?Object.fromEntries(Object.keys(v).sort().map(k=>[k,v[k]])):v)}
const attached=new WeakSet()
export async function unpack(files,sha){
 const run=await unpackParts(files,sha,'run')
 if(!files['answers.sha256'])return run
 assert(run.header.legacy===true&&run.header.answers===false,'Unexpected answers')
 const entries=await unpackParts(files,files['answers.sha256'].content,'answers')
 assert(Array.isArray(entries)&&entries.length>0&&entries.length<=run.rows.length)
 let last=-1
 for(const item of entries){
  assert(Array.isArray(item)&&item.length===2)
  const [i,text]=item
  assert(int(i)&&i>last&&i<run.rows.length,'Bad answer index')
  const row=run.rows[i]
  assert(!('answer' in row)&&shareable(row.idx,text)&&text.trim()&&await digest(text)===row.answerHash,'Answer mismatch')
  row.answer=text
  attached.add(row)
  last=i
 }
 return run
}
async function unpackParts(files,sha,prefix){
 const parts=Object.keys(files).filter(k=>k.startsWith(prefix+'-')&&/^\d\d\.txt$/.test(k.slice(prefix.length+1))).sort()
 assert(parts.length&&parts.length<=12)
 const data=parts.map((k,i)=>{assert(Number(k.slice(prefix.length+1,-4))===i&&!files[k].truncated);return files[k].content}).join('')
 assert(data.length<=9000000&&hex(sha)&&await digest(data)===sha,'Digest mismatch')
 const b=Uint8Array.from(atob(data),s=>s.charCodeAt(0))
 const stream=new Blob([b]).stream().pipeThrough(new DecompressionStream('gzip')).getReader()
 const dec=new TextDecoder('utf-8',{fatal:true})
 let raw='',n=0
 while(true){const {done,value}=await stream.read();if(done)break;n+=value.length;assert(n<=64000000,'Replay too large');raw+=dec.decode(value,{stream:true})}
 return JSON.parse(raw+dec.decode())
}
export async function validate(run){
 keys(run,['header','rows','duration','online'])
 const {header:h,rows,duration,online}=run
 const legacy=h?.legacy===true
 keys(h,['legacy','pack','mode','settings','profile','app','nonce','parent','answers','schema','grader'])
 assert(h.schema===1&&h.pack===PACK&&label(h.app)&&label(h.grader)&&typeof h.answers==='boolean'&&typeof online==='boolean'&&(legacy?duration===null:num(duration)&&duration>0))
 if(legacy){
  assert(!online&&!h.answers&&h.grader==='legacy'&&h.parent==null&&/^\d+\.\d+\.\d+$/.test(h.app),'Invalid legacy metadata')
  assert(stable(h.profile)===stable(modelProfile(h.profile)),'Unexpected legacy profile')
 }else assert(h.legacy===undefined&&h.grader!=='legacy')
 assert(typeof h.nonce==='string'&&/^[0-9a-f-]{36}$/.test(h.nonce)&&(h.parent==null||int(h.parent)))
 const {mode:m,settings:s,profile:p}=h
 keys(m,['kind','count','need'])
 assert(int(m.count)&&int(m.need)&&m.need>0&&m.need<=m.count&&((m.kind==='quick'&&m.count===1&&m.need===1)||(m.kind==='standard'&&m.count===3&&m.need===2)||m.kind==='custom'))
 keys(s,['lanes','seed','temperature','max_tokens','top_p','execution','concurrency','extra'])
 assert(int(s.seed)&&s.seed<=4294967295&&int(s.max_tokens)&&num(s.temperature)&&num(s.top_p)&&s.top_p<=1&&int(s.concurrency)&&s.concurrency>0&&['parallel','serial','independent'].includes(s.execution)&&(s.execution==='parallel'||s.concurrency===1))
 if(s.execution==='independent')assert(int(s.lanes)&&s.lanes>=1&&s.lanes<=256)
 assert(stable(s)===stable(cleanSettings(s)),'Unknown settings')
 keys(p,['name','quant','block','bpw','file','sizeBytes','binary','engine','version','commit','kv','draft','context','cuda','hardware','params'])
 modelProfile(p)
 for(const [k,v] of Object.entries(p)){
  if(['file','binary'].includes(k)){keys(v,['sha','bytes','parts']);assert(hex(v.sha)&&int(v.bytes)&&v.bytes>0&&int(v.parts)&&v.parts>0)}
  else if(k==='hardware'){keys(v,['cpu','ram','os','gpu']);assert(label(v.cpu)&&num(v.ram)&&label(v.os)&&label(v.gpu))}
  else if(k==='sizeBytes')assert(int(v)&&v>0&&!p.file)
  else if(k==='bpw'||k==='params')assert(num(v)&&v>0)
  else assert(label(v))
 }
 assert(label(p.name)&&p.name.trim()&&(legacy||label(p.engine)&&p.engine.trim()))
 if(p.file&&p.params)assert(Math.abs(p.bpw-p.file.bytes*8/p.params)<.001)
 assert(Array.isArray(rows)&&rows.length===200*m.count,'Incomplete benchmark')
 const flags=new Set(),hist=[],answers=[]
 let tokens=0,measured=0,correct=0,limits=0,decode=0,dt=0,pre=0,pt=0,spent=0,passes=0
 const times=[],ttft=[],areas=[0,0,0,0]
 for(let i=0;i<rows.length;i++){
  const r=rows[i]
  keys(r,['idx','rep','seed','status','tokens','finish','source','elapsed_ms','first_ms','decode_tps','prefill_tps','prompt_tokens','prompt_n','predicted_n','prompt_ms','predicted_ms','reasoning_tokens','draft_accepted','draft_proposed','verify_rounds','verify_ms','cached_tokens','answerHash','answer','points'])
  assert(r.idx===Math.floor(i/m.count)&&r.rep===i%m.count&&r.seed===((s.seed+r.idx+1000*r.rep)>>>0),'Missing, repeated or unexpected question / seed')
  assert(['pass','fail','limit'].includes(r.status)&&(r.status==='limit'?['length','max_tokens']:['stop','eos','done']).includes(r.finish),'Inconsistent finish')
  for(const [k,v] of Object.entries(r))if(!['answer','answerHash','status','finish','source','points'].includes(k))assert(num(v))
  assert(['server','client','unavailable',undefined].includes(r.source)&&hex(r.answerHash))
  if(r.answer!==undefined){assert((h.answers||legacy&&attached.has(r))&&(r.idx<100||r.idx>=150)&&typeof r.answer==='string'&&await digest(r.answer)===r.answerHash,'Invalid answer')}
  if(r.points!==undefined){
   assert(Array.isArray(r.points))
   let time=-1,tok=0,len=0
   for(const point of r.points){
    assert(Array.isArray(point)&&point.length===3)
    const [a,b,c]=point
    assert(int(a)&&a>time&&a<=r.elapsed_ms&&(b===null||(int(b)&&b>=tok&&b<=r.tokens))&&int(c)&&c>=len&&c<=(r.answer?.length||0),'Bad timeline')
    time=a;tok=b??tok;len=c
   }
  }
  assert(r.elapsed_ms>0&&!(r.first_ms>r.elapsed_ms+1)&&!(r.draft_accepted>r.draft_proposed),'Timing or draft mismatch')
  if(r.first_ms!=null)ttft.push(r.first_ms)
  times.push(r.elapsed_ms);spent+=r.elapsed_ms
  if(r.status==='pass')passes++
  if(r.status==='limit')limits++
  if(r.rep===m.count-1){if(passes>=m.need){correct++;areas[Math.floor(r.idx/50)]++}passes=0}
  if(r.tokens!=null){
   assert(int(r.tokens))
   const limit=s.extra.max_completion_tokens??s.max_tokens
   if(limit&&r.tokens>limit)flags.add('token limit')
   if(r.predicted_n!=null&&Math.abs(r.predicted_n-r.tokens)>1)flags.add('generation counter')
   if(r.reasoning_tokens>r.tokens)flags.add('token count')
   tokens+=r.tokens;measured++
   const ms=r.predicted_ms??(r.first_ms!=null?r.elapsed_ms-r.first_ms:null)
   if(ms>0){
    const n=r.predicted_ms!=null?(r.predicted_n??r.tokens):Math.max(0,r.tokens-1)
    decode+=n;dt+=ms
    if(r.predicted_ms!=null&&r.decode_tps>0&&Math.abs(r.decode_tps*ms/1000-n)>Math.max(3,n*.05))flags.add('decode timing')
    if(ms>r.elapsed_ms*1.1+100)flags.add('elapsed time')
   }
  }
  if(r.prompt_tokens&&r.prompt_ms>0&&!r.cached_tokens){pre+=r.prompt_n??r.prompt_tokens;pt+=r.prompt_ms}
  hist.push([r.idx,r.rep,r.status,r.tokens,r.elapsed_ms,r.answerHash])
  answers.push(r.answerHash)
 }
 if(!legacy&&spent>duration*s.concurrency*1.02+1000)flags.add('wall clock')
 if(!legacy&&!online)flags.add('offline start')
 if(s.extra.seed===false||s.extra.seed===null)flags.add('no wire seed')
 const count=measured===rows.length?tokens:null
 // Wall rates include queueing, grading and concurrent work. No guessed lane multipliers.
 const inputs=rows.map(r=>r.prompt_n??(r.prompt_tokens!=null?r.prompt_tokens-(r.cached_tokens??0):null))
 const inputCount=inputs.every(v=>int(v)&&v>=0)?inputs.reduce((a,b)=>a+b,0):null
 const outputRate=duration>0&&count!=null?count*1000/duration:null
 const inputRate=duration>0&&inputCount!=null?inputCount*1000/duration:null
 const key=await digest(stable([h.pack,legacy?'legacy/'+h.app:h.grader,m,s,p]))
 return {header:h,key,inputRate,outputRate,sharedAnswers:rows.filter(r=>!!r.answer).length,fingerprint:await digest(stable(hist)),output:await digest(stable(answers)),flags:[...flags],correct,areas,limits,accuracy:correct/2,tokens:count,perCorrect:correct&&count?count/(m.count*correct):null,tts:median(times)/1000,ttft:ttft.length===rows.length?median(ttft):null,decode:dt?decode*1000/dt:null,prefill:pt?pre*1000/pt:null,duration}
}
export function median(a){
 const v=a.filter(Number.isFinite).sort((a,b)=>a-b),n=v.length
 return n?(v[n>>1]+v[(n-1)>>1])/2:null
}
export function aggregate(records){
 const groups=Map.groupBy(records,r=>r.key)
 return [...groups.values()].map(g=>{
  const users=[...Map.groupBy(g,r=>r.uid).values()]
  const best={...g[0],users:users.length,runs:g.length}
  for(const k of ['accuracy','tokens','perCorrect','tts','ttft','decode','prefill','outputRate','inputRate','duration']){
   const v=users.map(rs=>median(rs.map(r=>r[k]))).filter(Number.isFinite)
   best[k]=median(v)
   best[k+'Mean']=v.length?v.reduce((a,b)=>a+b,0)/v.length:null
  }
  best.level=best.header.legacy?'Legacy':best.header.profile.file?(users.length>=2?'Cross-reported':'Checked'):'Community'
  return best
 })
}
