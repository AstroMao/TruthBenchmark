// Web shim for @tauri-apps/api/window — a browser tab is the window.
export function getCurrentWindow () {
  return {
    destroy () { window.close() },
    close () { window.close() },
    onCloseRequested (_handler) {},
    setTitle (_title) { document.title = String(_title) },
    center () {},
    setSize () {},
    scaleFactor () { return Promise.resolve(window.devicePixelRatio || 1) },
    innerSize () { return Promise.resolve({ width: window.innerWidth, height: window.innerHeight }) },
    outerSize () { return Promise.resolve({ width: window.innerWidth, height: window.innerHeight }) }
  }
}