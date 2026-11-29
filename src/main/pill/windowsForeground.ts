import { createRequire } from 'node:module'
import { join } from 'node:path'

const requireNative = createRequire(import.meta.url)

function loadForegroundApi() {
  const ffi: typeof import('koffi') = requireNative('koffi')
  const user32 = ffi.load(join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'user32.dll'))
  return {
    getForeground: user32.func('__stdcall', 'GetForegroundWindow', 'void *', []),
    setForeground: user32.func('__stdcall', 'SetForegroundWindow', 'int', ['void *'])
  }
}

let api: ReturnType<typeof loadForegroundApi> | null | undefined

/** Capture the front window before typing so the pill can give it focus back. */
export function rememberWindowsForeground(): (() => boolean) | undefined {
  if (api === undefined) {
    try {
      api = loadForegroundApi()
    } catch (error) {
      api = null
      console.error('Could not load Windows focus support for the pill:', error)
    }
  }
  const foreground = api?.getForeground()
  if (foreground) return () => api?.setForeground(foreground) === 1
  return undefined
}
