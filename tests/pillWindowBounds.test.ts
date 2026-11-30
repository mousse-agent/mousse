import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PILL_FRAME_REACH, type PillPosition, type PillSizeRequest } from '../src/shared/pill'
import { PillWindow } from '../src/main/pill/PillWindow'
import { pillLayoutKey } from '../src/main/pill/pillPlacement'
import { WindowRoles } from '../src/main/windows/windowRoles'

/**
 * A pill window on Linux X11 at 150%: bounds go to device pixels and back, as Chromium's X11 window does, so a window
 * can report its origin one DIP away from what main set. Pixel rounding observed in a real KWin/Xwayland session:
 * setBounds({ x: 1681, width: 207 }) reads back as { x: 1680, width: 209 }.
 */
const electron = vi.hoisted(() => ({
  scale: 1.5,
  zoom: 1,
  window: undefined as undefined | { userMove(dx: number, dy: number): void },
  shapes: [] as Array<Array<{ x: number; y: number; width: number; height: number }>>,
  sent: [] as Array<[string, unknown]>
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
      webContents = {
        setWindowOpenHandler() {},
        // The page has loaded: main sends it messages at once.
        on(event: string, listener: () => void) { if (event === 'did-finish-load') queueMicrotask(listener) },
        getZoomFactor: () => electron.zoom,
        isLoadingMainFrame: () => false,
        send: (channel: string, value: unknown) => { electron.sent.push([channel, value]) }
      }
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
      setShape(rects: Rect[]) { electron.shapes.push(rects) }
      setIgnoreMouseEvents() {}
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
  electron.shapes.length = 0
  electron.sent.length = 0
})

const bead: PillSizeRequest = { layout: 'bead', width: 56, height: 56, beadSize: 56 }
// The hovered capsule at Medium (four buttons): an odd width, so growing left from the bead lands on a half pixel.
const capsule: PillSizeRequest = { layout: 'composer', width: 207, height: 56, beadSize: 56 }
const menu: PillSizeRequest = { layout: 'menu', width: 236, height: 247, beadSize: 56 }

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

// The page lays out the capsule, menus, toasts and Quick chat inside the window: only the bead's size reaches main.
it.each([1.5, 1.25, 1.75])('keeps the window still whatever the page shows, at %s scale', (scale) => {
  electron.scale = scale
  const { pill, saved } = makePill()
  const rest = pill.window.getBounds()
  const frame = pill.resize(bead)

  for (const request of [capsule, menu, bead, capsule, bead]) {
    expect(pill.resize(request)).toEqual(frame)
    vi.advanceTimersByTime(500)
  }

  expect(saved).toEqual([])
  expect(pill.window.getBounds()).toEqual(rest)
})

it('still saves where the person drags the bead: the bead\'s place, not the window\'s corner', () => {
  const { pill, saved } = makePill()
  const before = beadAt(pill)

  electron.window!.userMove(-300, 150)
  vi.advanceTimersByTime(500)

  expect(saved).toEqual([{ x: before.x - 300, y: before.y + 150 }])
})

it('puts the bead back on its saved place, whatever the frame around it', () => {
  const saved = { x: 700, y: 400 }
  const pill = new PillWindow({
    windows: new WindowRoles(),
    settings: () => ({ position: { [pillLayoutKey([{ bounds: { x: 0, y: 0, width: 1920, height: 1080 }, scaleFactor: 1.5 }])]: saved } }),
    isMeetingRecording: async () => false,
    savePosition: async () => {},
    onClosed() {}
  })
  expect(beadAt(pill)).toEqual(saved)
})

// Chromium keeps zoom per host, so a page zoom the main window set reaches the pill page in development: 1.5 levels is
// about 131%. The frame must hold the zoomed page, and the bead stays where it was.
it.each([
  ['the default zoom', 1],
  ['the main window zoomed in 1.5 levels', 1.2 ** 1.5],
  ['the main window zoomed out', 1 / 1.2]
])('sizes the frame for the page at %s, so the whole pill shows', (_label, zoom) => {
  electron.scale = 1
  const { pill, saved } = makePill()
  const before = beadAt(pill)
  electron.zoom = zoom

  const content = pill.resize(bead)
  const window = pill.window.getBounds()
  // The frame's reach on the side with room, at the page's zoom, and the frame main reports back is the window.
  expect(Math.max(content.beadX, content.width - content.beadX - 56) * zoom).toBeGreaterThanOrEqual(PILL_FRAME_REACH.x * zoom - 1)
  expect(content.width * zoom).toBeCloseTo(window.width)
  expect(content.height * zoom).toBeCloseTo(window.height)
  // The bead's box keeps its top left on screen.
  expect(window.x + content.beadX * zoom).toBeCloseTo(before.x)
  expect(window.y + content.beadY * zoom).toBeCloseTo(before.y)
  vi.advanceTimersByTime(500)
  expect(saved).toEqual([])
})

/** Where the bead's top left is on screen, in DIPs: the frame's content is in the page's CSS pixels. */
function beadAt(pill: PillWindow, content = pill.resize(bead)) {
  const window = pill.window.getBounds()
  const dip = (css: number) => Math.round(css * electron.zoom * 1000) / 1000
  return { x: window.x + dip(content.beadX), y: window.y + dip(content.beadY) }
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

  it('keeps the bead under the pointer when the page asks again mid-drag', () => {
    const { pill, saved } = makePill()
    const start = beadAt(pill)
    pill.dragStart({ x: start.x + 20, y: start.y + 20 })
    pill.dragMove({ x: start.x - 380, y: start.y + 220 })

    expect(beadAt(pill, pill.resize(capsule))).toEqual({ x: start.x - 400, y: start.y + 200 })
    pill.dragMove({ x: start.x - 480, y: start.y + 270 })
    expect(beadAt(pill, pill.resize(bead))).toEqual({ x: start.x - 500, y: start.y + 250 })
    expect(saved).toEqual([])
  })

  it('keeps the bead on the screen while dragged past its edge, and tells the page where it is in the frame', async () => {
    const { pill } = makePill()
    await Promise.resolve()
    const start = beadAt(pill)
    pill.dragStart({ x: start.x + 10, y: start.y + 10 })
    pill.dragMove({ x: 3000, y: start.y + 10 })

    const window = pill.window.getBounds()
    expect(window.x + window.width).toBeLessThanOrEqual(1920)
    expect(beadAt(pill)).toEqual({ x: 1920 - 56, y: start.y })
    expect(electron.sent.at(-1)).toEqual(['pill:frame', pill.resize(bead)])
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

describe('the window\'s shape', () => {
  it('takes clicks on the bead\'s box until the page says what it draws', () => {
    const { pill } = makePill()
    const frame = pill.resize(bead)
    expect(electron.shapes.at(-1)).toEqual([{ x: frame.beadX, y: frame.beadY, width: 56, height: 56 }])
  })

  it('becomes the parts the page draws, in DIPs at the page\'s zoom, inside the window', () => {
    electron.scale = 1
    electron.zoom = 1.25
    const { pill } = makePill()
    const frame = pill.resize(bead)
    pill.setShape([{ x: 10.2, y: 20.6, width: 40, height: 30 }, { x: -50, y: -50, width: 70, height: 60 }, { x: 5000, y: 0, width: 10, height: 10 }])
    expect(electron.shapes.at(-1)).toEqual([{ x: 12, y: 25, width: 51, height: 39 }, { x: 0, y: 0, width: 25, height: 13 }])
    expect(frame.width * 1.25).toBeCloseTo(pill.window.getBounds().width)
  })

  it('never goes back to taking clicks across the whole window', () => {
    const { pill } = makePill()
    const frame = pill.resize(bead)
    pill.setShape([])
    expect(electron.shapes.at(-1)).toEqual([{ x: frame.beadX, y: frame.beadY, width: 56, height: 56 }])
  })

  it('moves with the bead when a drag changes the bead\'s spot in the frame', () => {
    const { pill } = makePill()
    const before = pill.resize(bead)
    pill.setShape([{ x: before.beadX, y: before.beadY, width: 56, height: 56 }])
    const start = beadAt(pill)
    pill.dragStart({ x: start.x, y: start.y })
    pill.dragMove({ x: 1920 - 56, y: start.y })
    const after = pill.resize(bead)
    expect(after.beadX).not.toBe(before.beadX)
    expect(electron.shapes.at(-1)).toEqual([{ x: after.beadX, y: after.beadY, width: 56, height: 56 }])
  })
})
