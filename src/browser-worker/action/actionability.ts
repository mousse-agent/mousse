import type { BrowserBounds, BrowserPoint } from '../../shared/browser/types'
import type { CdpTransport } from '../cdp/transport'
import { fail } from '../errors'
import type { ObservedNode } from '../observation/ReferenceStore'
import { waitForStillPage } from './stillPage'

export interface ActionableTarget {
  cdpSessionId: string
  backendNodeId: number
  /** The frame its document is in, as the observation that named it said (a saved password's field is checked there). */
  frameId?: string
  objectId: string
  point: BrowserPoint
  /**
   * Where pointer input for it goes when that is not `cdpSessionId`: the tab, with `point` in the tab's
   * viewport (an image point; Chromium routes it into the frame there).
   */
  pointerSessionId?: string
  /** The point in its own frame's viewport, where it was hit-tested, when `point` is in the tab's (an image point). */
  framePoint?: BrowserPoint
  bounds: BrowserBounds
  disabled: boolean
  hidden: boolean
  readOnly: boolean
  tag: string
  type: string
  secret: boolean
  /** A hidden file input: it has no place on the page, so `point` and `bounds` say nothing and no cursor is shown. */
  unplaced?: boolean
}

export interface CoordinateTarget extends ActionableTarget {
  point: BrowserPoint
}

interface ControlState {
  tag: string
  type: string
  disabled: boolean
  readOnly: boolean
  hidden: boolean
  checked?: boolean
}

const TRUSTED_STATE = `function() {
  const el = this && this.nodeType === 3 ? this.parentElement : this;
  if (!el || el.nodeType !== 1) return null;
  const cs = globalThis.getComputedStyle(el);
  const type = el instanceof HTMLInputElement ? el.type : '';
  return {
    tag: el.tagName || '',
    type,
    disabled: !!(el.disabled),
    readOnly: !!(el.readOnly),
    hidden: cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) === 0,
    checked: !!(el.checked)
  };
}`

/** The elements a click goes to as one control: the innermost one holding a node is the control it belongs to. */
const INTERACTIVE_CONTROL = "button, a[href], input, select, textarea, summary, [role=button], [role=link], [role=checkbox], [role=radio], [role=switch], [role=tab], [role=menuitem], [role=menuitemcheckbox], [role=menuitemradio], [role=option], [role=treeitem], [contenteditable]:not([contenteditable=false])"

/**
 * Whether the element hit at a viewport point of its own frame (in its own shadow root, if any) is
 * this element, inside it, or another part of the same control (a button's ripple over its words);
 * run on the element (a text node stands for its parent element).
 */
export const TRUSTED_HIT = `function(x, y) {
  const el = this && this.nodeType === 3 ? this.parentElement : this;
  if (!el || el.nodeType !== 1) return { ok: false, occluded: true, hitTag: '', hitText: '' };
  const root = el.getRootNode && el.getRootNode();
  const hit = root && typeof root.elementFromPoint === 'function' ? root.elementFromPoint(x, y) : document.elementFromPoint(x, y);
  if (!hit) return { ok: false, occluded: true, hitTag: '', hitText: '' };
  const control = el.closest(${JSON.stringify(INTERACTIVE_CONTROL)});
  const ok = el === hit || el.contains(hit) || (!!control && control === hit.closest(${JSON.stringify(INTERACTIVE_CONTROL)}));
  return { ok, occluded: !ok, hitTag: hit.tagName || '', hitText: String(hit.innerText || hit.getAttribute('aria-label') || '').slice(0, 80) };
}`

/** The form field a label names, for a node in that label that is not a field itself (its words, a span); else null. */
const LABELLED_CONTROL = `function() {
  const el = this && this.nodeType === 3 ? this.parentElement : this;
  if (!el || el.nodeType !== 1 || el.matches('input, textarea, select, button, [contenteditable]:not([contenteditable="false"])')) return null;
  const label = el.closest('label');
  const control = label && label.control;
  return control && control !== el ? control : null;
}`

/** The backend node of the field a label names, when `backendNodeId` is that label or inside it (`LABELLED_CONTROL`). */
export async function labelledControl(cdp: CdpTransport, sessionId: string, backendNodeId: number, signal?: AbortSignal): Promise<number | undefined> {
  const resolved = await cdp.send<{ object: { objectId?: string } }>('DOM.resolveNode', { backendNodeId }, { sessionId, signal }).catch(() => undefined)
  if (!resolved?.object?.objectId) return undefined
  const control = await cdp.send<{ result: { objectId?: string } }>('Runtime.callFunctionOn', { objectId: resolved.object.objectId, functionDeclaration: LABELLED_CONTROL }, { sessionId, signal })
  if (!control.result?.objectId) return undefined
  const described = await cdp.send<{ node: { backendNodeId?: number } }>('DOM.describeNode', { objectId: control.result.objectId }, { sessionId, signal })
  return described.node?.backendNodeId
}

async function resolveObject(cdp: CdpTransport, sessionId: string, backendNodeId: number, signal?: AbortSignal): Promise<string> {
  const resolved = await cdp.send<{ object: { objectId?: string } }>('DOM.resolveNode', { backendNodeId }, { sessionId, signal })
  if (!resolved.object?.objectId) fail('stale_ref', 'Observed node is no longer attached')
  return resolved.object.objectId
}

async function quads(cdp: CdpTransport, sessionId: string, backendNodeId: number, signal?: AbortSignal): Promise<BrowserBounds> {
  const result = await cdp.send<{ quads?: number[][] }>('DOM.getContentQuads', { backendNodeId }, { sessionId, signal })
  const quad = result.quads?.[0]
  if (!quad || quad.length < 8) fail('not_actionable', 'Target has no visible geometry')
  const xs = [quad[0], quad[2], quad[4], quad[6]]
  const ys = [quad[1], quad[3], quad[5], quad[7]]
  const x = Math.min(...xs)
  const y = Math.min(...ys)
  const width = Math.max(...xs) - x
  const height = Math.max(...ys) - y
  if (width < 1 || height < 1) fail('not_actionable', 'Target geometry is empty')
  return { x, y, width, height }
}

function isFileInput(node: { nodeName?: string; attributes?: string[] } | undefined): boolean {
  if (node?.nodeName?.toUpperCase() !== 'INPUT') return false
  const attributes = node.attributes ?? []
  for (let index = 0; index + 1 < attributes.length; index += 2) {
    if (attributes[index]!.toLowerCase() === 'type') return attributes[index + 1]!.toLowerCase() === 'file'
  }
  return false
}

/** How long a target's measuring waits for the page to draw a still frame, and how often it measures a moving one. */
const STILL_WAIT_MS = 500
const STABLE_READINGS = 3

function sameBounds(a: BrowserBounds, b: BrowserBounds): boolean {
  return Math.abs(a.x - b.x) < 1 && Math.abs(a.y - b.y) < 1 && Math.abs(a.width - b.width) < 1 && Math.abs(a.height - b.height) < 1
}

export async function prepareActionableTarget(
  cdp: CdpTransport,
  cdpSessionId: string,
  node: ObservedNode,
  signal?: AbortSignal,
  /**
   * `point`: a viewport CSS point the caller chose (an image point); hit-tested as is, without scrolling the target.
   * `fileInput`: the target of an upload: a file input takes its files with no click, so a hidden one is not refused.
   */
  options?: { point?: BrowserPoint; fileInput?: boolean }
): Promise<ActionableTarget> {
  const requestedPoint = options?.point
  await cdp.send('DOM.enable', {}, { sessionId: cdpSessionId, signal })
  let described: { node?: { nodeName?: string; attributes?: string[] } }
  try {
    described = await cdp.send<{ node?: { nodeName?: string; attributes?: string[] } }>('DOM.describeNode', { backendNodeId: node.backendNodeId }, { sessionId: cdpSessionId, signal })
  } catch {
    fail('stale_ref', 'Observed node is detached')
  }
  if (options?.fileInput && isFileInput(described.node)) {
    const unplacedObject = await resolveObject(cdp, cdpSessionId, node.backendNodeId, signal)
    const unplacedState = await cdp.send<{ result: { value?: ControlState } }>('Runtime.callFunctionOn', {
      objectId: unplacedObject, functionDeclaration: TRUSTED_STATE, returnByValue: true
    }, { sessionId: cdpSessionId, signal })
    const value = unplacedState.result?.value
    if (!value) fail('stale_ref', 'Observed node could not be resolved')
    if (value.hidden) {
      return {
        cdpSessionId, backendNodeId: node.backendNodeId, ...(node.frameId ? { frameId: node.frameId } : {}), objectId: unplacedObject,
        point: { x: 0, y: 0 }, bounds: { x: 0, y: 0, width: 0, height: 0 }, unplaced: true,
        disabled: value.disabled, hidden: true, readOnly: value.readOnly, tag: value.tag, type: value.type, secret: false
      }
    }
  }
  // Measured as a person waits for the page to stop before clicking: two readings a still frame apart must agree
  // (`waitForStillPage`). A page still moving, such as a wheel scroll it has not drawn yet, is measured again where it
  // came to rest. A requested point is read once: it names a place in a picture of the page as it was.
  const readings = requestedPoint ? 1 : STABLE_READINGS
  let second: BrowserBounds | undefined
  for (let reading = 1; !second; reading += 1) {
    // A requested point is already in viewport coordinates; scrolling would move the target out from under it.
    if (!requestedPoint) {
      try {
        await cdp.send('DOM.scrollIntoViewIfNeeded', { backendNodeId: node.backendNodeId }, { sessionId: cdpSessionId, signal })
      } catch {
        fail('not_actionable', 'Target could not be scrolled into view')
      }
    }
    const first = await quads(cdp, cdpSessionId, node.backendNodeId, signal)
    await waitForStillPage(cdp, cdpSessionId, STILL_WAIT_MS, signal)
    const next = await quads(cdp, cdpSessionId, node.backendNodeId, signal)
    if (sameBounds(first, next)) second = next
    else if (reading >= readings) fail('not_actionable', 'Target geometry is not stable')
  }
  const objectId = await resolveObject(cdp, cdpSessionId, node.backendNodeId, signal)
  const state = await cdp.send<{ result: { value?: ControlState } }>('Runtime.callFunctionOn', {
    objectId,
    functionDeclaration: TRUSTED_STATE,
    returnByValue: true
  }, { sessionId: cdpSessionId, signal })
  const value = state.result?.value
  if (!value) fail('stale_ref', 'Observed node could not be resolved')
  if (value.hidden) fail('not_actionable', 'Target is hidden')
  const point = requestedPoint
    ? { x: requestedPoint.x, y: requestedPoint.y }
    : { x: second.x + second.width / 2, y: second.y + second.height / 2 }
  const hit = await cdp.send<{ result: { value?: { ok?: boolean; occluded?: boolean; hitTag?: string; hitText?: string } } }>('Runtime.callFunctionOn', {
    objectId,
    functionDeclaration: TRUSTED_HIT,
    arguments: [{ value: point.x }, { value: point.y }],
    returnByValue: true
  }, { sessionId: cdpSessionId, signal })
  const hitValue = hit.result?.value
  if (!hitValue?.ok) {
    fail('not_actionable', `Click intercepted by overlay${hitValue?.hitTag ? ` (${hitValue.hitTag}: ${hitValue.hitText ?? ''})` : ''}`)
  }
  return {
    cdpSessionId: cdpSessionId,
    backendNodeId: node.backendNodeId,
    ...(node.frameId ? { frameId: node.frameId } : {}),
    objectId,
    point,
    bounds: second,
    disabled: value.disabled,
    hidden: value.hidden,
    readOnly: value.readOnly,
    tag: value.tag,
    type: value.type,
    // A field read as a password field stays one when the page shows its text (`ObservedNode.secret`).
    secret: value.type === 'password' || node.secret === true
  }
}

/**
 * What a filled field shows: a field's value, or a rich editor's text (the whole editor's, the target being any part
 * of it). A target that is neither (a wrapper the click went through) is read by the field that has the focus. A
 * password field is never read: it says only that it is one (`secret`).
 */
export async function readFilledText(
  cdp: CdpTransport,
  cdpSessionId: string,
  objectId: string,
  signal?: AbortSignal
): Promise<FilledText> {
  const read = await cdp.send<{ result?: { value?: { value?: unknown; editor?: unknown; secret?: unknown } } }>('Runtime.callFunctionOn', {
    objectId,
    functionDeclaration: `function() {
      const field = (node) => node instanceof HTMLInputElement || node instanceof HTMLTextAreaElement || node instanceof HTMLSelectElement;
      const target = this && this.nodeType === 3 ? this.parentElement : this;
      let active = target && target.ownerDocument ? target.ownerDocument.activeElement : null;
      while (active && active.shadowRoot && active.shadowRoot.activeElement) active = active.shadowRoot.activeElement;
      const el = field(target) || (target && target.isContentEditable) || !active || !(field(active) || active.isContentEditable) ? target : active;
      if (el instanceof HTMLInputElement && el.type === 'password') return { value: '', editor: false, secret: true };
      if (el && el.isContentEditable && !field(el)) {
        let host = el;
        while (host.parentElement && host.parentElement.isContentEditable) host = host.parentElement;
        return { value: String(host.innerText ?? host.textContent ?? ''), editor: true };
      }
      return { value: el && el.value != null ? String(el.value) : '', editor: false };
    }`,
    returnByValue: true
  }, { sessionId: cdpSessionId, signal })
  const value = read.result?.value
  if (value?.secret === true) return { value: '', editor: false, secret: true }
  return { value: typeof value?.value === 'string' ? value.value : '', editor: value?.editor === true }
}

/** What a field shows (`readFilledText`): its value, or a rich editor's text; for a password field, only that it is one. */
export interface FilledText {
  value: string
  editor: boolean
  /** A password field: its value was not read. */
  secret?: boolean
}
