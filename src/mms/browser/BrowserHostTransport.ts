import { TabControls, type TabControl } from './TabControl'
import { setImmediate as nextTurn } from 'node:timers/promises'
import { randomBytes } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import {
  BROWSER_HOST_DEFAULT_TIMEOUT_MS,
  BROWSER_HOST_MAX_PENDING_REQUESTS,
  BROWSER_HOST_MAX_URL_LENGTH,
  BrowserHostTransportError,
  isValidBrowserTabId,
  isValidDocumentVersion,
  isValidFocusGeneration,
  isSignInOrigin,
  isValidLocalThreadId,
  parseBrowserHostInput,
  type BrowserHostAttachResult,
  type BrowserHostControlParams,
  type BrowserHostNavigateParams,
  type BrowserHostPageSize,
  type BrowserHostControlResult,
  type BrowserHostDownstreamMessage,
  type BrowserHostErrorCode,
  type BrowserHostForgottenSession,
  type BrowserHostFrame,
  type BrowserHostInput,
  type BrowserHostLiveTab,
  type BrowserHostOp,
  type BrowserHostPageSnapshot,
  type BrowserHostRequestMap,
  type BrowserHostRespondParams,
  type BrowserHostResult,
  type BrowserHostSendInputResult,
  type BrowserHostTabControl,
  type BrowserTabOpener
} from '../../shared/browserHostTransport'
import { browserSessionOf, browserThreadRefusal, isWebUrl, type BrowserThreadFacts } from '../../shared/nativeBrowser'
import { untilAborted } from '../git/gitPolicy'
import { DomainRpcError } from '../protocol/domainRegistry'

export interface BrowserHostConnection {
  readonly connectionId: string
  readonly profileId: string
  readonly profileEpoch: number
  readonly lifetime: AbortSignal
  emit(message: BrowserHostDownstreamMessage, signal?: AbortSignal): Promise<void>
}

export interface BrowserHostTransportOptions {
  readonly profileId: string
  /** Resolves thread facts in this profile; null/undefined means missing or inaccessible. */
  readonly authorizeThread: (
    threadId: string
  ) => BrowserThreadFacts | null | undefined
  /** Resolves the download folder for a thread/bot session (created if needed when a download starts). */
  readonly downloadDir?: (threadId: string, session: ReturnType<typeof browserSessionOf>) => string | undefined
  readonly maxPendingRequests?: number
  readonly defaultTimeoutMs?: number
  /**
   * Where the sessions to erase wait (a JSON file in the profile), so a bot or thread deleted while no desktop app runs
   * has its browser data erased when one next connects. Absent: they wait in memory only.
   */
  readonly forgetQueueFile?: string
}

export interface BrowserHostRequestOptions {
  signal?: AbortSignal
  timeoutMs?: number
  /** The calling thread when accessing a shared bot tab owned under the bot's home thread. */
  callerThreadId?: string
}

export interface BrowserHostCaptureOptions extends BrowserHostRequestOptions {
  /** Agent observations only: wait briefly for loading content and include bounded visible text. */
  observe?: true
}

export interface BrowserHostSendInputOptions extends BrowserHostRequestOptions {
  /** For text: the focus generation it was typed for; main refuses it (`focus_changed`) once focus moved on. */
  focus?: number
  /** For text: a saved sign-in password for this origin, typed only into its own site's focused password field. */
  signIn?: string
}

export interface BrowserHostOpenTabOptions extends BrowserHostRequestOptions {
  openedBy: BrowserTabOpener
  url?: string
}

interface ActiveHostSession {
  readonly hostSessionId: string
  readonly connection: BrowserHostConnection
  readonly onLifetimeAbort: () => void
  readonly reconciliation: Promise<readonly BrowserHostLiveTab[]>
}

interface PendingRequest {
  readonly requestId: string
  readonly hostSessionId: string
  readonly op: BrowserHostOp
  readonly accept: (result: BrowserHostResult) => boolean
  readonly exclusiveKey?: string
  /** Lets those that wait for its key go on. */
  freed?: () => void
  readonly timer: ReturnType<typeof setTimeout>
  readonly emitAbort: AbortController
  /** Sends it to the host; gone once it is on its way. */
  send?: () => void
  readonly cleanupSignal?: () => void
  resolve: (value: unknown) => void
  reject: (error: Error) => void
}

/** Desktop surfaces one host session may hold at once (its window pages); a well-behaved host has one. */
const MAX_DESKTOP_LEASES = 16
/** How long after its last picture a device still watches a tab: its view asks again well within this. */
const WATCHED_MS = 15_000
/** Ended surfaces a host session remembers, so a takeover still in flight when its surface ended never lands. */
const MAX_ENDED_LEASES = 256
/** How soon a control notice the connection had no room for is told again. */
const CONTROL_RETRY_MS = 20

function asPositiveMs(value: number | undefined, fallback: number): number {
  if (value === undefined) return fallback
  if (!Number.isFinite(value) || value <= 0) {
    throw new BrowserHostTransportError('invalid_request', 'Request timeout must be a positive number')
  }
  return Math.floor(value)
}

/**
 * Per-profile MMS side of the local browser host transport.
 *
 * Holds at most one authenticated local GUI main connection for this profile. On attach, MMS
 * reconciles the host's live tabs via `listTabs`. Mutations (`openTab`) are authorized against
 * this profile's threads before dispatch, bounded in flight, cancellable, and never replayed
 * across disconnects or reconnects. One more than may be in flight waits its turn, for as long as its
 * own timeout allows.
 */
export class BrowserHostTransport {
  readonly controls = new TabControls((id, control) => {
    this.publishControl(id, control)
    if (control.current.kind === 'human') for (const listener of this.personTookListeners) listener(id)
  })
  readonly profileId: string
  /** The current host session's desktop surfaces (one per window page), each the connection a desktop takeover holds. */
  private readonly leases = new Map<string, AbortController>()
  /**
   * The current host session's surfaces that ended. Main mints a new lease for every window page, so an ended one never
   * holds anything again: a take that was waiting on the tab list when its surface ended is refused, not left holding.
   */
  private readonly endedLeases = new Set<string>()
  /** Runs when a person explicitly closes a tab from the desktop UI. */
  private readonly personClosedListeners = new Set<(event: { threadId: string; tabId: string; runId: string | null }) => void>()
  /** Hears of each tab a person takes or goes on using, from any device. */
  private readonly personTookListeners = new Set<(tabId: string) => void>()
  /** When a device was last sent a picture of each tab. */
  private readonly watchedAt = new Map<string, number>()
  /** Last known live tabs from the host, for synchronous summary reads (e.g. `BotSummary.browser`). */
  private liveTabs: BrowserHostLiveTab[] = []
  private readonly authorizeThread: BrowserHostTransportOptions['authorizeThread']
  private readonly downloadDirOf: BrowserHostTransportOptions['downloadDir']
  private readonly maxPendingRequests: number
  private readonly defaultTimeoutMs: number
  private active: ActiveHostSession | null = null
  private readonly pending = new Map<string, PendingRequest>()
  /** The keys in use, each with what settles once it is free. */
  private readonly inFlightKeys = new Map<string, Promise<void>>()
  /** Sequential page-size changes per tab so captureFrame awaits restoration of desktop layout after hand-back. */
  private readonly sizing = new Map<string, Promise<unknown>>()
  private shutDown = false
  private readonly forgetQueueFile: string | undefined
  private forgetQueue: BrowserHostForgottenSession[] | undefined
  private draining: Promise<void> | undefined
  /** Erases on their way to the app, by session: an open or the drain joins one rather than sending it again. */
  private readonly erasing = new Map<string, Promise<void>>()
  /** Counts each delete queued per session: an erase sent before a newer delete leaves that delete's entry queued. */
  private readonly forgetGeneration = new Map<string, number>()
  /** Opens given up on (cancelled, timed out) by request id, with their thread: a tab main made anyway is closed. */
  private readonly abandonedOpens = new Map<string, string>()

  constructor(options: BrowserHostTransportOptions) {
    this.profileId = options.profileId
    this.forgetQueueFile = options.forgetQueueFile
    this.authorizeThread = options.authorizeThread
    this.downloadDirOf = options.downloadDir
    this.maxPendingRequests = Math.max(
      1,
      Math.floor(options.maxPendingRequests ?? BROWSER_HOST_MAX_PENDING_REQUESTS)
    )
    this.defaultTimeoutMs = asPositiveMs(options.defaultTimeoutMs, BROWSER_HOST_DEFAULT_TIMEOUT_MS)
  }

  get attached(): boolean {
    return !this.shutDown && this.active !== null && !this.active.connection.lifetime.aborted
  }

  get hostSessionId(): string | null {
    return this.attached ? this.active!.hostSessionId : null
  }

  get pendingCount(): number {
    return this.pending.size
  }

  /** Resolves with the current host session's on-connect `listTabs` snapshot. */
  whenReconciled(): Promise<readonly BrowserHostLiveTab[]> {
    if (!this.attached || !this.active) {
      return Promise.reject(new BrowserHostTransportError('no_host', 'No local browser host is connected for this profile'))
    }
    return this.active.reconciliation
  }

  /** Attaches an authenticated local GUI main connection for this profile and reconciles its live tabs. */
  attach(connection: BrowserHostConnection): BrowserHostAttachResult {
    if (this.shutDown) {
      throw new DomainRpcError('profile_draining', 'Browser host transport is shutting down')
    }
    if (connection.profileId !== this.profileId) {
      throw new DomainRpcError('profile_mismatch', 'Browser host connection is bound to another profile')
    }
    if (connection.lifetime.aborted) {
      throw new DomainRpcError('connection_closed', 'Browser host connection is no longer active')
    }
    if (this.active) {
      this.detachSession(this.active, 'Replaced by a newer browser host connection', { sendCancels: true })
    }

    const hostSessionId = `bh_${randomBytes(12).toString('base64url')}`
    const session: ActiveHostSession = {
      hostSessionId,
      connection,
      onLifetimeAbort: () => this.detachSession(session, 'Browser host connection closed', { sendCancels: false }),
      // Read once after attach. Further reads always go to the live registry.
      reconciliation: nextTurn().then(async () => {
        if (this.active !== session) throw new BrowserHostTransportError('host_disconnected', 'Browser host disconnected')
        return this.listTabs()
      })
    }
    session.reconciliation.catch(() => undefined)
    connection.lifetime.addEventListener('abort', session.onLifetimeAbort, { once: true })
    this.active = session
    // Sessions erased while no desktop app ran go now.
    void session.reconciliation.then(() => this.drainForgotten(), () => undefined)

    return {
      hostSessionId,
      profileId: connection.profileId,
      profileEpoch: connection.profileEpoch
    }
  }

  /** Detaches the active host session if it matches this connection (and optional session id). */
  detach(connectionId: string, hostSessionId?: string): boolean {
    const session = this.active
    if (!session || session.connection.connectionId !== connectionId) return false
    if (hostSessionId !== undefined && session.hostSessionId !== hostSessionId) return false
    this.detachSession(session, 'Browser host detached', { sendCancels: false })
    return true
  }

  /** Called by domain lifecycle when a socket closes or its profile binding changes. */
  connectionClosed(connectionId: string): void {
    this.detach(connectionId)
  }

  /** Delivers a typed host response from `browser.host.respond`. */
  respond(
    connectionId: string,
    profileId: string,
    profileEpoch: number,
    params: BrowserHostRespondParams
  ): { accepted: boolean } {
    const session = this.active
    if (
      !session ||
      session.connection.connectionId !== connectionId ||
      session.connection.profileId !== profileId ||
      session.connection.profileEpoch !== profileEpoch ||
      session.hostSessionId !== params.hostSessionId
    ) {
      return { accepted: false }
    }

    const entry = this.pending.get(params.requestId)
    if (!entry || entry.hostSessionId !== params.hostSessionId) {
      this.closeAbandoned(session, params)
      return { accepted: false }
    }

    if (!params.ok) {
      this.removePending(entry)
      entry.reject(new BrowserHostTransportError(params.error.code, params.error.message))
      return { accepted: true }
    }

    // The RPC boundary already validates the payload. Match it to this request.
    const result = params.result
    this.removePending(entry)
    if (entry.accept(result)) entry.resolve(result)
    else entry.reject(new BrowserHostTransportError('host_error', 'Browser host returned an unrelated response'))
    return { accepted: true }
  }

  /** A tab main opened for a request this side gave up on: nobody would ever use or list it, so it closes. */
  private closeAbandoned(session: ActiveHostSession, params: BrowserHostRespondParams): void {
    const threadId = this.abandonedOpens.get(params.requestId)
    if (threadId === undefined) return
    this.abandonedOpens.delete(params.requestId)
    if (!params.ok || !('tab' in params.result) || params.result.tab.threadId !== threadId) return
    const tabId = params.result.tab.id
    if (!isValidBrowserTabId(tabId)) return
    void this.dispatchRequest(session, 'closeTab', { threadId, tabId }, {}, {
      accept: (r) => 'closed' in r && r.closed.tabId === tabId
    }).catch(() => undefined)
  }

  /** Selection hints never open or focus a tab and are not replayed as requests. */
  publishTarget(threadId: string, tabId: string | null, homeThreadId?: string): void {
    const session = this.active
    if (!session) return
    void session.connection.emit({
      kind: 'target', hostSessionId: session.hostSessionId, threadId, tabId,
      ...(homeThreadId && homeThreadId !== threadId ? { homeThreadId } : {})
    }).catch(() => {})
  }

  /** Last known live tabs reported by the host (synchronous read for summaries). */
  cachedTabs(): readonly BrowserHostLiveTab[] {
    return this.liveTabs.map((tab) => ({ ...tab }))
  }

  /** Subscribes to immediate notifications when a person closes a tab in the desktop app. */
  onPersonClosedTab(listener: (event: { threadId: string; tabId: string; runId: string | null }) => void): () => void {
    this.personClosedListeners.add(listener)
    return () => this.personClosedListeners.delete(listener)
  }

  /** Subscribes to tabs a person takes or goes on using, on this computer or another device. */
  onPersonTookTab(listener: (tabId: string) => void): () => void {
    this.personTookListeners.add(listener)
    return () => this.personTookListeners.delete(listener)
  }

  /** Whether a phone or another computer is watching the tab now. */
  watched(tabId: string): boolean {
    return Date.now() - (this.watchedAt.get(tabId) ?? -Infinity) < WATCHED_MS
  }

  /** Marks `tabId` closed and tells listeners (e.g. `AgentBrowser`) a person closed it, from desktop or another device. */
  notifyPersonClosed(threadId: string, tabId: string, runId?: string | null): void {
    const control = this.controls.get(tabId)
    const state = control?.current
    const resolvedRunId = runId !== undefined ? runId : state
      ? (state.kind === 'agent' || state.kind === 'asked' ? state.runId
        : state.kind === 'human' || state.kind === 'paused' ? state.interrupted : null)
      : null
    this.liveTabs = this.liveTabs.filter((tab) => tab.id !== tabId)
    for (const listener of this.personClosedListeners) {
      try {
        listener({ threadId, tabId, runId: resolvedRunId })
      } catch {
        // A listener failure must not break control acknowledgement.
      }
    }
    control?.close()
    // Tabs its page opened may have closed with it.
    void this.listTabs().catch(() => {})
  }

  /** Who controls `id` as main may know it: never a run id or another device's connection. */
  describeControl(id: string, control: TabControl): BrowserHostTabControl {
    const state = control.current
    if (state.kind === 'human') {
      const person = { tabId: id, epoch: state.epoch, holder: 'person' as const, ...(state.interrupted !== null ? { interrupted: true as const } : {}) }
      for (const [lease, controller] of this.leases)
        if (controller.signal === state.connection) return { ...person, lease }
      return person
    }
    if (state.kind === 'asked') return { tabId: id, epoch: state.epoch, holder: 'asked', asks: state.reason }
    return { tabId: id, epoch: state.epoch, holder: state.kind }
  }

  /** Current human-handoff ask text on `tabId`, if the tab has an open ask (even while a person holds it). */
  askOf(tabId: string): { epoch: number; asks: string } | undefined {
    const control = this.controls.get(tabId)
    const ask = control?.openAsk
    return control && ask ? { epoch: control.current.epoch, asks: ask.reason } : undefined
  }

  /** Tells the host each control change, so its desktop surfaces block local input while someone else holds the tab. */
  private publishControl(id: string, control: TabControl): void {
    const session = this.active
    if (!session || session.connection.lifetime.aborted) return
    void session.connection.emit({ kind: 'control', hostSessionId: session.hostSessionId, ...this.describeControl(id, control) }).catch((error: unknown) => {
      // The connection takes only a few messages at once, and many tabs may change together: this one is told again, as it is then.
      if (error instanceof DomainRpcError && error.code === 'resource_limit') setTimeout(() => this.publishControl(id, control), CONTROL_RETRY_MS).unref()
    })
  }

  /**
   * A person at one of this host's desktop surfaces (`lease`) takes a tab of `threadId` over or hands it back, at the
   * epoch the surface showed; or uses a page nobody keeps them off (`used`); or the surface went away (`end`), which
   * leaves a run it interrupted paused until a person hands it back. Only the live host connection of this profile
   * reaches it, and only for a live tab of that thread.
   */
  async desktopControl(
    connectionId: string,
    profileId: string,
    profileEpoch: number,
    params: BrowserHostControlParams
  ): Promise<BrowserHostControlResult> {
    const session = this.active
    const current = () => this.active === session && !!session && session.connection.connectionId === connectionId &&
      session.connection.profileId === profileId && session.connection.profileEpoch === profileEpoch &&
      session.hostSessionId === params.hostSessionId && !session.connection.lifetime.aborted
    if (!current()) throw new DomainRpcError('connection_closed', 'The browser host session changed')
    if (params.op === 'gone') {
      await this.listTabs()
      return {}
    }
    if (params.op === 'end') {
      const lease = this.leases.get(params.lease)
      this.leases.delete(params.lease)
      this.endedLeases.add(params.lease)
      if (this.endedLeases.size > MAX_ENDED_LEASES) this.endedLeases.delete(this.endedLeases.values().next().value as string)
      lease?.abort()
      return {}
    }
    const ended = () => {
      if (this.endedLeases.has(params.lease)) throw new DomainRpcError('connection_closed', 'This window no longer holds the browser')
    }
    ended()
    let thread: BrowserThreadFacts
    try {
      thread = this.authorizeLocalThread(params.threadId)
    } catch (error) {
      throw new DomainRpcError('forbidden', error instanceof Error ? error.message : 'Thread not found')
    }
    if (params.op === 'open') {
      try {
        await this.eraseWaiting(params.threadId, browserSessionOf(thread))
      } catch (error) {
        throw new DomainRpcError('browser_refused', `This browser's old data could not be erased, so no tab opened: ${error instanceof Error ? error.message : 'try again'}`)
      }
      if (!current()) throw new DomainRpcError('connection_closed', 'The browser host session changed')
      const downloadDir = this.downloadDirOf?.(params.threadId, browserSessionOf(thread))
      return downloadDir ? { downloadDir } : {}
    }
    if (params.op === 'closed') {
      const known = this.liveTabs.find((tab) => tab.id === params.tabId)
      if (known && known.threadId !== params.threadId) {
        throw new DomainRpcError('forbidden', 'Browser tab is not in this thread')
      }
      this.notifyPersonClosed(params.threadId, params.tabId)
      return {}
    }
    const tabs = await this.readTabs()
    if (!current()) throw new DomainRpcError('connection_closed', 'The browser host session changed')
    // The surface may have ended while the tab list was read.
    ended()
    const tab = tabs.find((entry) => entry.id === params.tabId && entry.threadId === params.threadId)
    if (!tab) throw new DomainRpcError('forbidden', 'Browser tab is not in this thread')
    if (params.op === 'used') {
      this.controls.reconcile(tabs)
      const control = this.controls.matching(tab.id, params.documentVersion)
      if (!control) throw new DomainRpcError('conflict', 'The page changed')
      control.page.touched = true
      if (control.current.kind === 'idle') control.takeOver(this.lease(params.lease), control.current.epoch)
      return { control: this.describeControl(tab.id, control) }
    }
    // The desktop already sees the live document. A navigation first noticed by this list advances
    // the epoch. Accept that advance only for the document clicked and the unchanged prior holder.
    const before = this.controls.get(tab.id)
    const sameHolder = before?.current.epoch === params.epoch
    this.controls.reconcile(tabs)
    if (!before || !sameHolder || tab.documentVersion !== params.documentVersion ||
        this.controls.matching(tab.id, params.documentVersion) !== before) {
      throw new DomainRpcError('conflict', 'The tab changed. Observe it again.')
    }
    const control = before
    const epoch = control.current.epoch
    try {
      if (params.op === 'take') control.takeOver(this.lease(params.lease), epoch)
      else if (control.current.kind === 'asked') control.resume(epoch)
      else {
        const lease = this.leases.get(params.lease)
        if (!lease) throw new Error('Take over this tab first')
        control.handBack(lease.signal, epoch)
      }
    } catch (error) {
      throw new DomainRpcError('conflict', error instanceof Error ? error.message : 'The tab changed', { control: this.describeControl(tab.id, control) })
    }
    return { control: this.describeControl(tab.id, control) }
  }

  /** The connection a desktop surface holds its tabs by, begun with its first. */
  private lease(id: string): AbortSignal {
    let lease = this.leases.get(id)
    if (!lease) {
      if (this.leases.size >= MAX_DESKTOP_LEASES) throw new DomainRpcError('conflict', 'Too many browser surfaces')
      lease = new AbortController()
      this.leases.set(id, lease)
    }
    return lease.signal
  }

  /** Requests the host's current live tabs for this profile. */
  async listTabs(options: BrowserHostRequestOptions = {}): Promise<BrowserHostLiveTab[]> {
    const tabs = await this.readTabs(options)
    this.controls.reconcile(tabs)
    return tabs
  }

  /** Live tabs visible to `callerThreadId`: its own thread's, or all live non-private tabs of its live bot. */
  async visibleTabs(callerThreadId: string, options: BrowserHostRequestOptions = {}): Promise<BrowserHostLiveTab[]> {
    const caller = this.authorizeLocalThread(callerThreadId)
    const tabs = await this.listTabs(options)
    return tabs.filter((tab) => this.sameBrowser(caller, tab.threadId))
  }

  private async readTabs(options: BrowserHostRequestOptions = {}): Promise<BrowserHostLiveTab[]> {
    const result = await this.dispatchRequest(
      this.requireActiveSession(),
      'listTabs',
      {},
      options,
      { accept: (r) => 'tabs' in r }
    )
    this.liveTabs = result.tabs.map((tab) => ({ ...tab }))
    for (const id of this.watchedAt.keys()) if (!result.tabs.some((tab) => tab.id === id)) this.watchedAt.delete(id)
    return result.tabs
  }

  /**
   * Authorizes `threadId` in this profile and requests Electron main to open a hidden tab for it.
   * Never queues across disconnects or replays on reconnect.
   */
  async openTab(threadId: string, options: BrowserHostOpenTabOptions): Promise<BrowserHostLiveTab> {
    const { url, openedBy } = options
    if (url !== undefined && (typeof url !== 'string' || url.length > BROWSER_HOST_MAX_URL_LENGTH || !isWebUrl(url))) {
      throw new BrowserHostTransportError('invalid_request', 'Only web addresses open in the browser')
    }
    const thread = this.authorizeLocalThread(threadId)
    const session = browserSessionOf(thread)
    const ownerThread = this.ownerThreadOf(thread)
    if (ownerThread !== threadId) {
      const home = this.authorizeLocalThread(ownerThread)
      if (home.localOnly || home.ownerBot?.botId !== thread.ownerBot?.botId) {
        throw new BrowserHostTransportError('unauthorized_thread', 'Thread cannot open tabs in another browser')
      }
    }
    const erasing = this.eraseWaiting(ownerThread, session)
    if (erasing) await erasing
    const downloadDir = this.downloadDirOf?.(ownerThread, session)
    const params = { threadId: ownerThread, session, openedBy, ...(url ? { url } : {}), ...(downloadDir ? { downloadDir } : {}) }
    const result = await this.dispatchRequest(this.requireActiveSession(), 'openTab', params, options, {
      accept: (r) => 'tab' in r && r.tab.threadId === ownerThread
    })
    this.liveTabs = [...this.liveTabs.filter((tab) => tab.id !== result.tab.id), { ...result.tab }]
    return result.tab
  }

  /**
   * Authorizes `threadId` in this profile and requests one fresh captured frame of `tabId` on demand.
   * At most one capture may be in flight per tab; never streams or replays across disconnects. An agent's look waits for
   * the one a watching device has on its way; a device's own is refused, and it asks again.
   */
  async captureFrame(
    threadId: string,
    tabId: string,
    options: BrowserHostCaptureOptions = {}
  ): Promise<BrowserHostFrame> {
    if (!isValidBrowserTabId(tabId)) {
      throw new BrowserHostTransportError('invalid_request', 'Invalid browser tab')
    }
    this.authorizeAccess(options.callerThreadId, threadId)
    if (!options.observe) this.watchedAt.set(tabId, Date.now())
    const exclusiveKey = `capture:${tabId}`
    const before = () => this.sizing.get(tabId) ?? (options.observe ? this.inFlightKeys.get(exclusiveKey) : undefined)
    const result = await this.sendAfter(before, options.signal, () => this.dispatchRequest(
      this.requireActiveSession(),
      'captureFrame',
      { threadId, tabId, ...(options.observe ? { observe: true as const } : {}) },
      options,
      {
        accept: (r) => 'frame' in r && r.frame.threadId === threadId && r.frame.tabId === tabId,
        exclusiveKey,
        busyMessage: 'A frame capture is already in flight for this tab'
      }
    ))
    this.authorizeAccess(options.callerThreadId, threadId)
    return result.frame
  }

  /**
   * Authorizes `threadId` (and `callerThreadId` when accessing a shared bot tab) in this profile and reads bounded
   * visible page text from `tabId` without capturing a picture.
   */
  async readPage(
    threadId: string,
    tabId: string,
    options: BrowserHostRequestOptions = {}
  ): Promise<BrowserHostPageSnapshot> {
    if (!isValidBrowserTabId(tabId)) {
      throw new BrowserHostTransportError('invalid_request', 'Invalid browser tab')
    }
    this.authorizeAccess(options.callerThreadId, threadId)
    const result = await this.dispatchRequest(
      this.requireActiveSession(),
      'readPage',
      { threadId, tabId },
      options,
      {
        accept: (r) => 'page' in r && r.page.threadId === threadId && r.page.tabId === tabId,
        exclusiveKey: `read:${tabId}`,
        busyMessage: 'A page read is already in flight for this tab'
      }
    )
    this.authorizeAccess(options.callerThreadId, threadId)
    return result.page
  }

  /**
   * Authorizes `threadId` in this profile and sends one narrow typed input to `tabId` fenced by `documentVersion`.
   * Bounded to one in-flight input per tab, cancellable, and never replayed across disconnects or reconnects. Waits for
   * the tab's picture on its way: a hidden tab takes no input meanwhile.
   */
  async sendInput(
    threadId: string,
    tabId: string,
    documentVersion: number,
    input: BrowserHostInput,
    options: BrowserHostSendInputOptions = {}
  ): Promise<BrowserHostSendInputResult> {
    if (!isValidBrowserTabId(tabId)) {
      throw new BrowserHostTransportError('invalid_request', 'Invalid browser tab')
    }
    if (!isValidDocumentVersion(documentVersion)) {
      throw new BrowserHostTransportError('invalid_request', 'Invalid document version')
    }
    const parsedInput = parseBrowserHostInput(input)
    if (!parsedInput) {
      throw new BrowserHostTransportError('invalid_request', 'Invalid browser input')
    }
    const { focus, signIn, ...request } = options
    if (focus !== undefined && (parsedInput.kind !== 'text' || !isValidFocusGeneration(focus))) {
      throw new BrowserHostTransportError('invalid_request', 'A focus check goes with text only')
    }
    if (signIn !== undefined && (parsedInput.kind !== 'text' || !isSignInOrigin(signIn))) {
      throw new BrowserHostTransportError('invalid_request', 'A sign-in password goes with text and its site only')
    }
    const result = await this.sendAfter(() => this.inFlightKeys.get(`capture:${tabId}`), request.signal, () => {
      this.authorizeAccess(request.callerThreadId, threadId)
      return this.dispatchRequest(
        this.requireActiveSession(),
        'sendInput',
        { threadId, tabId, documentVersion, input: parsedInput, ...(focus !== undefined ? { focus } : {}), ...(signIn !== undefined ? { signIn } : {}) },
        request,
        {
          accept: (r) => 'input' in r && r.input.threadId === threadId && r.input.tabId === tabId,
          exclusiveKey: `input:${tabId}`,
          busyMessage: 'Input is already in flight for this tab'
        }
      )
    })
    return result.input
  }

  /** Closes one tab of an authorized thread. Gone already: nothing to do. */
  async closeTab(threadId: string, tabId: string, options: BrowserHostRequestOptions = {}): Promise<void> {
    if (!isValidBrowserTabId(tabId)) throw new BrowserHostTransportError('invalid_request', 'Invalid browser tab')
    this.authorizeAccess(options.callerThreadId, threadId)
    await this.dispatchRequest(this.requireActiveSession(), 'closeTab', { threadId, tabId }, options, {
      accept: (r) => 'closed' in r && r.closed.tabId === tabId
    })
    this.liveTabs = this.liveTabs.filter((tab) => tab.id !== tabId)
  }

  /**
   * Goes to a web address in one tab of an authorized thread, or back, forward or reloads it, on the page seen. Answers
   * whether the tab left that page: false when it objected (unsaved input).
   */
  async navigate(threadId: string, tabId: string, documentVersion: number, to: BrowserHostNavigateParams['to'], options: BrowserHostRequestOptions = {}): Promise<boolean> {
    if (!isValidBrowserTabId(tabId)) throw new BrowserHostTransportError('invalid_request', 'Invalid browser tab')
    if ('url' in to && (to.url.length > BROWSER_HOST_MAX_URL_LENGTH || !isWebUrl(to.url))) throw new BrowserHostTransportError('invalid_request', 'Only web addresses open in the browser')
    this.authorizeAccess(options.callerThreadId, threadId)
    const { navigated } = await this.dispatchRequest(this.requireActiveSession(), 'navigate', { threadId, tabId, documentVersion, to }, options, {
      accept: (r) => 'navigated' in r && r.navigated.tabId === tabId,
      exclusiveKey: `input:${tabId}`,
      busyMessage: 'Input is already in flight for this tab'
    })
    return navigated.left
  }

  /**
   * Lays `tabId` out at a holding phone's CSS size and scale, or restores desktop layout (`page: null`).
   * Serialized per tab so restoration always finishes after an earlier phone resize and before the next capture.
   */
  setPageSize(threadId: string, tabId: string, page: BrowserHostPageSize | null, options: BrowserHostRequestOptions = {}): Promise<void> {
    if (!isValidBrowserTabId(tabId)) return Promise.reject(new BrowserHostTransportError('invalid_request', 'Invalid browser tab'))
    this.authorizeLocalThread(threadId)
    const session = this.requireActiveSession()
    const previous = this.sizing.get(tabId) ?? Promise.resolve()
    const run = previous.catch(() => undefined).then(() =>
      this.dispatchRequest(session, 'setPageSize', { threadId, tabId, page }, options, {
        accept: (r) => 'sized' in r && r.sized.tabId === tabId
      })
    ).then(() => undefined)
    this.sizing.set(tabId, run)
    void run.finally(() => {
      if (this.sizing.get(tabId) === run) this.sizing.delete(tabId)
    })
    return run
  }

  /**
   * A bot's or thread's browser session ends: its tabs close now, and with `erase` its site data is erased too. An erase
   * is kept on disk first and sent whenever a desktop app is connected, until it answers that it erased it; a close with
   * no app connected has nothing to close. Never throws for want of a host.
   */
  async forgetSession(session: BrowserHostForgottenSession, options: { erase: boolean }): Promise<void> {
    if (options.erase) this.queueForgotten(session)
    if (!this.attached) return
    try {
      if (options.erase) {
        // An erase already on its way was sent before this delete: this one is sent after it, never merged into it.
        await this.erasing.get(forgottenKey(session))?.catch(() => undefined)
        await this.eraseQueued(session)
        return
      }
      await this.dispatchRequest(this.requireActiveSession(), 'forgetSession', { session, erase: false }, {}, {
        accept: (r) => 'forgotten' in r
      })
    } catch {
      // Kept for the next connection when it is an erase; a close is moot once the app is gone.
    }
  }

  /**
   * Data a delete left goes before any page opens on it: every way a tab opens in a bot's or thread's partition (an
   * agent's `openTab`, the desktop panel's `open` control; a page's own new tab needs an open tab there already) waits
   * here. An erase still waiting is sent now and must answer erased; a failed one throws, so nothing opens. Undefined
   * when none waits, so an open with nothing to erase goes out in the same turn.
   */
  private eraseWaiting(threadId: string, session: ReturnType<typeof browserSessionOf>): Promise<void> | undefined {
    const forgotten: BrowserHostForgottenSession = session.kind === 'bot' ? { kind: 'bot', botId: session.botId } : { kind: 'thread', threadId }
    const waiting = () => this.erasing.has(forgottenKey(forgotten)) || this.isQueued(forgotten)
    if (!waiting()) return undefined
    return (async () => { while (waiting()) await this.eraseQueued(forgotten) })()
  }

  /**
   * Sends the queued erase of `session`, or joins the one already on its way, so it is never sent twice at once. Its
   * entry leaves the queue only when the app answers erased, and only if no newer delete queued it again meanwhile.
   */
  private eraseQueued(session: BrowserHostForgottenSession): Promise<void> {
    const key = forgottenKey(session)
    const running = this.erasing.get(key)
    if (running) return running
    const generation = this.forgetGeneration.get(key) ?? 0
    const erase = (async () => {
      await this.dispatchRequest(this.requireActiveSession(), 'forgetSession', { session, erase: true }, {}, {
        accept: (r) => 'forgotten' in r
      })
      if ((this.forgetGeneration.get(key) ?? 0) === generation) this.unqueueForgotten(session)
    })()
    this.erasing.set(key, erase)
    void erase.finally(() => { if (this.erasing.get(key) === erase) this.erasing.delete(key) }).catch(() => undefined)
    return erase
  }

  private isQueued(session: BrowserHostForgottenSession): boolean {
    return this.readForgotten().some((entry) => sameForgotten(entry, session))
  }

  /** The sessions still to erase (tests). */
  pendingForgotten(): readonly BrowserHostForgottenSession[] {
    return [...this.readForgotten()]
  }

  private drainForgotten(): Promise<void> {
    this.draining ??= (async () => {
      try {
        for (const session of [...this.readForgotten()]) {
          if (!this.attached) return
          // Erased meanwhile (a tab opened in it sent its erase first): never again, or it would take the new tab's data.
          if (!this.isQueued(session)) continue
          await this.eraseQueued(session).catch(() => undefined)
        }
      } finally {
        this.draining = undefined
      }
    })()
    return this.draining
  }

  private readForgotten(): BrowserHostForgottenSession[] {
    if (this.forgetQueue) return this.forgetQueue
    let read: unknown = []
    if (this.forgetQueueFile) {
      try { read = JSON.parse(readFileSync(this.forgetQueueFile, 'utf8')) } catch { read = [] }
    }
    this.forgetQueue = Array.isArray(read) ? read.filter(isForgottenSession) : []
    return this.forgetQueue
  }

  private queueForgotten(session: BrowserHostForgottenSession): void {
    const key = forgottenKey(session)
    this.forgetGeneration.set(key, (this.forgetGeneration.get(key) ?? 0) + 1)
    const queue = this.readForgotten()
    if (queue.some((entry) => sameForgotten(entry, session))) return
    this.writeForgotten([...queue, session])
  }

  private unqueueForgotten(session: BrowserHostForgottenSession): void {
    this.writeForgotten(this.readForgotten().filter((entry) => !sameForgotten(entry, session)))
  }

  /** Saved first, then kept in memory; a failed write throws, so nothing is believed queued that is not. */
  private writeForgotten(queue: BrowserHostForgottenSession[]): void {
    if (this.forgetQueueFile) {
      mkdirSync(dirname(this.forgetQueueFile), { recursive: true })
      writeFileSync(`${this.forgetQueueFile}.tmp`, JSON.stringify(queue), 'utf8')
      renameSync(`${this.forgetQueueFile}.tmp`, this.forgetQueueFile)
    }
    this.forgetQueue = queue
  }

  private authorizeLocalThread(threadId: string): BrowserThreadFacts {
    if (!isValidLocalThreadId(threadId)) throw new BrowserHostTransportError('unauthorized_thread', 'Invalid thread')
    const thread = this.authorizeThread(threadId)
    if (!thread || thread.id !== threadId) throw new BrowserHostTransportError('unauthorized_thread', 'Thread not found')
    const refusal = browserThreadRefusal(thread)
    if (refusal) throw new BrowserHostTransportError('unauthorized_thread', refusal)
    return thread
  }

  /**
   * Re-checks access on every frame capture, page read, and input call (including delivery). When a caller thread
   * differs from the tab's owning thread, both must be live, local, non-archived, non-private threads of the exact
   * same live bot — never inferred from cookies.
   */
  private authorizeAccess(callerThreadId: string | undefined, tabThreadId: string): void {
    this.authorizeLocalThread(tabThreadId)
    if (callerThreadId === undefined || callerThreadId === tabThreadId) return
    const caller = this.authorizeLocalThread(callerThreadId)
    if (!this.sameBrowser(caller, tabThreadId)) {
      throw new BrowserHostTransportError('unauthorized_thread', 'Browser tab is not in this browser')
    }
  }

  private sameBrowser(caller: BrowserThreadFacts, tabThreadId: string): boolean {
    if (tabThreadId === caller.id) return true
    if (!caller.ownerBot || caller.localOnly) return false
    const tabThread = this.authorizeThread(tabThreadId)
    if (!tabThread || tabThread.id !== tabThreadId || browserThreadRefusal(tabThread) || tabThread.localOnly) return false
    return tabThread.ownerBot?.botId === caller.ownerBot.botId
  }

  private ownerThreadOf(thread: BrowserThreadFacts): string {
    const home = thread.ownerBot?.homeThreadId
    if (!home || home === thread.id || thread.localOnly) return thread.id
    return home
  }

  /** Shuts down the transport for this profile, cancelling all pending work. */
  shutdown(): void {
    this.shutDown = true
    if (this.active) {
      this.detachSession(this.active, 'Browser host transport shut down', { sendCancels: true })
    }
  }

  private requireActiveSession(): ActiveHostSession {
    if (this.shutDown || !this.active || this.active.connection.lifetime.aborted) {
      throw new BrowserHostTransportError('no_host', 'No local browser host is connected for this profile')
    }
    return this.active
  }

  /**
   * Sends once `next` has nothing left to wait for, or `signal` aborted (`send` then says so). Each wait ends by itself,
   * at its request's timeout at the latest. Nothing comes between the last look and the send, so two that wait never both go.
   */
  private async sendAfter<T>(next: () => Promise<unknown> | undefined, signal: AbortSignal | undefined, send: () => Promise<T>): Promise<T> {
    for (let work = next(); work && !signal?.aborted; work = next()) await untilAborted(work, signal).catch(() => undefined)
    return send()
  }

  private dispatchRequest<Op extends BrowserHostOp>(
    session: ActiveHostSession,
    op: Op,
    params: BrowserHostRequestMap[Op]['params'],
    options: BrowserHostRequestOptions,
    guard: {
      accept: (result: BrowserHostResult) => boolean
      exclusiveKey?: string
      busyMessage?: string
    }
  ): Promise<BrowserHostRequestMap[Op]['result']> {
    const timeoutMs = asPositiveMs(options.timeoutMs, this.defaultTimeoutMs)
    if (this.shutDown || this.active !== session || session.connection.lifetime.aborted) {
      return Promise.reject(
        new BrowserHostTransportError('no_host', 'No local browser host is connected for this profile')
      )
    }
    if (options.signal?.aborted) {
      return Promise.reject(new BrowserHostTransportError('cancelled', 'Browser host request was cancelled'))
    }
    if (guard.exclusiveKey && this.inFlightKeys.has(guard.exclusiveKey)) {
      return Promise.reject(
        new BrowserHostTransportError('busy', guard.busyMessage ?? 'A conflicting browser host request is already in flight')
      )
    }
    const requestId = `br_${randomBytes(12).toString('base64url')}`
    const emitAbort = new AbortController()

    return new Promise<BrowserHostRequestMap[Op]['result']>((resolve, reject) => {
      const cancelRequest = (code: BrowserHostErrorCode, message: string, reason: string): void => {
        if (this.pending.get(requestId) !== entry) return
        const sent = !entry.send
        entry.emitAbort.abort()
        if (sent && op === 'openTab') {
          this.abandonedOpens.set(requestId, (params as BrowserHostRequestMap['openTab']['params']).threadId)
          // Bounded: an answer that never comes leaves nothing behind for long.
          if (this.abandonedOpens.size > 64) this.abandonedOpens.delete(this.abandonedOpens.keys().next().value!)
        }
        // Told before the next one takes its place, so the host never has more than it runs at once.
        if (sent) this.sendBestEffortCancel(session, requestId, reason)
        this.removePending(entry)
        reject(new BrowserHostTransportError(code, message))
      }

      const onSignalAbort = (): void => {
        cancelRequest('cancelled', 'Browser host request was cancelled', 'cancelled')
      }

      const timer = setTimeout(() => {
        cancelRequest('timeout', `Browser host ${op} timed out`, 'timeout')
      }, timeoutMs)

      if (options.signal) {
        options.signal.addEventListener('abort', onSignalAbort, { once: true })
      }

      const entry: PendingRequest = {
        requestId,
        hostSessionId: session.hostSessionId,
        op,
        accept: guard.accept,
        ...(guard.exclusiveKey ? { exclusiveKey: guard.exclusiveKey } : {}),
        timer,
        emitAbort,
        ...(options.signal
          ? { cleanupSignal: () => options.signal?.removeEventListener('abort', onSignalAbort) }
          : {}),
        resolve: (value) => resolve(value as BrowserHostRequestMap[Op]['result']),
        reject,
        send: () => this.emitRequest(session, entry, message)
      }
      const message = {
        kind: 'request',
        hostSessionId: session.hostSessionId,
        requestId,
        op,
        params
      } as BrowserHostDownstreamMessage

      this.pending.set(requestId, entry)
      if (entry.exclusiveKey) this.inFlightKeys.set(entry.exclusiveKey, new Promise((free) => { entry.freed = free }))
      this.sendWaiting()
    })
  }

  /** Sends the requests that wait, oldest first, while the host may be given more. */
  private sendWaiting(): void {
    // The ones of a host that is gone end with it (`detachSession`).
    if (!this.active) return
    const waiting = [...this.pending.values()].filter((entry) => entry.send)
    const free = this.maxPendingRequests - (this.pending.size - waiting.length)
    for (const entry of waiting.slice(0, Math.max(0, free))) {
      const { send } = entry
      entry.send = undefined
      send!()
    }
  }

  private emitRequest(session: ActiveHostSession, entry: PendingRequest, message: BrowserHostDownstreamMessage): void {
    void session.connection.emit(message, entry.emitAbort.signal).catch((error: unknown) => {
      if (this.pending.get(entry.requestId) !== entry) return
      this.removePending(entry)
      if (error instanceof DomainRpcError && error.code === 'resource_limit') {
        entry.reject(new BrowserHostTransportError('busy', 'Browser host transport is busy'))
        return
      }
      if (error instanceof DomainRpcError && error.code === 'connection_closed') {
        if (this.active === session) {
          this.detachSession(session, 'Browser host connection closed', { sendCancels: false })
        }
        entry.reject(new BrowserHostTransportError('host_disconnected', 'Browser host connection closed'))
        return
      }
      entry.reject(
        new BrowserHostTransportError(
          'host_disconnected',
          error instanceof Error ? error.message : 'Browser host delivery failed'
        )
      )
    })
  }

  private removePending(entry: PendingRequest): void {
    if (this.pending.get(entry.requestId) === entry) {
      this.pending.delete(entry.requestId)
    }
    if (entry.exclusiveKey) this.inFlightKeys.delete(entry.exclusiveKey)
    entry.freed?.()
    clearTimeout(entry.timer)
    entry.cleanupSignal?.()
    this.sendWaiting()
  }

  private sendBestEffortCancel(session: ActiveHostSession, requestId: string, reason: string): void {
    if (session.connection.lifetime.aborted) return
    void session.connection
      .emit({
        kind: 'cancel',
        hostSessionId: session.hostSessionId,
        requestId,
        reason
      })
      .catch(() => undefined)
  }

  private detachSession(
    session: ActiveHostSession,
    reason: string,
    opts: { sendCancels: boolean }
  ): void {
    if (this.active !== session) return
    this.active = null
    // Its desktop surfaces are gone with it: a run a person there interrupted stays paused.
    for (const lease of this.leases.values()) lease.abort()
    this.leases.clear()
    // A newer host session checks its own `hostSessionId`; nothing of this one can reach it.
    this.endedLeases.clear()
    this.liveTabs = []
    this.controls.reconcile([])
    session.connection.lifetime.removeEventListener('abort', session.onLifetimeAbort)

    const disconnectError = new BrowserHostTransportError('host_disconnected', reason)
    for (const entry of [...this.pending.values()]) {
      if (entry.hostSessionId !== session.hostSessionId) continue
      this.removePending(entry)
      entry.emitAbort.abort()
      if (opts.sendCancels && !entry.send) this.sendBestEffortCancel(session, entry.requestId, 'disconnected')
      entry.reject(disconnectError)
    }
  }
}

function isForgottenSession(value: unknown): value is BrowserHostForgottenSession {
  if (!value || typeof value !== 'object') return false
  const entry = value as Record<string, unknown>
  return (entry.kind === 'bot' && isValidLocalThreadId(entry.botId)) || (entry.kind === 'thread' && isValidLocalThreadId(entry.threadId))
}

function forgottenKey(session: BrowserHostForgottenSession): string {
  return session.kind === 'bot' ? `bot:${session.botId}` : `thread:${session.threadId}`
}

function sameForgotten(a: BrowserHostForgottenSession, b: BrowserHostForgottenSession): boolean {
  return a.kind === 'bot' ? b.kind === 'bot' && a.botId === b.botId : b.kind === 'thread' && a.threadId === b.threadId
}
