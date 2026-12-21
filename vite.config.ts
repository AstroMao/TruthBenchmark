import { defineConfig } from 'vite'

// Web build: swap the Tauri IPC bindings for browser shims (web/shim/).
export default defineConfig({
  resolve: {
    alias: {
      '@tauri-apps/api/core': new URL('./web/shim/core.js', import.meta.url).pathname,
      '@tauri-apps/api/event': new URL('./web/shim/event.js', import.meta.url).pathname,
      '@tauri-apps/api/window': new URL('./web/shim/window.js', import.meta.url).pathname
    }
  },
  build: {
    outDir: 'dist',
    target: 'es2022'
  }
})