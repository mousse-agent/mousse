/**
 * A check action clicks a box and reads that it took, as a person looks at the box after clicking it. The page here is
 * scripted at the CDP boundary: a box with a state, where it sits, and what a click on it does. The real page is in
 * `attachedPageReading-electron.test.ts`.
 *
 * Inputs: the state before (unchecked, checked, mixed, none to read, a radio button), what the click does (takes, is
 * refused, lands beside a box the page moves, takes a frame late), and where the target came from (a ref, a point on
 * the tab's picture).
 */
import { createContext, runInContext } from 'node:vm'
import { describe, expect, it } from 'vitest'
import { dispatchAction } from '../src/browser-worker/action/dispatch'
import { waitForStillPage } from '../src/browser-worker/action/stillPage'
import type { ActionableTarget } from '../src/browser-worker/action/actionability'
import type { CdpTransport } from '../src/browser-worker/cdp/transport'

interface Box { x: number; y: number; width: number; height: number }
type State = boolean | 'mixed' | null

/** A box on a page: `onClick` says what the page does with the nth click (from 1) that lands on it. */
function scriptedPage(options: { state: State; radio?: boolean; onClick?: (page: Page, nth: number) => void }) {
  const page = {
    state: options.state,
    box: { x: 10, y: 60, width: 14, height: 14 } as Box,
    clicks: [] as Array<{ x: number; y: number }>,
    /** A change the page makes on its next frame. */
    nextFrame: undefined as (() => void) | undefined,
    measured: 0
  }
  type Page = typeof page
  const inBox = (point: { x: number; y: number }) => point.x >= page.box.x && point.x <= page.box.x + page.box.width && point.y >= page.box.y && point.y <= page.box.y + page.box.height
  const cdp: CdpTransport = {
    connected: true,
    send: async <T>(method: string, params: Record<string, unknown> = {}) => {
      const answer = (value: unknown) => value as T
      if (method === 'Input.dispatchMouseEvent' && params.type === 'mouseReleased') {
        const point = { x: params.x as number, y: params.y as number }
        page.clicks.push(point)
        if (inBox(point)) options.onClick?.(page, page.clicks.length)
      }
      if (method === 'Runtime.evaluate') {
        page.nextFrame?.()
        page.nextFrame = undefined
        return answer({ result: { value: { scrolled: false, still: true } } })
      }
      if (method === 'DOM.scrollIntoViewIfNeeded') page.measured += 1
      if (method === 'DOM.resolveNode') return answer({ object: { objectId: 'box' } })
      if (method === 'DOM.getContentQuads') {
        const { x, y, width, height } = page.box
        return answer({ quads: [[x, y, x + width, y, x + width, y + height, x, y + height]] })
      }
      if (method === 'Runtime.callFunctionOn') {
        const args = params.arguments as Array<{ value: number }> | undefined
        // A hit test at a point: is the box what a click there reaches?
        if (args) return answer({ result: { value: { ok: inBox({ x: args[0]!.value, y: args[1]!.value }) } } })
        // Reading the box: its state, and the control facts a target is made ready with.
        return answer({ result: { value: { state: page.state, radio: options.radio === true, tag: 'INPUT', type: options.radio ? 'radio' : 'checkbox', disabled: false, readOnly: false, hidden: false, valueLength: 0 } } })
      }
      return answer({})
    },
    on: () => undefined,
    off: () => undefined
  }
  return { page, cdp }
}

function targetOf(box: Box, extra: Partial<ActionableTarget> = {}): ActionableTarget {
  return {
    cdpSessionId: 'tab', backendNodeId: 7, objectId: 'box', point: { x: box.x + box.width / 2, y: box.y + box.height / 2 }, bounds: { ...box },
    disabled: false, hidden: false, readOnly: false, tag: 'INPUT', type: 'checkbox', secret: false, ...extra
  }
}

const check = (cdp: CdpTransport, target: ActionableTarget, checked: boolean) =>
  dispatchAction(cdp, 'tab', { type: 'check', target: { kind: 'ref', ref: 'el_box' }, checked }, target)

const toggle = (page: { state: State }) => { page.state = page.state !== true }

describe('a check reads back the box it clicked', () => {
  it('clicks an unchecked box once, and is done when it shows checked', async () => {
    const { page, cdp } = scriptedPage({ state: false, onClick: toggle })
    await check(cdp, targetOf(page.box), true)
    expect(page.state).toBe(true)
    expect(page.clicks).toHaveLength(1)
  })

  it('does not click a box already in the state asked for', async () => {
    const { page, cdp } = scriptedPage({ state: true, onClick: toggle })
    await check(cdp, targetOf(page.box), true)
    expect(page.clicks).toHaveLength(0)
  })

  it('clicks a partly checked switch when asked to check it', async () => {
    const { page, cdp } = scriptedPage({ state: 'mixed', onClick: (box) => { box.state = true } })
    await check(cdp, targetOf(page.box), true)
    expect(page.state).toBe(true)
    expect(page.clicks).toHaveLength(1)
  })

  it('waits a frame for a page that shows the click late, without clicking again', async () => {
    const { page, cdp } = scriptedPage({ state: false, onClick: (box) => { box.nextFrame = () => toggle(box) } })
    await check(cdp, targetOf(page.box), true)
    expect(page.state).toBe(true)
    expect(page.clicks).toHaveLength(1)
  })

  it('fails, and does not click again, when the page refuses a click that reached the box', async () => {
    const { page, cdp } = scriptedPage({ state: false })
    await expect(check(cdp, targetOf(page.box), true)).rejects.toMatchObject({ code: 'not_actionable', message: expect.stringMatching(/unchecked/) })
    expect(page.clicks).toHaveLength(1)
  })

  it('clicks once more where the box is when the page moved it under the first click', async () => {
    const { page, cdp } = scriptedPage({ state: false, onClick: (box, nth) => { if (nth === 1) box.box = { ...box.box, y: box.box.y + 40 }; else toggle(box) } })
    const target = targetOf(page.box)
    await check(cdp, target, true)
    expect(page.state).toBe(true)
    expect(page.clicks).toEqual([target.point, { x: target.point.x, y: target.point.y + 40 }])
  })

  it('fails after the second click when the moved box still does not change', async () => {
    const { page, cdp } = scriptedPage({ state: false, onClick: (box, nth) => { if (nth === 1) box.box = { ...box.box, y: box.box.y + 40 } } })
    await expect(check(cdp, targetOf(page.box), true)).rejects.toMatchObject({ code: 'not_actionable', message: expect.stringMatching(/unchecked/) })
    expect(page.clicks).toHaveLength(2)
  })

  it('does not move a point chosen on the tab\'s picture to the box and click again', async () => {
    const { page, cdp } = scriptedPage({ state: false, onClick: (box) => { box.box = { ...box.box, y: box.box.y + 40 } } })
    await expect(check(cdp, targetOf(page.box, { pointerSessionId: 'tab' }), true)).rejects.toMatchObject({ code: 'not_actionable', message: expect.stringMatching(/unchecked/) })
    expect(page.clicks).toHaveLength(1)
    expect(page.measured).toBe(0)
  })

  it('does not try to uncheck a radio button by clicking it', async () => {
    const { page, cdp } = scriptedPage({ state: true, radio: true, onClick: toggle })
    await expect(check(cdp, targetOf(page.box), false)).rejects.toMatchObject({ code: 'not_actionable', message: expect.stringMatching(/radio button/) })
    expect(page.clicks).toHaveLength(0)
  })

  it('clicks a control with no state to read once when asked to check it, and leaves it when asked to uncheck it', async () => {
    const asked = scriptedPage({ state: null })
    await check(asked.cdp, targetOf(asked.page.box), true)
    expect(asked.page.clicks).toHaveLength(1)
    const left = scriptedPage({ state: null })
    await check(left.cdp, targetOf(left.page.box), false)
    expect(left.page.clicks).toHaveLength(0)
  })
})

/**
 * The page's side of `waitForStillPage`, run in a sandbox with frames and scroll events played in order. `frames[n]`
 * says whether something scrolled in frame n + 1; past the list, nothing does. `drawn` is how many frames the page draws.
 */
async function stillPage(frames: boolean[], drawn = Infinity) {
  let frameCallbacks: Array<() => void> = []
  let timer: (() => void) | undefined
  const scrollListeners = new Set<() => void>()
  let drawnFrames = 0
  const sandbox = createContext({
    globalThis: {
      addEventListener: (type: string, listener: () => void) => { if (type === 'scroll') scrollListeners.add(listener) },
      removeEventListener: (type: string, listener: () => void) => { if (type === 'scroll') scrollListeners.delete(listener) }
    },
    requestAnimationFrame: (callback: () => void) => { frameCallbacks.push(callback) },
    setTimeout: (callback: () => void) => { timer = callback; return 1 },
    clearTimeout: () => { timer = undefined }
  })
  let expression = ''
  const cdp: CdpTransport = {
    connected: true,
    send: async <T>(_method: string, params: Record<string, unknown> = {}) => {
      expression = String(params.expression)
      const pending = runInContext(expression, sandbox) as Promise<unknown>
      let settled = false
      void pending.then(() => { settled = true })
      while (!settled) {
        await Promise.resolve()
        if (settled) break
        if (drawnFrames >= drawn || drawnFrames > 50) { timer?.(); await pending; break }
        // A frame: its scroll events first, then its animation callbacks.
        if (frames[drawnFrames]) for (const listener of scrollListeners) listener()
        drawnFrames += 1
        const due = frameCallbacks
        frameCallbacks = []
        for (const callback of due) callback()
      }
      return { result: { value: await pending } } as T
    },
    on: () => undefined,
    off: () => undefined
  }
  const result = await waitForStillPage(cdp, 'tab', 1_000)
  return { ...result, frames: drawnFrames, listening: scrollListeners.size }
}

describe('a step waits for the page to stop moving', () => {
  it('takes two frames when nothing moves', async () => {
    expect(await stillPage([])).toEqual({ scrolled: false, still: true, frames: 2, listening: 0 })
  })

  it('waits while the page scrolls, and stops at the first frame after it in which nothing scrolled', async () => {
    expect(await stillPage([true, true, true])).toEqual({ scrolled: true, still: true, frames: 4, listening: 0 })
    // A wheel the page takes on its second frame, as a frame already under way had not seen it.
    expect(await stillPage([false, true])).toEqual({ scrolled: true, still: true, frames: 3, listening: 0 })
  })

  it('gives up at its limit on a page that draws too few frames to tell', async () => {
    expect(await stillPage([], 1)).toEqual({ scrolled: false, still: false, frames: 1, listening: 0 })
  })

  it('takes a page that cannot answer as it is, and stops when the step is stopped', async () => {
    const broken: CdpTransport = { connected: true, send: async () => { throw new Error('gone') }, on: () => undefined, off: () => undefined }
    expect(await waitForStillPage(broken, 'tab', 1_000)).toEqual({ scrolled: false, still: false })
    const stopped = new AbortController()
    stopped.abort()
    await expect(waitForStillPage(broken, 'tab', 1_000, stopped.signal)).rejects.toMatchObject({ code: 'cancelled' })
  })
})
