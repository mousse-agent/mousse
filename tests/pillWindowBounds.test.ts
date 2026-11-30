import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PillPosition, PillSizeRequest } from '../src/shared/pill'
import { PillWindow } from '../src/main/pill/PillWindow'
import { WindowRoles } from '../src/main/windows/windowRoles'

/**
 * A pill window on Linux X11 at 150%: bounds go to device pixels and back, as Chromium's X11 window does, so a window
 * can report its origin one DIP away from what main set. Pixel rounding observed in a real KWin/Xwayland session:
 * setBounds({ x: 1681, width: 207 }) reads back as { x: 1680, width: 209 }.
 */
const electron = vi.hoisted(() => ({
  scale: 1.5,
  zoom: 1,
  window: undefined as undefined | { userMove(dx: number, dy: number): void }
}))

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

// Chromium keeps zoom per host, so a page zoom the main window set reaches the pill page in development: 1.5 levels is
// about 131%. The window must hold the zoomed page, and the bead stays where it was.
it.each([
  ['the default zoom', 1],
  ['the main window zoomed in 1.5 levels', 1.2 ** 1.5],
  ['the main window zoomed out', 1 / 1.2]
])('sizes the window for the page at %s, so the whole pill shows', (_label, zoom) => {
  electron.scale = 1
  electron.zoom = zoom
  const { pill, saved } = makePill()
  const bead = pill.window.getBounds()

  for (const request of [capsule, { ...capsule, layout: 'bead', width: 56 } as const]) {
    const content = pill.resize(request)
    const window = pill.window.getBounds()
    // The page's whole request fits in the window, and the window is the content main reports back.
    expect(window.width).toBeGreaterThanOrEqual(request.width * zoom)
    expect(window.height).toBeGreaterThanOrEqual(request.height * zoom)
    expect(content.width * zoom).toBeCloseTo(window.width)
    expect((content.beadX + request.beadSize) * zoom).toBeLessThanOrEqual(window.width + 0.001)
    // The bead's box keeps its top left on screen.
    expect(window.x + content.beadX * zoom).toBeCloseTo(bead.x)
    expect(window.y + content.beadY * zoom).toBeCloseTo(bead.y)
  }
  vi.advanceTimersByTime(500)
  expect(saved).toEqual([])
})

/** Where the bead's top left is on screen. */
function beadAt(pill: PillWindow, content = pill.resize(bead)) {
  const window = pill.window.getBounds()
  return { x: window.x + content.beadX, y: window.y + content.beadY }
}

describe('dragging the bot\'s face', () => {
  // The page sends the pointer's screen point from its events (main's own cursor point stays put under Xwayland).
  it('moves the window with the pointer and saves once, where it ends', () => {
    const { pill, saved } = makePill()
    const start = beadAt(pill)
    pill.dragStart({ x: start.x + 20, y: start.y + 25 })

    for (let step = 1; step <= 10; step++) {
      pill.dragMove({ x: start.x + 20 - 30 * step, y: start.y + 25 + 15 * step })
      // Nothing is saved while the face is held, however long it rests.
      vi.advanceTimersByTime(500)
    }
    expect(saved).toEqual([])
    expect(beadAt(pill)).toEqual({ x: start.x - 300, y: start.y + 150 })

    pill.dragEnd()
    vi.advanceTimersByTime(500)
    expect(saved).toEqual([{ x: start.x - 300, y: start.y + 150 }])
  })

  // Chromium's screenX and screenY are DIPs whatever the page's zoom, unlike its client coordinates.
  it('follows the page\'s screen points as DIPs at a zoomed page', () => {
    electron.scale = 1
    electron.zoom = 1.2 ** 1.5
    const { pill } = makePill()
    const start = beadAt(pill)
    pill.dragStart({ x: start.x + 10, y: start.y + 10 })
    pill.dragMove({ x: start.x + 10 - 400, y: start.y + 10 + 200 })

    expect(beadAt(pill)).toEqual({ x: start.x - 400, y: start.y + 200 })
  })

  it('keeps the bead under the pointer when the pill changes size mid-drag', () => {
    const { pill, saved } = makePill()
    const start = beadAt(pill, pill.resize(capsule))
    pill.dragStart({ x: start.x + 20, y: start.y + 20 })
    pill.dragMove({ x: start.x - 380, y: start.y + 220 })

    // The pointer leaves the capsule's buttons: the page asks for the bead alone. The window reads back through device
    // pixels, so the bead can show one DIP off.
    const near = (at: { x: number; y: number }, x: number, y: number) => {
      expect(Math.abs(at.x - x)).toBeLessThanOrEqual(1)
      expect(Math.abs(at.y - y)).toBeLessThanOrEqual(1)
    }
    near(beadAt(pill, pill.resize(bead)), start.x - 400, start.y + 200)
    pill.dragMove({ x: start.x - 480, y: start.y + 270 })
    near(beadAt(pill, pill.resize(bead)), start.x - 500, start.y + 250)
    expect(saved).toEqual([])
  })

  it('brings a bead dropped off every screen back onto the nearest one', () => {
    const { pill, saved } = makePill()
    const start = beadAt(pill)
    pill.dragStart({ x: start.x + 10, y: start.y + 10 })
    pill.dragMove({ x: 5000, y: -400 })

    pill.dragEnd()
    const placed = pill.window.getBounds()
    expect(placed.x).toBeGreaterThanOrEqual(0)
    expect(placed.y).toBeGreaterThanOrEqual(0)
    expect(placed.x + placed.width).toBeLessThanOrEqual(1920)
    expect(saved).toEqual([beadAt(pill)])
  })
})
