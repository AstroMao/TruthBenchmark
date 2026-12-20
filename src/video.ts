import { invoke } from '@tauri-apps/api/core'
import { drawRace, makeTimeline, minSeconds, VIDEO_FPS, VIDEO_FRAMES, type RaceData } from './race'

const scored = (data: RaceData, i: number) => data.models.length > 0 &&
  data.models.every((_, model) => ['pass', 'fail', 'limit'].includes(data.results[model]?.[i]?.status))

/** Inclusive, one-based intervals complete for all selected models. */
export function finishedRanges(data: RaceData) {
  const ranges: { first: number; last: number }[] = []
  for (let i = 0; i < data.questions.length; i++) {
    if (!scored(data, i)) continue
    const prior = ranges.at(-1)
    if (prior?.last === i) prior.last = i + 1
    else ranges.push({ first: i + 1, last: i + 1 })
  }
  return ranges
}

/** Only the selected interval contributes tokens, verdicts and denominators.
 * Keep the source numbering so a clip can be traced back to its pack. */
export function videoRange(data: RaceData, first: number, last: number): RaceData {
  const total = data.questions.length
  if (!Number.isInteger(first) || !Number.isInteger(last) || first < 1 || last > total || first > last)
    throw new RangeError(data.lang === 'ko' ? '문항 범위를 확인하세요.' : 'Check the question range.')
  return {
    title: data.title, lang: data.lang,
    models: data.models.map(({name, color}) => ({name, color})),
    questions: data.questions.slice(first - 1, last),
    results: data.results.map(row => row.slice(first - 1, last)),
    range: first === 1 && last === total ? undefined : { start: first - 1, total },
  }
}

function encodeFrame(canvas: HTMLCanvasElement): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob(blob => {
      if (blob?.type === 'image/jpeg') resolve(blob)
      else reject(new Error('The WebView could not export a JPEG frame.'))
    }, 'image/jpeg', .96)
  })
}

/** Paint an independent canvas, allowing the viewer to keep browsing and receiving live data. */
export async function renderVideo(
  data: RaceData, path: string, onProgress: (fraction: number) => void, signal: AbortSignal,
  frameCount = VIDEO_FRAMES
): Promise<number> {
  signal.throwIfAborted()
  const snapshot = structuredClone(data)
  delete snapshot.liveIndex
  const n = snapshot.questions.length
  if (!n || snapshot.questions.some((_, i) => !scored(snapshot, i))) {
    throw new Error(snapshot.lang === 'ko'
      ? '선택한 구간에서 모든 모델의 채점이 끝나야 합니다.'
      : 'All selected models must be graded in this range.')
  }
  if (!Number.isSafeInteger(frameCount) || frameCount < minSeconds(n) * VIDEO_FPS)
    throw new RangeError(snapshot.lang === 'ko' ? '영상 길이가 부족합니다.' : 'The duration is too short.')

  const canvas = document.createElement('canvas')
  const position = makeTimeline(snapshot, frameCount)
  drawRace(canvas, snapshot, 0)
  await document.fonts.ready
  signal.throwIfAborted()
  const id = await invoke<string>('video_start', { path, frameCount })
  const cancel = () => { void invoke('video_cancel', { id }).catch(() => {}) }
  window.addEventListener('pagehide', cancel, { once: true })
  try {
    for (let i = 0; i < frameCount; i++) {
      signal.throwIfAborted()
      drawRace(canvas, snapshot, position(i))
      const frame = await encodeFrame(canvas)
      signal.throwIfAborted()
      // Waiting for the pipe acknowledgement also bounds memory if the encoder slows down.
      await invoke('video_frame', await frame.arrayBuffer(), {
        headers: { 'x-export': id, 'x-frame': String(i) }
      })
      onProgress((i + 1) / (frameCount + 1))
    }
    signal.throwIfAborted()
    const bytes=await invoke<number>('video_finish', { id })
    onProgress(1)
    return bytes
  } catch (error) {
    await invoke('video_cancel', { id })
    throw error
  } finally {
    window.removeEventListener('pagehide', cancel)
    canvas.width = canvas.height = 0
  }
}