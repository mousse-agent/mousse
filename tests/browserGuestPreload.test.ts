/**
 * The in-app browser's preload (see tests/browser-passkeys-electron.test.ts for real pages): which sessions get it, and
 * how the correction treats pages whose `PublicKeyCredential` is not Chromium's usual one.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { registerBrowserGuestPreload } from '../src/main/browser/browserGuestPreload'
import { reportPasskeySupportHonestly } from '../src/shared/browser/passkeyCapabilities'

function browserSession() {
  const scripts: Array<{ id: string; type: string; filePath: string }> = []
  return {
    scripts,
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

describe('the correction on pages Chromium did not shape as usual', () => {
  const global = globalThis as { PublicKeyCredential?: unknown }
  afterEach(() => { delete global.PublicKeyCredential })

  it('leaves a page without PublicKeyCredential (not a secure context) as it is', () => {
    expect(() => reportPasskeySupportHonestly()).not.toThrow()
    expect(global.PublicKeyCredential).toBeUndefined()
  })

  it('adds no capability the browser did not report', async () => {
    global.PublicKeyCredential = { getClientCapabilities: async () => ({ hybridTransport: true, relatedOrigins: true }) }
    reportPasskeySupportHonestly()
    const credential = global.PublicKeyCredential as { getClientCapabilities(): Promise<object>; isConditionalMediationAvailable?: unknown }
    expect(await credential.getClientCapabilities()).toEqual({ hybridTransport: false, relatedOrigins: true })
    expect(credential.isConditionalMediationAvailable).toBeUndefined()
  })

  it('keeps a page working whose PublicKeyCredential cannot be changed', async () => {
    const frozen = Object.freeze({ isConditionalMediationAvailable: async () => true })
    global.PublicKeyCredential = frozen
    expect(() => reportPasskeySupportHonestly()).not.toThrow()
    expect(await frozen.isConditionalMediationAvailable()).toBe(true)
  })
})
