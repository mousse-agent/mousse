/**
 * What a person types in a browser's address bar becomes one address, the same in every bar: local and development
 * hosts (localhost, IPv4, a bracketed IPv6 address, a one-word host with a port) load over HTTP, domains over HTTPS, an
 * explicit scheme is kept, and anything else is a web search. The Browser panel's main-process view reads it that way.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { browserAddressUrl } from '../src/shared/browser/address'

const search = (text: string) => `https://www.google.com/search?q=${encodeURIComponent(text)}`

describe('what a typed address loads', () => {
  it.each([
    // Nothing typed
    ['', 'about:blank'],
    ['   ', 'about:blank'],
    // An explicit scheme is kept, loopback included
    ['http://example.com/a', 'http://example.com/a'],
    ['HTTPS://example.com', 'HTTPS://example.com'],
    ['https://localhost:8317/', 'https://localhost:8317/'],
    ['https://[::1]:8317/path?ready=1', 'https://[::1]:8317/path?ready=1'],
    ['http://[::1]:8317/', 'http://[::1]:8317/'],
    // localhost and IPv4 over HTTP
    ['localhost', 'http://localhost'],
    ['  localhost:8317  ', 'http://localhost:8317'],
    ['LOCALHOST:3000/a?b=1#c', 'http://LOCALHOST:3000/a?b=1#c'],
    ['127.0.0.1:8317/path?ready=1', 'http://127.0.0.1:8317/path?ready=1'],
    ['192.168.1.20', 'http://192.168.1.20'],
    // A bracketed IPv6 address over HTTP, with or without port, path, query and fragment
    ['[::1]', 'http://[::1]'],
    ['[::1]:8317', 'http://[::1]:8317'],
    ['[::1]:8317/path?ready=1', 'http://[::1]:8317/path?ready=1'],
    ['[::1]/#top', 'http://[::1]/#top'],
    ['[0:0:0:0:0:0:0:1]:8080', 'http://[0:0:0:0:0:0:0:1]:8080'],
    ['[fe80::1]:3000', 'http://[fe80::1]:3000'],
    // Brackets that are not an IPv6 address are a search
    ['[::1', search('[::1')],
    ['[::1]x', search('[::1]x')],
    ['[abc]:80', search('[abc]:80')],
    ['[1:2:3:4:5:6:7:8:9]', search('[1:2:3:4:5:6:7:8:9]')],
    // A one-word development host with a port over HTTP
    ['devbox:3000/app', 'http://devbox:3000/app'],
    // A domain over HTTPS
    ['example.com', 'https://example.com'],
    ['docs.example.com:8443/a?b#c', 'https://docs.example.com:8443/a?b#c'],
    // Anything else, or anything with a space, is a search
    ['mousse', search('mousse')],
    ['what is [::1]', search('what is [::1]')],
    ['localhost 8317', search('localhost 8317')]
  ])('%j → %s', (typed, url) => {
    expect(browserAddressUrl(typed)).toBe(url)
  })
})

const electron = vi.hoisted(() => ({ loads: [] as string[] }))
vi.mock('electron', () => ({
  WebContentsView: class {
    webContents = {
      loadURL: async (url: string) => { electron.loads.push(url) },
      setWindowOpenHandler: () => {},
      on: () => {},
      session: {}
    }
    getBounds() { return { x: 0, y: 0, width: 0, height: 0 } }
    getVisible() { return false }
  }
}))
vi.mock('../src/main/diagnostics/webContentsRoles', () => ({ markWebContentsRole: () => {} }))

describe('the Browser panel\'s main-process view', () => {
  beforeEach(() => { electron.loads.length = 0 })

  it('loads a typed bracketed IPv6 or localhost address over HTTP and keeps explicit HTTPS', async () => {
    const { BrowserViewManager } = await import('../src/main/browser/BrowserViewManager')
    const manager = new BrowserViewManager()
    manager.init(() => ({ isDestroyed: () => false }) as never, () => {})
    for (const typed of ['[::1]:8317/path?ready=1', 'localhost:8317', 'https://[::1]:8317/', 'hello world']) manager.navigate(typed)
    expect(electron.loads).toEqual(['http://[::1]:8317/path?ready=1', 'http://localhost:8317', 'https://[::1]:8317/', search('hello world')])
  })
})
