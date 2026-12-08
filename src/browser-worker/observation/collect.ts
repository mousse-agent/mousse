import { randomUUID } from 'node:crypto'
import type { BrowserBounds, BrowserElement, BrowserPoint, BrowserViewport } from '../../shared/browser/types'
import type { CdpTransport } from '../cdp/transport'
import { boundText, sanitizeUrl } from '../util'
import { elementFingerprint } from './fingerprint'
import type { ObservedNode } from './ReferenceStore'

export const MAX_OBSERVATION_ELEMENTS = 1000
const MAX_ROLE = 64
const MAX_NAME = 240
const MAX_TEXT = 240
const CHAR_BUDGET = 12_000
const SKIP_ROLES = new Set(['none', 'presentation', 'InlineTextBox', 'generic'])
const SECRET_TYPES = new Set(['password'])
/** Controls kept without a layout box when the page gave no layout at all: dropping them would hide the form. */
const INTERACTIVE_ROLES = new Set(['textbox', 'button', 'combobox', 'checkbox', 'radio', 'link', 'listbox', 'menuitem', 'tab', 'switch', 'searchbox', 'spinbutton', 'slider'])
/** Controls a person types into: one may be a password field, which only its layout box (its input type) tells. */
const TEXT_ENTRY_ROLES = new Set(['textbox', 'searchbox', 'combobox', 'spinbutton'])

interface AxNode {
  nodeId: string
  ignored?: boolean
  role?: { value?: string }
  name?: { value?: string }
  description?: { value?: string }
  value?: { value?: string }
  backendDOMNodeId?: number
  childIds?: string[]
  properties?: Array<{ name?: string; value?: { value?: unknown } }>
  chromeRole?: { value?: string }
  frameId?: string
}

interface LayoutBox {
  bounds: BrowserBounds
  display?: string
  visibility?: string
  opacity?: number
  pointerEvents?: string
  tag?: string
  inputType?: string
  hiddenAttr?: boolean
}

export interface CollectedObservation {
  url: string
  title: string
  viewport: BrowserViewport
  documentId: string
  loaderId: string
  frameId: string
  documentFingerprint: string
  nodes: ObservedNode[]
  elements: Omit<BrowserElement, 'ref'>[]
  truncated: boolean
  continuation?: string
  warnings: string[]
}

function axString(value: { value?: string } | undefined): string {
  return typeof value?.value === 'string' ? value.value : ''
}

function axProperty(node: AxNode, name: string): unknown {
  return node.properties?.find((property) => property.name === name)?.value?.value
}

function intersectsViewport(bounds: BrowserBounds, viewport: BrowserViewport): boolean {
  return bounds.x < viewport.cssWidth && bounds.y < viewport.cssHeight && bounds.x + bounds.width > 0 && bounds.y + bounds.height > 0 && bounds.width > 0 && bounds.height > 0
}

/**
 * How many snapshot units make one CSS pixel. With Zoom-for-DSF (HiDPI Electron, for one) Chromium's
 * DOMSnapshot reports layout boxes in device pixels while the layout viewport is in CSS pixels; the
 * document's size (or the root box) tells which one this snapshot used.
 */
export function snapshotScale(snapshot: Record<string, unknown>, metrics: Record<string, unknown>, cssWidth: number, deviceScaleFactor: number): number {
  if (!(deviceScaleFactor > 0) || Math.abs(deviceScaleFactor - 1) < 0.01) return 1
  const documents = Array.isArray(snapshot.documents) ? snapshot.documents as Array<Record<string, unknown>> : []
  const first = documents[0]
  if (!first) return 1
  const pairs: Array<[number, number]> = []
  const cssContent = metrics.cssContentSize as { width?: number; height?: number } | undefined
  if (cssContent) {
    pairs.push([Number(first.contentWidth), Number(cssContent.width)], [Number(first.contentHeight), Number(cssContent.height)])
  }
  const rootBox = ((first.layout as Record<string, unknown> | undefined)?.bounds as number[][] | undefined)?.[0]
  if (rootBox && rootBox.length >= 4) pairs.push([rootBox[2], cssWidth])
  // Device pixels only when every measurement agrees: a page that resized between the two reads
  // can make one pair look scaled, and a wrong guess hides elements that are on screen.
  let device = 0
  for (const [measured, css] of pairs) {
    if (!(measured > 0) || !(css > 0)) continue
    const ratio = measured / css
    if (Math.abs(ratio - deviceScaleFactor) < Math.abs(ratio - 1)) device += 1
    else return 1
  }
  return device > 0 ? deviceScaleFactor : 1
}

function parseSnapshot(snapshot: Record<string, unknown>, scale = 1): Map<number, LayoutBox> {
  const out = new Map<number, LayoutBox>()
  const strings = Array.isArray(snapshot.strings) ? snapshot.strings as string[] : []
  const documents = Array.isArray(snapshot.documents) ? snapshot.documents as Array<Record<string, unknown>> : []
  for (const document of documents) {
    const nodes = (document.nodes ?? {}) as Record<string, unknown>
    const layout = (document.layout ?? {}) as Record<string, unknown>
    const backendNodeId = Array.isArray(nodes.backendNodeId) ? nodes.backendNodeId as number[] : []
    const nodeName = Array.isArray(nodes.nodeName) ? nodes.nodeName as number[] : []
    const attributes = Array.isArray(nodes.attributes) ? nodes.attributes as number[][] : []
    const layoutIndex = Array.isArray(layout.nodeIndex) ? layout.nodeIndex as number[] : []
    const bounds = Array.isArray(layout.bounds) ? layout.bounds as number[][] : []
    const styles = Array.isArray(layout.styles) ? layout.styles as number[][] : []
    const nodeByLayout = new Map<number, number>()
    layoutIndex.forEach((nodeIndex, i) => nodeByLayout.set(i, nodeIndex))
    const styleNames = ['visibility', 'display', 'opacity', 'pointer-events']
    for (let i = 0; i < bounds.length; i += 1) {
      const nodeIndex = layoutIndex[i]
      const id = backendNodeId[nodeIndex]
      const box = bounds[i]
      if (!id || !box || box.length < 4) continue
      const attr = attributes[nodeIndex] ?? []
      let inputType = ''
      let hiddenAttr = false
      for (let a = 0; a + 1 < attr.length; a += 2) {
        const key = strings[attr[a]]
        const value = strings[attr[a + 1]]
        if (key === 'type') inputType = value ?? ''
        if (key === 'hidden' || (key === 'aria-hidden' && value === 'true')) hiddenAttr = true
      }
      const styleIdx = styles[i] ?? []
      const style: Record<string, string> = {}
      styleIdx.forEach((stringIndex, offset) => {
        if (offset < styleNames.length) style[styleNames[offset]] = strings[stringIndex] ?? ''
      })
      out.set(id, {
        bounds: { x: box[0] / scale, y: box[1] / scale, width: box[2] / scale, height: box[3] / scale },
        display: style.display,
        visibility: style.visibility,
        opacity: style.opacity ? Number(style.opacity) : undefined,
        pointerEvents: style['pointer-events'],
        tag: strings[nodeName[nodeIndex]] ?? '',
        inputType,
        hiddenAttr
      })
    }
  }
  return out
}

function toViewportBounds(bounds: BrowserBounds, viewport: BrowserViewport): BrowserBounds {
  return { x: bounds.x - viewport.scrollX, y: bounds.y - viewport.scrollY, width: bounds.width, height: bounds.height }
}

function translateBounds(bounds: BrowserBounds, offset?: BrowserPoint): BrowserBounds {
  return { ...bounds, x: bounds.x + (offset?.x ?? 0), y: bounds.y + (offset?.y ?? 0) }
}

/** An element `collectStructuredObservation` would offer, as its `include` sees it (bounds in the tab's viewport). */
export interface ObservationCandidate { backendNodeId: number; frameId: string; bounds?: BrowserBounds }

/** What a caller looks for (case-insensitive; `name` and `text` match a part). Every field given must match. */
export interface ObservationMatch { role?: string; name?: string; text?: string }

function matches(match: ObservationMatch, role: string, name: string, text: string): boolean {
  if (match.role && role.toLowerCase() !== match.role.toLowerCase()) return false
  if (match.name && !name.toLowerCase().includes(match.name.toLowerCase())) return false
  if (match.text && !text.toLowerCase().includes(match.text.toLowerCase()) && !name.toLowerCase().includes(match.text.toLowerCase())) return false
  return true
}

/** Where a page's layout viewport is scrolled, in CSS pixels. */
export interface ViewportScroll { scrollX: number; scrollY: number }

/** Where a page is scrolled now (its layout viewport, as `collectStructuredObservation` reads it). */
export async function readViewportScroll(cdp: CdpTransport, cdpSessionId: string, signal?: AbortSignal): Promise<ViewportScroll> {
  const metrics = await cdp.send<Record<string, unknown>>('Page.getLayoutMetrics', {}, { sessionId: cdpSessionId, signal })
  const css = (metrics.cssLayoutViewport ?? metrics.layoutViewport) as { pageX?: number; pageY?: number } | undefined
  const scrollX = Number(css?.pageX)
  const scrollY = Number(css?.pageY)
  return { scrollX: Number.isFinite(scrollX) ? scrollX : 0, scrollY: Number.isFinite(scrollY) ? scrollY : 0 }
}

export async function collectStructuredObservation(
  cdp: CdpTransport,
  cdpSessionId: string,
  options: {
    visibleOnly?: boolean
    continuation?: string
    maxElements?: number
    viewportOffset?: BrowserPoint
    /** Keeps only the elements it accepts (an observation narrowed to one element): no other is counted, budgeted or given a ref. */
    include?: (node: ObservationCandidate) => boolean
    /** Looks through the whole tree for these elements: others are not counted, budgeted or given a ref. */
    match?: ObservationMatch
  }
): Promise<CollectedObservation> {
  const warnings: string[] = []
  const visibleOnly = options.visibleOnly !== false
  await Promise.all([
    cdp.send('Page.enable', {}, { sessionId: cdpSessionId }),
    cdp.send('DOM.enable', {}, { sessionId: cdpSessionId }),
    cdp.send('Accessibility.enable', {}, { sessionId: cdpSessionId }),
    cdp.send('Runtime.enable', {}, { sessionId: cdpSessionId })
  ])
  const metrics = await cdp.send<Record<string, unknown>>('Page.getLayoutMetrics', {}, { sessionId: cdpSessionId })
  const cssLayout = (metrics.cssLayoutViewport ?? metrics.layoutViewport) as { clientWidth: number; clientHeight: number; pageX: number; pageY: number }
  const cssVisual = (metrics.cssVisualViewport ?? metrics.visualViewport) as { clientWidth?: number; clientHeight?: number; pageX?: number; pageY?: number; scale?: number; zoom?: number }
  let deviceScaleFactor = 1
  try {
    const dpr = await cdp.send<{ result?: { value?: number } }>('Runtime.evaluate', { expression: 'window.devicePixelRatio', returnByValue: true }, { sessionId: cdpSessionId })
    if (typeof dpr.result?.value === 'number' && dpr.result.value > 0) deviceScaleFactor = dpr.result.value
  } catch { /* keep 1 */ }
  const viewport: BrowserViewport = {
    cssWidth: cssLayout.clientWidth,
    cssHeight: cssLayout.clientHeight,
    deviceScaleFactor,
    scrollX: cssLayout.pageX,
    scrollY: cssLayout.pageY
  }
  void cssVisual
  const tree = await cdp.send<{ frameTree: { frame: { id: string; loaderId: string; url: string; urlFragment?: string; name?: string; parentId?: string }; childFrames?: unknown[] } }>('Page.getFrameTree', {}, { sessionId: cdpSessionId })
  const main = tree.frameTree.frame
  const childFrameCount = tree.frameTree.childFrames?.length ?? 0
  const ax = await cdp.send<{ nodes: AxNode[] }>('Accessibility.getFullAXTree', {}, { sessionId: cdpSessionId })
  let layout = new Map<number, LayoutBox>()
  try {
    await cdp.send('DOMSnapshot.enable', {}, { sessionId: cdpSessionId })
    const snapshot = await cdp.send<Record<string, unknown>>('DOMSnapshot.captureSnapshot', {
      computedStyles: ['visibility', 'display', 'opacity', 'pointer-events'],
      includePaintOrder: true,
      includeDOMRects: true
    }, { sessionId: cdpSessionId })
    layout = parseSnapshot(snapshot, snapshotScale(snapshot, metrics, viewport.cssWidth, deviceScaleFactor))
    await cdp.send('DOMSnapshot.disable', {}, { sessionId: cdpSessionId }).catch(() => undefined)
  } catch {
    warnings.push('layout-snapshot-unavailable')
  }
  const treeAfter = await cdp.send<{ frameTree: { frame: { id: string; loaderId: string; url: string } } }>('Page.getFrameTree', {}, { sessionId: cdpSessionId })
  if (treeAfter.frameTree.frame.loaderId !== main.loaderId) warnings.push('partial-navigation-during-observe')
  let title = ''
  try {
    const evaluated = await cdp.send<{ result: { value?: string } }>('Runtime.evaluate', {
      expression: 'document.title',
      returnByValue: true
    }, { sessionId: cdpSessionId })
    title = typeof evaluated.result?.value === 'string' ? evaluated.result.value : ''
  } catch {
    title = ''
  }
  const url = sanitizeUrl(main.url + (main.urlFragment ?? ''))
  const documentId = 'doc_' + randomUUID()
  const offset = options.continuation ? Number.parseInt(options.continuation, 10) || 0 : 0
  const maxElements = Math.min(MAX_OBSERVATION_ELEMENTS, Math.max(1, Math.floor(options.maxElements ?? MAX_OBSERVATION_ELEMENTS)))
  const nodes: ObservedNode[] = []
  const elements: Omit<BrowserElement, 'ref'>[] = []
  let used = 0
  let seen = 0
  let emitted = 0
  const counts = new Map<string, number>()
  const axById = new Map(ax.nodes.map((node) => [node.nodeId, node]))
  const axRole = (node: AxNode) => boundText(axString(node.role) || axString(node.chromeRole), MAX_ROLE)
  // No layout boxes at all (the snapshot failed, or came back empty): controls are kept and the reader is told.
  const layoutMissing = layout.size === 0
  if (layoutMissing && !warnings.includes('layout-snapshot-unavailable')
    && ax.nodes.some((node) => node.backendDOMNodeId && !node.ignored && INTERACTIVE_ROLES.has(axRole(node)))) {
    warnings.push('layout-snapshot-unavailable')
  }
  for (const node of ax.nodes) {
    const role = axRole(node)
    if (!node.backendDOMNodeId) continue
    const focused = axProperty(node, 'focused') === true
    const modal = axProperty(node, 'modal') === true
    const checked = axProperty(node, 'checked')
    // Unnamed structural wrappers say nothing and would use up the budget, ignored or not.
    if (SKIP_ROLES.has(role) && !axString(node.name) && !axString(node.value) && !axString(node.description)
      && !focused && !modal && checked === undefined) continue
    const name = boundText(axString(node.name), MAX_NAME)
    const box = layout.get(node.backendDOMNodeId)
    const isPassword = SECRET_TYPES.has((box?.inputType ?? '').toLowerCase()) || role === 'textbox' && /password/i.test(name)
    const hiddenProp = axProperty(node, 'hidden') === true || box?.hiddenAttr || box?.display === 'none' || box?.visibility === 'hidden' || box?.opacity === 0
    const disabled = axProperty(node, 'disabled') === true
    const readonly = axProperty(node, 'readonly') === true
    const localBounds = box ? toViewportBounds(box.bounds, viewport) : undefined
    if (visibleOnly && (hiddenProp || (localBounds && !intersectsViewport(localBounds, viewport)))) continue
    if (visibleOnly && !localBounds && !['dialog', 'alert', 'heading'].includes(role) && !(layoutMissing && INTERACTIVE_ROLES.has(role))) continue
    const bounds = localBounds ? translateBounds(localBounds, options.viewportOffset) : undefined
    if (options.include && !options.include({ backendNodeId: node.backendDOMNodeId, frameId: node.frameId || main.id, ...(bounds ? { bounds } : {}) })) continue
    const typeUnknown = !box && TEXT_ENTRY_ROLES.has(role)
    const text = isPassword || typeUnknown ? undefined : boundText(axString(node.value) || axString(node.description), MAX_TEXT)
    if (options.match && !matches(options.match, role, name, text ?? '')) continue
    seen += 1
    if (seen <= offset) continue
    // A text control with no layout box has no known input type: it may be a password field whatever
    // its name says, so its value and description are never read out.
    const states: string[] = []
    // Without any layout, nothing says a control is on screen: it is not called visible, only hidden when it is.
    if (hiddenProp) states.push('hidden')
    else if (box || !layoutMissing) states.push('visible')
    states.push(disabled ? 'disabled' : 'enabled')
    if (readonly) states.push('readonly')
    if (focused) states.push('focused')
    if (modal) states.push('overlay')
    if (checked === true || checked === 'true' || checked === 'mixed') states.push('checked')
    if (isPassword) states.push('secret')
    const key = `${role}:${name}`
    counts.set(key, (counts.get(key) ?? 0) + 1)
    const fingerprint = elementFingerprint({ role, name, tag: box?.tag, inputType: box?.inputType, nth: counts.get(key) })
    const frameRef = 'frame_' + (node.frameId || main.id)
    const raw: Omit<BrowserElement, 'ref'> = {
      frameRef,
      ...(role ? { role } : {}),
      ...(name ? { name } : {}),
      ...(text ? { text } : {}),
      ...(bounds ? { bounds } : {}),
      states
    }
    const cost = JSON.stringify(raw).length
    if (emitted >= maxElements || used + cost > CHAR_BUDGET) {
      return {
        url, title, viewport, documentId, loaderId: main.loaderId, frameId: main.id,
        documentFingerprint: `${main.id}|${main.loaderId}|${url}|${title}`,
        nodes, elements, truncated: true, continuation: String(offset + emitted), warnings: addFrameWarnings(warnings, childFrameCount, axById)
      }
    }
    used += cost
    emitted += 1
    nodes.push({
      backendNodeId: node.backendDOMNodeId,
      frameRef,
      cdpSessionId,
      fingerprint,
      frameId: node.frameId || main.id
    })
    elements.push(raw)
  }
  if (childFrameCount > 0 && ![...axById.values()].some((node) => node.frameId && node.frameId !== main.id)) {
    warnings.push('unsupported-oopif')
  }
  return {
    url, title, viewport, documentId, loaderId: main.loaderId, frameId: main.id,
    documentFingerprint: `${main.id}|${main.loaderId}|${url}|${title}`,
    nodes, elements, truncated: false, warnings: addFrameWarnings(warnings, childFrameCount, axById)
  }
}

function addFrameWarnings(warnings: string[], childFrameCount: number, axById: Map<string, AxNode>): string[] {
  if (childFrameCount > 0 && ![...axById.values()].some((node) => node.frameId && node.chromeRole?.value === 'Iframe')) {
    if (!warnings.includes('unsupported-oopif')) warnings.push('iframe-observation-limited')
  }
  return warnings
}
