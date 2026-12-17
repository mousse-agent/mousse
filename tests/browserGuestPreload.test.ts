/**
 * The in-app browser's preload (see tests/browser-passkeys-electron.test.ts for real pages): which sessions get it, and
 * how the correction treats pages whose `PublicKeyCredential` is not Chromium's usual one.
 */
import { describe, expect, it, vi } from 'vitest'
import type { OnBeforeSendHeadersListenerDetails } from 'electron'
import { prepareBrowserGuestSession, registerBrowserGuestPreload } from '../src/main/browser/browserGuestPreload'

const ELECTRON_UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Mousse/1.2.3 Chrome/140.0.7339.5 Electron/38.1.0 Safari/537.36'
const CHROME_UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36'

function browserSession() {
  const scripts: Array<{ id: string; type: string; filePath: string }> = []
  let userAgent = ELECTRON_UA
  let listener: ((details: OnBeforeSendHeadersListenerDetails, callback: (response: { requestHeaders: Record<string, string> }) => void) => void) | undefined
  const permissions: { request: Array<(...args: unknown[]) => void>; check: Array<(...args: unknown[]) => boolean> } = { request: [], check: [] }
  return {
    scripts,
    permissions,
    setPermissionRequestHandler: vi.fn((handler: (...args: unknown[]) => void) => { permissions.request.push(handler) }),
    setPermissionCheckHandler: vi.fn((handler: (...args: unknown[]) => boolean) => { permissions.check.push(handler) }),
    webRequest: { onBeforeSendHeaders: vi.fn((next: typeof listener) => { listener = next }) },
    /** The headers a request to `url` goes out with. */
    send(url: string, requestHeaders: Record<string, string>): Record<string, string> {
      let sent: Record<string, string> | undefined
      listener!({ url, requestHeaders } as OnBeforeSendHeadersListenerDetails, (response) => { sent = response.requestHeaders })
      return sent!
    },
    getUserAgent: () => userAgent,
    setUserAgent: vi.fn((next: string) => { userAgent = next }),
    getPreloadScripts: () => scripts,
    registerPreloadScript: vi.fn((script: { id?: string; type: 'frame' | 'service-worker'; filePath: string }) => {
      scripts.push({ id: script.id ?? 'random', type: script.type, filePath: script.filePath })
      return script.id ?? 'random'
    })
  }
}

describe('which in-app browser sessions get the preload', () => {
  it.each([
    ['Linux', 'linux', 1],
    ['macOS', 'darwin', 1],
    // Electron hands passkey requests to Windows' own window, which does phone sign-in and Windows Hello.
    ['Windows', 'win32', 0]
  ])('%s', (_name, platform, count) => {
    const target = browserSession()
    registerBrowserGuestPreload(target, '/app/out/preload/browserGuest.cjs', platform)
    // A second tab of the same session, or the window opened again, adds nothing.
    registerBrowserGuestPreload(target, '/app/out/preload/browserGuest.cjs', platform)
    expect(target.scripts).toEqual(count ? [{ id: 'mousse-browser-guest', type: 'frame', filePath: '/app/out/preload/browserGuest.cjs' }] : [])
  })
})

describe('readying an in-app browser session', () => {
  const options = { filePath: '/app/out/preload/browserGuest.cjs', platform: 'linux', chromeVersion: '140.0.7339.5' }

  it('adds the client hints a tab\'s navigation lacks, and leaves the ones Chromium sent', () => {
    const target = browserSession()
    prepareBrowserGuestSession(target as never, options)
    expect(target.send('https://accounts.example/', { 'User-Agent': CHROME_UA })).toEqual({
      'User-Agent': CHROME_UA,
      'Sec-CH-UA': '"Not=A?Brand";v="24", "Chromium";v="140"',
      'Sec-CH-UA-Mobile': '?0',
      'Sec-CH-UA-Platform': '"Linux"'
    })
    const fromChromium = { 'sec-ch-ua': 'chromium value', 'sec-ch-ua-mobile': '?0', 'sec-ch-ua-platform': '"Linux"' }
    expect(target.send('https://accounts.example/api', fromChromium)).toEqual(fromChromium)
  })
})

describe('the permissions an in-app browser page gets', () => {
  const options = { filePath: '/app/out/preload/browserGuest.cjs', platform: 'linux', chromeVersion: '140.0.7339.5' }
  const allowed = ['clipboard-sanitized-write', 'fullscreen', 'pointerLock', 'local-network-access', 'local-network', 'loopback-network']
  const denied = [
    'notifications', 'media', 'geolocation', 'clipboard-read', 'display-capture', 'midi', 'midiSysex', 'mediaKeySystem', 'hid', 'serial',
    'usb', 'idle-detection', 'keyboardLock', 'openExternal', 'speaker-selection', 'storage-access', 'top-level-storage-access',
    'window-management', 'fileSystem', 'deprecated-sync-clipboard-read', 'unknown'
  ]

  function answers(target: ReturnType<typeof browserSession>, permission: string) {
    let requested: boolean | undefined
    target.permissions.request[0]!(null, permission, (granted: boolean) => { requested = granted }, {})
    return { requested, checked: target.permissions.check[0]!(null, permission, 'https://accounts.example', {}) }
  }

  it('allows only the listed permissions, and a request and a query answer the same', () => {
    const target = browserSession()
    prepareBrowserGuestSession(target as never, options)
    for (const permission of allowed) expect(answers(target, permission), permission).toEqual({ requested: true, checked: true })
    for (const permission of denied) expect(answers(target, permission), permission).toEqual({ requested: false, checked: false })
  })
})
