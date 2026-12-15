import { EventEmitter } from 'node:events'
import { beforeEach, expect, it, vi } from 'vitest'
import { routeWindowOpens } from '../src/main/browser/windowOpen'

const { ask, open } = vi.hoisted(() => ({ ask: vi.fn(), open: vi.fn() }))
vi.mock('electron', () => ({ dialog: { showMessageBox: ask }, shell: { openExternal: open } }))

const google = 'https://accounts.google.com'
const signIn = google + '/v3/signin/identifier?continue=https://other.example/&state=private'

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

it('offers a fresh Google sign-in once per visit, only when focused, and respects cancellation', async () => {
  const page = tab()
  page.focused = false
  page.visit(signIn)
  expect(ask).not.toHaveBeenCalled()
  page.focused = true
  ask.mockResolvedValueOnce({ response: 0 })
  page.emit('focus')
  await Promise.resolve()
  page.visit(google + '/v3/signin/rejected')
  page.emit('focus')
  expect(ask).toHaveBeenCalledTimes(1)
  expect(open).not.toHaveBeenCalled()
  page.visit('https://example.org')
  page.visit(signIn)
  await Promise.resolve()
  expect(open).toHaveBeenCalledWith(google + '/')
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

it('uses the opener for a popup that goes through a blank page and a login broker', async () => {
  const page = tab()
  page.visit('https://store.example/checkout')
  const popup = new Page()
  page.emit('did-create-window', { removeMenu() {}, webContents: popup, isDestroyed: () => false })
  popup.visit('about:blank')
  popup.visit('https://auth.example/')
  popup.emit('did-start-navigation', { isMainFrame: true, initiator: {} })
  popup.visit(google + '/o/oauth2/v2/auth?state=private')
  await Promise.resolve()
  expect(open).toHaveBeenCalledWith('https://store.example/')
})

it('ignores frames, lookalikes and unrelated Google pages', () => {
  const page = tab()
  page.emit('did-navigate-in-page', {}, signIn, false)
  for (const url of ['http://accounts.google.com/signin', google + '.example/signin', google + '/Logout', google + '/gsi/client']) page.visit(url)
  expect(ask).not.toHaveBeenCalled()
})

it('forgets a cancelled navigation when the person types a new address', async () => {
  const page = tab()
  page.visit('https://unrelated.example/')
  page.emit('did-start-navigation', { isMainFrame: true, initiator: {} })
  page.emit('did-start-navigation', { isMainFrame: true, initiator: null })
  page.visit(signIn)
  await Promise.resolve()
  expect(open).toHaveBeenCalledWith(google + '/')
})

it('shows a manual fallback if the default browser cannot launch', async () => {
  const warning = vi.spyOn(console, 'warn').mockImplementation(() => {})
  try {
    open.mockRejectedValueOnce(new Error('No browser'))
    tab().visit(signIn)
    await vi.waitFor(() => expect(ask).toHaveBeenCalledTimes(2))
    expect(ask.mock.calls[1][1]).toMatchObject({ type: 'error', detail: expect.stringContaining(google) })
  } finally {
    warning.mockRestore()
  }
})

it('discards a late answer when the tab has left sign-in', async () => {
  const page = tab()
  page.visit(signIn)
  page.visit('https://elsewhere.example/')
  await Promise.resolve()
  expect(ask).toHaveBeenCalledOnce()
  expect(open).not.toHaveBeenCalled()
})

it('discards an answer while navigation away is still pending', async () => {
  const page = tab()
  page.visit(signIn)
  page.emit('did-start-navigation', { isMainFrame: true, url: 'https://elsewhere.example/' })
  await Promise.resolve()
  expect(ask).toHaveBeenCalledOnce()
  expect(open).not.toHaveBeenCalled()
})
