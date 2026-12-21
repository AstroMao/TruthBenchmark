// Wire format. No prompt, chain of thought, endpoint, private label or arbitrary server options.
export const PACK='12993ba9c675d81cc15a88d91929643b6ba5aabfd8d36a09722a7da14ba95c02'
const utf=new TextEncoder()
export async function digest(text){
 return [...new Uint8Array(await crypto.subtle.digest('SHA-256',utf.encode(text)))].map(x=>x.toString(16).padStart(2,'0')).join('')
}
export async function compress(run){
 const bytes=new Uint8Array(await new Response(new Blob([JSON.stringify(run)]).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer())
 let s=''
 for(let i=0;i<bytes.length;i+=32768)s+=String.fromCharCode(...bytes.subarray(i,i+32768))
 const data=btoa(s)
 if(data.length>9000000)throw Error('Replay exceeds 9 MB. No upload.')
 return {data,sha:await digest(data),size:bytes.length}
}
export function cleanSettings(s){
 const extra={}, x=s.extra||{}
 const allowed=['top_k','min_p','max_completion_tokens','frequency_penalty','presence_penalty','repetition_penalty','repeat_penalty','stream','reasoning_effort','chat_template_kwargs','seed','timeout_sec','stream_options']
 for(const [k,v] of Object.entries(x)){
  if(!allowed.includes(k))throw Error('Private or unsupported inference settings')
  if(k==='timeout_sec')continue
  if(k==='chat_template_kwargs'&&v&&Object.keys(v).every(a=>a==='enable_thinking')&&typeof v.enable_thinking==='boolean')extra[k]={enable_thinking:v.enable_thinking}
  else if(k==='stream_options'&&v&&Object.keys(v).every(a=>a==='include_usage')&&typeof v.include_usage==='boolean')extra[k]={include_usage:v.include_usage}
  else if(k==='reasoning_effort'&&['none','minimal','low','medium','high','xhigh'].includes(v))extra[k]=v
  else if(k==='seed'&&(v===false||v===null))extra[k]=v
  else if(k==='stream'&&typeof v==='boolean')extra[k]=v
  else if(k==='stream_options'&&(v===false||v===null))extra[k]=v
  else if(typeof v==='number'&&Number.isFinite(v))extra[k]=v
  else throw Error('Unsupported inference option')
 }
 return {...(s.execution==='independent'&&s.lanes?{lanes:s.lanes}:{}),seed:s.seed,max_tokens:s.max_tokens,temperature:s.temperature,top_p:s.top_p,execution:s.execution||'serial',concurrency:s.concurrency||1,extra}
}
export function metrics(a){
 const row={}
 for(const k of ['idx','rep','seed','status','tokens','finish','source','elapsed_ms','first_ms','decode_tps','prefill_tps','prompt_tokens','prompt_n','predicted_n','prompt_ms','predicted_ms','reasoning_tokens','draft_accepted','draft_proposed','verify_rounds','verify_ms','cached_tokens']){
  const v=a[k]??a.more?.[k]
  if(v!=null&&(typeof v==='number'||['status','finish','source'].includes(k)))row[k]=typeof v==='number'?Math.round(v*1000)/1000:v
 }
 return row
}
export function shareable(idx,text){
 return (idx<100||idx>=150)&&typeof text==='string'&&!/<\/?(?:think|analysis|reasoning)|\[\/?THINK\]|<\|(?:channel|analysis)\|>/i.test(text)
}
// Keep the pinned hash-only run readable by earlier clients. Only final text and
// its row position belong in the optional attachment, never the detail object.
export async function legacyAnswers(rows,texts){
 if(texts.length!==rows.length)throw Error('Incomplete answer set')
 const entries=[]
 for(let i=0;i<rows.length;i++){
  const text=texts[i],r=rows[i]
  if(typeof text!=='string'||await digest(text)!==r.answerHash)throw Error('Answer mismatch #'+(r.idx+1))
  if(text.trim()&&shareable(r.idx,text))entries.push([i,text])
 }
 if(!entries.length)throw Error('No shareable answers')
 return {...await compress(entries),count:entries.length,entries}
}
export async function sample(a,d,publish){
 if(!d||typeof d.text!=='string'||!['pass','fail','limit'].includes(a.status))throw Error('Incomplete answer')
 const row=metrics(a)
 row.answerHash=await digest(d.text)
 // GPQA answers may echo non-public items. Never publish those or streamed reasoning.
 const text=publish&&shareable(a.idx,d.text)
 if(text)row.answer=d.text
 const pts=[],p=d.points||[]
 let ms=-500,n=0,len=0
 for(const [at,l,_,tok] of p){
  if(!Number.isInteger(at)||at-ms<500||at>a.elapsed_ms)continue
  const count=Number.isSafeInteger(tok)&&tok>=n&&tok<=a.tokens?tok:null
  const end=text&&Number.isSafeInteger(l)&&l>=len&&l<=d.text.length?l:len
  if((count==null||count===n)&&end===len)continue
  pts.push([at,count,end]);ms=at;len=end;n=count??n
 }
 if(pts.length)row.points=pts
 return row
}


// Only the primary FFN weight format belongs in a public model description.
export function modelProfile(p){
 const out={}
 for(const k of ['name','quant','block','bpw','file','sizeBytes'])if(p[k]!=null&&p[k]!=='')out[k]=p[k]
 if(out.quant&&!/^[a-z0-9][a-z0-9_.-]{0,31}$/i.test(out.quant))throw Error('Enter one primary weight format')
 if(out.block&&!['MoE','Dense'].includes(out.block))throw Error('Invalid FFN')
 if(out.file)delete out.sizeBytes
 return out
}
export function legacyReport(run,app,profile,rows){
 if(run.pack!==PACK||run.archive||!run.settings)throw Error('Original Truth 200 run required')
 const header={schema:1,legacy:true,app,grader:'legacy',nonce:crypto.randomUUID(),pack:PACK,
  mode:run.mode,settings:cleanSettings(run.settings),profile:modelProfile(profile),answers:false}
 return {header,online:false,duration:null,rows}
}
