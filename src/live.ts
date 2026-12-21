import type {Attempt} from './domain'

// Request-local observations never become grading, replay or leaderboard data.
export type SlotSample={
 tokens?:number|null
 decode_tps?:number|null
 prefill_tps?:number|null
 prompt_tokens?:number|null
 source:'slots'|'prompt_progress'
}
type Observation=SlotSample & {observed:number}
const live=new WeakMap<Attempt,Observation>()
const finite=(n:number|null|undefined)=>n!=null&&Number.isFinite(n)&&n>=0?n:undefined

export function observe(a:Attempt,s:SlotSample,now=performance.now()){
 if(a.status!=='running')return
 const prev=live.get(a)
 const tokens=finite(s.tokens)
 if(tokens!=null&&tokens<(prev?.tokens??0))return
 const reading=s.source==='prompt_progress'
 live.set(a,{
  source:reading&&prev?.source==='slots'?'slots':s.source,
  observed:reading?prev?.observed??-Infinity:now,
  tokens:tokens??prev?.tokens,
  decode_tps:reading?prev?.decode_tps:finite(s.decode_tps),
  prefill_tps:finite(s.prefill_tps)??prev?.prefill_tps,
  prompt_tokens:finite(s.prompt_tokens)??prev?.prompt_tokens
 })
}
export function endObservation(a:Attempt){live.delete(a)}
export function liveView(a:Attempt,now=performance.now()):Attempt{
 if(a.status!=='running')return a
 const v=live.get(a)
 if(!v)return a
 const fresh=now-v.observed<=2500
 const useSlot=fresh&&v.tokens!=null&&(a.tokens==null||v.tokens>a.tokens)
 return {...a,tokens:useSlot?v.tokens!:a.tokens,
  prompt_tokens:a.prompt_tokens??v.prompt_tokens??null,
  prefill_tps:a.prefill_tps??v.prefill_tps??null,
  decode_tps:useSlot?v.decode_tps??a.decode_tps:a.decode_tps??(fresh?v.decode_tps:null),
  source:useSlot||(!a.decode_tps&&fresh&&v.decode_tps)?'server':a.source}
}
