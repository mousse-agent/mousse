import type { CdpCommandOptions, CdpEventListener, CdpTransport } from '../../../browser-worker/cdp/transport'
import { navigateHistory, navigateTab } from '../../../browser-worker/action/dispatch'
import { MAX_WAIT_MS, ViewerCaptures } from '../../../browser-worker/observation/screencast'
import { focusOf } from '../../../browser-worker/session/focusWatch'
import { HumanInputDriver, pageDialogOf, type HumanInputTab } from '../../../browser-worker/session/humanInput'
import { fail } from '../../../browser-worker/errors'
import type { BrowserNavigation } from '../../../shared/browser/navigation'
import type { BrowserHumanInput, BrowserHumanInputResult, BrowserPictureSpot, BrowserViewerFrame, BrowserViewerUpdate } from '../../../shared/browser/types'
import { WATCHED_BROWSER_PANE } from '../../../shared/browser/watched'
import type { ElectronDebuggerTransport } from './debuggerTransport'

/**
 * A person's view of an in-app tab from another computer or a phone (`frame.next`, `human.input`), over the tab's one
 * debugger (`ElectronDebuggerTransport`). The pictures are the managed browser's (`ViewerCaptures`) and so is the
 * input (`HumanInputDriver`); what differs here is the window around the tab:
 *
 * - Chromium paints a tab only while its window is on screen. Minimized or hidden, a screencast sends nothing and a
 *   screenshot is never answered. No picture is asked for then (`WINDOW_HIDDEN`): the view hears the window is
 *   hidden, and pictures come again once it is back. Every command of the view gives up without detaching the
 *   debugger, a picture after `VIEWER_CDP_TIMEOUT_MS`, so a capture that never comes never ends the agent's
 *   session. Capturer counts (`incrementCapturerCount`) are never used: they hang Electron's main process.
 * - A picture stays inside one connection command's answer (1 MiB): `ATTACHED_MAX_PICTURE_CHARS`.
 * - The tab keeps the size the desktop window gives it: a view never resizes it.
 */

/** The largest attached picture, in base64 characters: well inside one 1 MiB command answer with its state. */
export const ATTACHED_MAX_PICTURE_CHARS = 700_000
/** The longest a view waits for a picture Chromium may never paint. */
export const VIEWER_CDP_TIMEOUT_MS = 4_000
/** How often a view waiting on a hidden window looks again. */
const HIDDEN_POLL_MS = 250
/** What the view hears while the window is minimized or hidden. */
export const WINDOW_HIDDEN = 'The Mousse window on that computer is minimized or hidden, so this tab is not updating. It updates again once the window is back on screen.'

/** The commands that ask Chromium for a picture: never sent while the window is off screen. */
const CAPTURE_METHODS: ReadonlySet<string> = new Set(['Page.captureScreenshot', 'Page.startScreencast'])

/** The keyboard inputs: they need the tab's keyboard focus in its window. */
const KEY_KINDS: ReadonlySet<string> = new Set(['key', 'keys', 'type', 'paste', 'compose'])

export function keyboardInput(input: BrowserHumanInput): boolean {
  return KEY_KINDS.has(input.kind)
}

class WindowHiddenError extends Error {
  readonly code = 'not_visible'
  constructor() { super(WINDOW_HIDDEN) }
}

/**
 * The tab's debugger as the view uses it: commands are bounded and never detach, pictures are refused while the window
 * is off screen, and the tab's one session is named `key` (the view's classes key everything by session).
 */
function viewerTransport(transport: ElectronDebuggerTransport, key: string, visible: () => boolean): CdpTransport & { dispose(): void } {
  const wrapped = new Map<string, Map<CdpEventListener, CdpEventListener>>()
  return {
    get connected() { return transport.connected },
    send: async <T = unknown>(method: string, params?: Record<string, unknown>, options: CdpCommandOptions = {}): Promise<T> => {
      if (CAPTURE_METHODS.has(method) && !visible()) throw new WindowHiddenError()
      // A picture gives up soon; the person's input waits as long as it asks (a page may take a moment to take it).
      const asked = options.timeoutMs ?? 10_000
      const timeoutMs = CAPTURE_METHODS.has(method) ? Math.min(asked, VIEWER_CDP_TIMEOUT_MS) : asked
      return transport.sendBounded<T>(method, params, { ...(options.signal ? { signal: options.signal } : {}), timeoutMs })
    },
    on(event, listener) {
      const inner: CdpEventListener = (params, sessionId) => listener(params, sessionId || key)
      let byEvent = wrapped.get(event)
      if (!byEvent) { byEvent = new Map(); wrapped.set(event, byEvent) }
      byEvent.set(listener, inner)
      transport.on(event, inner)
      return this
    },
    off(event, listener) {
      const inner = wrapped.get(event)?.get(listener)
      if (!inner) return this
      wrapped.get(event)!.delete(listener)
      transport.off(event, inner)
      return this
    },
    dispose() {
      for (const [event, byEvent] of wrapped) for (const inner of byEvent.values()) transport.off(event, inner)
      wrapped.clear()
    }
  }
}

export interface AttachedTabViewerHost {
  /** The tab's public id: its session in the view's classes. */
  key: string
  url(): string
  title(): string
  /** The tab's document now (`doc_…`): pictures and inputs on them are marked with it. */
  documentId(): string
  frameId(): string
  /** Whether the tab's window is on screen (not minimized, not hidden). */
  visible(): boolean
  /** Whether a person holds the tab now: each picture then reads what is on top, for their presses. */
  held(): boolean
  /** Where the agent last acted, while it is recent. */
  cursor?(): BrowserViewerUpdate['cursor']
  /** Keeps the guest painting while watched out of sight; returns its release callback. */
  holdBackgroundPainting?(): () => void
  /** Requests a fresh paint from the guest when starting or resuming capture. */
  invalidate?(): void
  now?(): number
}

export class AttachedTabViewer {
  readonly cdp: CdpTransport & { dispose(): void }
  readonly human: HumanInputDriver
  private readonly captures: ViewerCaptures
  private readonly stopEvents: () => void
  /** The window was off screen at the last ask: once back, the screencast starts again. */
  private paused = false
  /** The page's size last seen, for an answer while the window is off screen. */
  private viewport?: { width: number; height: number }
  /** Whether Chromium confirmed it sends the page's file picker to the view. */
  private chooserIntercepted = false
  /** Set as soon as a person's view asks for the tab's chooser, before Chromium confirms it (`choosersHeld`). */
  private choosersWanted = false
  /** Counts the tab's resizes: a press on a picture from before one is refused (`HumanInputDriver`). */
  private sizeSeq = 0
  /** The waiting `next` of each watch: its stop ends it, even before it reached the captures. */
  private readonly polls = new Map<string, AbortController>()
  /** The newest poll of each watch: a stopped poll unwinding late leaves a newer poll's watch alone. */
  private readonly latestPoll = new Map<string, AbortController>()
  /** Keeps background painting unthrottled while at least one viewer is watching this tab. */
  private releaseBackgroundPainting: (() => void) | undefined

  constructor(readonly transport: ElectronDebuggerTransport, private readonly host: AttachedTabViewerHost) {
    const key = host.key
    this.cdp = viewerTransport(transport, key, () => host.visible())
    this.human = new HumanInputDriver({
      cdp: () => (this.cdp.connected ? this.cdp : undefined),
      sizeSeq: () => this.sizeSeq,
      readsHits: () => host.held(),
      navigate: (_tab, input, signal) => this.navigate(input, signal),
      tabUrl: () => host.url(),
      onDialog: (sessionId, dialog) => this.captures.dialog(sessionId, dialog),
      onChooser: (sessionId, chooser) => this.captures.chooser(sessionId, chooser),
      onFocus: (sessionId) => this.captures.changed(sessionId)
    })
    this.captures = new ViewerCaptures(this.cdp, {
      // A tab of the window is drawn while it is watched (`data-agent-controlled`): never a still of a tab behind.
      behind: () => false,
      document: () => host.documentId(),
      dialog: (sessionId) => this.human.dialog(sessionId),
      chooser: (sessionId) => this.human.chooser(sessionId),
      focus: (sessionId) => this.human.focusWatch.focus(sessionId),
      hits: () => this.human.readHits(this.tab()),
      // Each picture is marked with the resize it was taken after; the tab keeps its window's size and scale.
      page: () => ({ width: 0, height: 0, scale: 1, seq: this.sizeSeq }),
      onStart: () => {
        this.syncBackgroundPainting()
        this.host.invalidate?.()
      },
      maxPictureChars: ATTACHED_MAX_PICTURE_CHARS,
      ...(host.now ? { now: host.now } : {})
    })
    const onDialog = (params: unknown) => this.human.pageDialog(key, pageDialogOf(params))
    const onDialogClosed = () => { if (this.human.dialog(key)) this.human.pageDialog(key, undefined) }
    // The window resized the tab: a screencast picture painted before it may still arrive, so pictures place nothing
    // until a still taken after the resize shows the new layout (as a managed browser's resize does).
    const onResized = () => {
      this.captures.pageResizing()
      this.sizeSeq += 1
      this.captures.pageResized()
      this.captures.resized(key)
    }
    const onChooser = (params: unknown) => {
      if (!this.chooserIntercepted) return
      this.human.chooserOpened(key, params, () => this.chooserIntercepted)
    }
    // Which kind of field has the keyboard (`FocusWatch`): a person's typing is checked against it.
    const onBinding = (params: unknown) => this.human.focusWatch.bindingCalled(params, key)
    const onContextGone = (params: unknown) => this.human.focusWatch.contextGone(params, key)
    const onContextsCleared = () => this.human.focusWatch.contextsCleared(key)
    this.cdp.on('Runtime.bindingCalled', onBinding)
    this.cdp.on('Runtime.executionContextDestroyed', onContextGone)
    this.cdp.on('Runtime.executionContextsCleared', onContextsCleared)
    void this.human.focusWatch.watch(key).catch(() => undefined)
    this.cdp.on('Page.javascriptDialogOpening', onDialog)
    this.cdp.on('Page.javascriptDialogClosed', onDialogClosed)
    this.cdp.on('Page.fileChooserOpened', onChooser)
    this.cdp.on('Page.frameResized', onResized)
    this.stopEvents = () => {
      this.cdp.off('Runtime.bindingCalled', onBinding)
      this.cdp.off('Runtime.executionContextDestroyed', onContextGone)
      this.cdp.off('Runtime.executionContextsCleared', onContextsCleared)
      this.cdp.off('Page.frameResized', onResized)
      this.cdp.off('Page.javascriptDialogOpening', onDialog)
      this.cdp.off('Page.javascriptDialogClosed', onDialogClosed)
      this.cdp.off('Page.fileChooserOpened', onChooser)
    }
  }

  private tab(): HumanInputTab {
    return { cdpSessionId: this.host.key, page: this.host.documentId(), frameId: this.host.frameId(), url: this.host.url() }
  }

  private info() {
    return { cdpSessionId: this.host.key, tabId: this.host.key, url: this.host.url(), title: this.host.title(), page: this.host.documentId() }
  }

  private navigate(input: Extract<BrowserHumanInput, { kind: 'navigate' | 'back' | 'forward' | 'reload' }>, signal?: AbortSignal): Promise<BrowserNavigation> {
    return input.kind === 'navigate'
      ? navigateTab(this.cdp, this.host.key, input.url, { signal, untilCommit: true })
      : navigateHistory(this.cdp, this.host.key, input.kind, this.host.url(), { signal, untilCommit: true })
  }

  /**
   * The view's next update (`frame.next`). While the window is off screen it waits (up to `waitMs`) for it to come
   * back, then answers with nothing new and `paused`, never asking Chromium for a picture it will not paint.
   */
  async next(params: Record<string, unknown>, outer: AbortSignal): Promise<BrowserViewerUpdate> {
    const watchKey = String(params.watchKey)
    // A new poll of the watch answers the one before; its stop (`stop`) ends this one wherever it waits.
    this.polls.get(watchKey)?.abort()
    const poll = new AbortController()
    this.polls.set(watchKey, poll)
    this.latestPoll.set(watchKey, poll)
    const signal = AbortSignal.any([outer, poll.signal])
    this.syncBackgroundPainting()
    try {
      const update = await this.nextOf(watchKey, params, signal)
      // Stopped while it started the capture: the watch it registered goes again.
      // Only while no newer poll of the same watch has started: that one's watch is its own.
      if (poll.signal.aborted && this.latestPoll.get(watchKey) === poll) this.captures.stop(watchKey)
      return update
    } finally {
      if (this.polls.get(watchKey) === poll) this.polls.delete(watchKey)
      if (poll.signal.aborted && this.latestPoll.get(watchKey) === poll) this.latestPoll.delete(watchKey)
      this.syncBackgroundPainting()
    }
  }

  private async nextOf(watchKey: string, params: Record<string, unknown>, signal: AbortSignal): Promise<BrowserViewerUpdate> {
    const count = (value: unknown, min: number, max: number, fallback: number) => typeof value === 'number' && Number.isFinite(value) ? Math.min(max, Math.max(min, Math.floor(value))) : fallback
    const afterFrame = count(params.afterFrame, 0, Number.MAX_SAFE_INTEGER, 0)
    const afterState = count(params.afterState, 0, Number.MAX_SAFE_INTEGER, 0)
    const waitMs = count(params.waitMs, 0, MAX_WAIT_MS, 20_000)
    if (!this.host.visible()) {
      this.paused = true
      const until = Date.now() + waitMs
      while (!this.host.visible() && Date.now() < until && !signal.aborted) await new Promise((resolve) => setTimeout(resolve, HIDDEN_POLL_MS))
      if (!this.host.visible() || signal.aborted) return this.pausedUpdate(afterFrame, afterState)
    }
    if (this.paused) {
      // Back on screen: Chromium may have dropped the screencast meanwhile, so it starts again.
      this.paused = false
      this.host.invalidate?.()
      this.captures.committed(this.host.key, this.host.url(), this.host.documentId())
    }
    const update = await this.captures.next(this.info(), {
      watchKey,
      maxWidth: count(params.maxWidth, 160, WATCHED_BROWSER_PANE.maxWidth, 960),
      maxFps: count(params.maxFps, 1, 30, 15),
      afterFrame,
      afterState,
      waitMs,
      signal
    })
    this.viewport = update.viewport
    const cursor = this.host.cursor?.()
    return { ...update, page: this.host.documentId(), ...(cursor ? { cursor } : {}) }
  }

  private async pausedUpdate(afterFrame: number, afterState: number): Promise<BrowserViewerUpdate> {
    if (!this.viewport) {
      const metrics = await this.cdp.send<{ cssVisualViewport?: { clientWidth?: number; clientHeight?: number } }>('Page.getLayoutMetrics', {}, { timeoutMs: 1_000 }).catch(() => undefined)
      const visual = metrics?.cssVisualViewport
      if (visual?.clientWidth && visual.clientHeight) this.viewport = { width: Math.round(visual.clientWidth), height: Math.round(visual.clientHeight) }
    }
    return {
      tabId: this.host.key,
      url: this.host.url(),
      title: this.host.title(),
      page: this.host.documentId(),
      viewport: this.viewport ?? { width: 1280, height: 720 },
      behind: false,
      frameSeq: afterFrame,
      stateSeq: afterState,
      paused: WINDOW_HIDDEN,
      idle: true
    }
  }

  /** The latest picture, for a view that asks each time (`frame`). */
  async frame(params: Record<string, unknown>): Promise<BrowserViewerFrame> {
    if (!this.host.visible()) fail('not_actionable', WINDOW_HIDDEN)
    const maxWidth = typeof params.maxWidth === 'number' && params.maxWidth >= 160 ? Math.min(params.maxWidth, WATCHED_BROWSER_PANE.maxWidth) : 960
    const info = this.info()
    let { picture, viewport } = await this.captures.latest(info, maxWidth)
    // The first ask starts the screencast: its first picture comes within a moment.
    for (let waited = 0; !picture && waited < VIEWER_CDP_TIMEOUT_MS; waited += 100) {
      await new Promise((resolve) => setTimeout(resolve, 100))
      ;({ picture, viewport } = await this.captures.latest(info, maxWidth))
    }
    if (!picture) fail('timeout', 'The tab has no picture yet. Try again in a moment.')
    const cursor = this.host.cursor?.()
    return {
      tabId: info.tabId, url: info.url, title: info.title, page: info.page, mimeType: 'image/jpeg', viewport,
      data: picture.data, width: picture.width, height: picture.height, capturedAt: new Date(picture.at).toISOString(),
      navigation: picture.navigation ?? { url: info.url, page: info.page },
      ...(picture.spot ? { spot: picture.spot } : {}),
      ...(cursor ? { cursor } : {})
    }
  }

  stop(watchKey: string): void {
    this.polls.get(watchKey)?.abort()
    this.polls.delete(watchKey)
    this.captures.stop(watchKey)
    this.syncBackgroundPainting()
  }

  private syncBackgroundPainting(): void {
    const active = this.captures.active > 0 || this.polls.size > 0
    if (active) {
      this.releaseBackgroundPainting ??= this.host.holdBackgroundPainting?.()
      return
    }
    const release = this.releaseBackgroundPainting
    this.releaseBackgroundPainting = undefined
    release?.()
  }

  /** A new document in the tab: its screencast starts again, and a file picker of the page before is no longer waiting. */
  committed(): void {
    this.human.committed(this.host.key)
    this.captures.committed(this.host.key, this.host.url(), this.host.documentId())
  }

  titled(): void { this.captures.titled(this.host.key, this.host.title()) }

  /** The person's inputs, in order, each answered on its own. */
  async input(entries: Array<{ input: BrowserHumanInput; spot?: BrowserPictureSpot; focus?: number }>, signal?: AbortSignal): Promise<BrowserHumanInputResult[]> {
    this.captures.acted(this.host.key)
    const results: BrowserHumanInputResult[] = []
    for (const entry of entries) results.push({ ...await this.human.one(this.tab(), entry.input, entry.spot, signal, entry.focus), ...focusOf(this.human.focusWatch.focus(this.host.key)) })
    return results
  }

  /**
   * The tab's file picker is answered through the view that holds it (`enabled`), or opens natively in the window again:
   * only while a person holds it from a view does the page's picker go there.
   */
  async interceptChooser(enabled: boolean): Promise<void> {
    this.choosersWanted = enabled
    if (this.chooserIntercepted === enabled) return
    // Recorded once Chromium confirms it: a switch that failed throws, and is tried again next time.
    await this.human.interceptChooser([this.host.key], enabled, { strict: true })
    this.chooserIntercepted = enabled
  }

  /**
   * A person holds the tab's file chooser through their view (or is taking it): an agent step that ends meanwhile
   * leaves the interception on for them.
   */
  choosersHeld(): boolean { return this.choosersWanted || this.chooserIntercepted }

  /** The person left: what they held down is let go of, and the window's own picker comes back. */
  async released(): Promise<void> {
    await this.human.release({ cdpSessionId: this.host.key })
    // A switch back Chromium did not confirm stays to try again: the person has left all the same.
    await this.interceptChooser(false).catch(() => undefined)
  }

  dispose(): void {
    for (const poll of this.polls.values()) poll.abort()
    this.polls.clear()
    this.latestPoll.clear()
    this.stopEvents()
    this.captures.dispose()
    this.syncBackgroundPainting()
    this.human.clear()
    this.cdp.dispose()
  }
}
