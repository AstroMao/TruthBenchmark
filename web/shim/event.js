// Web shim for @tauri-apps/api/event — the web build has no Tauri events.
export function listen (_event, _handler) {
  return Promise.resolve(() => {})
}

export function emit (_event, _payload) {
  return Promise.resolve()
}