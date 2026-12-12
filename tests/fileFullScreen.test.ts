/**
 * A file shown full screen fills the display: the window goes full screen with it and comes back as it was (its
 * bounds, maximized, focused), a window already full screen is left so, a system that refuses full screen gets the
 * display's bounds instead, and Escape in a sandboxed frame of the page (which keeps its keys) ends it.
 */
import { EventEmitter } from 'node:events'
import { describe, expect, it, vi } from 'vitest'
import { attachFileFullScreen, fileFullScreenFor, type FileFullScreenWindow } from '../src/main/fileFullScreen'

const DISPLAY = { x: 0, y: 0, width: 1920, height: 1080 }

function window(options: { full?: boolean; maximized?: boolean; systemFullScreen?: boolean; id?: number } = {}) {
  const events = new EventEmitter()
  const page = new EventEmitter()
  const mainFrame = { name: 'main' }
  const normal = { x: 200, y: 120, width: 1000, height: 700 }
  const state = { full: options.full ?? false, fullScreenable: false, maximized: options.maximized ?? false, focused: true, bounds: options.maximized ? { ...DISPLAY } : { ...normal }, normal: { ...normal } }
  const sent: string[] = []
  const contents = Object.assign(page, {
    id: options.id ?? 1,
    mainFrame,
    focusedFrame: mainFrame as unknown,
    send: (channel: string) => { sent.push(channel) },
    isDestroyed: () => false
  })
  const win = Object.assign(events, {
    webContents: contents,
    isDestroyed: () => false,
    isFullScreen: () => state.full,
    isFullScreenable: () => state.fullScreenable,
    setFullScreenable: vi.fn((on: boolean) => { state.fullScreenable = on }),
    setFullScreen: vi.fn((on: boolean) => {
      if (options.systemFullScreen === false || state.full === on) return
      if (on && !state.fullScreenable) return
      state.full = on
      setTimeout(() => events.emit(on ? 'enter-full-screen' : 'leave-full-screen'), 5)
    }),
    isMaximized: () => state.maximized,
    maximize: vi.fn(() => { state.maximized = true; state.bounds = { ...DISPLAY } }),
    unmaximize: vi.fn(() => { state.maximized = false; state.bounds = { ...state.normal } }),
    getBounds: () => ({ ...state.bounds }),
    getNormalBounds: () => ({ ...(state.maximized ? state.normal : state.bounds) }),
    setBounds: vi.fn((bounds: typeof state.bounds) => { state.bounds = { ...bounds }; state.normal = { ...bounds }; state.maximized = false }),
    isFocused: () => state.focused,
    focus: vi.fn(() => { state.focused = true })
  })
  const controller = attachFileFullScreen(win as unknown as FileFullScreenWindow, { displayBounds: () => DISPLAY, settleMs: 50 })
  /** Escape pressed, as the window gets it; whether the window took it from the page. */
  const escape = () => {
    const event = { preventDefault: vi.fn() }
    page.emit('before-input-event', event, { type: 'keyDown', key: 'Escape', control: false, meta: false, alt: false, shift: false })
    return event.preventDefault.mock.calls.length > 0
  }
  return { win, state, sent, controller, escape, contents, mainFrame }
}

describe('a file full screen', () => {
  it('takes a smaller window full screen, and gives it back its bounds, setting and focus', async () => {
    const { win, state, controller } = window()
    await controller.set(true)
    expect(state.full).toBe(true)
    expect(controller.active).toBe(true)
    state.focused = false
    await controller.set(false)
    expect(state.full).toBe(false)
    expect(state.bounds).toEqual({ x: 200, y: 120, width: 1000, height: 700 })
    // The window's own setting (full screen off, the maximize button maximizes) is as it was.
    expect(state.fullScreenable).toBe(false)
    expect(win.focus).toHaveBeenCalled()
    expect(controller.active).toBe(false)
  })

  it('leaves a window that was full screen already as it is', async () => {
    const { win, state, controller } = window({ full: true })
    await controller.set(true)
    await controller.set(false)
    expect(win.setFullScreen).not.toHaveBeenCalled()
    expect(win.setBounds).not.toHaveBeenCalled()
    expect(state.full).toBe(true)
  })

  it('comes back maximized when it was', async () => {
    const { win, state, controller } = window({ maximized: true })
    await controller.set(true)
    await controller.set(false)
    expect(win.maximize).toHaveBeenCalled()
    expect(state.maximized).toBe(true)
  })

  it('fills the display with its bounds where the system keeps the window as it is, and gives them back', async () => {
    const { state, controller } = window({ systemFullScreen: false })
    await controller.set(true)
    expect(state.full).toBe(false)
    expect(state.bounds).toEqual(DISPLAY)
    expect(state.fullScreenable).toBe(false)
    await controller.set(false)
    expect(state.bounds).toEqual({ x: 200, y: 120, width: 1000, height: 700 })
  })

  it('keeps a maximized window\'s own size where the system keeps the window as it is', async () => {
    const { win, state, controller } = window({ maximized: true, systemFullScreen: false })
    await controller.set(true)
    expect(state.bounds).toEqual(DISPLAY)
    await controller.set(false)
    expect(state.maximized).toBe(true)
    // Unmaximized later, it has the size it had before, not the display's.
    win.unmaximize()
    expect(state.bounds).toEqual({ x: 200, y: 120, width: 1000, height: 700 })
  })

  it('tells the page to stop when the person leaves a full screen the window had already, and leaves the window as they made it', async () => {
    const { win, state, sent, controller } = window({ full: true })
    await controller.set(true)
    state.full = false
    win.emit('leave-full-screen')
    expect(sent).toEqual(['window:file-full-screen-exit'])
    expect(controller.active).toBe(false)
    expect(win.setBounds).not.toHaveBeenCalled()
  })

  it('tells the page to stop when the system ends full screen itself, and restores the window', async () => {
    const { win, state, sent, controller } = window()
    await controller.set(true)
    state.full = false
    win.emit('leave-full-screen')
    expect(sent).toEqual(['window:file-full-screen-exit'])
    expect(controller.active).toBe(false)
    expect(state.fullScreenable).toBe(false)
    expect(state.bounds).toEqual({ x: 200, y: 120, width: 1000, height: 700 })
  })

  it('takes Escape only from a frame of the page while a file is full screen', async () => {
    const { contents, sent, controller, escape, mainFrame } = window()
    contents.focusedFrame = { name: 'preview' }
    expect(escape()).toBe(false)
    await controller.set(true)
    // In the page itself (its fields, its players), Escape is the page's.
    contents.focusedFrame = mainFrame
    expect(escape()).toBe(false)
    contents.focusedFrame = { name: 'preview' }
    expect(escape()).toBe(true)
    expect(sent).toEqual(['window:file-full-screen-exit'])
  })

  it('ends when the page loads again', async () => {
    const { contents, state, controller } = window({ id: 7 })
    expect(fileFullScreenFor(7)).toBe(controller)
    await controller.set(true)
    contents.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false })
    await vi.waitFor(() => expect(state.full).toBe(false))
    expect(controller.active).toBe(false)
  })
})
