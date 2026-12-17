import { EventEmitter } from 'node:events'
import { beforeEach, expect, it, vi } from 'vitest'
import { routeWindowOpens } from '../src/main/browser/windowOpen'

const { ask, open } = vi.hoisted(() => ({ ask: vi.fn(), open: vi.fn() }))
vi.mock('electron', () => ({ dialog: { showMessageBox: ask }, shell: { openExternal: open } }))

const google = 'https://accounts.google.com'

class Page extends EventEmitter {
  url = 'about:blank'
  focused = true
  isFocused() { return this.focused }
  isDestroyed() { return false }
  getURL() { return this.url }
  setWindowOpenHandler() {}
  visit(url: string) {
    this.url = url
    this.emit('did-navigate', {}, url)
  }
}

function tab() {
  const page = new Page()
  routeWindowOpens(page as never, { parent: () => ({ isDestroyed: () => false }) as never, openTab: () => false })
  return page
}

beforeEach(() => {
  ask.mockReset().mockResolvedValue({ response: 1 })
  open.mockReset().mockResolvedValue(undefined)
})

it('restarts at the site that initiated a redirect, without replaying the login URL or state', async () => {
  const page = tab()
  page.visit('https://shop.example/sign-in?secret=1#private')
  page.emit('did-start-navigation', { isMainFrame: true, initiator: {} })
  page.visit(google + '/signin/oauth/error?authError=private')
  await Promise.resolve()
  expect(ask.mock.calls[0][1].detail).toContain('https://shop.example')
  expect(open).toHaveBeenCalledWith('https://shop.example/')
})
