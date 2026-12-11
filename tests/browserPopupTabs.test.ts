/**
 * New windows of in-app browser pages. A sign-in popup (a window with window features), a blank window or a form posted
 * to a new window becomes a popup tab: main keeps the page Chromium made, with its opener, and its `window.close()`
 * closes the tab. A link to a new tab opens an ordinary tab after its opener, refused before Chromium asks for the page.
 * Mail, phone and message addresses go to the computer's apps. No page ever gets a window of its own.
 */
import { EventEmitter } from 'node:events'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({ BrowserWindow: {}, WebContentsView: class {} }))

import { browserPopupDecision, type BrowserPopupDecision } from '../src/main/browser/browserPolicy'
import { BrowserPopupTabs, type PopupFrame } from '../src/main/browser/popupTabs'
import type { InAppBrowserPopupEvent } from '../src/shared/browser/inApp'

describe('which way a new window opens', () => {
  const post = { data: [], contentType: 'application/x-www-form-urlencoded' }
  const rows: Array<[string, string, unknown, BrowserPopupDecision]> = [
    // A sign-in popup: window.open with window features.
    ['new-window', 'https://accounts.example.com/signin', undefined, { kind: 'popup' }],
    ['new-window', 'http://localhost:3000/login', undefined, { kind: 'popup' }],
    // Links to a new tab, and window.open(url) without features.
    ['foreground-tab', 'https://example.com/docs', undefined, { kind: 'tab', background: false }],
    ['background-tab', 'https://example.com/docs', undefined, { kind: 'tab', background: true }],
    // A form posted to a new tab keeps its body only in the page Chromium makes.
    ['foreground-tab', 'https://example.com/submit', post, { kind: 'popup' }],
    ['background-tab', 'https://example.com/submit', post, { kind: 'popup' }],
    // A blank window the page will script.
    ['foreground-tab', 'about:blank', undefined, { kind: 'popup' }],
    ['foreground-tab', '', undefined, { kind: 'popup' }],
    ['other', 'about:blank', undefined, { kind: 'popup' }],
    // Any other way loads in the same tab.
    ['default', 'https://example.com/next', undefined, { kind: 'same-tab' }],
    ['other', 'https://example.com/next', undefined, { kind: 'same-tab' }],
    // The computer's own apps.
    ['foreground-tab', 'mailto:someone@example.com?subject=Hi', undefined, { kind: 'external', url: 'mailto:someone@example.com?subject=Hi' }],
    ['new-window', 'tel:+15551234567', undefined, { kind: 'external', url: 'tel:+15551234567' }],
    ['foreground-tab', 'sms:+15551234567', post, { kind: 'external', url: 'sms:+15551234567' }],
    // Refused, whatever the way or body.
    ['new-window', 'javascript:alert(1)', undefined, { kind: 'deny' }],
    ['foreground-tab', 'file:///etc/passwd', undefined, { kind: 'deny' }],
    ['new-window', 'data:text/html,<h1>x</h1>', post, { kind: 'deny' }],
    ['foreground-tab', 'zoommtg://zoom.us/join?confno=1', undefined, { kind: 'deny' }],
    ['default', 'chrome://settings', undefined, { kind: 'deny' }],
    ['foreground-tab', 'not a url', undefined, { kind: 'deny' }]
  ]
  it.each(rows)('%s %s (body: %o)', (disposition, url, postBody, expected) => {
    expect(browserPopupDecision({ url, disposition, ...(postBody ? { postBody } : {}) })).toEqual(expected)
  })
})

/** A page as Electron gives it: its events, a window.open handler, navigation history, and closing as `close()` does. */
class FakePage extends EventEmitter {
  static next = 100
  readonly id = FakePage.next++
  readonly hostWebContents = null
  destroyed = false
  url = 'about:blank'
  title = ''
  focused = false
  handler?: (details: Record<string, unknown>) => Record<string, unknown>
  readonly loaded: Array<{ url: string; options?: unknown }> = []
  readonly sent: InAppBrowserPopupEvent[] = []
  zoom = 1
  readonly navigationHistory = { canGoBack: () => this.url !== 'about:blank', canGoForward: () => false, goBack: vi.fn(), goForward: vi.fn() }
  setWindowOpenHandler(handler: (details: Record<string, unknown>) => Record<string, unknown>) { this.handler = handler }
  isDestroyed() { return this.destroyed }
  getURL() { return this.url }
  getTitle() { return this.title }
  isLoading() { return false }
  getZoomFactor() { return this.zoom }
  isFocused() { return this.focused }
  focus() { this.focused = true }
  send(_channel: string, event: InAppBrowserPopupEvent) { this.sent.push(event) }
  loadURL(url: string, options?: unknown) { this.loaded.push({ url, options }); return Promise.resolve() }
  reload = vi.fn()
  reloadIgnoringCache = vi.fn()
  stop = vi.fn()
  openDevTools = vi.fn()
  setZoomFactor = vi.fn()
  /** `window.close()` in the page, or `webContents.close()`: Electron emits `close`, then `destroyed`. */
  close() {
    if (this.destroyed) return
    this.emit('close')
    this.destroyed = true
    this.emit('destroyed')
  }
  /** The page asks for a new window; Electron calls the handler, then `createWindow` with the page Chromium made. */
  open(details: { url: string; disposition: string; postBody?: unknown }, made: FakePage | null = new FakePage()) {
    const response = this.handler!({ frameName: '', features: '', referrer: { url: '', policy: 'default' }, ...details }) as {
      action: string; outlivesOpener?: boolean; createWindow?: (options: Record<string, unknown>) => unknown
    }
    if (response.action !== 'allow') return { response, page: null }
    const returned = response.createWindow!(made ? { webContents: made } : {})
    if (made && returned !== made) throw new Error('Invalid webContents. Created window should be connected to webContents passed with options object.')
    return { response, page: made }
  }
}

interface FakeFrame extends PopupFrame { shown: Array<{ x: number; y: number; width: number; height: number }>; hidden: number; focused: number; removed: boolean }

function host(options: { claimTimeoutMs?: number; now?: () => number } = {}) {
  const frames = new Map<number, FakeFrame>()
  const prepared: number[] = []
  const external: string[] = []
  const popups = new BrowserPopupTabs({
    frame: (_owner, page) => {
      const frame: FakeFrame = {
        shown: [], hidden: 0, focused: 0, removed: false,
        show(bounds) { this.shown.push(bounds) }, hide() { this.hidden += 1 }, focus() { this.focused += 1 }, remove() { this.removed = true }
      }
      frames.set(page.id, frame)
      return frame
    },
    preparePage: (page) => { prepared.push(page.id) },
    openExternal: async (url) => { external.push(url) },
    ...options
  })
  const owner = new FakePage()
  const opener = new FakePage()
  popups.attach(opener as never, owner as never)
  return { popups, owner, opener, frames, prepared, external }
}

afterEach(() => { vi.useRealTimers() })

describe('a sign-in popup', () => {
  it('stays the page Chromium made, shown as a tab where the window places it, and closes its tab when it closes itself', () => {
    const { popups, owner, opener, frames, prepared } = host()
    const { response, page } = opener.open({ url: 'https://accounts.example.com/signin', disposition: 'new-window' })
    expect(response).toMatchObject({ action: 'allow', outlivesOpener: true })
    // Hosted as a page of the window, never a window of its own.
    expect((response as { overrideBrowserWindowOptions?: { webPreferences?: Record<string, unknown> } }).overrideBrowserWindowOptions?.webPreferences)
      .toMatchObject({ nodeIntegration: false, contextIsolation: true, sandbox: true })
    expect(prepared).toEqual([page!.id])
    const opened = owner.sent[0]
    expect(opened).toMatchObject({ kind: 'opened', openerWebContentsId: opener.id, webContentsId: page!.id, url: 'https://accounts.example.com/signin' })
    const popupId = (opened as { popupId: string }).popupId

    // The window places it (in its CSS pixels, here at 125% zoom) and it takes the keyboard once.
    owner.zoom = 1.25
    popups.setView(owner as never, { popupId, bounds: { x: 100, y: 80, width: 400, height: 300 } })
    popups.setView(owner as never, { popupId, bounds: { x: 100, y: 80, width: 400, height: 320 } })
    expect(frames.get(page!.id)!.shown).toEqual([{ x: 125, y: 100, width: 500, height: 375 }, { x: 125, y: 100, width: 500, height: 400 }])
    expect(frames.get(page!.id)!.focused).toBe(1)
    popups.setView(owner as never, { popupId, bounds: null })
    expect(frames.get(page!.id)!.hidden).toBe(1)

    page!.url = 'https://accounts.example.com/consent'
    page!.title = 'Consent'
    page!.emit('did-navigate')
    expect(owner.sent.at(-1)).toMatchObject({ kind: 'state', popupId, url: 'https://accounts.example.com/consent', title: 'Consent', canGoBack: true })

    // `window.close()` once signed in.
    page!.close()
    expect(owner.sent.at(-1)).toEqual({ kind: 'closed', popupId })
    expect(frames.get(page!.id)!.removed).toBe(true)
    expect(popups.popupIds(owner as never)).toEqual([])
    expect(() => popups.setView(owner as never, { popupId, bounds: null })).toThrow(/unavailable/)
  })

  it('reports a page it could not open until a page commits', () => {
    const { owner, opener } = host()
    const { page } = opener.open({ url: 'https://down.example.com/', disposition: 'new-window' })
    page!.emit('did-fail-load', {}, -105, 'ERR_NAME_NOT_RESOLVED', 'https://down.example.com/', true)
    expect(owner.sent.at(-1)).toMatchObject({ kind: 'state', failure: { url: 'https://down.example.com/', errorCode: -105, errorDescription: 'ERR_NAME_NOT_RESOLVED' } })
    page!.emit('did-fail-load', {}, -3, 'ERR_ABORTED', 'https://ads.example.com/', false)
    expect(owner.sent.at(-1)).toMatchObject({ failure: { errorCode: -105 } })
    page!.emit('did-navigate')
    expect(owner.sent.at(-1)).not.toHaveProperty('failure')
  })

  it('takes the toolbar: back, reload, an address of the web only, and zoom', () => {
    const { popups, owner, opener } = host()
    const { page } = opener.open({ url: 'https://accounts.example.com/', disposition: 'new-window' })
    const popupId = (owner.sent[0] as { popupId: string }).popupId
    page!.url = 'https://accounts.example.com/two'
    popups.command(owner as never, { popupId, command: 'back' })
    popups.command(owner as never, { popupId, command: 'reload' })
    popups.command(owner as never, { popupId, command: 'navigate', url: 'https://example.com/' })
    popups.command(owner as never, { popupId, command: 'zoom', factor: 1.5 })
    expect(page!.navigationHistory.goBack).toHaveBeenCalledTimes(1)
    expect(page!.reload).toHaveBeenCalledTimes(1)
    expect(page!.loaded.map((entry) => entry.url)).toEqual(['https://example.com/'])
    expect(page!.setZoomFactor).toHaveBeenCalledWith(1.5)
    expect(() => popups.command(owner as never, { popupId, command: 'navigate', url: 'file:///etc/passwd' })).toThrow()
    expect(page!.loaded).toHaveLength(1)
  })

  it('closes when its tab closes, and another window can neither place nor close it', () => {
    const { popups, owner, opener } = host()
    const { page } = opener.open({ url: 'https://accounts.example.com/', disposition: 'new-window' })
    const popupId = (owner.sent[0] as { popupId: string }).popupId
    const other = new FakePage()
    expect(() => popups.setView(other as never, { popupId, bounds: { x: 0, y: 0, width: 10, height: 10 } })).toThrow(/another window/)
    expect(() => popups.close(other as never, popupId)).toThrow(/another window/)
    expect(page!.isDestroyed()).toBe(false)
    popups.close(owner as never, popupId)
    expect(page!.isDestroyed()).toBe(true)
    expect(owner.sent.at(-1)).toEqual({ kind: 'closed', popupId })
    // Closing again (the page went meanwhile) is nothing to do.
    expect(() => popups.close(owner as never, popupId)).not.toThrow()
  })

  it('closes with every other popup of the window when the window\'s page reloads or goes', () => {
    const { popups, owner, opener } = host()
    const first = opener.open({ url: 'https://a.example.com/', disposition: 'new-window' }).page!
    const second = opener.open({ url: 'https://b.example.com/', disposition: 'new-window' }).page!
    owner.emit('did-navigate')
    expect([first.isDestroyed(), second.isDestroyed()]).toEqual([true, true])
    expect(popups.popupIds(owner as never)).toEqual([])
    const third = opener.open({ url: 'https://c.example.com/', disposition: 'new-window' }).page!
    owner.emit('render-process-gone')
    expect(third.isDestroyed()).toBe(true)
  })

  it('closes when the window never places it (no tab of the window opened it)', () => {
    vi.useFakeTimers()
    const { popups, owner, opener } = host({ claimTimeoutMs: 1_000 })
    const unplaced = opener.open({ url: 'https://a.example.com/', disposition: 'new-window' }).page!
    const placed = opener.open({ url: 'https://b.example.com/', disposition: 'new-window' }).page!
    popups.setView(owner as never, { popupId: (owner.sent[1] as { popupId: string }).popupId, bounds: null })
    vi.advanceTimersByTime(1_000)
    expect(unplaced.isDestroyed()).toBe(true)
    expect(placed.isDestroyed()).toBe(false)
  })

  it('makes its own new windows tabs as well, opened by it', () => {
    const { owner, opener } = host()
    const { page } = opener.open({ url: 'https://accounts.example.com/', disposition: 'new-window' })
    const nested = page!.open({ url: 'https://accounts.example.com/help', disposition: 'new-window' }).page!
    expect(owner.sent.filter((event) => event.kind === 'opened').at(-1)).toMatchObject({ openerWebContentsId: page!.id, webContentsId: nested.id })
    page!.open({ url: 'https://accounts.example.com/terms', disposition: 'foreground-tab' })
    expect(owner.sent.at(-1)).toEqual({ kind: 'open-url', openerWebContentsId: page!.id, url: 'https://accounts.example.com/terms' })
  })

  it('keeps its form body: a form posted to a new tab is a popup tab, not an address loaded again', () => {
    const { owner, opener } = host()
    const { response, page } = opener.open({ url: 'https://example.com/submit', disposition: 'foreground-tab', postBody: { data: [], contentType: 'text/plain' } })
    expect(response.action).toBe('allow')
    expect(owner.sent).toEqual([expect.objectContaining({ kind: 'opened', webContentsId: page!.id })])
  })
})

describe('a link to a new tab', () => {
  it('is refused before Chromium makes a page and opens as an ordinary tab after its opener, in front or behind', () => {
    const { owner, opener, frames } = host()
    const made = new FakePage()
    expect(opener.open({ url: 'https://example.com/docs', disposition: 'foreground-tab' }, made).response).toEqual({ action: 'deny' })
    opener.open({ url: 'https://example.com/later', disposition: 'background-tab' }, made)
    expect(owner.sent).toEqual([
      { kind: 'open-url', openerWebContentsId: opener.id, url: 'https://example.com/docs' },
      { kind: 'open-url', openerWebContentsId: opener.id, url: 'https://example.com/later', background: true }
    ])
    expect(frames.size).toBe(0)
  })

  it('opens an ordinary tab when Chromium made no page for a popup', () => {
    const { owner, opener, frames } = host()
    opener.open({ url: 'https://example.com/', disposition: 'new-window' }, null)
    expect(owner.sent).toEqual([{ kind: 'open-url', openerWebContentsId: opener.id, url: 'https://example.com/' }])
    expect(frames.size).toBe(0)
  })

  it('loads in the same tab when it asks to open any other way', async () => {
    const { owner, opener } = host()
    expect(opener.open({ url: 'https://example.com/next', disposition: 'other' }).response).toEqual({ action: 'deny' })
    await new Promise((resolve) => setTimeout(resolve, 5))
    expect(opener.loaded.map((entry) => entry.url)).toEqual(['https://example.com/next'])
    expect(owner.sent).toEqual([])
  })
})

describe('an address for the computer\'s apps', () => {
  it('goes to its app, at most once a second per page, and nothing else opens', () => {
    let now = 10_000
    const { owner, opener, external } = host({ now: () => now })
    expect(opener.open({ url: 'mailto:a@example.com', disposition: 'foreground-tab' }).response).toEqual({ action: 'deny' })
    opener.open({ url: 'mailto:b@example.com', disposition: 'foreground-tab' })
    now += 1_000
    opener.open({ url: 'tel:+15551234567', disposition: 'new-window' })
    expect(external).toEqual(['mailto:a@example.com', 'tel:+15551234567'])
    opener.open({ url: 'javascript:alert(1)', disposition: 'new-window' })
    opener.open({ url: 'file:///etc/passwd', disposition: 'foreground-tab' })
    expect(external).toHaveLength(2)
    expect(owner.sent).toEqual([])
  })
})
