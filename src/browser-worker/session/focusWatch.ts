import type { CdpTransport } from '../cdp/transport'
import type { BrowserFocus, BrowserFocusKind } from '../../shared/browser/types'

/**
 * Which kind of field has the keyboard in each tab, for a person typing from a view (`BrowserFocus`). A script in an
 * isolated world of every frame (the page cannot see or call it) hears `focusin` and `focusout` in capture, reads the
 * element through open shadow roots (`composedPath`), and reports only its kind through a binding. Each report, and
 * each new document, raises the tab's `generation`: typing sent with an older one is refused (`HumanInputDriver.one`),
 * so a redirect or a focus move while a password is typed never puts it into another field. Nothing of a field but
 * its kind ever leaves the page: never its value, name or label.
 */

/** A result's `focus` field, when the tab is watched. */
export function focusOf(focus: BrowserFocus | undefined): { focus?: BrowserFocus } {
  return focus ? { focus } : {}
}

export const FOCUS_BINDING = '__mousseFocus'
export const FOCUS_WORLD = 'mousse-focus'

const KINDS: readonly BrowserFocusKind[] = ['text', 'password', 'textarea', 'contenteditable', 'none']
/** Input types a person types text into. */
const TEXT_TYPES = ['text', 'email', 'search', 'tel', 'url', 'number', '']

export const FOCUS_SCRIPT = `(() => {
  const report = globalThis[${JSON.stringify(FOCUS_BINDING)}]
  if (typeof report !== 'function' || globalThis.__mousseFocusWatch) return
  globalThis.__mousseFocusWatch = true
  const textTypes = ${JSON.stringify(TEXT_TYPES)}
  const kindOf = (element) => {
    if (!element || element.nodeType !== 1) return 'none'
    const tag = element.localName
    if (tag === 'input') {
      const type = (element.getAttribute('type') || '').toLowerCase()
      if (type === 'password') return 'password'
      return textTypes.includes(type) ? 'text' : 'none'
    }
    if (tag === 'textarea') return 'textarea'
    return element.isContentEditable ? 'contenteditable' : 'none'
  }
  const deepest = (event) => (event.composedPath && event.composedPath()[0]) || event.target
  addEventListener('focusin', (event) => {
    const element = deepest(event)
    // The frame's own document reports what has focus inside it.
    if (element && (element.localName === 'iframe' || element.localName === 'frame')) return
    report(JSON.stringify({ on: true, kind: kindOf(element) }))
  }, true)
  addEventListener('focusout', (event) => {
    const element = deepest(event)
    if (element && (element.localName === 'iframe' || element.localName === 'frame')) return
    report(JSON.stringify({ on: false }))
  }, true)
  let active = document.activeElement
  while (active && active.shadowRoot && active.shadowRoot.activeElement) active = active.shadowRoot.activeElement
  if (document.hasFocus() && active && active !== document.body && kindOf(active) !== 'none') report(JSON.stringify({ on: true, kind: kindOf(active) }))
})()`

interface TabFocus {
  kind: BrowserFocusKind
  generation: number
  /** The frame world that reported the field: its `focusout` (or its end) clears it, another's does not. */
  owner?: string
}

export class FocusWatch {
  private readonly tabs = new Map<string, TabFocus>()
  /** Each frame's own CDP session (a frame from another site), and the tab it is in. */
  private readonly pages = new Map<string, string>()

  constructor(private readonly options: { cdp(): CdpTransport | undefined; changed?(pageSessionId: string): void }) {}

  /**
   * Starts watching a tab (`sessionId`), or a frame of it on a session of its own (`pageSessionId`: its tab). The
   * script runs in documents to come and in the one there now. Fails when Chromium refuses it.
   */
  async watch(sessionId: string, pageSessionId = sessionId, signal?: AbortSignal): Promise<void> {
    const cdp = this.options.cdp()
    if (!cdp) return
    if (sessionId !== pageSessionId) this.pages.set(sessionId, pageSessionId)
    if (!this.tabs.has(pageSessionId)) this.tabs.set(pageSessionId, { kind: 'none', generation: 0 })
    try {
      await cdp.send('Runtime.addBinding', { name: FOCUS_BINDING, executionContextName: FOCUS_WORLD }, { sessionId, signal, timeoutMs: 5_000 })
      await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: FOCUS_SCRIPT, worldName: FOCUS_WORLD, runImmediately: true }, { sessionId, signal, timeoutMs: 5_000 })
    } catch (error) {
      // Not watched: no focus is reported for the tab, and typing sent for any focus is refused (a frame's failure counts too).
      this.tabs.delete(pageSessionId)
      this.pages.delete(sessionId)
      throw error
    }
  }

  /** The tab's focus, or undefined when it is not watched (typing sent for a focus is then refused). */
  focus(pageSessionId: string): BrowserFocus | undefined {
    const tab = this.tabs.get(pageSessionId)
    return tab ? { kind: tab.kind, generation: tab.generation } : undefined
  }

  /** A frame world reported its field (`Runtime.bindingCalled`). Anything else is ignored. */
  bindingCalled(params: unknown, sessionId: string | undefined): void {
    const call = params as { name?: unknown; payload?: unknown; executionContextId?: unknown } | undefined
    if (!sessionId || call?.name !== FOCUS_BINDING || typeof call.payload !== 'string' || call.payload.length > 200) return
    let report: { on?: unknown; kind?: unknown }
    try {
      report = JSON.parse(call.payload) as typeof report
    } catch {
      return
    }
    const pageSessionId = this.pages.get(sessionId) ?? sessionId
    const tab = this.tabs.get(pageSessionId)
    if (!tab) return
    const owner = `${sessionId}:${String(call.executionContextId)}`
    if (report.on === true) {
      const kind = KINDS.find((entry) => entry === report.kind) ?? 'none'
      this.move(pageSessionId, tab, kind, owner)
    } else if (report.on === false) {
      // Focus left a field of another frame: what has it now reports for itself.
      this.move(pageSessionId, tab, tab.owner === owner ? 'none' : tab.kind, tab.owner === owner ? undefined : tab.owner)
    }
  }

  /** A frame's world went (`Runtime.executionContextDestroyed`): a field it reported has gone with it. */
  contextGone(params: unknown, sessionId: string | undefined): void {
    const id = (params as { executionContextId?: unknown } | undefined)?.executionContextId
    if (!sessionId) return
    const pageSessionId = this.pages.get(sessionId) ?? sessionId
    const tab = this.tabs.get(pageSessionId)
    if (tab?.owner === `${sessionId}:${String(id)}`) this.move(pageSessionId, tab, 'none', undefined)
  }

  /** Every world of a session went (`Runtime.executionContextsCleared`, a frame's new document). */
  contextsCleared(sessionId: string | undefined): void {
    if (!sessionId) return
    const pageSessionId = this.pages.get(sessionId) ?? sessionId
    const tab = this.tabs.get(pageSessionId)
    if (tab?.owner?.startsWith(`${sessionId}:`)) this.move(pageSessionId, tab, 'none', undefined)
  }

  /** A new document committed in the tab: nothing of it has the keyboard yet, and typing sent before is refused. */
  committed(pageSessionId: string): void {
    const tab = this.tabs.get(pageSessionId)
    if (tab) this.move(pageSessionId, tab, 'none', undefined)
  }

  forget(sessionId: string): void {
    this.tabs.delete(sessionId)
    this.pages.delete(sessionId)
    for (const [frame, page] of this.pages) if (page === sessionId) this.pages.delete(frame)
  }

  clear(): void {
    this.tabs.clear()
    this.pages.clear()
  }

  private move(pageSessionId: string, tab: TabFocus, kind: BrowserFocusKind, owner: string | undefined): void {
    tab.kind = kind
    tab.owner = owner
    tab.generation += 1
    this.options.changed?.(pageSessionId)
  }
}
