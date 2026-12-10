/**
 * The thread browser's view opens its page in the profile's own session (`persist:mousse-profile-<id>`), which must
 * send a Chrome User-Agent: sign-in pages refuse `Electron/...` ones.
 */
import { describe, expect, it, vi } from 'vitest'

const sessions = vi.hoisted(() => new Map<string, { userAgent: string; partition: string }>())

vi.mock('electron', () => {
  const fromPartition = (partition: string) => {
    let entry = sessions.get(partition)
    if (!entry) {
      entry = { partition, userAgent: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Mousse/1.2.3 Chrome/140.0.0.0 Electron/38.1.0 Safari/537.36' }
      sessions.set(partition, entry)
    }
    const s = entry
    return {
      getUserAgent: () => s.userAgent,
      setUserAgent: (next: string) => { s.userAgent = next },
      getPreloadScripts: () => [],
      registerPreloadScript: () => 'id'
    }
  }
  class WebContentsView {
    webContents = { setWindowOpenHandler: vi.fn(), on: vi.fn(), once: vi.fn(), loadURL: vi.fn(async () => {}), getURL: () => 'about:blank', isDestroyed: () => false, navigationHistory: { canGoBack: () => false, canGoForward: () => false } }
    constructor(public options: { webPreferences: { partition: string } }) {}
    setBounds() {}
    getBounds() { return { x: 0, y: 0, width: 0, height: 0 } }
    setVisible() {}
    getVisible() { return true }
  }
  return { app: { name: 'Mousse' }, session: { fromPartition }, WebContentsView }
})

describe('the thread browser view\'s session', () => {
  it('sends a User-Agent without Electron or the app\'s name', async () => {
    const { BrowserViewManager } = await import('../src/main/browser/BrowserViewManager')
    const window = { isDestroyed: () => false, contentView: { addChildView: vi.fn(), removeChildView: vi.fn() } }
    const manager = new BrowserViewManager()
    manager.init(() => window as never, () => {})
    const profileId = '55555555-5555-4555-8555-555555555555'
    manager.setProfile(profileId)
    ;(manager as unknown as { ensureView(): unknown }).ensureView()
    const profile = sessions.get(`persist:mousse-profile-${profileId}`)
    expect(profile?.userAgent).toBe('Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36')
  })
})
