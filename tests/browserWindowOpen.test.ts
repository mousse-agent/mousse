/**
 * A browser page's new windows go three ways (`classifyWindowOpen`, routed by `routeWindowOpens`): a real popup window
 * over the app that keeps its opener (sign-in and payment popups), an in-app tab next to the page's (a `target=_blank`
 * link, a plain `window.open(url)`), or the page's own tab. Unsafe addresses open nowhere.
 */
import { EventEmitter } from 'node:events'
import { describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({ screen: { getDisplayMatching: () => ({ workArea: { x: 0, y: 25, width: 1440, height: 875 } }) } }))

import { centeredPopupBounds, classifyWindowOpen, DEFAULT_POPUP_SIZE } from '../src/main/browser/browserPolicy'
import { routeWindowOpens } from '../src/main/browser/windowOpen'

describe('classifyWindowOpen', () => {
  // The inputs: each disposition Electron reports, a blank address, a form posted to a new window, and unsafe schemes.
  const rows: Array<[string, { url: string; disposition: string; postBody?: unknown }, ReturnType<typeof classifyWindowOpen>]> = [
    ['a sized window.open (sign-in popup)', { url: 'https://accounts.example.com/o/oauth2', disposition: 'new-window' }, { kind: 'popup' }],
    ['a target=_blank link or plain window.open(url)', { url: 'https://example.com/a', disposition: 'foreground-tab' }, { kind: 'tab', url: 'https://example.com/a', activate: true }],
    ['a middle or Ctrl click', { url: 'http://localhost:3000/b', disposition: 'background-tab' }, { kind: 'tab', url: 'http://localhost:3000/b', activate: false }],
    ['a blank window the page scripts', { url: 'about:blank', disposition: 'foreground-tab' }, { kind: 'popup' }],
    ['a form posted to a new tab', { url: 'https://pay.example.com/3ds', disposition: 'foreground-tab', postBody: { data: [] } }, { kind: 'popup' }],
    ['any other disposition', { url: 'https://example.com/c', disposition: 'other' }, { kind: 'same-tab', url: 'https://example.com/c' }],
    ['the default disposition', { url: 'https://example.com/d', disposition: 'default' }, { kind: 'same-tab', url: 'https://example.com/d' }],
    ['a file address', { url: 'file:///etc/passwd', disposition: 'new-window' }, { kind: 'deny' }],
    ['a javascript address', { url: 'javascript:alert(1)', disposition: 'foreground-tab' }, { kind: 'deny' }],
    ['a custom scheme', { url: 'zoommtg://join', disposition: 'other' }, { kind: 'deny' }],
    ['not an address', { url: 'not a url', disposition: 'new-window' }, { kind: 'deny' }]
  ]
  it.each(rows)('%s', (_name, details, route) => {
    expect(classifyWindowOpen(details)).toEqual(route)
  })
})

describe('centeredPopupBounds', () => {
  const app = { x: 100, y: 100, width: 1200, height: 800 }
  const screenArea = { x: 0, y: 25, width: 1440, height: 875 }
  it('opens at the size the page asked for, centered over the app window', () => {
    expect(centeredPopupBounds(app, 'width=500,height=600', screenArea)).toEqual({ x: 450, y: 200, width: 500, height: 600 })
  })
  it('uses a sign-in size when the page names none, and keeps the popup on the app\'s screen', () => {
    expect(centeredPopupBounds(app, '', screenArea)).toMatchObject(DEFAULT_POPUP_SIZE)
    const offscreen = centeredPopupBounds({ x: 1300, y: 700, width: 400, height: 300 }, 'width=3000,height=50', screenArea)
    expect(offscreen).toEqual({ x: 0, y: 700, width: 1440, height: 200 })
  })
})

class Contents extends EventEmitter {
  readonly session = { name: 'the page\'s session' }
  handler?: (details: Record<string, unknown>) => { action: string; overrideBrowserWindowOptions?: Record<string, unknown> }
  readonly loads: string[] = []
  setWindowOpenHandler(handler: Contents['handler']) { this.handler = handler }
  loadURL(url: string) { this.loads.push(url); return Promise.resolve() }
  isDestroyed() { return false }
  getURL() { return 'https://example.com/' }
  open(url: string, disposition: string, features = '') { return this.handler!({ url, disposition, features, frameName: '', referrer: { url: '', policy: 'default' } }) }
}

function setup(openTab: (opener: Contents, url: string, activate: boolean) => boolean = () => true) {
  const page = new Contents()
  const parent = { isDestroyed: () => false, getBounds: () => ({ x: 100, y: 100, width: 1200, height: 800 }) }
  const tabs: Array<[Contents, string, boolean]> = []
  routeWindowOpens(page as never, {
    parent: () => parent as never,
    openTab: (opener, url, activate) => { tabs.push([opener as unknown as Contents, url, activate]); return openTab(opener as unknown as Contents, url, activate) }
  })
  return { page, parent, tabs }
}

describe('routeWindowOpens', () => {
  it('lets a sign-in popup open as a window over the app, in the page\'s session, so it keeps its opener', () => {
    const { page, parent, tabs } = setup()
    const answer = page.open('https://accounts.example.com/signin', 'new-window', 'width=500,height=600')
    expect(answer.action).toBe('allow')
    expect(answer.overrideBrowserWindowOptions).toMatchObject({ parent, x: 450, y: 200, width: 500, height: 600 })
    expect(answer.overrideBrowserWindowOptions!.webPreferences).toMatchObject({ session: page.session, sandbox: true, contextIsolation: true, nodeIntegration: false })
    expect(tabs).toEqual([])
    expect(page.loads).toEqual([])
  })

  it('opens a link\'s new tab next to the page\'s through its owner, never as a window', () => {
    const { page, tabs } = setup()
    expect(page.open('https://example.com/a', 'foreground-tab').action).toBe('deny')
    expect(page.open('https://example.com/b', 'background-tab').action).toBe('deny')
    expect(tabs).toEqual([[page, 'https://example.com/a', true], [page, 'https://example.com/b', false]])
    expect(page.loads).toEqual([])
  })

  it('loads the address in the page itself when its owner has no tab for it, or for any other disposition', () => {
    const { page } = setup(() => false)
    expect(page.open('https://example.com/a', 'foreground-tab').action).toBe('deny')
    expect(page.open('https://example.com/c', 'other').action).toBe('deny')
    expect(page.loads).toEqual(['https://example.com/a', 'https://example.com/c'])
  })

  it('opens nothing for an unsafe address', () => {
    const { page, tabs } = setup()
    expect(page.open('file:///etc/passwd', 'new-window').action).toBe('deny')
    expect(page.open('javascript:alert(1)', 'foreground-tab').action).toBe('deny')
    expect(tabs).toEqual([])
    expect(page.loads).toEqual([])
  })

  it('routes a popup\'s own new tabs next to the tab that opened the popup', () => {
    const { page, tabs } = setup()
    const popupContents = new Contents()
    const popup = { removeMenu: vi.fn(), webContents: popupContents }
    page.emit('did-create-window', popup)
    expect(popup.removeMenu).toHaveBeenCalled()
    expect(popupContents.open('https://example.com/terms', 'foreground-tab').action).toBe('deny')
    expect(tabs).toEqual([[page, 'https://example.com/terms', true]])
    expect(popupContents.open('https://accounts.example.com/2fa', 'new-window').action).toBe('allow')
  })
})
