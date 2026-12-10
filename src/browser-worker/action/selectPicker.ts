import { BROWSER_MODIFIERS, MAX_BROWSER_PICKER_LABEL, MAX_BROWSER_PICKER_OPTIONS, type BrowserHumanInput, type BrowserSelectPicker } from '../../shared/browser/types'
import type { CdpTransport } from '../cdp/transport'

/**
 * A page's dropdown, for the person's view to draw. A browser without a window never draws a `<select>`'s
 * list (it has no window for the list's own little window), so a press on one shows nothing and the person
 * cannot choose. After a press or key that opens one, the dropdown is read here (its box, its options), the
 * view draws the list over the picture, and the person's choice comes back as `pick`, set as a choice in the
 * page is (`input` and `change`). Read in an isolated world: the page's scripts never see it asked. Found in
 * the tab's document and its same-site frames; one in a frame of another site is not reached here (its keys
 * still work: the arrows change it).
 */

/** How long a read of the page may take: a page that does not answer opens no list. */
const READ_MS = 2_000

/** What opens a dropdown's list: a press of the main button (no modifier) at a point, or a key on a focused one. */
export function pickerOpener(input: BrowserHumanInput): { point: { x: number; y: number } } | { focused: true } | undefined {
  if (input.kind === 'click') return { point: { x: input.x, y: input.y } }
  if (input.kind === 'pointer') {
    return input.type === 'down' && input.button === 'left' && (input.clicks ?? 1) === 1 && !input.modifiers ? { point: { x: input.x, y: input.y } } : undefined
  }
  if (input.kind !== 'keys' || input.type !== 'down') return undefined
  // Space and F4 open it, and Alt with an arrow, as on Windows and Linux; the arrows alone change it in place.
  if (!input.modifiers && (input.key === ' ' || input.key === 'F4')) return { focused: true }
  if (input.modifiers === BROWSER_MODIFIERS.alt && (input.key === 'ArrowDown' || input.key === 'ArrowUp')) return { focused: true }
  return undefined
}

/** An option's label as the list shows it: its `label` (or text), spaces collapsed, bounded. The same here and in `pick`. */
const LABEL = `(option) => String(option.label || option.text || '').replace(/\\s+/g, ' ').trim().slice(0, ${MAX_BROWSER_PICKER_LABEL})`

/**
 * The dropdown at a point of the viewport (or the focused one), through open shadow roots and same-site
 * frames: a `<select>` that picks one option, enabled, drawn as a dropdown (not a list box, and not one the
 * page styles as its own in-page list). Undefined for anything else.
 */
const FIND = `((x, y) => {
  const dropdown = (el) => el && el.tagName === 'SELECT' && !el.multiple && el.size <= 1 && !el.matches(':disabled')
    && getComputedStyle(el).appearance !== 'base-select' ? el : undefined
  const frameDocument = (el) => { try { return el.contentDocument || undefined } catch { return undefined } }
  if (x === null) {
    let el = document.activeElement
    for (let depth = 0; el && depth < 32; depth += 1) {
      if (el.shadowRoot && el.shadowRoot.activeElement) { el = el.shadowRoot.activeElement; continue }
      const inner = (el.tagName === 'IFRAME' || el.tagName === 'FRAME') && frameDocument(el)
      if (inner && inner.activeElement) { el = inner.activeElement; continue }
      break
    }
    return dropdown(el)
  }
  let doc = document
  let el
  for (let depth = 0; depth < 32; depth += 1) {
    el = doc.elementFromPoint(x, y)
    for (let inner = 0; el && el.shadowRoot && inner < 32; inner += 1) {
      const next = el.shadowRoot.elementFromPoint(x, y)
      if (!next || next === el) break
      el = next
    }
    if (!el || (el.tagName !== 'IFRAME' && el.tagName !== 'FRAME')) break
    const inner = frameDocument(el)
    if (!inner) return undefined
    const box = el.getBoundingClientRect()
    const style = getComputedStyle(el)
    x -= box.left + el.clientLeft + parseFloat(style.paddingLeft || '0')
    y -= box.top + el.clientTop + parseFloat(style.paddingTop || '0')
    doc = inner
  }
  return dropdown(el && el.closest ? el.closest('select') : undefined)
})`

/** The dropdown's box in the tab's viewport (through the frames it is in), its visible options, and the chosen one. */
const DESCRIBE = `function (max) {
  const label = ${LABEL}
  const box = this.getBoundingClientRect()
  let x = box.left
  let y = box.top
  for (let view = this.ownerDocument.defaultView, depth = 0; view && view.frameElement && depth < 32; depth += 1) {
    const frame = view.frameElement
    const at = frame.getBoundingClientRect()
    const style = getComputedStyle(frame)
    x += at.left + frame.clientLeft + parseFloat(style.paddingLeft || '0')
    y += at.top + frame.clientTop + parseFloat(style.paddingTop || '0')
    view = frame.ownerDocument.defaultView
  }
  const options = []
  const all = this.options
  for (let index = 0; index < all.length && options.length < max; index += 1) {
    const option = all[index]
    if (option.hidden || getComputedStyle(option).display === 'none') continue
    const group = option.parentElement && option.parentElement.tagName === 'OPTGROUP' ? option.parentElement : undefined
    const entry = { index, label: label(option) }
    if (group) entry.group = label(group)
    if (option.disabled || (group && group.disabled)) entry.disabled = true
    options.push(entry)
  }
  return { box: { x, y, width: box.width, height: box.height }, options, selected: this.selectedIndex }
}`

/**
 * Chooses an option as a person's choice in the page does: chosen, then `input` and `change` (none when it
 * was chosen already). False when the dropdown is gone, disabled, or the option is not the one the list
 * showed (another label, disabled now).
 */
const PICK = `function (index, wanted) {
  const label = ${LABEL}
  if (!this.isConnected || this.multiple || this.matches(':disabled')) return false
  const option = this.options[index]
  const group = option && option.parentElement && option.parentElement.tagName === 'OPTGROUP' ? option.parentElement : undefined
  if (!option || option.disabled || (group && group.disabled) || label(option) !== wanted) return false
  if (this.selectedIndex === index) return true
  this.selectedIndex = index
  this.dispatchEvent(new Event('input', { bubbles: true, composed: true }))
  this.dispatchEvent(new Event('change', { bubbles: true }))
  return true
}`

/** A dropdown found on the page: the handle to choose in it later (`pickOption`), and its list for the view. */
export interface OpenedSelect {
  objectId: string
  picker: BrowserSelectPicker
}

/**
 * The dropdown a press at `point` (or a key on the focused element) opened in frame `frameId`'s document,
 * read after the input went to the page. Undefined when it was not one, or the page did not answer in time.
 */
export async function readOpenedSelect(cdp: CdpTransport, cdpSessionId: string, frameId: string, opener: { point: { x: number; y: number } } | { focused: true }, signal?: AbortSignal): Promise<OpenedSelect | undefined> {
  const options = { sessionId: cdpSessionId, signal, timeoutMs: READ_MS }
  const world = await cdp.send<{ executionContextId: number }>('Page.createIsolatedWorld', { frameId, worldName: 'mousse-select', grantUniveralAccess: false }, options)
  const at = 'point' in opener ? `${Number(opener.point.x)}, ${Number(opener.point.y)}` : 'null, null'
  const found = await cdp.send<{ result?: { objectId?: string; subtype?: string } }>('Runtime.evaluate', {
    contextId: world.executionContextId,
    expression: `${FIND}(${at})`,
    returnByValue: false
  }, options)
  const objectId = found.result?.objectId
  if (!objectId || found.result?.subtype !== 'node') return undefined
  const described = await cdp.send<{ result?: { value?: unknown } }>('Runtime.callFunctionOn', {
    objectId,
    functionDeclaration: DESCRIBE,
    arguments: [{ value: MAX_BROWSER_PICKER_OPTIONS }],
    returnByValue: true
  }, options)
  const picker = selectPicker(described.result?.value)
  if (!picker) {
    void cdp.send('Runtime.releaseObject', { objectId }, options).catch(() => undefined)
    return undefined
  }
  return { objectId, picker }
}

/** Chooses option `index` (shown as `label`) in a dropdown read before; false when it is no longer that one. */
export async function pickOption(cdp: CdpTransport, cdpSessionId: string, objectId: string, index: number, label: string, signal?: AbortSignal): Promise<boolean> {
  try {
    const picked = await cdp.send<{ result?: { value?: unknown } }>('Runtime.callFunctionOn', {
      objectId,
      functionDeclaration: PICK,
      arguments: [{ value: index }, { value: label }],
      returnByValue: true
    }, { sessionId: cdpSessionId, signal, timeoutMs: READ_MS })
    return picked.result?.value === true
  } catch {
    // Its document is gone (the page moved on): there is nothing to choose in.
    return false
  }
}

/** Lets go of a dropdown read before; one whose document is gone needs nothing. */
export function forgetSelect(cdp: CdpTransport, cdpSessionId: string, objectId: string): void {
  void cdp.send('Runtime.releaseObject', { objectId }, { sessionId: cdpSessionId, timeoutMs: READ_MS }).catch(() => undefined)
}

/** The page's answer as a list the view can draw, bounded; undefined when it is not one (or has no option to show). */
export function selectPicker(value: unknown): BrowserSelectPicker | undefined {
  if (!value || typeof value !== 'object') return undefined
  const read = value as { box?: Record<string, unknown>; options?: unknown; selected?: unknown }
  const box = read.box
  const finite = (entry: unknown): entry is number => typeof entry === 'number' && Number.isFinite(entry)
  if (!box || !finite(box.x) || !finite(box.y) || !finite(box.width) || !finite(box.height) || box.width < 0 || box.height < 0) return undefined
  if (!Array.isArray(read.options)) return undefined
  const options: BrowserSelectPicker['options'] = []
  for (const entry of read.options.slice(0, MAX_BROWSER_PICKER_OPTIONS)) {
    const option = entry as { index?: unknown; label?: unknown; group?: unknown; disabled?: unknown } | null
    if (!option || !Number.isInteger(option.index) || (option.index as number) < 0 || typeof option.label !== 'string') continue
    options.push({
      index: option.index as number,
      label: option.label.slice(0, MAX_BROWSER_PICKER_LABEL),
      ...(typeof option.group === 'string' && option.group ? { group: option.group.slice(0, MAX_BROWSER_PICKER_LABEL) } : {}),
      ...(option.disabled === true ? { disabled: true as const } : {})
    })
  }
  if (!options.length) return undefined
  const selected = Number.isInteger(read.selected) ? read.selected as number : -1
  return { box: { x: box.x, y: box.y, width: box.width, height: box.height }, options, selected }
}
