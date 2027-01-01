import { app, session, webFrameMain, type BrowserWindow, type Session, type WebContents, type WebFrameMain, type WebPreferences } from 'electron'
import { randomUUID } from 'node:crypto'
import { markWebContentsRole } from '../diagnostics/webContentsRoles'
import type { AppletAppearance } from '../../shared/appletAppearance'
import { appletFrameHeight, type AppletSight } from '../../shared/appletRuntime'
import { readAppletPictures, type AppletPicture } from '../../shared/appletPictures'
import { webImageAddress } from '../../shared/replyImages'
import { appletsToRelease } from './slots'
import { APPLET_EVENT_PREFIX, APPLET_APPLY_APPEARANCE, appletDocument, type AppletSource } from './document'

/** How long a shown applet may leave a liveness probe unanswered before it is stopped. */
export const APPLET_UNRESPONSIVE_MS = 5000
/** How long a press lets a page act for the person: Chromium's own limit (transient activation). */
const PRESS_LASTS_MS = 5000
/** The input events that begin a press. */
const PRESSES: ReadonlySet<string> = new Set(['mouseDown', 'touchStart', 'rawKeyDown', 'keyDown'])
/** The world that asks a page whether it was just pressed; the page's own scripts can't reach into it. */
const HOST_WORLD = 1002
/** Every applet page address; the rest of the address is minted per mount and is valid for one page only. */
export const APPLET_DOCUMENT_PREFIX = 'mousse-applet://runtime/'
/** The applet itself, in the frame its page holds. */
const APPLET_FRAME_PREFIX = 'mousse-applet://frame/'
/** How often an applet out of sight is asked what it costs, and the share of a core past which it sleeps. */
const REST_CHECK_MS = 2000
const REST_CPU_SHARE = 0.01
const WHEEL_PREFIX = `${APPLET_EVENT_PREFIX}{"type":"wheel"`
const RESIZE_PREFIX = `${APPLET_EVENT_PREFIX}{"type":"resize"`
/**
 * How many reports a page may send a second. Wheel turns come at the display's rate during a gesture, and heights come
 * up to 60 times a second as what was pressed opens; each has its own budget, so neither is lost to the others.
 */
const REPORTS_PER_SECOND = { wheel: 120, resize: 90, other: 30 }

/** A `<webview>` that asks for an applet page; such a webview never takes the browser's path. */
export function isAppletWebviewSource(src: unknown): boolean {
  return typeof src === 'string' && /^mousse-applet:/i.test(src.trim())
}

// Fail closed between profile managers without retaining a former owner.
const denyRequests: Parameters<Session['webRequest']['onBeforeRequest']>[0] = (
  _details,
  callback
) => callback({ cancel: true })
const denyPermissionRequest: Parameters<Session['setPermissionRequestHandler']>[0] = (
  _wc,
  _permission,
  callback
) => callback(false)
const denyPermission = () => false

export interface AppletMount {
  runtimeId: string
  threadId: string
  revisionId: string
  source: AppletSource
  state?: unknown
  appearance?: AppletAppearance
  /**
   * The pictures from the web its source shows (`appletWebPictures`) and how to read one. All are read as the page
   * starts, whatever the page does, so the web never learns from its requests what happened in the page.
   */
  pictures?: { addresses: readonly string[]; read(address: string): Promise<AppletPicture> }
}
export interface AppletRuntimeEvent {
  runtimeId: string
  threadId: string
  revisionId: string
  type: 'ready' | 'resize' | 'state' | 'error' | 'conversation-input' | 'wheel' | 'escape' | 'released'
  payload: unknown
  /** With `resize` (`AppletUiEvent.stays`). */
  stays?: true
}
interface Runtime {
  mount: AppletMount
  /** The page, once the window's `<webview>` for this address attached. */
  guest: WebContents | null
  /** The address was claimed by a `<webview>`; it is never valid for a second one. */
  claimed: boolean
  /** The reports taken this second, by the budget they count against. */
  reports: Record<keyof typeof REPORTS_PER_SECOND, { since: number; count: number }>
  slot: number
  documentUrl: string
  /** The address of the applet's own document, inside the page; the same as `documentUrl` where it is drawn directly. */
  frameUrl: string
  /** The page's frame asked for `frameUrl`; it never navigates again. */
  framed: boolean
  /** The applet's processor time when last read, while its card is out of sight. */
  cpu?: { seconds: number; at: number }
  /** It works while nobody sees it (an animation, a timer), so it sleeps whenever its card is out of sight. */
  busy: boolean
  asleep: boolean
  /** When the page last answered a liveness probe (or could not be expected to). */
  heartbeat: number
  /** A probe is waiting for the page's answer. */
  probing: boolean
  /** How many presses this process saw go to the page. */
  presses: number
  /** When the last of them did. */
  pressedAt?: number
  /** The press the page last handed back text for, and when. */
  added: { press: number; at: number }
  /** The applet's card is on screen in a window that is seen; any other applet is not watched. */
  visible: boolean
  /** When its card went away from the screen; only the last such applets keep running. */
  parkedAt?: number
  /** Its pictures from the web, by address; each settles once read. */
  pictures: ReadonlyMap<string, Promise<AppletPicture | undefined>>
}

/**
 * The applets of one window. Each runs in a `<webview>` the window's page draws, so the page's own scrolling, clipping
 * and layering place it; this class owns everything else about the page: its isolated session, its one document, what
 * it may do, its liveness and its end. All callers must authenticate the owner renderer and retrieve source from
 * durable storage.
 */
export class AppletRuntimeManager {
  private readonly runtimes = new Map<string, Runtime>()
  private readonly documents = new Map<string, string>()
  private readonly sessions = new Map<number, Session>()
  private readonly scrollPositions = new Map<
    string,
    Map<string, { path: number[]; top: number; left: number }>
  >()
  private readonly partitionPrefix: string
  private destroyed = false
  private readonly onOwnerClosed = () => this.destroy()
  private readonly watchdog: ReturnType<typeof setInterval>
  /**
   * `watchUnshown`: watch the pages of an owner that is never shown (the preview host draws into an off-screen window
   * nobody sees). In the app a hidden or minimized window's pages are exempt. `direct`: the applet is the webview's
   * own page, with no page around it, for that host, which draws each one once and never scrolls it.
   */
  constructor(
    private readonly owner: BrowserWindow,
    private readonly emit: (event: AppletRuntimeEvent) => void,
    private readonly options: { watchUnshown?: boolean; direct?: boolean } = {}
  ) {
    this.partitionPrefix = `mousse-applet-owner-${owner.webContents.id}`
    owner.once('closed', this.onOwnerClosed)
    // Liveness is asked for, not volunteered: the probe is a task on the page's main thread, which a loop blocks but
    // timer throttling (a covered or hidden window, Chromium's intensive throttling) does not delay.
    this.watchdog = setInterval(() => {
      const now = Date.now()
      this.releaseSpare()
      for (const runtime of [...this.runtimes.values()]) {
        if (runtime.guest && !runtime.visible && !runtime.asleep) this.restIfBusy(runtime, now)
        if (!runtime.guest || !runtime.visible || owner.isDestroyed() || (!options.watchUnshown && (!owner.isVisible() || owner.isMinimized()))) {
          runtime.heartbeat = now
          continue
        }
        if (now - runtime.heartbeat > APPLET_UNRESPONSIVE_MS) {
          this.notify(
            runtime,
            'error',
            'The applet stopped responding and was stopped. Restart it to try again.'
          )
          this.unmount(runtime.mount.runtimeId, { crash: true })
        } else this.probe(runtime)
      }
    }, 500)
    this.watchdog.unref()
  }

  /** Prepares an applet's page and returns the one address its `<webview>` may load. */
  mount(input: AppletMount): string {
    if (this.destroyed) throw new Error('Applet manager is closed')
    this.unmount(input.runtimeId)
    if (this.owner.isDestroyed()) throw new Error('Applet owner is closed')
    const taken = new Set([...this.runtimes.values()].map((runtime) => runtime.slot))
    let slot = 0
    while (taken.has(slot)) slot++
    this.isolatedSession(slot)
    const documentUrl = `${APPLET_DOCUMENT_PREFIX}${randomUUID()}`
    const frameUrl = this.options.direct ? documentUrl : `${APPLET_FRAME_PREFIX}${randomUUID()}`
    if (!this.options.direct) this.documents.set(documentUrl, framePage(frameUrl, input.appearance))
    this.documents.set(frameUrl, this.document(input))
    this.runtimes.set(input.runtimeId, {
      mount: input,
      guest: null,
      claimed: false,
      reports: { wheel: { since: 0, count: 0 }, resize: { since: 0, count: 0 }, other: { since: 0, count: 0 } },
      slot,
      documentUrl,
      frameUrl,
      framed: false,
      busy: false,
      asleep: false,
      heartbeat: Date.now(),
      probing: false,
      presses: 0,
      added: { press: 0, at: 0 },
      visible: true,
      pictures: input.pictures ? readAppletPictures(input.pictures.addresses, input.pictures.read) : new Map()
    })
    return documentUrl
  }

  private document(input: AppletMount): string {
    const scroll = this.scrollPositions.get(JSON.stringify([input.threadId, input.revisionId]))
    return appletDocument(input.source, input.state, input.appearance, [...(scroll?.values() ?? [])], { transparent: true, framed: !this.options.direct, webPictures: Boolean(input.pictures?.addresses.length) })
  }

  /**
   * Decides a `<webview>` that asks for an applet page (`will-attach-webview`). Only an address this manager minted
   * and no webview has claimed attaches, into that applet's own session with fixed preferences; the page supplies no
   * partition or preload of its own. Returns false to refuse the attach.
   */
  attach(webPreferences: WebPreferences, params: Record<string, string>): boolean {
    if (this.destroyed || this.owner.isDestroyed()) return false
    const runtime = [...this.runtimes.values()].find((item) => item.documentUrl === params.src)
    if (!runtime || runtime.claimed) return false
    if (webPreferences.partition || webPreferences.preload || params.partition || params.preload) return false
    runtime.claimed = true
    for (const key of Object.keys(webPreferences) as Array<keyof WebPreferences>)
      if (!SAFE_INHERITED.has(key)) delete webPreferences[key]
    Object.assign(webPreferences, {
      partition: this.partition(runtime.slot),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      nodeIntegrationInSubFrames: false,
      nodeIntegrationInWorker: false,
      webSecurity: true,
      allowRunningInsecureContent: false,
      webviewTag: false,
      plugins: false,
      experimentalFeatures: false,
      javascript: true,
      images: true,
      webgl: true,
      spellcheck: false,
      navigateOnDragDrop: false,
      autoplayPolicy: 'user-gesture-required',
      disableDialogs: true,
      // Off for the page around the applet: a webview that leaves the screen would otherwise drop what it drew, and a
      // detailed applet drawn again on every return freezes the window (one graphics thread draws for all pages). An
      // applet that works out of sight is put to sleep instead (`restIfBusy`).
      backgroundThrottling: Boolean(this.options.direct),
      transparent: true,
      disablePopups: true
    } as WebPreferences)
    return true
  }

  /** Takes the page a claimed `<webview>` attached (`did-attach-webview`). False when it is not an applet's. */
  adopt(guest: WebContents): boolean {
    const runtime = [...this.runtimes.values()].find(
      (item) => item.claimed && !item.guest && this.sessions.get(item.slot) === guest.session
    )
    if (!runtime) return false
    runtime.guest = guest
    runtime.heartbeat = Date.now()
    const { runtimeId } = runtime.mount
    markWebContentsRole(guest, 'applet')
    guest.setWindowOpenHandler(() => ({ action: 'deny' }))
    guest.on('will-navigate', (event) => event.preventDefault())
    guest.on('will-frame-navigate', (event) => {
      if (!runtime.framed && event.url === runtime.frameUrl && event.frame?.parent === guest.mainFrame) runtime.framed = true
      else event.preventDefault()
    })
    guest.on('will-redirect', (event) => event.preventDefault())
    const left = (processId: number, routingId: number): void => {
      if (this.options.direct || webFrameMain.fromId(processId, routingId)?.parent !== guest.mainFrame) return
      this.notify(runtime, 'error', 'The applet tried to open another page and was stopped. Restart it to try again.')
      if (this.runtimes.get(runtimeId) === runtime) this.unmount(runtimeId)
    }
    guest.on('did-fail-load', (_event, _code, _reason, _url, _isMainFrame, processId, routingId) => left(processId, routingId))
    guest.on('did-frame-navigate', (_event, url, _code, _status, _isMainFrame, processId, routingId) => {
      if (url !== runtime.frameUrl) left(processId, routingId)
    })
    guest.on('will-attach-webview', (event) => event.preventDefault())
    guest.on('before-input-event', (event, input) => {
      if (input.type === 'keyDown' && input.key === 'Escape' && !this.owner.isDestroyed()) {
        event.preventDefault()
        this.owner.webContents.focus()
        this.notify(runtime, 'escape', null)
      }
    })
    guest.on('input-event', (_event, input) => {
      if (!PRESSES.has(input.type) || input.modifiers?.includes('isautorepeat')) return
      runtime.presses++
      runtime.pressedAt = Date.now()
    })
    guest.on('console-message', (event) => this.receive(runtime, event.message))
    guest.on('render-process-gone', () => {
      this.notify(runtime, 'error', 'The applet stopped. Restart it to try again.')
      if (this.runtimes.get(runtimeId) === runtime) this.unmount(runtimeId)
    })
    guest.on('unresponsive', () =>
      this.notify(runtime, 'error', 'The applet is not responding. Restart it to try again.')
    )
    // The page removed or moved the webview: this page is gone for good, and a new one needs a new address.
    guest.once('destroyed', () => {
      if (this.runtimes.get(runtimeId) !== runtime) return
      this.notify(runtime, 'released', null)
      this.unmount(runtimeId)
    })
    return true
  }

  /** The applet's card came on screen or left it. */
  setSight(runtimeId: string, sight: AppletSight): void {
    const runtime = this.runtimes.get(runtimeId)
    if (!runtime) return
    runtime.visible = sight === 'shown'
    runtime.parkedAt = sight === 'away' ? (runtime.parkedAt ?? Date.now()) : undefined
    runtime.heartbeat = Date.now()
    runtime.cpu = undefined
    if (runtime.visible || runtime.busy) this.sleep(runtime, !runtime.visible)
    if (!runtime.visible) this.refreshScroll(runtime)
    this.releaseSpare()
  }

  /** Ends the pages away from the screen that need not stay ready; their cards start them again when they come back. */
  private releaseSpare(): void {
    for (const spare of appletsToRelease([...this.runtimes.values()], Date.now())) {
      this.notify(spare, 'released', null)
      this.unmount(spare.mount.runtimeId)
    }
  }

  async appearance(runtimeId: string, appearance: AppletAppearance): Promise<void> {
    const runtime = this.runtimes.get(runtimeId)
    if (!runtime) throw new Error('Applet is not running')
    runtime.mount.appearance = appearance
    // Before the page exists the next document would carry it; the page reads its first appearance from the document.
    if (!runtime.guest) {
      if (!runtime.claimed) {
        if (!this.options.direct) this.documents.set(runtime.documentUrl, framePage(runtime.frameUrl, appearance))
        this.documents.set(runtime.frameUrl, this.document(runtime.mount))
      }
      return
    }
    // The page around the applet has its colour scheme, or Chromium paints the applet's empty parts opaque.
    if (!this.options.direct) await runtime.guest.executeJavaScript(`document.documentElement.style.colorScheme=${JSON.stringify(schemeOf(appearance))}`)
    const argument = JSON.stringify(appearance).replace(/</g, '\\u003c')
    await this.frame(runtime)?.executeJavaScript(`window[${JSON.stringify(APPLET_APPLY_APPEARANCE)}](${argument})`)
    if (this.runtimes.get(runtimeId) !== runtime) throw new Error('Applet is no longer running')
  }

  unmount(runtimeId: string, options: { crash?: boolean } = {}): void {
    const runtime = this.runtimes.get(runtimeId)
    if (!runtime) return
    this.runtimes.delete(runtimeId)
    this.documents.delete(runtime.documentUrl)
    this.documents.delete(runtime.frameUrl)
    const guest = runtime.guest
    if (guest && !guest.isDestroyed()) {
      // A page stuck in a loop never runs unload; ending its process is immediate. Otherwise close() skips any
      // untrusted beforeunload handler.
      if (options.crash) guest.forcefullyCrashRenderer()
      guest.close({ waitForBeforeUnload: false })
    }
  }
  destroy(): void {
    if (this.destroyed) return
    this.destroyed = true
    this.scrollPositions.clear()
    this.owner.removeListener('closed', this.onOwnerClosed)
    clearInterval(this.watchdog)
    for (const id of [...this.runtimes.keys()]) this.unmount(id)
    for (const isolated of this.sessions.values()) {
      isolated.webRequest.onBeforeRequest(denyRequests)
      isolated.protocol.unhandle('mousse-applet')
      isolated.protocol.unhandle('https')
      isolated.setPermissionRequestHandler(denyPermissionRequest)
      isolated.setPermissionCheckHandler(denyPermission)
      isolated.setDevicePermissionHandler(denyPermission)
      isolated.removeAllListeners('will-download')
    }
    this.sessions.clear()
    this.documents.clear()
  }
  capture(runtimeId: string) {
    const runtime = this.runtimes.get(runtimeId)
    if (!runtime?.guest) throw new Error('Applet is not running')
    return runtime.guest.capturePage()
  }

  private partition(slot: number): string {
    return `${this.partitionPrefix}-${slot}`
  }

  /**
   * Electron retains partition sessions. A slot is reused once its applet ends, so there are only ever as many as ran
   * at once, not one for each applet the user scrolls past. A new profile manager reuses the owner's slots, the previous
   * one having detached its handlers when it was destroyed.
   */
  private isolatedSession(slot: number): Session {
    const existing = this.sessions.get(slot)
    if (existing) return existing
    const ownsDocument = (url: string) =>
      [...this.runtimes.values()].some((runtime) => runtime.slot === slot && (runtime.documentUrl === url || runtime.frameUrl === url))
    const ownsFrame = (url: string) => [...this.runtimes.values()].some((runtime) => runtime.frameUrl === url)
    const pictureOf = (url: string) =>
      [...this.runtimes.values()].find((runtime) => runtime.slot === slot)?.pictures.get(webImageAddress(url) ?? '')
    const isolated = session.fromPartition(this.partition(slot), { cache: false })
    isolated.setPermissionRequestHandler((_wc, _permission, callback) => callback(false))
    isolated.setPermissionCheckHandler(() => false)
    isolated.setDevicePermissionHandler(() => false)
    isolated.webRequest.onBeforeRequest((details, callback) =>
      callback({ cancel: !details.url.startsWith('data:') && !ownsDocument(details.url) && !(details.resourceType === 'image' && pictureOf(details.url)) })
    )
    // This session never asks the web for anything: an address it lets through is answered here, with bytes already read.
    isolated.protocol.handle('https', async (request) => {
      const picture = await pictureOf(request.url)
      return picture
        ? new Response(new Uint8Array(picture.data), { headers: { 'Content-Type': picture.mimeType, 'Access-Control-Allow-Origin': '*' } })
        : new Response('', { status: 404 })
    })
    isolated.protocol.handle(
      'mousse-applet',
      (request) =>
        new Response(ownsDocument(request.url) ? this.documents.get(request.url) : '', {
          status: ownsDocument(request.url) ? 200 : 403,
          headers: {
            'Content-Type': 'text/html; charset=utf-8',
            // No connection of any kind, in the applet and in every frame it makes: also none that is no request, and
            // so passes no check on requests (a name looked up ahead, a call). The page around it runs no script, and
            // its one connection is the applet's own document.
            ...(ownsFrame(request.url) ? { 'Connection-Allowlist': '()' } : {}),
            'Content-Security-Policy': 'sandbox allow-scripts'
          }
        })
    )
    isolated.on('will-download', (event) => event.preventDefault())
    this.sessions.set(slot, isolated)
    return isolated
  }

  /** Reads back the page's already reported scroll offsets, so a page released later restores where it was. */
  private refreshScroll(runtime: Runtime): void {
    const positions = [
      ...(this.scrollPositions
        .get(JSON.stringify([runtime.mount.threadId, runtime.mount.revisionId]))
        ?.values() ?? [])
    ]
    const frame = this.frame(runtime)
    if (!positions.length || !frame) return
    void frame
      .executeJavaScript(
        `(${JSON.stringify(positions)}).map(position=>{let node=document.documentElement;for(const index of position.path)node=node?.children[index];return node?{path:position.path,top:node.scrollTop,left:node.scrollLeft}:null})`
      )
      .then((values: unknown) => {
        if (this.runtimes.get(runtime.mount.runtimeId) !== runtime || !Array.isArray(values)) return
        for (const value of values.slice(0, 64)) this.rememberScroll(runtime, value)
      })
      .catch(() => {})
  }

  /** The applet's own frame, once its page made it. */
  private frame(runtime: Runtime): WebFrameMain | undefined {
    const guest = runtime.guest
    if (!guest || guest.isDestroyed()) return undefined
    return this.options.direct ? guest.mainFrame : guest.mainFrame.frames[0]
  }

  /**
   * An applet out of sight keeps what it drew, so its page is never hidden and its animations and timers would run on.
   * One that uses the processor for two checks in a row sleeps; one that does nothing costs nothing and stays drawn.
   */
  private restIfBusy(runtime: Runtime, now: number): void {
    if (this.options.direct || (runtime.cpu && now - runtime.cpu.at < REST_CHECK_MS)) return
    const pid = this.frame(runtime)?.osProcessId
    const seconds = pid ? app.getAppMetrics().find((metric) => metric.pid === pid)?.cpu.cumulativeCPUUsage : undefined
    if (seconds === undefined) return
    const before = runtime.cpu
    runtime.cpu = { seconds, at: now }
    if (!before || seconds - before.seconds <= ((now - before.at) / 1000) * REST_CPU_SHARE) return
    runtime.busy = true
    this.sleep(runtime, true)
  }

  /** Out of its page's sight, Chromium stops an applet's animation frames and slows its timers, as for any frame. */
  private sleep(runtime: Runtime, asleep: boolean): void {
    if (runtime.asleep === asleep || !runtime.guest || runtime.guest.isDestroyed()) return
    runtime.asleep = asleep
    void runtime.guest
      .executeJavaScript(`document.querySelector('iframe').style.transform=${asleep ? "'translateY(100vh)'" : "''"}`)
      .catch(() => {})
  }

  /** One probe at a time; its answer, however late, counts as the page being alive at that moment. */
  private probe(runtime: Runtime): void {
    const frame = this.frame(runtime)
    if (runtime.probing || !frame) return
    runtime.probing = true
    frame
      .executeJavaScript('0')
      .then(
        () => {
          runtime.heartbeat = Date.now()
        },
        () => {}
      )
      .finally(() => {
        runtime.probing = false
      })
  }

  /**
   * Passes on text the page hands back, once for each press (a click, a tap, a key) and only right after it: a page that
   * calls it as it loads, on a timer or in a loop adds nothing. Whether the page was pressed is Chromium's answer, not
   * the page's. A screen reader's press reaches the page without an input event, so once the last press that added text
   * has run out, that answer is enough.
   */
  private async takeInput(runtime: Runtime, text: string): Promise<void> {
    const press = runtime.presses
    const active: unknown = await runtime.guest
      ?.executeJavaScriptInIsolatedWorld(HOST_WORLD, [{ code: 'navigator.userActivation.isActive' }])
      .catch(() => false)
    if (active !== true || (press === runtime.added.press && Date.now() - runtime.added.at < PRESS_LASTS_MS)) return
    runtime.added = { press, at: Date.now() }
    this.notify(runtime, 'conversation-input', text)
  }

  private notify(runtime: Runtime, type: AppletRuntimeEvent['type'], payload: unknown, stays = false): void {
    if (this.runtimes.get(runtime.mount.runtimeId) !== runtime) return
    const { runtimeId, threadId, revisionId } = runtime.mount
    this.emit({ runtimeId, threadId, revisionId, type, payload, ...(stays ? { stays } : {}) })
  }
  /** Whether the page may send one more such report this second. */
  private takes(runtime: Runtime, kind: keyof typeof REPORTS_PER_SECOND): boolean {
    const taken = runtime.reports[kind]
    if (Date.now() - taken.since >= 1000) Object.assign(taken, { since: Date.now(), count: 0 })
    return ++taken.count <= REPORTS_PER_SECOND[kind]
  }
  private rememberScroll(runtime: Runtime, payload: unknown): void {
    const value = payload as { path: unknown; top: unknown; left: unknown } | null
    if (
      !value ||
      !Array.isArray(value.path) ||
      value.path.length > 16 ||
      !value.path.every((index) => Number.isInteger(index) && index >= 0 && index <= 2048) ||
      typeof value.top !== 'number' ||
      typeof value.left !== 'number' ||
      ![value.top, value.left].every((offset) => Number.isFinite(offset) && Math.abs(offset) <= 1e7)
    )
      return
    const key = JSON.stringify([runtime.mount.threadId, runtime.mount.revisionId])
    const positions = this.scrollPositions.get(key) ?? new Map()
    const target = JSON.stringify(value.path)
    if (positions.size >= 64 && !positions.has(target))
      positions.delete(positions.keys().next().value!)
    positions.set(target, { path: value.path, top: value.top, left: value.left })
    this.scrollPositions.delete(key)
    this.scrollPositions.set(key, positions)
    if (this.scrollPositions.size > 32)
      this.scrollPositions.delete(this.scrollPositions.keys().next().value!)
  }
  private receive(runtime: Runtime, message: string): void {
    if (!message.startsWith(APPLET_EVENT_PREFIX) || message.length > 65536) return
    if (message.startsWith(WHEEL_PREFIX)) {
      if (message.length > 256 || !this.takes(runtime, 'wheel')) return
      try {
        const deltaY = (JSON.parse(message.slice(APPLET_EVENT_PREFIX.length)) as { payload?: { deltaY?: unknown } }).payload?.deltaY
        if (typeof deltaY === 'number' && Number.isFinite(deltaY) && deltaY !== 0 && Math.abs(deltaY) <= 10000)
          this.notify(runtime, 'wheel', deltaY)
      } catch {
        /* Untrusted. */
      }
      return
    }
    if (!this.takes(runtime, message.startsWith(RESIZE_PREFIX) ? 'resize' : 'other')) return
    try {
      const event = JSON.parse(message.slice(APPLET_EVENT_PREFIX.length)) as {
        type: string
        payload: unknown
      }
      if (event.type === 'ready') this.notify(runtime, 'ready', null)
      else if (event.type === 'scroll-changed' && Array.isArray(event.payload)) {
        for (const position of event.payload.slice(0, 64)) this.rememberScroll(runtime, position)
      } else if (event.type === 'scroll-position') {
        this.rememberScroll(runtime, event.payload)
      } else if (event.type === 'resize') {
        const size = event.payload as { height?: unknown; stays?: unknown } | null
        const height = appletFrameHeight(typeof size === 'object' ? size?.height : size)
        // The page says that what was pressed stays; that it was pressed at all is only known from its input.
        const pressed = runtime.pressedAt !== undefined && Date.now() - runtime.pressedAt < PRESS_LASTS_MS
        if (height !== null) this.notify(runtime, 'resize', height, pressed && typeof size === 'object' && size?.stays === true)
      } else if (event.type === 'state') this.notify(runtime, 'state', event.payload)
      else if (event.type === 'error' && typeof event.payload === 'string')
        this.notify(runtime, 'error', event.payload.slice(0, 2000))
      else if (event.type === 'conversation-input' && typeof event.payload === 'string' && event.payload.trim())
        void this.takeInput(runtime, event.payload.slice(0, 4000))
    } catch {
      /* Guest reports are untrusted; malformed messages are ignored. */
    }
  }
}

const schemeOf = (appearance: AppletAppearance | undefined): string => (appearance?.colorScheme === 'light' ? 'light' : 'dark')

/** The page around an applet: only a frame as big as itself, so the applet always lies fully inside what is drawn. */
function framePage(frameUrl: string, appearance: AppletAppearance | undefined): string {
  return `<!doctype html><html style="color-scheme:${schemeOf(appearance)}"><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="script-src 'none'"><style>html,body{margin:0;overflow:hidden;background:transparent}iframe{display:block;width:100%;height:100vh;border:0}</style><iframe sandbox="allow-scripts" referrerpolicy="no-referrer" src="${frameUrl}"></iframe></html>`
}

/** Preferences Electron derives for every webview that may stay as they are; everything else is set here. */
const SAFE_INHERITED = new Set<keyof WebPreferences>(['zoomFactor', 'defaultFontFamily', 'defaultFontSize', 'defaultMonospaceFontSize', 'minimumFontSize', 'defaultEncoding'])
