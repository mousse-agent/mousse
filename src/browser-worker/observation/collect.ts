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
const SECRET_TYPES = new Set(['password'])
/** The characters a password field's text is masked with: in a name, a run of them is that field's text. */
const MASK_RUN = /[\u2022\u25cf]{2,}/g
/** How far up from a node a password field it lies in is looked for (its text sits a few levels under the field). */
const SECRET_DEPTH = 6
/** Password fields remembered per connection, page session and document (`rememberedSecrets`). */
const MAX_REMEMBERED_SECRETS = 2_000
const MAX_REMEMBERED_SESSIONS = 256
const rememberedSecretsBy = new WeakMap<CdpTransport, Map<string, Set<number>>>()

/**
 * The input fields of a document seen as password fields. A field stays one when the page turns it into a plain field
 * (a "Show password" button keeps the document): its value is still the password. Kept per document (its loader):
 * after a navigation, node ids may start again in a new renderer and name other nodes.
 */
function rememberedSecrets(cdp: CdpTransport, cdpSessionId: string, loaderId: string): Set<number> {
  let bySession = rememberedSecretsBy.get(cdp)
  if (!bySession) rememberedSecretsBy.set(cdp, bySession = new Map())
  // The documents read last are kept: one read again moves to the end.
  const key = `${cdpSessionId}|${loaderId}`
  const secrets = bySession.get(key) ?? new Set<number>()
  bySession.delete(key)
  bySession.set(key, secrets)
  while (bySession.size > MAX_REMEMBERED_SESSIONS) bySession.delete(bySession.keys().next().value!)
  return secrets
}

function remember(secrets: Set<number>, backendNodeId: number): void {
  secrets.delete(backendNodeId)
  secrets.add(backendNodeId)
  while (secrets.size > MAX_REMEMBERED_SECRETS) secrets.delete(secrets.values().next().value!)
}
/** Controls kept without a layout box when the page gave no layout at all: dropping them would hide the form. */
const INTERACTIVE_ROLES = new Set(['textbox', 'button', 'combobox', 'checkbox', 'radio', 'link', 'listbox', 'menuitem', 'tab', 'switch', 'searchbox', 'spinbutton', 'slider'])
/** Controls a person types into: one may be a password field, which only its layout box (its input type) tells. */
const TEXT_ENTRY_ROLES = new Set(['textbox', 'searchbox', 'combobox', 'spinbutton'])
/** Controls that are on or off: each says which (`checked` or `unchecked`). */
const CHECKABLE_ROLES = new Set(['checkbox', 'radio', 'switch', 'menuitemcheckbox', 'menuitemradio'])
/** Kept with no name, value or description: what they are says something (a dialog, an image, a control). */
const MEANINGFUL_UNNAMED_ROLES = new Set([...INTERACTIVE_ROLES, 'dialog', 'alertdialog', 'alert', 'heading', 'img', 'image', 'progressbar', 'meter', 'status'])
/**
 * Where a control with no name looks for words to name it: its own row or list item is the last place it looks, and
 * a part of the page this big (a form, a table, a list) is too big to name one control by.
 */
const LABEL_ROW_ROLES = new Set(['row', 'listitem', 'article', 'treeitem', 'option'])
const LABEL_TOO_WIDE_ROLES = new Set(['RootWebArea', 'WebArea', 'main', 'form', 'table', 'grid', 'treegrid', 'list', 'dialog', 'alertdialog', 'navigation', 'region', 'banner', 'contentinfo', 'complementary', 'document', 'application', 'tablist', 'menu', 'menubar', 'toolbar', 'listbox', 'tree', 'rowgroup', 'Iframe'])
const MAX_CONTEXT_LABEL = 120
const MAX_SELECT_OPTIONS = 30
/** Most file inputs listed beyond those the accessibility tree shows. */
const MAX_FILE_INPUTS = 20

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
  /** Its `autocomplete` attribute: `current-password` on an input names a password field whatever its type. */
  autocomplete?: string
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

/** The nodes in document order: the tree is walked from its roots (Chromium lists it level by level). */
function documentOrder(nodes: AxNode[], byId: Map<string, AxNode>, parents: Map<string, string>): AxNode[] {
  const ordered: AxNode[] = []
  const done = new Set<string>()
  const walk = (root: AxNode) => {
    const stack = [root]
    while (stack.length) {
      const node = stack.pop()!
      if (done.has(node.nodeId)) continue
      done.add(node.nodeId)
      ordered.push(node)
      const children = (node.childIds ?? []).map((id) => byId.get(id)).filter((child): child is AxNode => !!child)
      for (let index = children.length - 1; index >= 0; index -= 1) stack.push(children[index]!)
    }
  }
  for (const node of nodes) if (!parents.has(node.nodeId)) walk(node)
  // Nodes no root reaches keep their place after the rest.
  for (const node of nodes) if (!done.has(node.nodeId)) walk(node)
  return ordered
}

/** The words under a node, in order, leaving out one subtree (the control being named) and what password fields hold. */
function subtreeText(root: AxNode, byId: Map<string, AxNode>, skip: string, max: number, secret: (node: AxNode) => boolean): string {
  const parts: string[] = []
  let length = 0
  let visited = 0
  const stack = [root]
  while (stack.length && length < max && visited < 400) {
    const node = stack.pop()!
    visited += 1
    if (node.nodeId === skip || secret(node)) continue
    if (axString(node.role) === 'StaticText' && !node.ignored) {
      const text = axString(node.name).trim()
      if (text) { parts.push(text); length += text.length + 1 }
      continue
    }
    const children = node.childIds ?? []
    for (let index = children.length - 1; index >= 0; index -= 1) {
      const child = byId.get(children[index]!)
      if (child) stack.push(child)
    }
  }
  return boundText(parts.join(' ').replace(/\s+/g, ' ').trim(), max)
}

/** Words for a control with no name: from beside it, or from its row (a checkbox in a mail list says which mail). */
function contextLabel(node: AxNode, byId: Map<string, AxNode>, parents: Map<string, string>, secret: (node: AxNode) => boolean): string {
  let current = node
  for (let depth = 0; depth < 4; depth += 1) {
    const parentId = parents.get(current.nodeId)
    const parent = parentId ? byId.get(parentId) : undefined
    if (!parent) return ''
    const role = axString(parent.role) || axString(parent.chromeRole)
    if (LABEL_TOO_WIDE_ROLES.has(role)) return ''
    const text = subtreeText(parent, byId, node.nodeId, MAX_CONTEXT_LABEL, secret)
    if (text) return text
    if (LABEL_ROW_ROLES.has(role)) return ''
    current = parent
  }
  return ''
}

/** A select's options as one line, the chosen ones marked: `Red | [selected] Green | Blue`. */
function selectOptions(node: AxNode, byId: Map<string, AxNode>): string {
  const options: string[] = []
  let more = 0
  const stack = [...(node.childIds ?? [])].reverse()
  let visited = 0
  while (stack.length && visited < 2_000) {
    const node = byId.get(stack.pop()!)
    visited += 1
    if (!node) continue
    const role = axString(node.role) || axString(node.chromeRole)
    if (role === 'option' || role === 'MenuListOption') {
      if (options.length >= MAX_SELECT_OPTIONS) { more += 1; continue }
      const selected = axProperty(node, 'selected') === true || axProperty(node, 'selected') === 'true'
      options.push(`${selected ? '[selected] ' : ''}${boundText(axString(node.name).trim(), 80)}`)
      continue
    }
    const children = node.childIds ?? []
    for (let index = children.length - 1; index >= 0; index -= 1) stack.push(children[index]!)
  }
  if (!options.length) return ''
  return `Options: ${options.join(' | ')}${more ? ` | (${more} more)` : ''}`
}

/** A file input the accessibility tree leaves out (`display: none` behind a styled label), with words that name it. */
interface FileInputNode { backendNodeId: number; label: string; accept: string; multiple: boolean }

const FILE_INPUT_LABEL = `function() {
  const label = this.labels && this.labels[0] ? this.labels[0].innerText : '';
  return {
    label: String(label || this.getAttribute('aria-label') || this.title || this.name || this.id || '').replace(/\\s+/g, ' ').trim().slice(0, 120),
    accept: String(this.accept || '').slice(0, 120),
    multiple: !!this.multiple
  };
}`

async function fileInputs(cdp: CdpTransport, cdpSessionId: string): Promise<FileInputNode[]> {
  const objectGroup = 'mousse-observe-files'
  try {
    const listed = await cdp.send<{ result?: { objectId?: string } }>('Runtime.evaluate', {
      expression: `[...document.querySelectorAll('input[type=file]')].slice(0, ${MAX_FILE_INPUTS})`,
      objectGroup
    }, { sessionId: cdpSessionId })
    if (!listed.result?.objectId) return []
    const properties = await cdp.send<{ result?: Array<{ name: string; value?: { objectId?: string } }> }>('Runtime.getProperties', {
      objectId: listed.result.objectId, ownProperties: true
    }, { sessionId: cdpSessionId })
    const out: FileInputNode[] = []
    for (const property of properties.result ?? []) {
      const objectId = property.value?.objectId
      if (!/^\d+$/.test(property.name) || !objectId) continue
      const described = await cdp.send<{ node?: { backendNodeId?: number } }>('DOM.describeNode', { objectId }, { sessionId: cdpSessionId })
      const backendNodeId = described.node?.backendNodeId
      if (!backendNodeId) continue
      const read = await cdp.send<{ result?: { value?: { label?: string; accept?: string; multiple?: boolean } } }>('Runtime.callFunctionOn', {
        objectId, functionDeclaration: FILE_INPUT_LABEL, returnByValue: true
      }, { sessionId: cdpSessionId })
      const value = read.result?.value
      out.push({ backendNodeId, label: value?.label ?? '', accept: value?.accept ?? '', multiple: value?.multiple === true })
    }
    return out
  } catch {
    return []
  } finally {
    await cdp.send('Runtime.releaseObjectGroup', { objectGroup }, { sessionId: cdpSessionId }).catch(() => undefined)
  }
}

/**
 * A password field by its input type, or an input whose `autocomplete` asks for the current password (one a page shows
 * as text). `new-password` alone is not one: pages put it on ordinary fields and forms to stop autofill.
 */
function secretBox(box: LayoutBox): boolean {
  return SECRET_TYPES.has((box.inputType ?? '').toLowerCase())
    || box.tag === 'INPUT' && /(^|\s)current-password(\s|$)/i.test(box.autocomplete ?? '')
}

/** A password input remembered for its document (`rememberedSecrets`): only a real input, never a component's host. */
function rememberedField(box: LayoutBox | undefined): boolean {
  return !!box && box.tag === 'INPUT' && secretBox(box)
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
      let autocomplete = ''
      let hiddenAttr = false
      for (let a = 0; a + 1 < attr.length; a += 2) {
        const key = strings[attr[a]]
        const value = strings[attr[a + 1]]
        if (key === 'type') inputType = value ?? ''
        if (key === 'autocomplete') autocomplete = value ?? ''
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
        autocomplete,
        hiddenAttr
      })
    }
  }
  return out
}

/**
 * A checkbox or radio button at `opacity: 0`: pages lay one, invisible, over the box they draw for it, so it is listed as
 * the control it is (the act step's hit test says whether a click reaches it). Other invisible elements stay hidden.
 */
function drawnByPage(box: LayoutBox): boolean {
  return (box.tag ?? '').toUpperCase() === 'INPUT' && ['checkbox', 'radio'].includes((box.inputType ?? '').toLowerCase())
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
  // Text may run from an element's name into its text ("Total $5": name "Total", text "$5").
  if (match.text && !`${name} ${text}`.toLowerCase().includes(match.text.toLowerCase())) return false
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
  const parents = new Map<string, string>()
  for (const node of ax.nodes) for (const child of node.childIds ?? []) if (!parents.has(child)) parents.set(child, node.nodeId)
  const axRole = (node: AxNode) => boundText(axString(node.role) || axString(node.chromeRole), MAX_ROLE)
  // No layout boxes at all (the snapshot failed, or came back empty): controls are kept and the reader is told.
  const layoutMissing = layout.size === 0
  if (layoutMissing && !warnings.includes('layout-snapshot-unavailable')
    && ax.nodes.some((node) => node.backendDOMNodeId && !node.ignored && INTERACTIVE_ROLES.has(axRole(node)))) {
    warnings.push('layout-snapshot-unavailable')
  }
  // A password input is remembered wherever it is on the page, on screen or not: it stays one if the page shows its text.
  const secrets = rememberedSecrets(cdp, cdpSessionId, main.loaderId)
  for (const [backendNodeId, box] of layout) if (rememberedField(box)) remember(secrets, backendNodeId)
  /** A text field that is a password field: by its input type or autocomplete, or remembered as one. */
  const passwordField = (node: AxNode): boolean => {
    if (!TEXT_ENTRY_ROLES.has(axRole(node))) return false
    const id = node.backendDOMNodeId
    const box = id ? layout.get(id) : undefined
    return (!!id && secrets.has(id)) || (!!box && secretBox(box))
  }
  /**
   * A text field whose text is never read, nor the text under it in the tree (the field's own words, or a mask of one
   * character per character): a password field, or one whose type is not known (it may be one).
   */
  const textHidden = (node: AxNode): boolean => {
    if (!TEXT_ENTRY_ROLES.has(axRole(node))) return false
    const id = node.backendDOMNodeId
    return !(id && layout.get(id)) || passwordField(node) || /password/i.test(axString(node.name))
  }
  /** Nodes a password field lies in: a name they take from its contents would carry its mask (one per character). */
  const holdsSecret = new Set<string>()
  for (const node of ax.nodes) {
    if (!passwordField(node)) continue
    let parentId = parents.get(node.nodeId)
    for (let depth = 0; parentId && depth < SECRET_DEPTH; depth += 1) {
      holdsSecret.add(parentId)
      parentId = parents.get(parentId)
    }
  }
  const underHidden = new Map<string, boolean>()
  /** Whether a node lies in a field whose text is never read (`textHidden`). */
  const inHiddenText = (node: AxNode): boolean => {
    const known = underHidden.get(node.nodeId)
    if (known !== undefined) return known
    let hidden = false
    let parentId = parents.get(node.nodeId)
    for (let depth = 0; parentId && depth < SECRET_DEPTH && !hidden; depth += 1) {
      const parent = axById.get(parentId)
      if (!parent) break
      hidden = textHidden(parent)
      parentId = parents.get(parentId)
    }
    underHidden.set(node.nodeId, hidden)
    return hidden
  }
  /** Hidden file inputs, listed (or passed over) before the tree: not listed again from it. */
  const listedFiles = new Set<number>()
  const truncatedResult = (): CollectedObservation => ({
    url, title, viewport, documentId, loaderId: main.loaderId, frameId: main.id,
    documentFingerprint: `${main.id}|${main.loaderId}|${url}|${title}`,
    nodes, elements, truncated: true, continuation: String(offset + emitted), warnings: addFrameWarnings(warnings, childFrameCount, axById)
  })
  /** Counts, budgets and keeps one element; false once the budget is spent (the observation is cut there). */
  const keep = (raw: Omit<BrowserElement, 'ref'>, node: ObservedNode): boolean => {
    const cost = JSON.stringify(raw).length
    if (emitted >= maxElements || used + cost > CHAR_BUDGET) return false
    used += cost
    emitted += 1
    nodes.push(node)
    elements.push(raw)
    return true
  }
  // A file input hidden behind a styled button (`display: none`) is not in the accessibility tree, yet takes an upload.
  // Listed first: a page of thousands of elements would otherwise spend the budget before them.
  for (const input of await fileInputs(cdp, cdpSessionId)) {
    const box = layout.get(input.backendNodeId)
    const hidden = !box || box.hiddenAttr || box.display === 'none' || box.visibility === 'hidden' || box.opacity === 0
    // One on screen was offered above (or left out as out of view): only a hidden one is added.
    if (!hidden) continue
    listedFiles.add(input.backendNodeId)
    if (options.include && !options.include({ backendNodeId: input.backendNodeId, frameId: main.id })) continue
    const role = 'button'
    const name = boundText(input.label || 'File input', MAX_NAME)
    const text = boundText(`File input${input.multiple ? ' (several files)' : ''}${input.accept ? `, accepts ${input.accept}` : ''}`, MAX_TEXT)
    if (options.match && !matches(options.match, role, name, text)) continue
    seen += 1
    if (seen <= offset) continue
    const key = `${role}:${name}`
    counts.set(key, (counts.get(key) ?? 0) + 1)
    const frameRef = 'frame_' + main.id
    const fingerprint = elementFingerprint({ role, name, tag: 'INPUT', inputType: 'file', nth: counts.get(key) })
    const raw: Omit<BrowserElement, 'ref'> = { frameRef, role, name, text, states: ['hidden', 'enabled', 'file-input'] }
    if (!keep(raw, { backendNodeId: input.backendNodeId, frameRef, cdpSessionId, fingerprint, frameId: main.id })) return truncatedResult()
  }
  for (const node of documentOrder(ax.nodes, axById, parents)) {
    const role = axRole(node)
    if (!node.backendDOMNodeId || listedFiles.has(node.backendDOMNodeId)) continue
    // What a password field holds sits under it in the tree as text of its own: never listed.
    if (inHiddenText(node)) continue
    const focused = axProperty(node, 'focused') === true
    const modal = axProperty(node, 'modal') === true
    const checked = axProperty(node, 'checked')
    // Unnamed structural wrappers (rows, cells, paragraphs) say nothing and would use up the budget, ignored or not.
    if (!MEANINGFUL_UNNAMED_ROLES.has(role) && !axString(node.name) && !axString(node.value) && !axString(node.description)
      && !focused && !modal && checked === undefined) continue
    const box = layout.get(node.backendDOMNodeId)
    const hiddenProp = axProperty(node, 'hidden') === true || box?.hiddenAttr || box?.display === 'none' || box?.visibility === 'hidden' || (box?.opacity === 0 && !drawnByPage(box))
    const localBounds = box ? toViewportBounds(box.bounds, viewport) : undefined
    if (visibleOnly && (hiddenProp || (localBounds && !intersectsViewport(localBounds, viewport)))) continue
    if (visibleOnly && !localBounds && !['dialog', 'alert', 'heading'].includes(role) && !(layoutMissing && INTERACTIVE_ROLES.has(role))) continue
    const bounds = localBounds ? translateBounds(localBounds, options.viewportOffset) : undefined
    if (options.include && !options.include({ backendNodeId: node.backendDOMNodeId, frameId: node.frameId || main.id, ...(bounds ? { bounds } : {}) })) continue
    // A control with no name of its own is named by the words beside it or in its row.
    const ownName = (holdsSecret.has(node.nodeId) ? axString(node.name).replace(MASK_RUN, ' ').replace(/\s+/g, ' ') : axString(node.name)).trim()
    const name = boundText(ownName || (INTERACTIVE_ROLES.has(role) ? contextLabel(node, axById, parents, textHidden) : ''), MAX_NAME)
    // `secretField`: a password field by what it is, not by its name; its fill is never read back (`ObservedNode.secret`).
    const secretField = passwordField(node) || (box ? secretBox(box) : false)
    const isPassword = secretField || role === 'textbox' && /password/i.test(name)
    if (secretField && rememberedField(box)) remember(secrets, node.backendDOMNodeId)
    const disabled = axProperty(node, 'disabled') === true
    const readonly = axProperty(node, 'readonly') === true
    // A text control with no layout box has no known input type: it may be a password field whatever
    // its name says, so its value and description are never read out.
    const typeUnknown = !box && TEXT_ENTRY_ROLES.has(role)
    // A select says what it may be set to, not only what it is set to.
    const choices = box?.tag === 'SELECT' || role === 'listbox' ? selectOptions(node, axById) : ''
    const valueText = isPassword || typeUnknown ? '' : axString(node.value) || axString(node.description)
    const text = isPassword || typeUnknown ? undefined : boundText(choices ? `${valueText ? `${valueText}. ` : ''}${choices}` : valueText, choices ? MAX_TEXT * 4 : MAX_TEXT)
    if (options.match && !matches(options.match, role, name, text ?? '')) continue
    seen += 1
    if (seen <= offset) continue
    const states: string[] = []
    // Without any layout, nothing says a control is on screen: it is not called visible, only hidden when it is.
    if (hiddenProp) states.push('hidden')
    else if (box || !layoutMissing) states.push('visible')
    states.push(disabled ? 'disabled' : 'enabled')
    if (readonly) states.push('readonly')
    if (focused) states.push('focused')
    if (modal) states.push('overlay')
    if (checked === true || checked === 'true' || checked === 'mixed') states.push('checked')
    else if (CHECKABLE_ROLES.has(role)) states.push('unchecked')
    if (checked === 'mixed') states.push('mixed')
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
    if (!keep(raw, { backendNodeId: node.backendDOMNodeId, frameRef, cdpSessionId, fingerprint, frameId: node.frameId || main.id, ...(secretField ? { secret: true } : {}) })) return truncatedResult()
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
