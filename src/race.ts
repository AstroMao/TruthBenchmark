/** Rendering is a pure projection of the supplied records and cursor, never a wall clock. */
export type RaceStatus = 'pass' | 'fail' | 'limit' | 'running' | 'waiting' | 'error'
export type RaceResult = { tokens: number | null; status: RaceStatus }
export type RaceData = {
  title: string
  lang: 'ko' | 'en'
  models: { name: string; color: string; current?: number; schedule?: string }[]
  questions: { id: string; title: string; category: string; source: string; emphasis?: boolean }[]
  results: RaceResult[][]
  liveIndex?: number
  range?: { start: number; total: number }
}

export const VIDEO_FRAMES = 1200
export const VIDEO_FPS = 30
const intro = 26, outro = 98
export const minSeconds = (questions: number) => Math.ceil((intro + outro + questions) / VIDEO_FPS)
const clamp = (x: number) => Math.max(0, Math.min(1, x))
const fmt = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 })
const digits = (n: number) => String(n).padStart(3, '0')
const available = (r?: RaceResult) => r?.tokens != null && Number.isFinite(r.tokens) && r.tokens >= 0
const tokens = (r?: RaceResult) => available(r) ? r!.tokens! : 0
const graded = (s?: RaceStatus) => s === 'pass' || s === 'fail' || s === 'limit'
const finished = (s?: RaceStatus) => graded(s) || s === 'error'
const fg = '#f5f7fa', dim = '#b6bdca', sub = '#919ba9', accent = '#37e0b2'
const card = '#23272d', line = '#393f49', bg = '#14171b'
const colors: Record<RaceStatus, string> = {
  pass: '#3edda9', fail: '#ff7a82', limit: '#ffc265', running: '#e5fff9', waiting: '#3b414b', error: '#bc9dfa'
}

/** Preserve the original count-up followed by the verdict, with a default 40-second runtime.
 * Freeze the timeline once for export. The live caller may change its data in place.
 */
export function makeTimeline(data: RaceData, frameCount = VIDEO_FRAMES): (frame: number) => number {
  const n = data.questions.length
  const span = frameCount - intro - outro
  const base = Math.min(4, Math.floor(span / Math.max(1, n)))
  const weights = data.questions.map((q, i) => {
    const row = data.models.map((_, m) => data.results[m]?.[i])
    const longest = Math.max(0, ...row.map(tokens))
    const verdicts = new Set(row.map(r => r?.status))
    return Math.pow(longest / 40000, 1.55) * (1 + verdicts.size * .55) + (q.emphasis ? 6 : 0)
  })
  const total = weights.reduce((a, b) => a + b, 0)
  const end = [intro]
  let acc = 0
  for (let i = 1; i <= n; i++) {
    acc += weights[i - 1]
    end.push(intro + i * base + Math.round((span - n * base) * (total ? acc / total : i / n)))
  }
  return (frame: number) => {
    const f = Math.floor(frame)
    if (f < intro || !n) return 0
    if (f >= frameCount - outro) return n
    let i = 0, high = n
    while (high - i > 1) {
      const mid = Math.floor((i + high) / 2)
      if (end[mid] <= f) i = mid
      else high = mid
    }
    const len = end[i + 1] - end[i], local = f - end[i]
    const p = len <= 5 && local >= len - 2 ? .83 + (local - (len - 2)) * .17 : (local + .86) / len
    // Reserve the integer n for the summary, preserving the last verdict beforehand.
    return i + Math.min(i === n - 1 ? .9999999 : 1, p / .57)
  }
}

export function framePosition(data: RaceData, frame: number): number {
  return makeTimeline(data)(frame)
}

type Categories = readonly { category: string }[]
const gridX = 242, gridY = 731.5, gridWidth = 1296, gridHeight = 99

/** Layout runs of adjacent categories in pack order, without reordering questions.
 * Four equal groups retain the original 324-unit pitch and 310-unit cells area. */
export function raceGrid(questions: Categories) {
  const groups: { category: string; start: number; end: number }[] = []
  questions.forEach((q, i) => {
    const last = groups.at(-1)
    if (last?.category === q.category) last.end = i + 1
    else groups.push({ category: q.category, start: i, end: i + 1 })
  })
  const count = Math.max(1, groups.length)
  const gap = Math.min(14, gridWidth / count * .13)
  const fill = gridWidth - count * gap
  const minimum = Math.min(120, fill / count * .45)
  const unit = (fill - minimum * count) / Math.max(1, questions.length)
  return groups.map((group, index) => {
    const size = group.end - group.start
    const x = gridX + (minimum + gap) * index + group.start * unit
    const width = minimum + size * unit
    return { ...group, x, width, step: width / size }
  })
}

/** Input coordinates are in the same 1600 x 900 space used below. */
export function raceGridHit(x: number, y: number, questions: Categories, modelCount: number) {
  if (!Number.isFinite(x) || !Number.isFinite(y) || modelCount <= 0 ||
      x < gridX || x >= gridX + gridWidth || y < gridY || y >= gridY + gridHeight) return null
  const m = Math.floor((y - gridY) * modelCount / gridHeight)
  for (const group of raceGrid(questions)) {
    const dx = x - group.x
    if (dx < 0) break
    if (dx < group.width) {
      const idx = Math.min(group.end - 1, group.start + Math.floor(dx / group.step))
      return { kind: 'history' as const, m, idx }
    }
  }
  return null
}

export function drawRace(canvas: HTMLCanvasElement, data: RaceData, position: number): void {
  if (canvas.width !== 1920) canvas.width = 1920
  if (canvas.height !== 1080) canvas.height = 1080
  const c = canvas.getContext('2d', { alpha: false })
  if (!c) throw new Error('Canvas 2D is unavailable')
  c.setTransform(1.2, 0, 0, 1.2, 0, 0)
  const n = data.questions.length, count = data.models.length, en = data.lang === 'en'
  const t = (ko: string, eng: string) => en ? eng : ko
  const categories: Record<string, string> = {
    math: t('수학', 'Math'), code: t('코딩', 'Coding'), reason: t('과학 추론', 'Science'),
    ifeval: t('지시 이행', 'Instruction following')
  }
  const labels: Record<RaceStatus, string> = {
    pass: t('정답', 'Correct'), fail: t('오답', 'Incorrect'), limit: t('한도 초과', 'Limit hit'),
    running: t('추론 중', 'Generating'), waiting: t('대기', 'Ready'), error: t('오류', 'Error')
  }

  function rect(x: number, y: number, w: number, h: number, fill: string, r = 0, border?: string) {
    if (w <= 0 || h <= 0) return
    c!.fillStyle = fill
    if (!r) { c!.fillRect(x, y, w, h); return }
    c!.beginPath()
    c!.roundRect(x, y, w, h, r)
    c!.fill()
    if (border) { c!.lineWidth = 1; c!.strokeStyle = border; c!.stroke() }
  }
  function txt(x: number, y: number, text: string, size: number, weight = 600, fill = fg,
               align: CanvasTextAlign = 'left', max = 1500) {
    if (!text || max <= 0) return
    c!.font = weight + ' ' + size + 'px "Segoe UI","Noto Sans KR","Malgun Gothic",sans-serif'
    c!.fillStyle = fill
    c!.textBaseline = 'middle'
    c!.textAlign = align
    c!.fillText(text, x, y, max)
  }
  function dot(x: number, y: number, radius: number, fill: string) {
    c!.fillStyle = fill
    c!.beginPath()
    c!.arc(x, y, radius, 0, Math.PI * 2)
    c!.fill()
  }
  function stroke(points: [number, number][], color: string, w: number) {
    c!.beginPath()
    c!.moveTo(...points[0])
    points.slice(1).forEach(p => c!.lineTo(...p))
    c!.lineWidth = w
    c!.strokeStyle = color
    c!.lineCap = 'round'
    c!.lineJoin = 'round'
    c!.stroke()
  }
  function mark(x: number, y: number, status: RaceStatus, r: number) {
    dot(x, y, r, colors[status])
    c!.save()
    c!.translate(x, y)
    c!.scale(r / 10, r / 10)
    if (status === 'pass') stroke([[-4, 0], [-1, 3], [5, -4]], '#112025', 2)
    if (status === 'fail') {
      stroke([[-3.4, -3.4], [3.4, 3.4]], '#341b1b', 2)
      stroke([[3.4, -3.4], [-3.4, 3.4]], '#341b1b', 2)
    }
    if (status === 'limit') {
      rect(-3.6, -4, 2.4, 8, '#352616')
      rect(1.2, -4, 2.4, 8, '#352616')
    }
    if (status === 'error') {
      rect(-1.1, -5, 2.2, 6, '#291e3e')
      dot(0, 4, 1.3, '#291e3e')
    }
    c!.restore()
  }

  const live = data.liveIndex !== undefined && n > 0
  const pos = Math.max(0, Math.min(n, Number.isFinite(position) ? position : 0))
  const first = !live && !pos
  const summary = !live && n > 0 && pos === n
  const active = live ? Math.max(0, Math.min(n - 1, data.liveIndex!)) : Math.max(0, Math.ceil(pos) - 1)
  const ordinal = first ? 0 : active + 1
  const phase = live || summary ? 1 : clamp(pos - active)
  const judged = phase >= .999999
  const revealed = live || summary ? n : Math.max(0, ordinal - (judged ? 0 : 1))
  const q = data.questions[active]
  const groups = raceGrid(data.questions)
  const offset = data.range?.start ?? 0
  const segment = data.range ? '#' + (offset + 1) + '–' + (offset + n) + ' / ' + data.range.total : ''
  const currentRows = data.models.map((_, m) => data.results[m]?.[active])
  const longest = Math.max(0, ...currentRows.map(tokens))
  const rows = data.models.map((model, m) => {
    const row = data.results[m] ?? []
    const cursor = live ? model.current ?? active : active
    const current = row[cursor]
    let right = 0, total = 0, sum = 0, done = 0, missing = 0, reported = 0
    for (let i = 0; i < n; i++) {
      const r = row[i]
      const v = tokens(r)
      total += v
      if (i >= revealed) continue
      sum += v
      if (r?.status === 'pass') right++
      if (graded(r?.status)) done++
      if (available(r)) reported++
      else if (finished(r?.status) || r?.status === 'running') missing++
    }
    let delta = first || summary ? 0 : tokens(current)
    if (!live && !judged && !first) {
      delta = Math.min(delta, longest * phase)
      sum += delta
      if (available(current)) reported++
      else if (finished(current?.status)) missing++
    }
    return { model, row, current, cursor, sum, delta, total, right, done, missing, reported }
  })
  const max = Math.max(1, ...rows.map(r => r.total))
  const tick = Math.pow(10, Math.floor(Math.log10(max)) - 1)
  const cap = Math.ceil(max * 1.05 / tick) * tick
  const complete = rows.length > 0 && rows.every(row => row.done === n)
  const numberText = (r: typeof rows[number]) => !r.reported && r.missing ? '—'
    : fmt.format(r.sum) + (r.missing ? '*' : '')

  rect(0, 0, 1600, 900, bg)
  ;[13, 21, 30].forEach((h, j) => rect(44 + 10 * j, 57 - h, 6, h, accent, 2))
  txt(87, 42, 'Truth Benchmark', 26, 740)
  rect(310, 29, 1, 27, '#474e59')
  txt(332, 42, segment ? data.title + '   ·   ' + segment : data.title, 23, 570, dim, 'left', 898)
  const statusText = first ? t('시작 전', 'Ready')
    : summary ? (complete ? t('최종 결과', 'Results') : t('중간 결과', 'Partial'))
    : live ? t('실시간', 'Live') : t('진행 중', 'Running')
  dot(1275, 43, 5, accent)
  txt(1290, 43, statusText, 18, 650, accent, 'left', 105)
  txt(1471, 41, digits(ordinal), 34, 700, fg, 'right', 74)
  txt(1556, 43, '/ ' + n, 23, 600, dim, 'right', 77)
  const span = 1528 / Math.max(1, groups.length)
  const progress = live ? active + (currentRows.every(r => finished(r?.status)) ? 1 : 0) : pos
  groups.forEach((group, h) => {
    const x = 41 + span * h, width = span - Math.min(10, span * .13)
    rect(x, 77, width, 5, '#343a43', 3)
    rect(x, 77, width * clamp((progress - group.start) / (group.end - group.start)), 5, accent, 3)
  })
  const category = (id: string) => Object.hasOwn(categories, id) ? categories[id] : id
  const groupLabels = [...new Set(groups.map(g => category(g.category)))]
  const context = first || summary
    ? groupLabels.slice(0, 8).join('    /    ') + (groupLabels.length > 8 ? '    +' + (groupLabels.length - 8) : '')
    : [segment && '#' + (offset + ordinal), category(q.category), q.source].filter(Boolean).join('    /    ')
  txt(44, 115, context, 19, 620, accent)
  const heading = first ? [data.title, count > 1 ? t('모델 ' + count + '종 비교', count + ' models') : ''].filter(Boolean).join('   ')
    : summary ? (complete ? t(n + '문항 최종 결과', 'Results across ' + n + ' questions')
      : t(n + '문항 중간 결과', 'Partial results across ' + n + ' questions')) : q.title || q.id
  txt(42, 165, heading, 38, 740, fg, 'left', 1450)
  rect(40, 210, 1520, 400, card, 21, line)
  txt(82, 242, t('모델', 'Model'), 18, 620, dim)
  txt(327, 242, t('누적 생성 토큰', 'Cumulative tokens'), 20, 700)
  if (rows.some(r => r.missing)) txt(548, 242, t('* 집계된 토큰만', '* Reported tokens only'), 15, 550, sub)
  if (!summary) txt(1048, 242, t('이번 문항', 'This question'), 17, 600, dim, 'right')
  txt(1188, 242, summary ? t('정답 수', 'Correct') : t('판정', 'Result'), 18, 620, dim, 'center')
  txt(1509, 242, t('누적 정답률', 'Accuracy'), 19, 690, fg, 'right')
  rect(66, 271, 1468, 1, line)

  const pitch = 324 / Math.max(1, count)
  const scale = Math.min(1, pitch / 108)
  rows.forEach(({ model, row, current, cursor, sum, delta, right }, m) => {
    const y = 273 + pitch * (m + .5)
    const color = model.color
    const verdict = current?.status ?? 'waiting'
    c.save()
    rect(57, y - Math.min(75, pitch * .47222), 1486, Math.min(150, pitch * .94444), '#262a31', 13 * scale)
    const size = Math.min(1, scale * 1.17)
    txt(82, y - 14 * scale, model.name, 22 * size, 730, color, 'left', 204)
    const recent = live ? Math.min(revealed, cursor + 1 - (finished(verdict) ? 0 : 1)) : revealed
    for (let k = 0; k < 7; k++) {
      const i = recent - 7 + k, x = 92 + k * 28, s = row[i]?.status
      if (i >= 0 && finished(s)) mark(x, y + 19 * scale, s, 8.5 * scale)
      else dot(x, y + 19 * scale, 7.6 * scale, '#424952')
    }
    const x = 327, w = 721, len = w * sum / cap, before = w * (sum - delta) / cap
    const baseline = y - 16 * scale
    txt(x, baseline, numberText(rows[m]), 29 * size, 710, fg, 'left', model.schedule ? 210 : 420)
    if (model.schedule) {
      // The configured schedule stays fixed as the number of active requests falls.
      const center = 636, width = 174 * size
      rect(center - width / 2, baseline - 15 * scale, width, 30 * scale, '#303740', 8 * scale, '#45515e')
      txt(center, baseline, model.schedule, 18 * size, 660, fg, 'center', width - 16 * size)
    }
    if (model.current != null) txt(model.schedule ? 808 : 720, baseline, t('실시간 ', 'Live ') + '#' + String(model.current + 1).padStart(3, '0'), 18 * size, 660, color, 'center', 140)
    if (!summary && !first) {
      const extra = available(current) ? '+' + fmt.format(delta) : '—'
      txt(1048, y - 16 * scale, extra, 23 * size, 680, color, 'right', model.schedule && model.current != null ? 158 : 264)
    } else if (summary) txt(1048, y - 16 * scale, t('토큰', 'tokens'), 16 * size, 550, dim, 'right')
    rect(x, y + 12 * scale, w, 17 * scale, '#414851', 6 * scale)
    if (len > 0) {
      rect(x, y + 12 * scale, len, 17 * scale, color, 5 * scale)
      if (delta > 0) rect(x + before, y + 12 * scale, len - before, 17 * scale, '#e5fff9', 2)
      c.shadowColor = color
      c.shadowBlur = judged ? 3 : 12
      rect(x + len - 1.5, y + 8 * scale, 3, 25 * scale, '#faffff', 1.5)
      c.shadowBlur = 0
    }
    if (summary) txt(1188, y, right + ' / ' + n, 22 * size, 700, fg, 'center')
    else if (judged && finished(verdict)) {
      const badge = colors[verdict]
      rect(1114, y - 22 * scale, 148, 44 * scale, badge + '16', 12 * scale)
      mark(1138, y, verdict, 10.2 * scale)
      txt(1200, y, labels[verdict], (en ? 17 : 19) * size, 700, badge, 'center', 107)
    } else {
      const done = !live && !first && available(current) && delta >= tokens(current)
      const text = first || verdict === 'waiting' ? labels.waiting : done ? t('생성 완료', 'Done') : labels.running
      txt(1188, y, text, 18 * size, 600, done ? color : dim, 'center')
    }
    rect(1300, y - 32 * scale, 1, 64 * scale, '#40454e')
    txt(1509, summary ? y : y - 10 * scale, (n ? right * 100 / n : 0).toFixed(1) + '%', 31 * size, 730, fg, 'right')
    if (!summary) txt(1509, y + 22 * scale, right + ' / ' + n, 17 * size, 540, dim, 'right')
    c.restore()
  })
  if (!count) txt(800, 430, t('비교할 모델을 선택하세요', 'Select a model to compare'), 26, 600, dim, 'center')

  rect(40, 630, 1520, 241, card, 21, line)
  txt(69, 666, t(n + '문항 채점표', 'Question results'), 23, 700)
  const legend: RaceStatus[] = ['pass', 'fail', 'limit']
  if (rows.some(r => r.row.slice(0, revealed).some(v => v?.status === 'error'))) legend.unshift('error')
  legend.forEach((s, k) => {
    const x = 1120 + 129 * (k - legend.length + 3)
    mark(x, 666, s, 9)
    txt(x + 17, 666, labels[s], 17, 550, dim, 'left', 108)
  })
  const rowPitch = gridHeight / Math.max(1, count), rowScale = Math.min(1, rowPitch / 33)
  const highlighted = first || summary ? -1 : active
  rows.forEach(({ model }, m) => {
    const y = gridY + (m + .5) * rowPitch
    txt(69, y, model.name, 19 * rowScale, 680, model.color, 'left', 158)
  })
  const compact = groups.some(g => g.width < 62)
  if (compact) {
    const caption = highlighted < 0 ? t('문항 순서', 'Question order') + '   ' + (offset + 1) + ' – ' + (offset + n)
      : '#' + (offset + highlighted + 1) + '   ·   ' + category(q.category)
    txt(gridX, 710, caption, 18, 650, highlighted < 0 ? dim : accent, 'left', gridWidth)
  }
  groups.forEach(({ category: kind, start, end, x, width, step }) => {
    const on = highlighted >= start && highlighted < end
    const range = end - start === 1 ? '#' + (offset + end) : (offset + start + 1) + ' – ' + (offset + end)
    if (!compact && width >= 170) {
      txt(x, 710, category(kind), 19, 650, on ? accent : fg, 'left', width - 96)
      txt(x + width - 1, 710, range, 16, 540, on ? fg : sub, 'right', 93)
    } else if (!compact) {
      txt(x, 699, category(kind), 16, 650, on ? accent : fg, 'left', width)
      txt(x, 718, range, 14, 540, on ? fg : sub, 'left', width)
    }
    rows.forEach(({ row }, m) => {
      const y = gridY + (m + .5) * rowPitch
      for (let i = start; i < end; i++) {
        const left = x + (i - start) * step
        const cell = step - Math.min(3, step * .21)
        if (i === (live ? data.models[m].current ?? highlighted : highlighted)) rect(left - 1.9, y - 14 * rowScale, cell + 3.8, 28 * rowScale, fg, 2)
        rect(left, y - 11 * rowScale, cell, 22 * rowScale,
          colors[i < revealed ? row[i]?.status ?? 'waiting' : 'waiting'], 1.25)
      }
    })
    if (kind !== 'code') return
    const difficulty = (i: number) => data.questions[i]?.source.match(/\b(easy|medium|hard)\b|쉬움|보통|어려움/i)?.[0]
    for (let i = start; i < end;) {
      const label = difficulty(i)
      let j = i + 1
      while (j < end && difficulty(j) === label) j++
      if (label) {
        const left = x + step * (i - start), w = step * (j - i)
        const color = highlighted >= i && highlighted < j ? accent : sub
        rect(left, 832, w - 3, 1.35, color)
        txt(left + w / 2 - 1, 849, label, 15, 600, color, 'center', w - 3)
      }
      i = j
    }
  })
}
