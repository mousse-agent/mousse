import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { PillPosition, PillSizeRequest } from '../src/shared/pill'
import { PillWindow } from '../src/main/pill/PillWindow'
import { WindowRoles } from '../src/main/windows/windowRoles'

/**
 * A pill window on Linux X11 at 150%: bounds go to device pixels and back, as Chromium's X11 window does, so a window
 * can report its origin one DIP away from what main set. Pixel rounding observed in a real KWin/Xwayland session:
 * setBounds({ x: 1681, width: 207 }) reads back as { x: 1680, width: 209 }.
 */
const electron = vi.hoisted(() => ({ scale: 1.5, zoom: 1, window: undefined as undefined | { userMove(dx: number, dy: number): void } }))

vi.mock('electron', async () => {
  const { EventEmitter } = await import('node:events')
  const display = { bounds: { x: 0, y: 0, width: 1920, height: 1080 }, scaleFactor: 1.5 }
  type Rect = { x: number; y: number; width: number; height: number }
  const throughPixels = ({ x, y, width, height }: Rect): Rect => {
    const s = electron.scale
    const left = Math.floor(x * s)
    const top = Math.floor(y * s)
    const right = left + Math.ceil(width * s)
    const bottom = top + Math.ceil(height * s)
    const dx = Math.floor(left / s)
    const dy = Math.floor(top / s)
    return { x: dx, y: dy, width: Math.ceil(right / s) - dx, height: Math.ceil(bottom / s) - dy }
  }
  return {
    screen: Object.assign(new EventEmitter(), {
      getAllDisplays: () => [{ ...display, workArea: display.bounds }],
      getPrimaryDisplay: () => ({ ...display, workArea: display.bounds })
    }),
    BrowserWindow: class extends EventEmitter {
      static getFocusedWindow() { return null }
      webContents = { setWindowOpenHandler() {}, on() {}, getZoomFactor: () => electron.zoom }
      private bounds: Rect
      constructor(options: Rect) {
        super()
        this.bounds = throughPixels(options)
        electron.window = this
      }
      getBounds() { return { ...this.bounds } }
      setBounds(bounds: Rect) {
        this.bounds = throughPixels(bounds)
        this.emit('move')
      }
      /** The person drags the window: the window manager moves it without resizing it. */
      userMove(dx: number, dy: number) {
        this.bounds = { ...this.bounds, x: this.bounds.x + dx, y: this.bounds.y + dy }
        this.emit('move')
      }
      setAlwaysOnTop() {}
      removeMenu() {}
      async loadURL() {}
      async loadFile() {}
      isDestroyed() { return false }
      isFocused() { return false }
    }
  }
})
vi.mock('../src/main/windowResume', () => ({ attachWindowWebContentsRecovery() {} }))

const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
beforeEach(() => {
  vi.useFakeTimers()
  Object.defineProperty(process, 'platform', { ...platform, value: 'linux' })
})
afterEach(() => {
  vi.useRealTimers()
  Object.defineProperty(process, 'platform', platform)
  electron.scale = 1.5
  electron.zoom = 1
})

const bead: PillSizeRequest = { layout: 'bead', width: 56, height: 56, beadSize: 56 }
// The hovered capsule at Medium (four buttons): an odd width, so growing left from the bead lands on a half pixel.
const capsule: PillSizeRequest = { layout: 'composer', width: 207, height: 56, beadSize: 56 }

function makePill() {
  const saved: PillPosition[] = []
  const pill = new PillWindow({
    windows: new WindowRoles(),
    settings: () => ({}),
    isMeetingRecording: async () => false,
    savePosition: async (_layout, position) => { saved.push(position) },
    onClosed() {}
  })
  return { pill, saved }
}

it.each([1.5, 1.25, 1.75])('keeps the bead where it is through hovers at %s scale', (scale) => {
  electron.scale = scale
  const { pill, saved } = makePill()
  const rest = pill.window.getBounds()

  for (let hover = 0; hover < 5; hover++) {
    pill.resize(capsule)
    vi.advanceTimersByTime(500)
    pill.resize(bead)
    vi.advanceTimersByTime(500)
  }

  expect(saved).toEqual([])
  expect(pill.window.getBounds()).toEqual(rest)
})

it('still saves where the person drags the bead', () => {
  const { pill, saved } = makePill()
  const rest = pill.window.getBounds()

  electron.window!.userMove(-300, 150)
  vi.advanceTimersByTime(500)

  expect(saved).toEqual([{ x: rest.x - 300, y: rest.y + 150 }])
})
