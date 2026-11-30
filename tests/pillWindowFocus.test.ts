import { afterEach, expect, it, vi } from 'vitest'
import { PillWindow } from '../src/main/pill/PillWindow'
import { WindowRoles } from '../src/main/windows/windowRoles'

const electron = vi.hoisted(() => ({
  calls: [] as Array<string | boolean>,
  options: undefined as Electron.BrowserWindowConstructorOptions | undefined,
  restoreForeground: vi.fn(() => true)
}))

vi.mock('electron', async () => {
  const { EventEmitter } = await import('node:events')
  const display = { bounds: { x: 0, y: 0, width: 1200, height: 800 }, scaleFactor: 1 }
  return {
    screen: Object.assign(new EventEmitter(), {
      getAllDisplays: () => [{ ...display, workArea: display.bounds }],
      getPrimaryDisplay: () => ({ ...display, workArea: display.bounds })
    }),
    BrowserWindow: class extends EventEmitter {
      static getFocusedWindow() { return null }
      webContents = { setWindowOpenHandler() {}, on() {}, getZoomFactor: () => 1 }
      private focused = false
      constructor(options: Electron.BrowserWindowConstructorOptions) {
        super()
        electron.options = options
      }
      setAlwaysOnTop() {}
      setShape() {}
      setIgnoreMouseEvents() {}
      removeMenu() {}
      async loadFile() { this.emit('ready-to-show') }
      async loadURL() { this.emit('ready-to-show') }
      showInactive() { electron.calls.push('showInactive') }
      focus() { this.focused = true; electron.calls.push('focus') }
      blur() {
        this.focused = false
        this.emit('blur')
      }
      hide() { this.focused = false; electron.calls.push('hide') }
      isFocused() { return this.focused }
      isDestroyed() { return false }
      setFocusable(focusable: boolean) { electron.calls.push('setFocusable', focusable) }
      setSkipTaskbar(skip: boolean) { electron.calls.push('setSkipTaskbar', skip) }
    }
  }
})
vi.mock('../src/main/windowResume', () => ({ attachWindowWebContentsRecovery() {} }))
vi.mock('../src/main/pill/windowsForeground', () => ({ rememberWindowsForeground: () => electron.restoreForeground }))

const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
afterEach(() => {
  Object.defineProperty(process, 'platform', platform)
  electron.calls.length = 0
  electron.restoreForeground.mockClear()
})

function makePill(onPlatform: NodeJS.Platform): PillWindow {
  Object.defineProperty(process, 'platform', { ...platform, value: onPlatform })
  return new PillWindow({
    windows: new WindowRoles(), settings: () => ({}), isMeetingRecording: async () => false, savePosition: async () => {}, onClosed() {}
  })
}

it('shows without activating on Linux and only asks for focus when typing opens', () => {
  const pill = makePill('linux')
  expect(electron.options).toMatchObject({ type: 'toolbar', skipTaskbar: true, focusable: true, show: false })
  expect(pill.focusForTyping(true)).toBe(true)
  expect(pill.focusForTyping(false)).toBe(true)
  expect(electron.calls).toEqual(['showInactive', 'focus', 'hide', 'showInactive'])
})

it('keeps the Windows pill out of the taskbar when typing opens and closes', () => {
  const pill = makePill('win32')
  expect(electron.options).toMatchObject({ skipTaskbar: true, focusable: false })
  pill.focusForTyping(true)
  pill.focusForTyping(false)
  expect(electron.calls).toEqual([
    'showInactive', 'setFocusable', true, 'setSkipTaskbar', true, 'focus',
    'hide', 'setFocusable', false, 'setSkipTaskbar', true, 'showInactive'
  ])
})

it('returns focus to the previous app when the pill stayed focused while typing', () => {
  const pill = makePill('win32')
  pill.focusForTyping(true)
  pill.focusForTyping(false)

  expect(electron.restoreForeground).toHaveBeenCalledOnce()
})

it.each([
  { closeFrom: 'another app', refocus: false },
  { closeFrom: 'the pill', refocus: true }
])('forgets the old app after focus moves away, then closes typing from $closeFrom', ({ refocus }) => {
  const pill = makePill('win32')
  pill.focusForTyping(true)
  pill.window.blur()
  if (refocus) pill.window.focus()
  pill.focusForTyping(false)

  expect(electron.restoreForeground).not.toHaveBeenCalled()
  expect(pill.window.isFocused()).toBe(false)
})
