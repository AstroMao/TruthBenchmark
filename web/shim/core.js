// Web shim for @tauri-apps/api/core — Truth Benchmark web build.
// invoke() maps to POST /api/invoke; Channel streams over a shared WebSocket.

const channels = new Map()
let ws = null

function uuid () {
  if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID()
  const b = new Uint8Array(16)
  globalThis.crypto.getRandomValues(b)
  b[6] = (b[6] & 0x0f) | 0x40
  b[8] = (b[8] & 0x3f) | 0x80
  const h = [...b].map(x => x.toString(16).padStart(2, '0')).join('')
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`
}

function connect () {
  if (ws) return ws
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:'
  const socket = new WebSocket(`${proto}//${location.host}/api/ws`)
  socket.onmessage = event => {
    let msg
    try { msg = JSON.parse(event.data) } catch { return }
    if (msg.type !== 'channel') return
    const channel = channels.get(msg.id)
    if (channel?.onmessage) channel.onmessage(msg.payload)
  }
  // onclose clears the handle so the next send() reconnects after a restart.
  socket.onclose = () => { ws = null }
  socket.onerror = () => { /* onclose follows; nothing to do */ }
  ws = socket
  return socket
}

function send (data) {
  connect()
  if (ws?.readyState === WebSocket.OPEN) { ws.send(JSON.stringify(data)); return true }
  // Queue until open: the first generate may start before the handshake ends.
  return new Promise(resolve => {
    const started = Date.now()
    const timer = setInterval(() => {
      if (ws && ws.readyState === WebSocket.OPEN) {
        clearInterval(timer)
        ws.send(JSON.stringify(data))
        resolve(true)
      } else if (Date.now() - started > 20000) {
        clearInterval(timer)
        resolve(false)
      }
    }, 50)
  })
}

export class Channel {
  constructor () {
    this.id = uuid()
    channels.set(this.id, this)
    // Tell the server which socket owns this channel before any invoke lands.
    send({ type: 'register', id: this.id })
  }

  toJSON () { return { __channel: this.id } }

  close () {
    channels.delete(this.id)
    send({ type: 'unregister', id: this.id })
  }
}

async function pickFile (accept) {
  return new Promise(resolve => {
    const input = document.createElement('input')
    input.type = 'file'
    input.accept = accept
    input.style.display = 'none'
    input.onchange = () => resolve(input.files[0] || null)
    // Cancel without a file: resolve null on window blur back to the app.
    document.body.append(input)
    input.click()
    const watcher = () => {
      setTimeout(() => {
        if (!input.files.length) resolve(null)
        input.remove()
        window.removeEventListener('focus', watcher)
      }, 400)
    }
    window.addEventListener('focus', watcher)
  })
}

async function upload (file) {
  const body = new FormData()
  body.append('file', file)
  const response = await fetch('/api/upload', { method: 'POST', body })
  const result = await response.json()
  if (!result.ok) throw new Error(result.error)
  return result.data
}

async function download (url, name) {
  const response = await fetch(url)
  if (!response.ok) {
    let message = `HTTP ${response.status}`
    try { message = (await response.json()).error || message } catch { /* keep */ }
    throw new Error(message)
  }
  const blob = await response.blob()
  const link = document.createElement('a')
  link.href = URL.createObjectURL(blob)
  link.download = name
  link.click()
  setTimeout(() => URL.revokeObjectURL(link.href), 5000)
}

export async function invoke (cmd, args = {}) {
  // Native dialog commands become browser flows.
  if (cmd === 'export_record') {
    await download(`/api/export/${encodeURIComponent(args.id)}`, `truth-${args.id}.truth`)
    return true
  }
  if (cmd === 'import_record') {
    const file = await pickFile('.truth')
    if (!file) return null
    const body = new FormData()
    body.append('file', file)
    body.append('pack', args.pack || '')
    const response = await fetch('/api/import-record', { method: 'POST', body })
    const result = await response.json()
    if (!result.ok) throw new Error(result.error)
    return result.data
  }
  if (cmd === 'import_pack') {
    const file = await pickFile('.json,.jsonl,application/json')
    if (!file) return null
    const body = new FormData()
    body.append('file', file)
    const response = await fetch('/api/import-pack', { method: 'POST', body })
    const result = await response.json()
    if (!result.ok) throw new Error(result.error)
    return result.data
  }
  if (cmd === 'prepare_truth' && args.fromFile) {
    const file = await pickFile('.json,.gz')
    if (!file) return false
    args = { ...args, upload: await upload(file) }
  }
  const response = await fetch('/api/invoke', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ cmd, args })
  })
  const result = await response.json()
  if (!result.ok) throw new Error(result.error)
  return result.data
}

// Open the socket while the app boots so channels are registered early.
connect()