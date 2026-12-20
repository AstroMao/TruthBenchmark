import {invoke} from '@tauri-apps/api/core'
import type {Board} from './board'
import {drawRace, makeTimeline, minSeconds, VIDEO_FPS, VIDEO_FRAMES, type RaceData} from './race'
import {finishedRanges, renderVideo, videoRange} from './video'
import {$, btn, dialog, icon, ko, modal, t, toast} from './ui'
import './videoDialog.css'

type Language = RaceData['lang']
type Clip = {data: RaceData, frames: number, position: ReturnType<typeof makeTimeline>}
export let exportJob: AbortController | undefined
export let progress = ''

function timestamp(frames: number) {
  const cs = Math.round(frames * 100 / VIDEO_FPS)
  const two = (n: number) => String(n).padStart(2, '0')
  return two(Math.floor(cs / 6000)) + ':' + two(Math.floor(cs / 100) % 60) + '.' + two(cs % 100)
}

function encoderMessage(error: unknown) {
  if (!String(error).includes('FFMPEG_MISSING')) return String(error)
  return t('FFmpeg를 찾을 수 없습니다. libx264가 포함된 FFmpeg를 설치하고 ffmpeg.exe가 있는 폴더를 PATH에 추가한 뒤 앱을 다시 여세요.',
    'FFmpeg was not found. Install FFmpeg with libx264, add the folder containing ffmpeg.exe to PATH and restart the app.')
}

async function exportClips(board: Board, clips: RaceData[], frames: number, automatic: boolean) {
  const controller = new AbortController()
  exportJob = controller
  const written: string[] = []
  const sizes:string[]=[]
  const paths = () => written.length ? ' · ' + written.join(' / ') : ''
  function update(value: string) {
    progress = value
    const button = $<HTMLButtonElement>('#export')
    if (button) {
      button.disabled = false
      button.title = t('영상 저장 취소', 'Cancel video export')
      button.innerHTML = icon('Square', 14) + value
    }
  }
  try {
    const home = $<HTMLButtonElement>('#home')
    if (home) home.disabled = true
    for (const clip of clips) {
      controller.signal.throwIfAborted()
      const language = clip.lang.toUpperCase()
      const n = clip.questions.length, range = clip.range
      const tag = range ? [range.total, range.start + 1, range.start + n].join('-') : String(n)
      const name = 'Truth-' + tag + '-' + language + '.mp4'
      update(language + ' 0%')
      const path = await invoke<string | null>('save_video', { name, automatic })
      if (!path) {
        toast(t('저장을 취소했습니다.', 'Save cancelled.') + paths())
        return
      }
      if (written.some(other => other.toLowerCase() === path.toLowerCase()))
        throw Error(t('언어별 파일 이름을 다르게 지정하세요.', 'Choose a different file name for each language.'))
      // Native authorization is for a single path. Finish this file before requesting the next.
      const bytes=await renderVideo(clip, path, f => {
        const value = language + ' ' + Math.floor(f * 100) + '%'
        if (value !== progress) update(value)
      }, controller.signal, frames)
      written.push(path)
      sizes.push(language+' '+(bytes/1_000_000).toFixed(2)+' MB')
    }
    toast(t('영상 저장 완료', 'Exported') + ' · ' + sizes.join(' / ') + paths())
  } catch (error) {
    toast((controller.signal.aborted ? t('내보내기 취소', 'Export cancelled') : encoderMessage(error)) + paths())
  } finally {
    exportJob = undefined
    progress = ''
    const home = $<HTMLButtonElement>('#home'), button = $<HTMLButtonElement>('#export')
    if (home) home.disabled = board.running
    if (button) {
      button.title = ''
      button.innerHTML = icon('Video') + t('영상 저장', 'Export video')
    }
  }
}

export function saveVideo(board: Board) {
  if (exportJob) { exportJob.abort(); return }
  if (!board.lines.length || !board.pack.items.length) {
    toast(t('영상에 담을 실행 기록을 먼저 선택하세요.', 'Select a run to preview.'))
    return
  }
  board.pause()
  const capture = () => ({ko: structuredClone(board.data(true, false)), en: structuredClone(board.data(true, true))})
  let snapshot = capture()
  const total = snapshot.ko.questions.length
  let ranges = finishedRanges(snapshot.ko)
  const question = (id: string, name: string) =>
    '<label>' + name + '<input id="' + id + '" type="number" min="1" max="' + total + '" step="1" required></label>'
  dialog(t('비교 영상 만들기', 'Comparison video'), `
    <div class="videoLayout">
      <div class="videoReview">
        <div class="videoTop">
          <strong>${t('영상 미리보기', 'Video preview')}</strong>
          <span id="videoScope"></span>
          <div id="previewLanguages" hidden>
            <button type="button" data-vlang="ko" class="tiny">한국어</button>
            <button type="button" data-vlang="en" class="tiny">EN</button>
          </div>
        </div>
        <div class="videoScreen">
          <canvas id="videoPreview" width="1920" height="1080" aria-label="${t('내보내기 미리보기', 'Export preview')}"></canvas>
          <div id="videoProblem" role="status" hidden></div>
        </div>
        <div class="videoTransport">
          ${btn('videoPlay','Play',t('재생 / 일시정지','Play / pause'))}
          <input id="videoSeek" type="range" min="0" step="1" value="0" aria-label="${t('영상 탐색','Seek through video')}">
          <output id="videoTime"></output>
          ${btn('videoEnd','ChevronsRight',t('최종 결과','View summary'))}
        </div>
        <p class="hint">${t('선택 구간의 토큰과 판정만 집계합니다. 재생 시간은 실제 추론 소요 시간과 다릅니다.',
          'Totals cover only the selected questions. Playback timing is illustrative.')}</p>
      </div>
      <div class="videoOptions">
        <div class="flow"><strong>${t('문항 구간', 'Question range')}</strong>${btn('videoRefresh','RefreshCw',t('최근 채점 반영','Refresh grades'))}</div>
        <select id="videoPreset" aria-label="${t('완료 구간 선택', 'Select a completed range')}"></select>
        <div class="pair">${question('videoFirst', t('시작 번호', 'First question'))}${question('videoLast',t('끝 번호','Last question'))}</div>
        <div class="videoFields">
          <label>${t('영상 언어','Video language')}<select id="videoLang">
            <option value="ko">한국어</option><option value="en">English</option>
            <option value="both">${t('한·영 두 파일', 'Both · 2 files')}</option>
          </select></label>
          <label>${t('길이(초)','Seconds')}<input type="number" id="videoSeconds" step="1" value="${VIDEO_FRAMES / VIDEO_FPS}" required></label>
        </div>
        <label class="check"><input type="checkbox" id="autoSave" checked>${t('앱 데이터 폴더에 자동 저장', 'Save in app data')} / Exports</label>
        <p class="hint" id="exportNote">${t('GPQA는 문항 번호와 분야만 표시합니다. 저장 전 모델 이름과 제목을 확인하세요.',
          'GPQA shows only question numbers and fields. Check model labels and titles before sharing.')}</p>
        <button type="button" id="save" class="primary">${icon('Download')}${t('영상 저장','Export video')}</button>
        <div class="videoFormat">MP4 · H.264 · 1920 × 1080 · 30 fps</div>
        <div id="encoderState" class="hint" role="status"></div>
        <button id="getEncoder" type="button" hidden>${icon('Download',15)} ${t('FFmpeg 받기','Get FFmpeg')} · 39 MB</button>
      </div>
    </div>`, 'videoDialog')

  const d = modal()
  const first = $<HTMLInputElement>('#videoFirst'), last = $<HTMLInputElement>('#videoLast')
  const seconds = $<HTMLInputElement>('#videoSeconds'), lang = $<HTMLSelectElement>('#videoLang')
  const presets = $<HTMLSelectElement>('#videoPreset'), save = $<HTMLButtonElement>('#save')
  const canvas = $<HTMLCanvasElement>('#videoPreview'), seek = $<HTMLInputElement>('#videoSeek')
  const play = $<HTMLButtonElement>('#videoPlay'), end = $<HTMLButtonElement>('#videoEnd')
  const clock = $('#videoTime'), scope = $('#videoScope'), issue = $('#videoProblem')
  const switches = $('#previewLanguages')
  const encoder=$('#encoderState'), download=$<HTMLButtonElement>('#getEncoder')
  let needsEncoder=false
  function checkEncoder(){
    void invoke<string>('encoder_status').then(state=>{
      if(!encoder.isConnected)return
      needsEncoder=state==='missing'
      download.hidden=state!=='missing'&&state!=='path'
      encoder.textContent=state==='verified'?t('FFmpeg 준비 완료','FFmpeg ready')
       :state==='missing'?t('영상 저장에 필요한 FFmpeg를 PyPI에서 한 번 받습니다.','Download FFmpeg from PyPI once for MP4 export.')
       :t('시스템 FFmpeg 사용 · libx264 필요','System FFmpeg · libx264 required')
    }).catch(e=>{encoder.textContent=encoderMessage(e)})
  }
  download.onclick=async()=>{
    download.disabled=true
    encoder.textContent=t('FFmpeg 다운로드 및 파일 검증 중…','Downloading and checking FFmpeg…')
    try{await invoke('prepare_encoder');checkEncoder()}
    catch(e){encoder.textContent=String(e)}
    finally{download.disabled=false}
  }
  checkEncoder()
  let previewLang: Language = ko ? 'ko' : 'en'
  lang.value = previewLang
  let clip: Clip | undefined, raf = 0, frame = 0
  const halt = () => {
    cancelAnimationFrame(raf)
    raf = 0
    play.innerHTML = icon('Play')
  }
  const show = (index: number) => {
    if (!clip) return
    frame = Math.max(0, Math.min(clip.frames - 1, Math.floor(index)))
    const pos = clip.position(frame)
    drawRace(canvas, clip.data, pos)
    seek.value = String(frame)
    clock.textContent = timestamp(frame === clip.frames - 1 ? clip.frames : frame) + ' / ' + timestamp(clip.frames)
    const offset = clip.data.range?.start ?? 0
    scope.textContent = pos === 0 ? t('시작 전', 'Intro') : pos === clip.data.questions.length
      ? t('최종 결과', 'Summary') : '#' + (offset + Math.ceil(pos))
  }
  function playPause() {
    if (!clip) return
    if (raf) { halt(); return }
    if (frame === clip.frames - 1) show(0)
    const start = performance.now() - frame * 1000 / VIDEO_FPS
    play.innerHTML = icon('Pause')
    const tick = (time: number) => {
      if (!clip || !d.open || !canvas.isConnected) { halt(); return }
      const next = Math.floor(Math.max(0, time - start) * VIDEO_FPS / 1000)
      if (next !== frame) show(next)
      if (frame === clip.frames - 1) halt()
      else raf = requestAnimationFrame(tick)
    }
    raf = requestAnimationFrame(tick)
  }
  function update(preserve = false) {
    halt()
    const a = first.valueAsNumber, b = last.valueAsNumber, duration = seconds.valueAsNumber
    const value = a + '-' + b
    presets.value = Array.from(presets.options).some(o => o.value === value) ? value : ''
    const selected = b - a + 1
    const both = lang.value === 'both'
    if (!both) previewLang = lang.value === 'en' ? 'en' : 'ko'
    switches.hidden = !both
    switches.querySelectorAll('button').forEach(button => button.setAttribute('aria-pressed', String(button.dataset.vlang === previewLang)))
    const minimum = minSeconds(Number.isInteger(selected) && selected > 0 ? selected : 1)
    seconds.min = String(minimum)
    let error = ''
    if (!Number.isInteger(a) || !Number.isInteger(b) || a < 1 || b > total || a > b)
      error = t('1~' + total + ' 사이의 시작 번호와 끝 번호를 순서대로 입력하세요.',
        'Choose a start and end between 1 and ' + total + ' in ascending order.')
    else if (!ranges.some(r => r.first <= a && b <= r.last)) {
      const common = ranges.find(r => r.first <= a && a <= r.last)
      const missing = common ? common.last + 1 : a
      error = t('문항 ' + missing + '번의 채점이 끝나지 않았습니다. 모든 모델의 채점이 끝난 구간을 선택하세요.',
        'Question ' + missing + ' is incomplete. Select a range graded for every model.')
    } else if (!Number.isSafeInteger(duration) || !Number.isSafeInteger(duration * VIDEO_FPS) || duration < minimum)
      error = t('이 구간의 영상 길이는 최소 ' + minimum + '초입니다. 초 단위 정수를 입력하세요.',
        'Enter a whole number of seconds, at least ' + minimum + ' for this range.')
    issue.textContent = error
    issue.hidden = !error
    play.disabled = end.disabled = seek.disabled = save.disabled = !!error
    if (error) {
      clip = undefined
      clock.textContent = '—'
      scope.textContent = ''
      seek.value = '0'
      return
    }
    const data = videoRange(snapshot[previewLang], a, b), frames = duration * VIDEO_FPS
    clip = {data, frames, position: makeTimeline(data, frames)}
    seek.max = String(frames - 1)
    show(preserve ? frame : 0)
  }
  function choose(a: number, b: number) {
    first.value = String(a)
    last.value = String(b)
    const minimum = minSeconds(b - a + 1)
    if (seconds.valueAsNumber < minimum) seconds.value = String(minimum)
    update()
  }
  function listRanges(reset: boolean) {
    presets.replaceChildren(new Option(t('직접 지정', 'Custom range'), ''))
    presets.add(new Option(t('전체 문항', 'All questions') + ' · 1–' + total, '1-' + total))
    let best: typeof ranges[number] | undefined
    for (const r of ranges) {
      if (!best || r.last - r.first > best.last - best.first) best = r
      if (r.first !== 1 || r.last !== total)
        presets.add(new Option(t('채점 완료', 'Graded') + ' · ' + r.first + '–' + r.last, r.first + '-' + r.last))
    }
    if (reset) choose(best?.first ?? 1, best?.last ?? total)
    else update(true)
  }

  play.onclick = canvas.onclick = playPause
  end.onclick = () => { halt(); if (clip) show(clip.frames - 1) }
  seek.oninput = () => { halt(); show(seek.valueAsNumber) }
  lang.onchange = () => update(true)
  switches.querySelectorAll('button').forEach(button => {
    button.onclick = () => { previewLang = button.dataset.vlang === 'en' ? 'en' : 'ko'; update(true) }
  })
  for (const el of [first, last, seconds]) el.oninput = () => update()
  presets.onchange = () => {
    if (!presets.value) { first.focus(); first.select(); return }
    const [a,b] = presets.value.split('-').map(Number)
    choose(a, b)
  }
  $('#videoRefresh').onclick = () => {
    const invalid = !clip
    snapshot = capture()
    ranges = finishedRanges(snapshot.ko)
    listRanges(invalid)
  }
  d.addEventListener('close', () => {
    halt()
    canvas.width = canvas.height = 0
  }, {once: true})
  save.onclick = () => {
    update(true)
    if (!clip || exportJob || download.disabled) return
    if(needsEncoder){download.focus();return}
    const languages: Language[] = lang.value === 'both' ? ['ko', 'en'] : [previewLang]
    const clips = languages.map(language => videoRange(snapshot[language], first.valueAsNumber, last.valueAsNumber))
    const automatic = $<HTMLInputElement>('#autoSave').checked
    d.close()
    void exportClips(board, clips, clip.frames, automatic)
  }
  listRanges(true)
  void document.fonts.ready.then(() => {
    if (d.open && canvas.isConnected) show(frame)
  })
}