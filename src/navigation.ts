type Track = { live?: boolean, current?: number }
export type Target = { kind: 'live' | 'history', m: number, idx: number }

export function rowTarget(lines: Track[], m: number, inspected: number): Target | null {
 const track=lines[m]
 if(!track)return null
 if(track.live && track.current!=null)return {kind:'live',m,idx:track.current}
 return {kind:'history',m,idx:inspected}
}

// Logical coordinates of the 1600 × 900 board, independent of WebView zoom.
export function boardHit(x:number, y:number, lines:Track[], inspected:number): Target | null {
 if(!lines.length)return null
 if(y>=273 && y<597 && x>=57 && x<1543){
  const pitch=324/lines.length, m=Math.floor((y-273)/pitch)
  if(Math.abs(y-273-(m+.5)*pitch)>Math.min(75,pitch*.47222))return null
  return rowTarget(lines,m,inspected)
 }
 return null
}
