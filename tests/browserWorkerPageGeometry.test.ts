/**
 * Where the browser worker reads and acts on a page, with Chromium scripted:
 * - a viewport screenshot of a scrolled page is the viewport, not the top of the page;
 * - an image point inside a tall element is hit-tested where it is, not at the element's middle;
 * - an element on a page still moving is measured again where the page came to rest, a few times at most;
 * - a page whose layout could not be read keeps its form controls and says so, without calling them
 *   visible or reading out a text control whose input type it cannot see;
 * - an observation narrowed to part of the page spends its element budget only on that part.
 */
import { EventEmitter } from 'node:events'
import { describe, expect, it } from 'vitest'
import { prepareActionableTarget } from '../src/browser-worker/action/actionability'
import type { CdpTransport } from '../src/browser-worker/cdp/transport'
import { collectStructuredObservation, snapshotScale } from '../src/browser-worker/observation/collect'
import { captureViewportScreenshot } from '../src/browser-worker/observation/screenshot'
import type { BrowserViewport } from '../src/shared/browser/types'

type Handler = (params: Record<string, unknown>) => unknown

/** Answers each CDP method with its handler (an empty answer otherwise) and records what was sent. */
class ScriptedCdp extends EventEmitter implements CdpTransport {
  connected = true
  sent: Array<{ method: string; params: Record<string, unknown> }> = []
  constructor(private readonly handlers: Record<string, Handler> = {}) { super() }
  async send<T>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    this.sent.push({ method, params })
    const handler = this.handlers[method]
    return (handler ? await handler(params) : {}) as T
  }
  params(method: string): Array<Record<string, unknown>> {
    return this.sent.filter((entry) => entry.method === method).map((entry) => entry.params)
  }
}

/** The first bytes of a PNG: enough for its width and height. */
function pngHeader(width: number, height: number): string {
  const bytes = Buffer.alloc(24)
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bytes, 0)
  bytes.writeUInt32BE(13, 8)
  bytes.write('IHDR', 12, 'ascii')
  bytes.writeUInt32BE(width, 16)
  bytes.writeUInt32BE(height, 20)
  return bytes.toString('base64')
}

describe('a viewport screenshot is the part of the page the viewport shows', () => {
  const viewport = (scrollX: number, scrollY: number): BrowserViewport => ({ cssWidth: 1280, cssHeight: 720, deviceScaleFactor: 1, scrollX, scrollY })
  const capture = async (view: BrowserViewport, clip?: { x: number; y: number; width: number; height: number }) => {
    const cdp = new ScriptedCdp({ 'Page.captureScreenshot': () => ({ data: pngHeader(clip?.width ?? view.cssWidth, clip?.height ?? view.cssHeight) }) })
    const captured = await captureViewportScreenshot(cdp, 'tab', view, clip)
    return { clip: cdp.params('Page.captureScreenshot')[0]?.clip, cropOriginCss: captured.screenshot.cropOriginCss }
  }

  it.each([
    ['a page scrolled down and right', viewport(120, 600), undefined, { x: 120, y: 600, width: 1280, height: 720 }, undefined],
    ['a clip of a scrolled page', viewport(120, 600), { x: 40, y: 30, width: 120, height: 80 }, { x: 160, y: 630, width: 120, height: 80 }, { x: 40, y: 30 }],
    ['a page not scrolled', viewport(0, 0), undefined, { x: 0, y: 0, width: 1280, height: 720 }, undefined]
  ])('%s: Chromium is asked for the page region under the viewport; image points stay in viewport pixels', async (_case, view, clip, pageRegion, cropOriginCss) => {
    const captured = await capture(view, clip)
    expect(captured.clip).toMatchObject(pageRegion)
    expect(captured.cropOriginCss).toEqual(cropOriginCss)
  })

  it('checks a clip against the viewport, never against the scrolled page', async () => {
    // 650 + 80 is past the 720px viewport, though it is well inside a page scrolled by 600.
    await expect(capture(viewport(0, 600), { x: 0, y: 650, width: 120, height: 80 })).rejects.toMatchObject({ code: 'invalid_geometry' })
  })
})

describe('an element is made ready at the image point asked for', () => {
  const VIEWPORT_HEIGHT = 720
  /** An element at `box` in a 720px-high viewport: a hit test answers only for points inside the viewport. */
  const page = (box: { x: number; y: number; width: number; height: number }) => {
    const quad = [box.x, box.y, box.x + box.width, box.y, box.x + box.width, box.y + box.height, box.x, box.y + box.height]
    return new ScriptedCdp({
      'DOM.getContentQuads': () => ({ quads: [quad] }),
      'DOM.resolveNode': () => ({ object: { objectId: 'obj-1' } }),
      'Runtime.callFunctionOn': (params) => {
        const args = params.arguments as Array<{ value: number }> | undefined
        if (!args) return { result: { value: { tag: 'IFRAME', type: '', disabled: false, readOnly: false, hidden: false, valueLength: 0 } } }
        // elementFromPoint is null outside the viewport.
        const [x, y] = args.map((arg) => arg.value)
        const inside = y >= 0 && y < VIEWPORT_HEIGHT && x >= box.x && x <= box.x + box.width && y >= box.y && y <= box.y + box.height
        return { result: { value: inside ? { ok: true, occluded: false, hitTag: 'IFRAME', hitText: '' } : { ok: false, occluded: true, hitTag: '', hitText: '' } } }
      }
    })
  }
  const node = { backendNodeId: 7, frameRef: 'frame_main', cdpSessionId: 'tab', fingerprint: 'image-point' }
  const hitPoints = (cdp: ScriptedCdp) => cdp.params('Runtime.callFunctionOn').filter((params) => params.arguments).map((params) => (params.arguments as Array<{ value: number }>).map((arg) => arg.value))
  // A 2,670px-high frame from y=0: its middle (y=1335) is far below a 720px viewport.
  const tall = { x: 0, y: 0, width: 1280, height: 2670 }

  it('hit-tests a tall element at the point, without scrolling it, and acts there', async () => {
    const cdp = page(tall)
    const target = await prepareActionableTarget(cdp, 'tab', node, undefined, { point: { x: 640, y: 504 } })
    expect(target.point).toEqual({ x: 640, y: 504 })
    expect(hitPoints(cdp)).toEqual([[640, 504]])
    expect(cdp.params('DOM.scrollIntoViewIfNeeded')).toHaveLength(0)
  })

  it('without a point, still scrolls the element into view and hit-tests its middle', async () => {
    const cdp = page({ x: 100, y: 100, width: 200, height: 50 })
    const target = await prepareActionableTarget(cdp, 'tab', node)
    expect(target.point).toEqual({ x: 200, y: 125 })
    expect(hitPoints(cdp)).toEqual([[200, 125]])
    expect(cdp.params('DOM.scrollIntoViewIfNeeded')).toHaveLength(1)
  })

  it('without a point, a tall element whose middle is off screen is still refused (the case the point is for)', async () => {
    await expect(prepareActionableTarget(page(tall), 'tab', node)).rejects.toMatchObject({ code: 'not_actionable', message: expect.stringMatching(/intercepted by overlay/) })
  })
})

describe('an element is measured where the page came to rest', () => {
  const node = { backendNodeId: 7, frameRef: 'frame_main', cdpSessionId: 'tab', fingerprint: 'ref' }
  /** A page whose element sits at each `y` in turn, one per reading of its box, then stays at the last. */
  const moving = (ys: number[]) => {
    let reading = 0
    return new ScriptedCdp({
      'DOM.getContentQuads': () => {
        const y = ys[Math.min(reading++, ys.length - 1)]!
        return { quads: [[100, y, 300, y, 300, y + 50, 100, y + 50]] }
      },
      'DOM.resolveNode': () => ({ object: { objectId: 'obj-1' } }),
      'Runtime.callFunctionOn': (params) => params.arguments
        ? { result: { value: { ok: true, occluded: false, hitTag: 'BUTTON', hitText: '' } } }
        : { result: { value: { tag: 'BUTTON', type: '', disabled: false, readOnly: false, hidden: false, valueLength: 0 } } }
    })
  }

  it('measures again, scrolled into view, when the page moved between two readings, and acts where it stopped', async () => {
    // Read at 100, then 300 (a wheel the page drew late), then 300 again.
    const cdp = moving([100, 300, 300, 300])
    const target = await prepareActionableTarget(cdp, 'tab', node)
    expect(target.point).toEqual({ x: 200, y: 325 })
    expect(cdp.params('DOM.scrollIntoViewIfNeeded')).toHaveLength(2)
  })

  it('refuses an element still moving after three measurings', async () => {
    const cdp = moving([0, 10, 20, 30, 40, 50, 60])
    await expect(prepareActionableTarget(cdp, 'tab', node)).rejects.toMatchObject({ code: 'not_actionable', message: expect.stringMatching(/not stable/) })
    expect(cdp.params('DOM.scrollIntoViewIfNeeded')).toHaveLength(3)
  })

  it('measures a point chosen on a picture once: the page moved from where the picture showed it', async () => {
    const cdp = moving([100, 300, 300])
    await expect(prepareActionableTarget(cdp, 'tab', node, undefined, { point: { x: 200, y: 125 } })).rejects.toMatchObject({ code: 'not_actionable' })
    expect(cdp.params('DOM.getContentQuads')).toHaveLength(2)
  })
})

describe('a page whose layout could not be read keeps its form controls', () => {
  const axNodes = [
    { nodeId: '1', role: { value: 'RootWebArea' }, name: { value: 'Sign in' }, backendDOMNodeId: 1 },
    { nodeId: '2', role: { value: 'textbox' }, name: { value: 'Email' }, backendDOMNodeId: 2 },
    { nodeId: '3', role: { value: 'button' }, name: { value: 'Continue' }, backendDOMNodeId: 3 },
    // An <input type=password> whose name does not say so: only its layout box gives its type.
    { nodeId: '4', role: { value: 'textbox' }, name: { value: 'Passcode' }, value: { value: 'hunter2' }, description: { value: 'hint: hunter2' }, backendDOMNodeId: 4 }
  ]
  /** A layout snapshot with a box for each of these nodes (by backend id). */
  const snapshot = (boxes: Record<number, [number, number, number, number]>) => {
    const ids = Object.keys(boxes).map(Number)
    return {
      strings: ['visible', 'block', '1', 'auto', 'DIV'],
      documents: [{
        nodes: { backendNodeId: ids, nodeName: ids.map(() => 4), attributes: ids.map(() => []) },
        layout: { nodeIndex: ids.map((_, index) => index), bounds: ids.map((id) => boxes[id]), styles: ids.map(() => [0, 1, 2, 3]) }
      }]
    }
  }
  const observe = (captureSnapshot: Handler, options: Parameters<typeof collectStructuredObservation>[2] = {}) => collectStructuredObservation(new ScriptedCdp({
    'Page.getLayoutMetrics': () => ({ cssLayoutViewport: { clientWidth: 1280, clientHeight: 720, pageX: 0, pageY: 0 } }),
    'Runtime.evaluate': (params) => ({ result: { value: params.expression === 'window.devicePixelRatio' ? 1 : 'Sign in' } }),
    'Page.getFrameTree': () => ({ frameTree: { frame: { id: 'main', loaderId: 'loader', url: 'https://fixture.test/sign-in' } } }),
    'Accessibility.getFullAXTree': () => ({ nodes: axNodes }),
    'DOMSnapshot.captureSnapshot': captureSnapshot
  }), 'tab', options)
  const controls = (elements: Array<{ role?: string; name?: string }>) => elements.filter((element) => element.role === 'textbox' || element.role === 'button').map((element) => `${element.role}:${element.name}`)

  it.each([
    ['the snapshot failed', () => { throw new Error('DOMSnapshot failed') }],
    ['the snapshot came back with no layout boxes', () => ({ strings: [], documents: [] })]
  ])('%s: the textbox and button are kept and the reader is told', async (_case, captureSnapshot) => {
    const observed = await observe(captureSnapshot)
    expect(controls(observed.elements)).toEqual(['textbox:Email', 'button:Continue', 'textbox:Passcode'])
    expect(observed.warnings).toContain('layout-snapshot-unavailable')
  })

  it.each([
    ['the snapshot failed', () => { throw new Error('DOMSnapshot failed') }],
    ['the snapshot came back with no layout boxes', () => ({ strings: [], documents: [] })]
  ])('%s: a text control of unknown input type never reads out its value, and no control is called visible', async (_case, captureSnapshot) => {
    const observed = await observe(captureSnapshot)
    const passcode = observed.elements.find((element) => element.name === 'Passcode')
    expect(passcode).toBeDefined()
    expect(JSON.stringify(observed.elements)).not.toContain('hunter2')
    for (const element of observed.elements) expect(element.states).not.toContain('visible')
  })

  it('with layout, a laid-out text control that is not a password field keeps its value and is visible', async () => {
    const observed = await observe(() => snapshot({ 1: [0, 0, 1280, 720], 4: [40, 80, 300, 32] }))
    const passcode = observed.elements.find((element) => element.name === 'Passcode')
    expect(passcode?.text).toBe('hunter2')
    expect(passcode?.states).toContain('visible')
  })

  it('with layout, a control that has no box is not on screen and is left out, without the warning', async () => {
    const observed = await observe(() => snapshot({ 1: [0, 0, 1280, 720], 2: [40, 40, 300, 32] }))
    expect(controls(observed.elements)).toEqual(['textbox:Email'])
    expect(observed.warnings).not.toContain('layout-snapshot-unavailable')
  })

  it.each([
    // Email (2) and Passcode (4) come before or after Continue (3): left out, they never use up the one element asked for.
    ['only the button is in scope', (node: { backendNodeId: number }) => node.backendNodeId === 3, ['button:Continue'], false],
    ['two controls are in scope', (node: { backendNodeId: number }) => node.backendNodeId === 3 || node.backendNodeId === 4, ['button:Continue'], true]
  ])('narrowed by include, %s: the element budget counts only what is in scope', async (_case, include, kept, truncated) => {
    const observed = await observe(() => snapshot({ 1: [0, 0, 1280, 720], 2: [40, 40, 300, 32], 3: [40, 120, 120, 32], 4: [40, 80, 300, 32] }), { maxElements: 1, include })
    expect(controls(observed.elements)).toEqual(kept)
    expect(observed.truncated).toBe(truncated)
  })
})

describe('an observation reads the whole page, at any device scale factor', () => {
  type AxFixture = { nodeId: string; role: { value: string }; name?: { value: string }; value?: { value: string }; ignored?: boolean; backendDOMNodeId: number; properties?: Array<{ name: string; value: { value: unknown } }> }
  /** A snapshot of `boxes` (backend id → [x, y, w, h] in snapshot units); `inputTypes` gives an input's type attribute. */
  const snapshot = (boxes: Array<[number, [number, number, number, number]]>, content?: { width: number; height: number }, inputTypes: Record<number, string> = {}) => ({
    strings: ['visible', 'block', '1', 'auto', 'DIV', 'type', 'password'],
    documents: [{
      ...(content ? { contentWidth: content.width, contentHeight: content.height } : {}),
      nodes: { backendNodeId: boxes.map(([id]) => id), nodeName: boxes.map(() => 4), attributes: boxes.map(([id]) => inputTypes[id] ? [5, 6] : []) },
      layout: { nodeIndex: boxes.map((_, index) => index), bounds: boxes.map(([, box]) => box), styles: boxes.map(() => [0, 1, 2, 3]) }
    }]
  })
  const observe = (nodes: AxFixture[], snap: unknown, opts: { dsf?: number; scroll?: [number, number]; cssContent?: { width: number; height: number } } = {}, options: Parameters<typeof collectStructuredObservation>[2] = {}) => collectStructuredObservation(new ScriptedCdp({
    'Page.getLayoutMetrics': () => ({ cssLayoutViewport: { clientWidth: 689, clientHeight: 947, pageX: opts.scroll?.[0] ?? 0, pageY: opts.scroll?.[1] ?? 0 }, ...(opts.cssContent ? { cssContentSize: opts.cssContent } : {}) }),
    'Runtime.evaluate': (params) => ({ result: { value: params.expression === 'window.devicePixelRatio' ? opts.dsf ?? 1 : 'Inbox' } }),
    'Page.getFrameTree': () => ({ frameTree: { frame: { id: 'main', loaderId: 'loader', url: 'https://fixture.test/inbox' } } }),
    'Accessibility.getFullAXTree': () => ({ nodes }),
    'DOMSnapshot.captureSnapshot': () => snap
  }), 'tab', options)

  it('leaves out unnamed wrappers, ignored or not, and keeps named, focused, checked and interactive ones', async () => {
    const nodes: AxFixture[] = [
      { nodeId: '1', role: { value: 'RootWebArea' }, name: { value: 'Inbox' }, backendDOMNodeId: 1 },
      { nodeId: '2', role: { value: 'generic' }, backendDOMNodeId: 2 },
      { nodeId: '3', role: { value: 'none' }, backendDOMNodeId: 3 },
      { nodeId: '4', role: { value: 'generic' }, ignored: true, backendDOMNodeId: 4 },
      { nodeId: '5', role: { value: 'generic' }, name: { value: 'Toolbar' }, backendDOMNodeId: 5 },
      { nodeId: '6', role: { value: 'generic' }, backendDOMNodeId: 6, properties: [{ name: 'focused', value: { value: true } }] },
      { nodeId: '7', role: { value: 'button' }, name: { value: 'Compose' }, backendDOMNodeId: 7 }
    ]
    const boxes = nodes.map((node, index): [number, [number, number, number, number]] => [node.backendDOMNodeId, index === 0 ? [0, 0, 689, 947] : [10, 10 + index * 40, 200, 30]])
    const observed = await observe(nodes, snapshot(boxes))
    expect(observed.elements.map((element) => `${element.role}:${element.name ?? ''}`)).toEqual(['RootWebArea:Inbox', 'generic:Toolbar', 'generic:', 'button:Compose'])
  })

  it.each([
    ['1.25, told by the CSS content size', 1.25, { width: 689, height: 3000 }],
    ['1.5, told by the CSS content size', 1.5, { width: 689, height: 3000 }],
    ['1.25, told by the root box', 1.25, undefined],
    ['1.5, told by the root box', 1.5, undefined]
  ])('device-pixel boxes at scale %s: an element near the bottom right is on screen, in CSS pixels', async (_case, dsf, cssContent) => {
    const nodes: AxFixture[] = [
      { nodeId: '1', role: { value: 'RootWebArea' }, name: { value: 'Inbox' }, backendDOMNodeId: 1 },
      { nodeId: '2', role: { value: 'button' }, name: { value: 'Send' }, backendDOMNodeId: 2 }
    ]
    // The button sits at CSS (600, 100+850) on a page scrolled by 100: 87% across, 90% down the viewport.
    const css = { x: 600, y: 950, width: 60, height: 30 }
    const device = (value: number) => value * dsf
    const snap = snapshot([[1, [0, 0, device(689), device(3000)]], [2, [device(css.x), device(css.y), device(css.width), device(css.height)]]], { width: device(689), height: device(3000) })
    const observed = await observe(nodes, snap, { dsf, scroll: [0, 100], cssContent })
    const send = observed.elements.find((element) => element.name === 'Send')
    expect(send?.bounds).toEqual({ x: 600, y: 850, width: 60, height: 30 })
  })

  it('at scale 1.5, CSS-pixel boxes are left as they are', async () => {
    const nodes: AxFixture[] = [{ nodeId: '2', role: { value: 'button' }, name: { value: 'Send' }, backendDOMNodeId: 2 }]
    const observed = await observe(nodes, snapshot([[1, [0, 0, 689, 3000]], [2, [600, 900, 60, 30]]], { width: 689, height: 3000 }), { dsf: 1.5, cssContent: { width: 689, height: 3000 } })
    expect(observed.elements[0]?.bounds).toEqual({ x: 600, y: 900, width: 60, height: 30 })
  })

  it('with match, finds a dialog button at the end of a page too big for one observation', async () => {
    const filler: AxFixture[] = Array.from({ length: 600 }, (_, index) => ({ nodeId: `f${index}`, role: { value: 'link' }, name: { value: `Message ${index} from someone with a long subject line` }, backendDOMNodeId: 100 + index }))
    const nodes: AxFixture[] = [
      ...filler,
      { nodeId: 'd', role: { value: 'dialog' }, name: { value: 'Confirm' }, backendDOMNodeId: 900, properties: [{ name: 'modal', value: { value: true } }] },
      { nodeId: 'c', role: { value: 'checkbox' }, name: { value: 'Do not ask again' }, backendDOMNodeId: 901 },
      { nodeId: 'b', role: { value: 'button' }, name: { value: 'Discard draft' }, backendDOMNodeId: 902 }
    ]
    const snap = snapshot(nodes.map((node, index) => [node.backendDOMNodeId, [10, 10 + (index % 20) * 40, 300, 30]]))
    const unfiltered = await observe(nodes, snap)
    expect(unfiltered.truncated).toBe(true)
    expect(unfiltered.elements.some((element) => element.name === 'Discard draft')).toBe(false)
    const byName = await observe(nodes, snap, {}, { match: { role: 'button', name: 'discard' } })
    expect(byName.elements.map((element) => element.name)).toEqual(['Discard draft'])
    expect(byName.truncated).toBe(false)
    const byText = await observe(nodes, snap, {}, { match: { role: 'checkbox', text: 'ask again' } })
    expect(byText.elements.map((element) => element.name)).toEqual(['Do not ask again'])
  })

  it('a password field never reads out its value, and match cannot find it by that value', async () => {
    const nodes: AxFixture[] = [{ nodeId: '2', role: { value: 'textbox' }, name: { value: 'Passcode' }, value: { value: 'hunter2' }, backendDOMNodeId: 2 }]
    const snap = snapshot([[2, [10, 10, 200, 30]]], undefined, { 2: 'password' })
    const observed = await observe(nodes, snap)
    expect(JSON.stringify(observed.elements)).not.toContain('hunter2')
    expect(observed.elements[0]?.states).toContain('secret')
    expect((await observe(nodes, snap, {}, { match: { text: 'hunter2' } })).elements).toEqual([])
  })
})

describe('snapshotScale calls a snapshot device pixels only when every measurement agrees', () => {
  const snap = (contentWidth: number, contentHeight: number, rootWidth: number) => ({ documents: [{ contentWidth, contentHeight, layout: { bounds: [[0, 0, rootWidth, contentHeight]] } }] })
  const metrics = { cssContentSize: { width: 800, height: 3000 } }
  it.each([
    ['content width grew to 1.5x while height and root box stay in CSS pixels', snap(1200, 3000, 800), 1],
    ['every measurement is in device pixels', snap(1200, 4500, 1200), 1.5],
    ['every measurement is in CSS pixels', snap(800, 3000, 800), 1]
  ])('%s', (_case, snapshot, scale) => {
    expect(snapshotScale(snapshot, metrics, 800, 1.5)).toBe(scale)
  })
})
