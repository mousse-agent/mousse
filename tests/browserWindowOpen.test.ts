/**
 * A browser page's new windows go three ways (`classifyWindowOpen`, routed by `routeWindowOpens`): a real popup window
 * over the app that keeps its opener (sign-in and payment popups), an in-app tab next to the page's (a `target=_blank`
 * link, a plain `window.open(url)`), or the page's own tab. Unsafe addresses open nowhere.
 */
import { EventEmitter } from 'node:events'
import { describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({ screen: { getDisplayMatching: () => ({ workArea: { x: 0, y: 25, width: 1440, height: 875 } }) } }))

import { routeWindowOpens } from '../src/main/browser/windowOpen'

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
})
