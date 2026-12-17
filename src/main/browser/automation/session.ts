import { randomUUID } from 'node:crypto'
import type { GuestKeyboardFocusScope } from './guestHandle'
import type {
  BrowserAction,
  BrowserActionRequest,
  BrowserActionResult,
  BrowserElement,
  BrowserLifecycle,
  BrowserObservation,
  BrowserResolvedArtifact,
  BrowserSessionRecord,
  BrowserTab,
  BrowserTarget,
  BrowserWaitCondition,
  BrowserWorkerRequest
} from '../../../shared/browser/types'
import { browserTakeoverMessage } from '../../../shared/browser/types'
import { AGENT_CURSOR_GLIDE_MS, agentCursorFor, type BrowserAgentCursor } from '../../../shared/browser/agentCursor'
import { imagePointToViewport } from '../../../shared/browser/geometry'
import { browserNavigationUrl, validateBrowserActionRequest, validateBrowserWait } from '../../../shared/browser/validation'
import type { BrowserArtifactPort, BrowserJournalPort } from '../../../mms/browser/ports'
import { CdpDisconnectedError } from '../../../browser-worker/cdp/connection'
import type { CdpCommandOptions, CdpTransport } from '../../../browser-worker/cdp/transport'
import { BrowserWorkerError, fail, isBrowserWorkerError } from '../../../browser-worker/errors'
import { prepareActionableTarget, readFilledText, type ActionableTarget } from '../../../browser-worker/action/actionability'
import { dispatchAction, isFileInputTarget, waitForLoad, type ActionDispatched } from '../../../browser-worker/action/dispatch'
import { watchAgentChoosers, withChooserGuidance, type AgentChooserWatch } from '../../../browser-worker/action/fileChooser'
import { actionOutcome, fillReadBack, UNCHECKED_ACTION_MESSAGE } from '../../../browser-worker/action/outcome'
import { parseBotBrowserPartition } from '../../../shared/browser/botTabs'
import { collectStructuredObservation, MAX_OBSERVATION_ELEMENTS, readViewportScroll, type ObservationCandidate, type ObservationMatch, type ViewportScroll } from '../../../browser-worker/observation/collect'
import { NO_PROGRESS_MESSAGE, RepeatedActionTracker, sameDocumentUrl, unknownEffectCode } from '../../../browser-worker/session/progress'
import { captureViewportScreenshot } from '../../../browser-worker/observation/screenshot'
import { BrowserReferenceStore, type ObservedNode, type ReferenceIdentity } from '../../../browser-worker/observation/ReferenceStore'
import { boundText, nowIso, optionalBoolean, optionalString, requiredId, sanitizeUrl, sleep } from '../../../browser-worker/util'
import type { AttachedControlState, AttachedUiTabId } from '../../../shared/browser/attached'
import { ElectronDebuggerTransport, type DebuggerTransportOptions } from './debuggerTransport'
import type { TrustedGuestRecord } from './registry'
import { TrustedGuestRegistry } from './registry'
import { TabActivity, type UserInputKind } from './tabActivity'
import { AttachedTabViewer, keyboardInput, WINDOW_HIDDEN } from './tabViewer'
import { pictureSpot } from '../../../browser-worker/session/humanInput'
import { validateBrowserHumanInput } from '../../../shared/browser/validation'
import type { BrowserHumanInputResult } from '../../../shared/browser/types'

/** How long an agent waits, one step after another, for the person to finish with a tab (15.5 s in all). */
export const CONFLICT_BACKOFF_MS: readonly number[] = [500, 1_000, 2_000, 4_000, 8_000]

/** The agent gave way to the person and should stop trying for this tab. */
export const USER_CONFLICT_MESSAGE = 'The person is actively using this browser tab, so you gave way. Do not keep trying to use it: wrap up what you were about to do (say what you would have done in the browser) and end your turn.'
/** A second conflict in the same turn: no more waiting. */
export const USER_CONFLICT_REPEAT_MESSAGE = 'The person is still actively using this browser tab. Stop using the browser for the rest of this turn: tell them what you were about to do and end your turn.'

const PREEMPTED = 'preempted'

/**
 * A step the person's input stopped before any of its input or navigation reached the page. It is the one failure
 * `exclusive` runs again: anything else, and anything stopped after its input was sent, is never repeated.
 */
class PreemptedBeforeDispatch extends BrowserWorkerError {
  constructor() { super('cancelled', 'The person started using the tab before this step reached the page') }
}

/** The CDP input commands, by the kind of input event they raise in the page (`TabActivity.beginSynthetic`). */
function inputKindOf(method: string, params?: Record<string, unknown>): UserInputKind | undefined {
  if (method === 'Input.dispatchMouseEvent') return params?.type === 'mouseWheel' ? 'wheel' : 'pointer'
  if (method === 'Input.dispatchTouchEvent' || method === 'Input.emulateTouchFromMouseEvent') return 'pointer'
  if (method === 'Input.synthesizeScrollGesture') return 'wheel'
  if (method === 'Input.dispatchKeyEvent' || method === 'Input.insertText' || method === 'Input.imeSetComposition') return 'key'
  return undefined
}

/** The actions that type into the page: they take the window's keyboard focus while they run. */
const KEYBOARD_ACTIONS: ReadonlySet<string> = new Set(['fill', 'type', 'key'])

/**
 * The turns that gave way to the person (`USER_CONFLICT_MESSAGE`), kept apart from any one session: a session that
 * failed to open, or a step that worked in another tab, does not forget it. A new turn starts afresh.
 */
export class ConflictBreaker {
  private readonly turns = new Set<string>()
  constructor(private readonly limit = 512) {}
  gaveWay(turn: string): boolean { return this.turns.has(turn) }
  record(turn: string): void {
    this.turns.delete(turn)
    this.turns.add(turn)
    while (this.turns.size > this.limit) this.turns.delete(this.turns.values().next().value!)
  }
}

/** A tab's CDP that tells its activity which kind of input the agent sends while each input command runs. */
function syntheticInput(cdp: CdpTransport, activity: TabActivity): CdpTransport {
  return {
    get connected() { return cdp.connected },
    send: async <T = unknown>(method: string, params?: Record<string, unknown>, options?: CdpCommandOptions): Promise<T> => {
      const kind = inputKindOf(method, params)
      const release = kind ? activity.beginSynthetic(kind) : undefined
      try { return await cdp.send<T>(method, params, options) }
      finally { release?.() }
    },
    on: (event, listener) => cdp.on(event, listener),
    off: (event, listener) => cdp.off(event, listener)
  }
}

/**
 * What a session sees of its window's other tabs (`browser_tabs`). A thread's agent sees the tabs of its thread and the
 * tabs kept in every thread; never another thread's.
 */
export interface AttachedTabsPort {
  /** The uiTabIds this thread's agent may see; with `ownOnly`, only the thread's own tabs, never those kept in every thread. */
  visible(threadId: string, ownOnly?: boolean): AttachedUiTabId[]
  /** Binds a tab to the thread for automation and returns its trusted guest. Refuses another thread's tab or another session's. */
  claim(uiTabId: AttachedUiTabId, threadId: string, sessionId: string, ownOnly?: boolean): TrustedGuestRecord
  /** Whether another live session drives the tab (claimed it or is stepping in it); listing a tab never counts. */
  drivenByOther(uiTabId: AttachedUiTabId, sessionId: string): boolean
  /**
   * Whether a live session other than another run of `threadId`'s agent drives the tab: another thread's, one a person
   * holds, or the owner's own session on a bot's tab.
   */
  drivenByOtherThanOwnRuns?(uiTabId: AttachedUiTabId, sessionId: string, threadId: string): boolean
  /** Whether the tab is a tab of the bot whose home thread is `threadId`, which its owner has not taken back. */
  ownBotTab?(uiTabId: AttachedUiTabId, threadId: string): boolean
  /** Asks the window for a new tab of the thread; resolves once it is registered. */
  open(input: { threadId: string; activate: boolean }, signal?: AbortSignal): Promise<AttachedUiTabId>
  /**
   * Whether an agent of the thread opened the tab (and it is still the thread's): only such a tab may be closed by one.
   * `botOwnsAll`: an explicit close, where any tab of the bot's own browser (home thread `threadId`) is the bot's.
   */
  closable(uiTabId: AttachedUiTabId, threadId: string, botOwnsAll?: boolean): boolean
  /** Whether the person is using another tab of the window (typing in it, its address bar or the picker): typing elsewhere would take their focus. */
  personBusyElsewhere(uiTabId: AttachedUiTabId): boolean
  /** Asks the window to close a tab. */
  close(uiTabId: AttachedUiTabId): void
  /** Commands for the session go through another tab from now on (its first tab is closing). */
  reanchor(sessionId: string, uiTabId: AttachedUiTabId): void
  /** Whether the person is using any tab of the window: a new agent tab then opens behind it. */
  anyUserActive(): boolean
  /** The thread's own tab the window shows for it, if it reported one: the session moves to it at a new turn. */
  front?(threadId: string): AttachedUiTabId | undefined
}

/**
 * The window's check of an upload's staged copies (`AttachedBrowserHost`): each must be a plain file of the size MMS
 * staged, whose real path lies in the session's uploads folder under the tab's artifact root. It returns the copies with
 * their real paths, the only paths the page is given.
 */
export interface AttachedUploadPort {
  verify(input: { profileId: string; sessionId: string; artifacts: readonly BrowserResolvedArtifact[] }): Promise<BrowserResolvedArtifact[]>
}

export interface AttachedPageSessionConfig {
  profileId: string
  profileEpoch: string
  uiTabId: AttachedUiTabId
  threadId: string
  runId?: string
  journal: BrowserJournalPort
  artifacts?: BrowserArtifactPort
  /** Checks an upload's staged copies (`AttachedUploadPort`); without it the session refuses uploads. */
  uploads?: AttachedUploadPort
  browserVersion?: string
  clock?: () => Date
  interceptCommand?: DebuggerTransportOptions['interceptCommand']
  onControlStateChange?: (state: AttachedControlState) => void
  /**
   * Where the agent is about to act (`agentCursor.ts`): drawn over the tab by its window, never in
   * the page. True when a window shows it: only then does the cursor glide before the input.
   */
  onAgentCursor?: (event: { uiTabId: AttachedUiTabId; cursor: BrowserAgentCursor }) => boolean
  /** Who is using each tab (`TabActivity`). */
  activityFor?: (uiTabId: AttachedUiTabId) => TabActivity
  /** The window's other tabs; without it the session has its one tab. */
  tabs?: AttachedTabsPort
  /** A run without a person's tree grant (an editor try-run, an app-started workflow): its thread's own tabs only. */
  ownThreadOnly?: boolean
  /** The turns that gave way to the person, shared by the window's sessions. */
  conflicts?: ConflictBreaker
  /** The wait between tries while the person uses a tab (tests shorten it). */
  conflictBackoffMs?: readonly number[]
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>
}

interface TabState {
  publicId: string
  url: string
  title: string
  documentId: string
  loaderId: string
  frameId: string
  /** The last full navigation that replaced the document, and which signal reported it first (`invalidateDocument`). */
  lastNavigation?: { url: string; source: 'cdp' | 'guest'; at: number }
  /** Counts the tab's navigations, hash routes included: a screenshot taken across one has no known geometry. */
  routeSeq: number
}

/** A full navigation reported by one signal is the same one the other reports within this time. */
const NAVIGATION_DEDUPE_MS = 2_000
/**
 * A tab whose debugger left keeps failing to take it again (a hung renderer): after this many tries in a row the session
 * ends, so each later call fails at once instead of waiting out the attach commands' timeouts again.
 */
const MAX_REATTACH_FAILURES = 3

/** The actions that load a page in the tab. */
const NAVIGATING_ACTIONS: ReadonlySet<string> = new Set(['navigate', 'reload', 'back', 'forward'])

/** One in-app tab the session knows: its guest, and the debugger attached to it once the session uses it. */
interface SessionTab {
  readonly uiTabId: AttachedUiTabId
  guest: TrustedGuestRecord
  readonly state: TabState
  readonly activity: TabActivity
  transport: ElectronDebuggerTransport | null
  stopNav: (() => void) | null
  attached: boolean
  /** The session drives this tab: its first tab, or one it switched to, opened, or named in a call. A listed tab is only known. */
  claimed: boolean
  /** Aborted when the session forgets the tab: a step waiting for it stops at once. */
  readonly gone: AbortController
  /** A person's view of the tab from another computer or a phone (`frame.next`, `human.input`), on its debugger. */
  viewer: AttachedTabViewer | null
  /**
   * A bot's tab, while the session's debugger is on it: it paints out of sight (`holdBackgroundPainting`) and has emulated
   * focus for the whole turn, so a hidden tab takes keys and draws live screenshots. Let go when the debugger leaves.
   */
  turnHold: (() => void) | null
  /** Attaching the debugger again after it left failed this many times in a row (`MAX_REATTACH_FAILURES`). */
  reattachFailures: number
}

/** Options a mutating call carries: the turn (for the conflict breaker) and its cancellation. */
export interface AttachedStepOptions {
  signal?: AbortSignal
  turn?: string
  /** The step types into the page, taking the window's keyboard focus. */
  keyboard?: boolean
}

const ATTACHED_CDP_SESSION = ''

/** `Page.navigate` answers a same-document navigation with its frame and no new loader. */
function sameDocumentNavigation(sent: unknown): boolean {
  return !!sent && typeof sent === 'object' && typeof (sent as { frameId?: unknown }).frameId === 'string' && !(sent as { loaderId?: unknown }).loaderId
}

function sameScroll(a: ViewportScroll, b: ViewportScroll): boolean {
  return Math.abs(a.scrollX - b.scrollX) <= 1 && Math.abs(a.scrollY - b.scrollY) <= 1
}

type Bounds = { x: number; y: number; width: number; height: number }
function boundsOverlap(a: Bounds, b: Bounds): boolean {
  return a.x <= b.x + b.width && a.x + a.width >= b.x && a.y <= b.y + b.height && a.y + a.height >= b.y
}
/** Whether `outer` holds all of `inner` and more (half a pixel of rounding aside): a box around it, not on it. */
function encloses(outer: Bounds, inner: Bounds): boolean {
  return outer.x <= inner.x + 0.5 && outer.y <= inner.y + 0.5 && outer.x + outer.width >= inner.x + inner.width - 0.5
    && outer.y + outer.height >= inner.y + inner.height - 0.5 && outer.width * outer.height > inner.width * inner.height + 1
}

export class AttachedPageSession {
  readonly id: string
  readonly profileId: string
  readonly threadId: string
  readonly runId?: string
  readonly persistent = false
  generation = 1
  lifecycle: BrowserLifecycle = 'starting'
  controlLeaseId: string
  controlOwner: 'agent' | 'human' = 'agent'
  createdAt: string
  updatedAt: string
  private refs: BrowserReferenceStore
  private readonly tabs = new Map<string, SessionTab>()
  private anchor: SessionTab
  private current: SessionTab
  private keyboardFocus: GuestKeyboardFocusScope | null = null
  /** The turn the session last served (`AttachedStepOptions.turn`): a call of another one starts a new turn. */
  private turn?: string
  private inFlight: { requestId: string; tab: SessionTab; actionType: BrowserAction['type']; dispatched: boolean; abort: AbortController } | null = null
  private readonly journal: BrowserJournalPort
  private readonly artifacts?: BrowserArtifactPort
  private readonly uploads?: AttachedUploadPort
  private readonly clock: () => Date
  private closed = false
  private disconnected = false
  private observations = new Map<string, {
    tabId: string
    generation: number
    documentId: string
    viewport: BrowserObservation['viewport']
    screenshot?: BrowserObservation['screenshot']
    /** Where the page was scrolled while its screenshot was taken (unset when it moved meanwhile): image points need it unchanged. */
    captureScroll?: ViewportScroll
  }>()
  private readonly repeats = new RepeatedActionTracker()
  /** The turns that gave way to the person (`USER_CONFLICT_REPEAT_MESSAGE`). */
  private readonly conflicts: ConflictBreaker
  /** Aborted when the session closes or disconnects: a waiting step stops at once. */
  private readonly ended = new AbortController()
  /** The tab this session handed to the person (`browser_request_human`): the only hold it may end. */
  private heldTab: SessionTab | null = null
  /** Tabs this session asked its window to close: never listed again, though the window may not have closed them yet. */
  private readonly closingTabs = new Set<AttachedUiTabId>()
  private readonly ownThreadOnly: boolean
  private readonly onControlStateChange?: (state: AttachedControlState) => void
  private readonly onAgentCursor?: AttachedPageSessionConfig['onAgentCursor']
  private readonly interceptCommand?: DebuggerTransportOptions['interceptCommand']
  private readonly activityFor: (uiTabId: AttachedUiTabId) => TabActivity
  private readonly port?: AttachedTabsPort
  private readonly backoff: readonly number[]
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>
  private readonly browserVersion: string
  private readonly profileEpoch: string

  constructor(
    private readonly registry: TrustedGuestRegistry,
    guest: TrustedGuestRecord,
    config: AttachedPageSessionConfig
  ) {
    this.id = 'sess_' + randomUUID()
    this.profileId = config.profileId
    this.profileEpoch = config.profileEpoch
    this.threadId = config.threadId
    this.runId = config.runId
    this.controlLeaseId = 'lease_' + randomUUID()
    this.clock = config.clock ?? (() => new Date())
    this.createdAt = nowIso(this.clock)
    this.updatedAt = this.createdAt
    this.journal = config.journal
    this.artifacts = config.artifacts
    this.uploads = config.uploads
    this.browserVersion = config.browserVersion ?? 'electron-attached'
    this.onControlStateChange = config.onControlStateChange
    this.onAgentCursor = config.onAgentCursor
    this.interceptCommand = config.interceptCommand
    const fallback = new Map<string, TabActivity>()
    this.activityFor = config.activityFor ?? ((uiTabId) => {
      let activity = fallback.get(uiTabId)
      if (!activity) { activity = new TabActivity(); fallback.set(uiTabId, activity) }
      return activity
    })
    this.port = config.tabs
    this.ownThreadOnly = config.ownThreadOnly === true
    this.conflicts = config.conflicts ?? new ConflictBreaker()
    this.backoff = config.conflictBackoffMs ?? CONFLICT_BACKOFF_MS
    this.sleep = config.sleep ?? sleep
    this.refs = new BrowserReferenceStore({ profileId: this.profileId, sessionId: this.id, generation: this.generation })
    this.anchor = this.addTab(config.uiTabId, guest)
    this.anchor.claimed = true
    this.current = this.anchor
  }

  /** The tab the session opened on: its commands are routed through it. */
  get uiTabId(): AttachedUiTabId { return this.anchor.uiTabId }

  hasTab(uiTabId: AttachedUiTabId): boolean {
    return [...this.tabs.values()].some((tab) => tab.uiTabId === uiTabId)
  }

  /** Whether the session drives a tab: one it claimed, or the one a step of it runs in. A tab it only listed is not. */
  drives(uiTabId: AttachedUiTabId): boolean {
    if (this.inFlight?.tab.uiTabId === uiTabId) return true
    return [...this.tabs.values()].some((tab) => tab.uiTabId === uiTabId && tab.claimed)
  }

  record(): BrowserSessionRecord {
    return {
      id: this.id,
      profileId: this.profileId,
      ...(this.runId ? { runId: this.runId } : {}),
      threadId: this.threadId,
      persistent: false,
      backend: 'electron-attached',
      browserVersion: this.browserVersion,
      generation: this.generation,
      lifecycle: this.lifecycle,
      controlLeaseId: this.controlLeaseId,
      createdAt: this.createdAt,
      updatedAt: this.updatedAt
    }
  }

  controlState(tab: SessionTab = this.current): AttachedControlState {
    return {
      sessionId: this.id,
      uiTabId: tab.uiTabId,
      profileId: this.profileId,
      owner: this.disconnected || this.closed ? 'disconnected' : this.controlOwner,
      controlLeaseId: this.controlLeaseId,
      generation: this.generation,
      lifecycle: this.lifecycle,
      activity: tab.activity.state()
    }
  }

  async start(initialUrl?: string, options: AttachedStepOptions = {}): Promise<BrowserSessionRecord> {
    this.turn = options.turn
    await this.assertBinding(this.anchor)
    await this.attach(this.anchor)
    if (initialUrl) await this.exclusive(this.anchor, options, (fence) => this.navigate(this.anchor, initialUrl, fence, options.signal))
    this.lifecycle = 'agent-controlled'
    this.touch()
    this.emitControl()
    return this.record()
  }

  /** Opening the session again (its own tab or one of its other tabs) must not attach a second debugger. */
  async reopen(url?: string, uiTabId?: AttachedUiTabId, options: AttachedStepOptions = {}): Promise<BrowserSessionRecord> {
    const tab = uiTabId ? [...this.tabs.values()].find((candidate) => candidate.uiTabId === uiTabId) ?? this.current : this.current
    await this.assertBinding(tab)
    if (this.controlOwner !== 'agent') fail('human_controlled', 'You have control of this tab; resume the agent to continue')
    if (this.inFlight) fail('invalid_action', 'A browser action is still running; wait before opening this tab again')
    this.turn = options.turn ?? this.turn
    await this.attach(tab)
    this.current = tab
    if (url) await this.exclusive(tab, options, (fence) => this.navigate(tab, url, fence, options.signal))
    return this.record()
  }

  /**
   * Ends the session. `closeTab`: its first tab closes in the window too, even as its last, when an agent of its thread
   * opened it and the person is not using it (a bot run's own tab); the person's tabs always stay.
   */
  async close(options: { closeTab?: boolean } = {}): Promise<void> {
    if (this.closed) return
    const anchor = options.closeTab && this.port ? this.anchor : undefined
    const closeAnchor = anchor !== undefined && this.port!.closable(anchor.uiTabId, this.threadId)
      && !anchor.activity.userActive() && anchor.activity.state() !== 'waiting-human'
    this.closed = true
    this.lifecycle = 'closed'
    this.ended.abort()
    this.fenceInFlight('cancelled')
    this.refs.clear()
    this.endHold()
    for (const tab of this.tabs.values()) {
      this.dropViewer(tab)
      tab.stopNav?.()
      tab.stopNav = null
      // Detaching the debugger ends the emulated focus too.
      try { await tab.transport?.close() } catch { /* already gone */ }
      tab.transport = null
      this.releaseTurnHold(tab)
      this.endTakeOver(tab)
    }
    this.touch()
    this.emitControl('all')
    if (closeAnchor) this.port!.close(anchor!.uiTabId)
  }

  markDisconnected(reason: 'debugger' | 'guest' | 'owner' | 'epoch' | 'gui'): void {
    if (this.closed) return
    this.disconnected = true
    this.lifecycle = 'disconnected'
    this.ended.abort()
    this.fenceInFlight('cancelled')
    this.refs.clear()
    this.observations.clear()
    this.endHold()
    for (const tab of this.tabs.values()) {
      this.dropViewer(tab)
      tab.stopNav?.()
      tab.stopNav = null
      this.releaseTurnHold(tab)
      this.endTakeOver(tab)
      if (reason !== 'debugger') {
        try { tab.transport?.releaseAttachment() } catch { /* already gone */ }
      }
      tab.transport = null
    }
    this.touch()
    this.emitControl('all')
  }

  /** A tab other than the session's first one is gone: the session goes on in its other tabs. */
  dropTab(uiTabId: AttachedUiTabId): void {
    const tab = [...this.tabs.values()].find((candidate) => candidate.uiTabId === uiTabId)
    if (!tab) return
    if (tab === this.anchor) { this.markDisconnected('guest'); return }
    // A tab handed to the person takes the handover with it: the agent goes on in its other tabs.
    if (tab === this.heldTab) {
      this.endHold()
      this.controlOwner = 'agent'
      this.lifecycle = 'agent-controlled'
    }
    this.forget(tab)
    this.touch()
    this.emitControl()
  }

  listTabs(): BrowserTab[] {
    this.refreshTabs()
    return [...this.tabs.values()].map((tab) => this.describe(tab))
  }

  async switchTab(tabId: string): Promise<BrowserTab & { tabs: BrowserTab[] }> {
    this.refreshTabs()
    const tab = this.tabs.get(tabId)
    if (!tab) fail('stale_ref', 'Unknown tab: list the tabs first, then switch to one of them')
    if (this.inFlight) fail('invalid_action', 'A browser action is still running; wait before switching tabs')
    this.claim(tab)
    await this.assertBinding(tab)
    await this.attach(tab)
    this.current = tab
    this.touch()
    this.emitControl(tab)
    return { ...this.describe(tab), tabs: this.listTabs() }
  }

  /**
   * A new tab of the thread, made by its window. It opens behind the tab the person uses, if they use one; the
   * session acts in it from now on.
   */
  async newTab(url: string | undefined, options: AttachedStepOptions = {}): Promise<BrowserTab & { tabs: BrowserTab[] }> {
    if (!this.port) fail('unsupported', 'This in-app browser cannot open tabs')
    // While the person holds a tab the agent handed them, it opens nothing new either.
    if (this.controlOwner !== 'agent') fail('human_controlled', 'The person has control of the browser; wait until they resume the agent')
    if (this.inFlight) fail('invalid_action', 'A browser action is still running; wait before opening a tab')
    const target = url === undefined ? undefined : browserNavigationUrl(url)
    const uiTabId = await this.port.open({ threadId: this.threadId, activate: !this.port.anyUserActive() }, options.signal)
    if (this.closed || this.disconnected) fail('session_closed', 'Attached browser session is closed')
    const guest = this.port.claim(uiTabId, this.threadId, this.id, this.ownThreadOnly)
    const tab = [...this.tabs.values()].find((candidate) => candidate.uiTabId === uiTabId) ?? this.addTab(uiTabId, guest)
    tab.guest = guest
    tab.claimed = true
    await this.assertBinding(tab)
    await this.attach(tab)
    this.current = tab
    if (target) await this.exclusive(tab, options, (fence) => this.navigate(tab, target, fence, options.signal))
    this.touch()
    this.emitControl(tab)
    return { ...this.describe(tab), tabs: this.listTabs() }
  }

  /**
   * Closes one of the session's tabs in its window: only one an agent of this thread opened, never one the person is
   * using, and never its last.
   */
  closeTab(tabId: string): { closed: string; tabs: BrowserTab[]; anchorUiTabId?: string } {
    if (!this.port) fail('unsupported', 'This in-app browser cannot close tabs')
    this.refreshTabs()
    const tab = this.tabs.get(tabId)
    if (!tab) fail('stale_ref', 'Unknown tab: list the tabs first')
    // The person's own tabs keep their pages: an agent closes only the tabs its thread's agents opened.
    if (!this.port.closable(tab.uiTabId, this.threadId, true)) fail('policy_denied', 'An agent closes only tabs its thread\'s agents opened; leave this one open.')
    if (tab.activity.userActive() || tab.activity.state() === 'waiting-human') fail('human_controlled', 'The person is using this tab; leave it open.')
    if (this.inFlight?.tab === tab) fail('invalid_action', 'A browser action is still running in this tab')
    // A bot's own tab that another run of the same bot still holds (work that waits for its owner) is the bot's to close:
    // that run's session lets it go. Another thread's agent keeps its tab.
    const busy = this.port.ownBotTab?.(tab.uiTabId, this.threadId) === true && this.port.drivenByOtherThanOwnRuns
      ? this.port.drivenByOtherThanOwnRuns(tab.uiTabId, this.id, this.threadId)
      : this.port.drivenByOther(tab.uiTabId, this.id)
    if (busy) fail('invalid_action', 'Another agent is using this tab; leave it open.')
    const others = [...this.tabs.values()].filter((candidate) => candidate !== tab)
    if (!others.length) fail('invalid_action', 'This is the only tab of the session; open or switch to another tab first')
    let anchorUiTabId: string | undefined
    if (tab === this.anchor) {
      // The session's commands come through its first tab: they move to another tab before it closes.
      const next = others.includes(this.current) ? this.current : others[0]!
      next.guest = this.port.claim(next.uiTabId, this.threadId, this.id, this.ownThreadOnly)
      next.claimed = true
      this.port.reanchor(this.id, next.uiTabId)
      this.anchor = next
      anchorUiTabId = next.uiTabId
    }
    // The window closes the tab a moment later: until then it is still visible, but no longer the session's.
    this.closingTabs.add(tab.uiTabId)
    this.forget(tab)
    this.port.close(tab.uiTabId)
    this.touch()
    return { closed: tabId, tabs: this.listTabs(), ...(anchorUiTabId ? { anchorUiTabId } : {}) }
  }

  /**
   * The person closes one of the session's tabs from a view of it: theirs to close, whoever opened it or uses it, at
   * once. Its last tab closes the session with it.
   */
  async ownerCloseTab(tabId: string): Promise<{ closed: string; tabs: BrowserTab[]; anchorUiTabId?: string }> {
    if (!this.port) fail('unsupported', 'This in-app browser cannot close tabs')
    this.refreshTabs()
    const tab = this.tabs.get(tabId)
    if (!tab) fail('stale_ref', 'Unknown tab: list the tabs first')
    const others = [...this.tabs.values()].filter((candidate) => candidate !== tab)
    const endWith = async () => {
      const uiTabId = tab.uiTabId
      await this.close()
      this.port!.close(uiTabId)
      return { closed: tabId, tabs: [] as BrowserTab[] }
    }
    if (!others.length) return endWith()
    let anchorUiTabId: string | undefined
    if (tab === this.anchor) {
      // The session moves to a tab it may take; with none free (another session drives them), it ends with this tab.
      const next = [others.includes(this.current) ? this.current : undefined, ...others].find((candidate) => candidate && !this.port!.drivenByOther(candidate.uiTabId, this.id))
      if (!next) return endWith()
      try { next.guest = this.port.claim(next.uiTabId, this.threadId, this.id, this.ownThreadOnly) } catch { return endWith() }
      next.claimed = true
      this.port.reanchor(this.id, next.uiTabId)
      this.anchor = next
      anchorUiTabId = next.uiTabId
    }
    this.closingTabs.add(tab.uiTabId)
    this.forget(tab)
    this.port.close(tab.uiTabId)
    this.touch()
    return { closed: tabId, tabs: this.listTabs(), ...(anchorUiTabId ? { anchorUiTabId } : {}) }
  }

  /** `match`: only the elements it names are read, from the whole tree, before the observation's budget is spent. */
  async observe(params: Record<string, unknown>, search?: { match?: ObservationMatch }): Promise<BrowserObservation> {
    const tab = await this.resolveTab(params.tabId)
    const state = tab.state
    const includeScreenshot = optionalBoolean(params.includeScreenshot) === true
    const requestedMax = Math.min(MAX_OBSERVATION_ELEMENTS, Math.max(1,
      Math.floor(typeof params.maxElements === 'number' ? params.maxElements : MAX_OBSERVATION_ELEMENTS)))
    // Narrowed to one element seen before: resolved first, as reading the page mints new refs.
    const scopeRef = optionalString(params.ref, 160)
    const scope = scopeRef ? this.resolveHeldRef(tab, scopeRef, params.observationId) : undefined
    const scopeBox = scope ? await this.nodeViewportBounds(tab, scope) : undefined
    const include = scope
      ? (node: ObservationCandidate) => {
        if (node.backendNodeId === scope.backendNodeId) return true
        // What lies on it, not what it lies in: the page, and the boxes around it, are not part of it.
        return !!scopeBox && !!node.bounds && boundsOverlap(node.bounds, scopeBox) && !encloses(node.bounds, scopeBox)
      }
      : undefined
    const collected = await collectStructuredObservation(this.requireCdp(tab), ATTACHED_CDP_SESSION, {
      visibleOnly: optionalBoolean(params.visibleOnly),
      continuation: optionalString(params.continuation, 64),
      maxElements: requestedMax,
      ...(include ? { include } : {}),
      ...(search?.match ? { match: search.match } : {})
    })
    state.url = collected.url
    state.title = collected.title
    // Reading the page again is not a new document: its id (and the refs and pictures of it) stay until it changes.
    if (!state.loaderId || state.loaderId !== collected.loaderId || state.frameId !== collected.frameId) {
      state.documentId = collected.documentId
      state.loaderId = collected.loaderId
      state.frameId = collected.frameId
    }
    const documentId = state.documentId
    const observationId = 'obs_' + randomUUID()
    const identity: ReferenceIdentity = {
      profileId: this.profileId,
      sessionId: this.id,
      generation: this.generation,
      tabId: state.publicId,
      documentId,
      observationId
    }
    const refs = this.refs.observe(identity, collected.nodes)
    const elements: BrowserElement[] = collected.elements.map((element, index) => ({ ...element, ref: refs[index] }))
    let screenshot: BrowserObservation['screenshot']
    let captureScroll: ViewportScroll | undefined
    const hasChildFrames = collected.warnings.includes('unsupported-oopif') || collected.warnings.includes('iframe-observation-limited')
    const warnings = [...collected.warnings, ...(hasChildFrames ? ['oopif-unsupported'] : []), ...(scope && !scopeBox ? ['scope-not-laid-out'] : [])]
    if (includeScreenshot) {
      if (!this.artifacts) {
        warnings.push('screenshot-unavailable')
      } else {
        const clip = params.clip && typeof params.clip === 'object' ? params.clip as { x: number; y: number; width: number; height: number } : undefined
        let captured
        const routeAtCapture = state.routeSeq
        const cdp = this.requireCdp(tab)
        // The scroll is read again as the picture is taken: a page that moved since it was read is pictured where it is now.
        const releasePainting = tab.guest.guest.holdBackgroundPainting?.()
        let before: ViewportScroll | undefined
        try {
          // A page out of sight may have drawn nothing lately: a fresh frame first, so the picture is the page now.
          await this.nudgePaint(tab, cdp)
          before = await readViewportScroll(cdp, ATTACHED_CDP_SESSION).catch(() => undefined)
          const viewport = before ? { ...collected.viewport, ...before } : collected.viewport
          try {
            captured = await captureViewportScreenshot(cdp, ATTACHED_CDP_SESSION, viewport, clip, { timeoutMs: 8_000 })
          } catch {
            try {
              captured = await captureViewportScreenshot(cdp, ATTACHED_CDP_SESSION, viewport, clip, { fromSurface: false, timeoutMs: 8_000 })
            } catch {
              warnings.push('screenshot-unavailable')
            }
          }
        } finally {
          releasePainting?.()
        }
        if (captured) {
          const after = await readViewportScroll(cdp, ATTACHED_CDP_SESSION).catch(() => undefined)
          // Still moving as it was taken: where its points are is not known, and image points on it are refused.
          if (before && after && sameScroll(before, after)) captureScroll = before
          else warnings.push('viewport-moved-during-screenshot')
        }
        if (captured) {
          const written = await this.artifacts.write({
            profileId: this.profileId,
            sessionId: this.id,
            mediaType: 'image/png',
            bytes: captured.bytes,
            displayName: 'screenshot.png'
          })
          screenshot = { artifactId: written.artifactId, ...captured.screenshot }
          // The page changed route while the picture was taken or written: it may show the old view, so its points are refused.
          if (state.routeSeq !== routeAtCapture) {
            captureScroll = undefined
            warnings.push('route-changed-during-screenshot')
          }
        }
      }
    }
    this.observations.set(observationId, {
      tabId: state.publicId,
      generation: this.generation,
      documentId,
      viewport: collected.viewport,
      ...(screenshot ? { screenshot } : {}),
      ...(captureScroll ? { captureScroll } : {})
    })
    this.touch()
    return {
      sessionId: this.id,
      tabId: state.publicId,
      generation: this.generation,
      observationId,
      documentId,
      capturedAt: nowIso(this.clock),
      url: collected.url,
      title: boundText(collected.title, 512),
      viewport: collected.viewport,
      tabs: this.listTabs(),
      elements,
      ...(screenshot ? { screenshot } : {}),
      truncated: collected.truncated,
      ...(collected.continuation ? { continuation: collected.continuation } : {}),
      warnings: [...new Set(warnings)],
      provenance: 'untrusted-page'
    }
  }

  async find(params: Record<string, unknown>): Promise<{ observationId: string; generation: number; controlLeaseId: string; elements: BrowserElement[]; truncated: boolean }> {
    const role = optionalString(params.role, 64)?.toLowerCase()
    const name = optionalString(params.name, 240)?.toLowerCase()
    const text = optionalString(params.text, 240)?.toLowerCase()
    // A search reads the whole page, off screen too, and spends the budget only on what it finds.
    const observation = await this.observe(
      { ...params, includeScreenshot: false, visibleOnly: optionalBoolean(params.visibleOnly) ?? false },
      { match: { ...(role ? { role } : {}), ...(name ? { name } : {}), ...(text ? { text } : {}) } }
    )
    const maxResults = Math.min(50, typeof params.maxResults === 'number' ? params.maxResults : 20)
    const elements = observation.elements.filter((element) => {
      if (role && (element.role ?? '').toLowerCase() !== role) return false
      if (name && !(element.name ?? '').toLowerCase().includes(name)) return false
      if (text && !(`${element.name ?? ''} ${element.text ?? ''}`).toLowerCase().includes(text)) return false
      return true
    }).slice(0, maxResults)
    return { observationId: observation.observationId, generation: this.generation, controlLeaseId: this.controlLeaseId, elements, truncated: elements.length === maxResults }
  }

  async extract(params: Record<string, unknown>): Promise<{ provenance: 'untrusted-page'; text: string; truncated: boolean }> {
    // With a ref the observation is already narrowed to that element and what it holds.
    const observation = await this.observe({ ...params, includeScreenshot: false })
    const text = boundText(observation.elements.map((element) => [element.role, element.name, element.text].filter(Boolean).join(' ')).join('\n'), 8_000)
    return { provenance: 'untrusted-page', text, truncated: observation.truncated || text.length >= 8_000 }
  }

  async wait(params: Record<string, unknown>, signal?: AbortSignal): Promise<BrowserObservation> {
    const condition = validateBrowserWait(params.condition ?? params)
    const timeoutMs = typeof params.timeoutMs === 'number' ? params.timeoutMs : 5_000
    const deadline = Date.now() + Math.min(timeoutMs, 30_000)
    const tab = await this.resolveTab(params.tabId)
    // The element waited for, by its node: every observation mints new refs, so the caller's ref never reappears.
    const node = condition.type === 'element' ? this.resolveHeldRef(tab, condition.ref, params.observationId).backendNodeId : undefined
    // An element condition's ref is what it waits for, not a narrowing of what it reads.
    // Text is looked for on the whole page, off screen too, and the budget is spent only on where it is.
    const observeParams = condition.type === 'text'
      ? { ...params, ref: undefined, visibleOnly: optionalBoolean(params.visibleOnly) ?? false }
      : { ...params, ref: undefined }
    const search = condition.type === 'text' ? { match: { text: condition.text } } : undefined
    let observation = await this.observe(observeParams, search)
    while (Date.now() < deadline) {
      if (signal?.aborted) fail('cancelled', 'Wait cancelled')
      if (await this.matchWait(observation, condition, tab, node)) return observation
      await new Promise((resolve) => setTimeout(resolve, 100))
      observation = await this.observe(observeParams, search)
    }
    fail('timeout', 'Wait condition was not met')
  }

  takeControl(owner: 'human' | 'agent', heldTab: SessionTab = this.current): { controlLeaseId: string; generation: number; lifecycle: BrowserLifecycle } {
    this.fenceInFlight('human_controlled')
    this.generation += 1
    this.refs = new BrowserReferenceStore({ profileId: this.profileId, sessionId: this.id, generation: this.generation })
    this.observations.clear()
    this.controlLeaseId = 'lease_' + randomUUID()
    this.controlOwner = owner
    this.lifecycle = owner === 'human' ? 'human-controlled' : 'agent-controlled'
    // A person asked to step in holds the tab the agent was in until they hand it back.
    if (owner === 'human') {
      if (this.heldTab !== heldTab) this.endHold()
      this.heldTab = heldTab
      heldTab.activity.setHumanHold(true)
    } else this.endHold()
    this.touch()
    this.emitControl('all')
    return { controlLeaseId: this.controlLeaseId, generation: this.generation, lifecycle: this.lifecycle }
  }

  releaseControl(controlLeaseId: string): { ok: true; lifecycle: BrowserLifecycle; generation: number } {
    if (controlLeaseId !== this.controlLeaseId) fail('stale_generation', 'Control lease does not match')
    this.controlOwner = 'agent'
    this.lifecycle = 'agent-controlled'
    this.endHold()
    this.touch()
    this.emitControl('all')
    return { ok: true, lifecycle: this.lifecycle, generation: this.generation }
  }

  /**
   * One action. The tab is locked for the action alone: while the person uses it the agent waits, a step longer each
   * time (`CONFLICT_BACKOFF_MS`), and their input during the action preempts it. An action preempted before its input
   * was sent runs again once they finish; one preempted after is never repeated.
   */
  async act(params: Record<string, unknown>, signal?: AbortSignal, humanLease = false, turn?: string): Promise<BrowserActionResult> {
    await this.assertBinding(this.current)
    if (this.lifecycle === 'human-controlled' && !humanLease) fail('human_controlled', 'A human control lease is active')
    const tab = await this.resolveTab(params.tabId)
    if (humanLease) return this.actOnce(params, tab, signal, undefined, true)
    const type = (params.action as { type?: unknown } | null | undefined)?.type
    const keyboard = typeof type === 'string' && KEYBOARD_ACTIONS.has(type)
    return this.exclusive(tab, { signal, turn, keyboard }, (fence) => this.actOnce(params, tab, signal, fence, false))
  }

  async handle(method: BrowserWorkerRequest['method'], params: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
    if (method !== 'session.close') await this.assertBinding(this.anchor)
    const turn = optionalString(params.turn, 400)
    if (method !== 'session.close') await this.followFront(turn)
    switch (method) {
      case 'session.close': return this.close({ closeTab: params.closeTab === true })
      case 'tabs.list': return params.viewer === true ? { tabs: this.listTabs() } : { tabs: this.listTabs(), activeTabId: this.current.state.publicId }
      case 'tabs.switch': return this.switchTab(requiredId(params.tabId))
      case 'tabs.new': return this.newTab(optionalString(params.url, 4096), { signal, turn })
      case 'tabs.close': return params.owner === true ? this.ownerCloseTab(requiredId(params.tabId)) : this.closeTab(requiredId(params.tabId ?? this.current.state.publicId))
      case 'observe': return this.observe(params)
      case 'find': return this.find(params)
      case 'extract': return this.extract(params)
      case 'wait': return this.wait(params, signal)
      case 'act': return this.act(params, signal, false, turn)
      case 'human.act':
        if (this.lifecycle !== 'human-controlled') fail('human_controlled', 'A human control lease is not active')
        return this.act(params, signal, true)
      case 'control.take': {
        const owner = params.owner === 'human' ? 'human' : 'agent'
        // A person taking it from a view names the tab they take; with `chooser` its file picker goes to their view.
        const held = owner === 'human' && typeof params.tabId === 'string' ? await this.viewerTab(params.tabId) : undefined
        const leaving = this.heldTab
        const taken = this.takeControl(owner, held)
        if (leaving && leaving !== this.heldTab) await leaving.viewer?.released()
        if (held && params.chooser === true) await this.viewerFor(held).interceptChooser(true)
        return taken
      }
      case 'control.release': {
        const leaving = this.heldTab
        const released = this.releaseControl(requiredId(params.controlLeaseId))
        await leaving?.viewer?.released()
        return released
      }
      case 'frame': {
        const tab = await this.viewerTab(params.tabId)
        return this.viewerFor(tab).frame(params)
      }
      case 'frame.next': {
        const tab = await this.viewerTab(params.tabId)
        return this.viewerFor(tab).next(params, signal ?? new AbortController().signal)
      }
      case 'frame.stop': {
        const watchKey = requiredId(params.watchKey)
        for (const tab of this.tabs.values()) tab.viewer?.stop(watchKey)
        return { ok: true }
      }
      case 'human.input': return this.humanInput(params, signal)
      default:
        fail('unsupported', 'Unsupported method')
    }
  }

  /**
   * A tab a person's view names (the current one when it names none). A view elsewhere sees only the tabs of the
   * session's own thread that the session drives: never a tab kept in every thread (even one its agent may use), never
   * another thread's, and never one the session only listed (watching it would hold its debugger from the agent that
   * claims it next). Reading it never claims it.
   */
  private async viewerTab(tabId: unknown): Promise<SessionTab> {
    this.refreshTabs()
    const tab = typeof tabId === 'string' ? this.tabs.get(tabId) : this.current
    if (!tab) fail('stale_ref', 'Unknown attached tab')
    if (tab !== this.anchor && !tab.claimed) fail('stale_ref', 'This tab is not one the agent uses')
    if (this.port && !this.port.visible(this.threadId, true).includes(tab.uiTabId)) fail('policy_denied', 'This tab is not the thread\'s own')
    await this.assertBinding(tab)
    await this.attach(tab)
    return tab
  }

  /** The tab's view (`AttachedTabViewer`), on its debugger now: made again once the debugger was attached again. */
  private viewerFor(tab: SessionTab): AttachedTabViewer {
    const transport = tab.transport
    if (!transport) fail('session_closed', 'Attached browser session is closed')
    if (tab.viewer?.transport === transport) return tab.viewer
    tab.viewer?.dispose()
    tab.viewer = new AttachedTabViewer(transport, {
      key: tab.state.publicId,
      url: () => tab.state.url,
      title: () => boundText(tab.guest.guest.getTitle() || tab.state.title, 512),
      documentId: () => tab.state.documentId,
      frameId: () => tab.state.frameId,
      visible: () => tab.guest.guest.windowVisible?.() ?? true,
      ...(tab.guest.guest.reload ? { reload: () => tab.guest.guest.reload!() } : {}),
      held: () => this.controlOwner === 'human' && this.heldTab === tab,
      now: () => this.clock().getTime()
    })
    return tab.viewer
  }

  private dropViewer(tab: SessionTab): void {
    const viewer = tab.viewer
    tab.viewer = null
    viewer?.dispose()
  }

  /**
   * A person's input from a view while they hold the session (`control.take` as human): one input (`input`, answered as
   * before) or several in order (`inputs`, each answered in `results`), each checked against the picture it was made on.
   * CDP input raises no input event the window hears as the person's, so the tab is marked in use by them here: the
   * agent then waits for them as it does for a person at this computer. Typing takes the tab's keyboard focus in its
   * window for the batch.
   */
  private async humanInput(params: Record<string, unknown>, signal?: AbortSignal): Promise<{ ok: true; navigation?: unknown; results?: BrowserHumanInputResult[] }> {
    if (this.lifecycle !== 'human-controlled') fail('human_controlled', 'A human control lease is not active')
    if (params.controlLeaseId !== this.controlLeaseId) fail('human_controlled', 'Control lease was replaced')
    const tab = await this.viewerTab(params.tabId)
    const batch = Array.isArray(params.inputs)
    const entries = (batch ? params.inputs as unknown[] : [{ input: params.input }]).slice(0, 64).map((entry) => {
      const record = entry && typeof entry === 'object' ? entry as Record<string, unknown> : {}
      const focus = typeof record.focus === 'number' && Number.isSafeInteger(record.focus) && record.focus >= 0 ? record.focus : undefined
      return { input: validateBrowserHumanInput(record.input), spot: pictureSpot(record.spot), focus }
    })
    // Chromium takes no input in a tab its window does not paint (minimized or hidden): the input would wait forever.
    if (tab.guest.guest.windowVisible?.() === false) fail('not_actionable', WINDOW_HIDDEN)
    const viewer = this.viewerFor(tab)
    tab.activity.noteUserInput('window')
    const typing = entries.some((entry) => keyboardInput(entry.input))
    let results: BrowserHumanInputResult[]
    if (!typing) results = await viewer.input(entries, signal)
    else {
      const abort = new AbortController()
      const onAbort = () => abort.abort()
      signal?.addEventListener('abort', onAbort, { once: true })
      let focus: GuestKeyboardFocusScope | undefined
      try {
        focus = await tab.guest.guest.acquireKeyboardFocus(abort.signal)
        this.keyboardFocus = focus
        // A hidden guest's renderer is not focused by the window: emulated focus makes it take the keys.
        await viewer.cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true }, { signal: abort.signal })
        results = await viewer.input(entries, abort.signal)
      } finally {
        try {
          // A bot's tab keeps its emulated focus for the whole turn (`holdForTurn`).
          if (focus && !tab.turnHold) {
            try {
              await viewer.cdp.send('Emulation.setFocusEmulationEnabled', { enabled: false }, { timeoutMs: 1_000 })
            } catch (error) {
              // Emulated focus must not outlive the person's input: detaching clears it, before the scope is let go.
              tab.transport?.releaseAttachment()
              throw error
            }
          }
        } finally {
          if (this.keyboardFocus === focus) this.keyboardFocus = null
          await focus?.release(true)
          signal?.removeEventListener('abort', onAbort)
        }
      }
    }
    tab.activity.noteUserInput('window')
    // What the person did may change the page under any ref the agent holds.
    this.refs.invalidateTab(tab.state.publicId)
    this.touch()
    if (batch) return { ok: true, results }
    const only = results[0]!
    if (!only.applied) fail(only.code === 'page_changed' ? 'stale_observation' : 'not_actionable', only.message)
    return { ok: true, ...(only.navigation ? { navigation: only.navigation } : {}) }
  }

  /**
   * Runs one step that changes `tab`'s page with the tab locked (`agent-busy`), after the person has finished with it.
   * One step runs in a tab at a time: another step in it waits for this one to end. While the person uses the tab (or,
   * for a step that types, any tab of the window), the agent waits through `CONFLICT_BACKOFF_MS`; if they are still
   * using it after the last wait, the step is refused, and a second refusal in the same turn comes at once. After
   * every wait the tab must still be the session's and its thread's.
   */
  private async exclusive<T>(tab: SessionTab, options: AttachedStepOptions, run: (fence: AbortSignal) => Promise<T>): Promise<T> {
    const { signal, turn } = options
    // A wait ends at once when the call is stopped, the session ends or the tab leaves it.
    const stop = AbortSignal.any([tab.gone.signal, this.ended.signal, ...(signal ? [signal] : [])])
    let attempt = 0
    while (true) {
      this.assertStepAllowed(tab, signal)
      if (this.personUsing(tab, options)) {
        if (turn !== undefined && this.conflicts.gaveWay(turn)) fail('human_controlled', USER_CONFLICT_REPEAT_MESSAGE)
        if (attempt >= this.backoff.length) {
          if (turn !== undefined) this.conflicts.record(turn)
          fail('human_controlled', USER_CONFLICT_MESSAGE)
        }
        const stopWaiting = tab.activity.beginWaiting()
        try { await this.sleep(this.backoff[attempt++]!, stop) }
        catch {
          this.assertStepAllowed(tab, signal)
          fail('cancelled', 'Stopped while waiting for the person to finish with the tab')
        } finally { stopWaiting() }
        continue
      }
      let releaseStep: () => void
      try { releaseStep = await tab.activity.acquireStep(stop) }
      catch {
        this.assertStepAllowed(tab, signal)
        fail('cancelled', 'Stopped while waiting for another step in this tab')
      }
      try {
        // Another step may have run meanwhile, the person may have come back, or the tab may have left the thread.
        this.assertStepAllowed(tab, signal)
        await this.assertBinding(tab)
        if (this.personUsing(tab, options)) continue
        const release = tab.activity.beginAgent()
        const fence = new AbortController()
        const stopPreempt = tab.activity.onPreempt(() => fence.abort(PREEMPTED))
        try {
          return await this.painting(tab, () => run(fence.signal))
        } catch (error) {
          // Stopped by the person before anything reached the page: it is tried again once they are done. Only a step
          // that says so is; one stopped after dispatch (even while its outcome is being written) never is.
          if (error instanceof PreemptedBeforeDispatch && !signal?.aborted) continue
          throw error
        } finally {
          stopPreempt()
          release()
        }
      } finally {
        releaseStep()
      }
    }
  }

  /** Whether a step may run (or go on waiting) in `tab`: the call goes on, the session is open, and the tab is still its thread's. */
  private assertStepAllowed(tab: SessionTab, signal?: AbortSignal): void {
    if (signal?.aborted) fail('cancelled', 'Browser step cancelled')
    if (this.closed || this.disconnected) fail('session_closed', 'Attached browser session is closed')
    if (this.tabs.get(tab.state.publicId) !== tab) fail('stale_ref', 'This tab is no longer one of the session\'s tabs')
    if (this.port && tab !== this.anchor && !this.port.visible(this.threadId, this.ownThreadOnly).includes(tab.uiTabId)) {
      this.forget(tab)
      fail('stale_ref', 'This tab is no longer one of the thread\'s tabs')
    }
    if (tab.activity.state() === 'waiting-human') fail('human_controlled', 'The person holds this tab; wait until they resume the agent')
  }

  /** The person uses the tab, or, for a step that types (and would take the keyboard focus), another tab of the window. */
  private personUsing(tab: SessionTab, options: AttachedStepOptions): boolean {
    return tab.activity.userActive() || (options.keyboard === true && this.port?.personBusyElsewhere(tab.uiTabId) === true)
  }

  /**
   * Loads a URL the agent asked for (open, reopen, a new tab). It is the tab's in-flight step while it runs. Once
   * `Page.navigate` is sent it counts as dispatched: if the person cuts in after that, it is never sent again, and the
   * agent is told they took over. Stopping the call stops the wait for the page to load.
   */
  private async navigate(tab: SessionTab, url: string, fence: AbortSignal, signal?: AbortSignal): Promise<void> {
    const cdp = this.requireCdp(tab)
    const target = browserNavigationUrl(url)
    if (fence.aborted && fence.reason === PREEMPTED) throw new PreemptedBeforeDispatch()
    if (signal?.aborted) fail('cancelled', 'Browser step cancelled')
    if (this.inFlight) fail('not_actionable', 'Another action is already in flight for this session')
    const abort = new AbortController()
    const onFence = () => abort.abort(fence.reason)
    const onSignal = () => abort.abort(signal?.reason)
    fence.addEventListener('abort', onFence, { once: true })
    signal?.addEventListener('abort', onSignal, { once: true })
    const requestId = 'nav_' + randomUUID()
    // Dispatched from the moment it is sent: its own new document never fences it (`invalidateDocument`).
    this.inFlight = { requestId, tab, actionType: 'navigate', dispatched: true, abort }
    const endNavigation = tab.activity.beginOwnNavigation()
    let sameDocument = this.sameDocumentAs(tab, target)
    try {
      const sent = await cdp.send<{ frameId?: string; loaderId?: string }>('Page.navigate', { url: target }, { sessionId: ATTACHED_CDP_SESSION, signal: abort.signal })
      sameDocument ||= sameDocumentNavigation(sent)
      // A hash change keeps its document: there is no load to wait for.
      if (!sameDocument) await waitForLoad(cdp, ATTACHED_CDP_SESSION, 15_000, abort.signal)
    } catch (error) {
      if (fence.aborted && fence.reason === PREEMPTED) fail('human_controlled', browserTakeoverMessage('unknown', 'The person'))
      if (signal?.aborted) fail('cancelled', 'Stopped while the page was loading; it may still be loading')
      throw error
    } finally {
      endNavigation()
      fence.removeEventListener('abort', onFence)
      signal?.removeEventListener('abort', onSignal)
      if (this.inFlight?.requestId === requestId) this.inFlight = null
      if (!sameDocument) this.refs.invalidateTab(tab.state.publicId)
    }
  }

  private async actOnce(params: Record<string, unknown>, tab: SessionTab, signal: AbortSignal | undefined, fence: AbortSignal | undefined, humanLease: boolean): Promise<BrowserActionResult> {
    const request = validateBrowserActionRequest({
      requestId: params.requestId ?? 'req_' + randomUUID(),
      sessionId: params.sessionId ?? this.id,
      tabId: params.tabId ?? tab.state.publicId,
      generation: params.generation ?? this.generation,
      observationId: params.observationId,
      controlLeaseId: params.controlLeaseId ?? this.controlLeaseId,
      action: params.action,
      timeoutMs: params.timeoutMs ?? 8_000,
      ...(params.expected === undefined ? {} : { expected: params.expected })
    }, { files: !humanLease })
    // Checked before the fences below, so they still hold when the action starts.
    if (request.action.type === 'upload') {
      request.action = await this.checkedUpload(request.action)
      if (this.tabs.get(tab.state.publicId) !== tab) fail('session_closed', 'The tab closed while its upload was checked')
    }
    if (request.sessionId !== this.id) fail('session_closed', 'Action session does not match')
    // A saved password is typed only in a bot's own tab, run by that bot's home thread: never in a tab of the owner's.
    if (request.action.type === 'fill' && 'secret' in request.action && parseBotBrowserPartition(tab.guest.botPartition)?.homeThreadId !== this.threadId)
      fail('policy_denied', 'A saved password is typed only in a bot\'s own browser.')
    if (request.generation !== this.generation) fail('stale_generation', 'Action generation is stale')
    if (request.controlLeaseId !== this.controlLeaseId) fail('human_controlled', 'Control lease was replaced')
    if (this.inFlight) fail('not_actionable', 'Another action is already in flight for this session')
    const state = tab.state
    const abort = new AbortController()
    const onAbort = () => abort.abort(signal?.reason)
    const onFence = () => abort.abort(PREEMPTED)
    if (signal) {
      if (signal.aborted) fail('cancelled', 'Action cancelled before dispatch')
      signal.addEventListener('abort', onAbort, { once: true })
    }
    if (fence) {
      if (fence.aborted) fail('cancelled', 'Action cancelled before dispatch')
      fence.addEventListener('abort', onFence, { once: true })
    }
    this.inFlight = { requestId: request.requestId, tab, actionType: request.action.type, dispatched: false, abort }
    let dispatched = false
    const navigates = NAVIGATING_ACTIONS.has(request.action.type)
    // A hash change keeps its document: nothing loads, and its refs stay.
    const sameDocument = request.action.type === 'navigate' && this.sameDocumentAs(tab, browserNavigationUrl(request.action.url))
    let endNavigation: (() => void) | undefined
    let choosers: AgentChooserWatch | undefined
    let actionEffect: ActionDispatched | undefined
    try {
      await this.journal.append({
        at: nowIso(this.clock),
        profileId: this.profileId,
        sessionId: this.id,
        requestId: request.requestId,
        generation: this.generation,
        phase: 'intent',
        actionType: request.action.type,
        dispatched: false
      })
      if (abort.signal.aborted) fail('cancelled', 'Action cancelled before dispatch')
      // A step with no element still belongs to the document it was observed on: the generation no longer moves on navigation.
      if (!navigates && (request.action.type === 'key' || request.action.type === 'scroll' || request.action.type === 'dialog') && !('target' in request.action && request.action.target)) {
        const seen = this.observations.get(request.observationId)
        if (!seen || seen.tabId !== state.publicId || seen.generation !== this.generation || seen.documentId !== state.documentId) fail('stale_observation', 'Observation belongs to a previous document')
      }
      const target = await this.resolveActionTarget(request, tab)
      // Resolved while its observation is still held: the observation after the action may evict it.
      const expectedNode = this.expectedNode(tab, request)
      if (abort.signal.aborted) fail('cancelled', 'Action cancelled before dispatch')
      if (!humanLease) await this.glideCursor(request, tab, target, abort.signal)
      if (abort.signal.aborted) fail('cancelled', 'Action cancelled before dispatch')
      // The page may have scrolled while the cursor glided: an image point is acted on only where it still lands.
      await this.recheckImagePoints(request, tab)
      if (abort.signal.aborted) fail('cancelled', 'Action cancelled before dispatch')
      this.inFlight.dispatched = true
      dispatched = true
      await this.journal.append({
        at: nowIso(this.clock),
        profileId: this.profileId,
        sessionId: this.id,
        requestId: request.requestId,
        generation: this.generation,
        phase: 'dispatched',
        actionType: request.action.type,
        dispatched: true
      })
      const actionSessionId = target && 'from' in target
        ? target.from.cdpSessionId === target.to.cdpSessionId
          ? target.from.cdpSessionId
          : (fail('unsupported', 'Cross-frame drag is not certified'), ATTACHED_CDP_SESSION)
        : target?.cdpSessionId ?? ATTACHED_CDP_SESSION
      const cdp = this.requireCdp(tab)
      const transport = tab.transport!
      const keyboardInput = ['fill', 'type', 'key'].includes(request.action.type)
      let keyboardFocus: GuestKeyboardFocusScope | undefined
      // The page's input events of one kind are the agent's own only while it sends input of that kind: the person's
      // keys still count while the agent clicks, and their clicks while it types.
      const input = syntheticInput(cdp, tab.activity)
      try {
        if (keyboardInput) {
          keyboardFocus = await tab.guest.guest.acquireKeyboardFocus(abort.signal)
          await this.assertBinding(tab)
          if (abort.signal.aborted || request.controlLeaseId !== this.controlLeaseId) fail('cancelled', 'Keyboard ownership changed while awaiting focus')
          this.keyboardFocus = keyboardFocus
        }
        // DOM.focus selects an element but does not focus a hidden Linux guest's
        // renderer widget. Chromium otherwise acknowledges insertText without
        // inserting anything. Scope emulation to this one owned keyboard action.
        if (keyboardInput) await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true }, { sessionId: actionSessionId, signal: abort.signal })
        // The agent's own back, forward, reload or URL: the window must not take it for the person's navigation.
        if (navigates) endNavigation = tab.activity.beginOwnNavigation()
        // A reload goes through the page itself: the debugger's reload would reload the whole window, and every tab in it.
        const page = tab.guest.guest
        if (request.action.type === 'reload' && page.reload) page.reload()
        // A person's own step through their view: their chooser goes to that view, as they hold the tab.
        else if (humanLease) actionEffect = await dispatchAction(input, actionSessionId, request.action, target, abort.signal)
        else {
          // While the agent's step runs, a file chooser its input opens never shows the system's dialog (`watchAgentChoosers`).
          choosers = await watchAgentChoosers(cdp, {
            sessionIds: [...new Set([ATTACHED_CDP_SESSION, actionSessionId])],
            // An upload on a button: only the targeted frame's chooser takes the files.
          upload: request.action.type === 'upload' && target && !('from' in target) && !isFileInputTarget(target)
            ? { sessionId: target.cdpSessionId, ...(target.frameId ? { frameId: target.frameId } : {}) }
            : undefined,
            // A person who holds the tab from a view answers its chooser there: their interception stays.
            keep: () => tab.viewer?.choosersHeld() === true
          })
          actionEffect = await dispatchAction(input, actionSessionId, request.action, target, abort.signal, choosers)
        }
      } finally {
        try {
          // A bot's tab keeps its emulated focus for the whole turn (`holdForTurn`).
          if (keyboardInput && cdp.connected && !(tab.turnHold && actionSessionId === ATTACHED_CDP_SESSION)) {
            try {
              // Cancellation still has to restore the human tab's real focus state.
              await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: false }, { sessionId: actionSessionId, timeoutMs: 1_000 })
            } catch (error) {
              transport.releaseAttachment() // Detach clears emulation; never destroy the human tab.
              throw error
            }
          }
        } finally {
          this.keyboardFocus = null
          await keyboardFocus?.release(request.controlLeaseId === this.controlLeaseId)
        }
      }
      // Whether the page reported loading: a wait that ran out, or a step that never left the page, confirms nothing.
      let loaded = false
      if (navigates && !sameDocument) {
        loaded = await waitForLoad(this.requireCdp(tab), ATTACHED_CDP_SESSION, request.timeoutMs, abort.signal)
        this.refs.invalidateTab(state.publicId)
      }
      if (request.action.type === 'drag') await new Promise((resolve) => setTimeout(resolve, 100))
      // A fill is read back once, as the field shows it: never typed again (the text may already be in). A saved
      // password's fill is never read back: its message would quote the password to the agent, whatever the field says it is.
      const filled = request.action.type === 'fill' && !('secret' in request.action) && target && !('from' in target) && !target.secret
        ? fillReadBack(request.action.text, await readFilledText(this.requireCdp(tab), target.cdpSessionId, target.objectId, abort.signal))
        : undefined
      const observation = await this.observe({ tabId: state.publicId })
      if (this.repeats.record(request.action, observation) && !request.expected) fail('no_progress', NO_PROGRESS_MESSAGE)
      if (request.expected && !(await this.matchWait(observation, request.expected, tab, expectedNode))) {
        const result: BrowserActionResult = {
          requestId: request.requestId, outcome: 'unverified', dispatched: true, observation, artifactIds: [],
          code: 'timeout', message: withChooserGuidance('Expected state was not observed', request.action, choosers)
        }
        await this.journal.append({
          at: nowIso(this.clock), profileId: this.profileId, sessionId: this.id, requestId: request.requestId,
          generation: this.generation, phase: 'outcome', actionType: request.action.type, dispatched: true, outcome: 'unverified'
        })
        return result
      }
      // A hash change loads nothing: it is confirmed when the page now shows its address.
      if (sameDocument && request.action.type === 'navigate') loaded = observation.url === browserNavigationUrl(request.action.url)
      // Verified only when something confirmed the effect (a navigation's page reported loading above).
      const outcome = actionOutcome(request.action, { readBack: filled?.matched, stateRead: actionEffect?.stateRead, loaded, expected: Boolean(request.expected) })
      const message = withChooserGuidance(undefined, request.action, choosers) ?? filled?.message ?? (outcome === 'unverified' ? UNCHECKED_ACTION_MESSAGE : undefined)
      const result: BrowserActionResult = {
        requestId: request.requestId, outcome, dispatched: true, observation,
        artifactIds: observation.screenshot ? [observation.screenshot.artifactId] : [],
        ...(message ? { message } : {})
      }
      await this.journal.append({
        at: nowIso(this.clock), profileId: this.profileId, sessionId: this.id, requestId: request.requestId,
        generation: this.generation, phase: 'outcome', actionType: request.action.type, dispatched: true, outcome
      })
      return result
    } catch (caught) {
      const preempted = abort.signal.aborted && abort.signal.reason === PREEMPTED
      // Nothing reached the page: the step may run again once the person is done (`exclusive`), and only then.
      const error = preempted && !dispatched ? new PreemptedBeforeDispatch() : caught
      const outcome = preempted && dispatched ? 'unknown-effect' : this.classifyActError(error, dispatched)
      await this.journal.append({
        at: nowIso(this.clock), profileId: this.profileId, sessionId: this.id, requestId: request.requestId,
        generation: this.generation, phase: 'outcome', actionType: request.action.type, dispatched, outcome
      })
      // The person's input cut in after the agent's had reached the page: never sent again (a second Pay or Submit).
      if (preempted && dispatched) {
        return {
          requestId: request.requestId, outcome: 'unknown-effect', dispatched: true, takeover: 'unknown', artifactIds: [],
          code: 'human_controlled', message: browserTakeoverMessage('unknown', 'The person')
        }
      }
      if (outcome === 'unknown-effect') {
        return {
          requestId: request.requestId,
          outcome,
          dispatched: true,
          artifactIds: [],
          code: unknownEffectCode(error),
          message: error instanceof Error ? error.message : String(error)
        }
      }
      throw error
    } finally {
      // Success, failure, a Stop or a takeover alike: the window's own file chooser comes back.
      await choosers?.stop()
      endNavigation?.()
      signal?.removeEventListener('abort', onAbort)
      fence?.removeEventListener('abort', onFence)
      if (this.inFlight?.requestId === request.requestId) this.inFlight = null
    }
  }

  /** An upload reads only copies MMS staged, each checked again here (`AttachedUploadPort`) before the page gets its path. */
  private async checkedUpload(action: Extract<BrowserAction, { type: 'upload' }>): Promise<BrowserAction> {
    if (!this.uploads) fail('unsupported', 'This browser tab cannot take file uploads')
    const staged = action.resolvedArtifacts
    if (!staged?.length || staged.length !== action.files.length) fail('artifact_denied', 'Upload files were not checked and staged by Mousse')
    let artifacts: BrowserResolvedArtifact[]
    try { artifacts = await this.uploads.verify({ profileId: this.profileId, sessionId: this.id, artifacts: staged }) }
    catch { fail('artifact_denied', 'Upload file was not staged by Mousse') }
    if (artifacts.length !== staged.length) fail('artifact_denied', 'Upload staging is incomplete')
    return { ...action, resolvedArtifacts: artifacts }
  }

  private addTab(uiTabId: AttachedUiTabId, guest: TrustedGuestRecord): SessionTab {
    const tab: SessionTab = {
      uiTabId,
      guest,
      activity: this.activityFor(uiTabId),
      transport: null,
      stopNav: null,
      attached: false,
      claimed: false,
      gone: new AbortController(),
      viewer: null,
      turnHold: null,
      reattachFailures: 0,
      state: {
        publicId: 'tab_' + randomUUID(),
        url: sanitizeUrl(guest.guest.getURL()),
        title: guest.guest.getTitle(),
        documentId: 'doc_' + randomUUID(),
        loaderId: '',
        frameId: '',
        routeSeq: 0
      }
    }
    this.tabs.set(tab.state.publicId, tab)
    return tab
  }

  /**
   * The session forgets a tab (closed, gone, or no longer the thread's): its debugger leaves the tab, so the next
   * agent to use it can attach, and a step waiting for it stops.
   */
  private forget(tab: SessionTab): void {
    if (this.inFlight?.tab === tab) this.fenceInFlight('cancelled')
    if (tab === this.heldTab) this.endHold()
    this.dropViewer(tab)
    tab.stopNav?.()
    tab.stopNav = null
    const transport = tab.transport
    tab.transport = null
    this.releaseTurnHold(tab)
    try { transport?.releaseAttachment() } catch { /* already gone */ }
    tab.gone.abort()
    this.tabs.delete(tab.state.publicId)
    this.refs.invalidateTab(tab.state.publicId)
    if (this.current === tab) this.current = this.anchor
  }

  /** Learns the window's tabs this thread may see, and forgets those it no longer may. */
  private refreshTabs(): void {
    if (!this.port || this.closed || this.disconnected) return
    const visible = new Set(this.port.visible(this.threadId, this.ownThreadOnly))
    for (const uiTabId of [...this.closingTabs]) if (!visible.has(uiTabId)) this.closingTabs.delete(uiTabId)
    for (const tab of [...this.tabs.values()]) {
      if (tab !== this.anchor && !visible.has(tab.uiTabId)) this.forget(tab)
    }
    for (const uiTabId of visible) {
      if (this.hasTab(uiTabId) || this.closingTabs.has(uiTabId)) continue
      const guest = this.registry.lookup(uiTabId)
      if (guest && !guest.guest.isDestroyed()) this.addTab(uiTabId, guest)
    }
  }

  private describe(tab: SessionTab): BrowserTab {
    const live = !tab.guest.guest.isDestroyed()
    return {
      id: tab.state.publicId,
      title: live ? tab.guest.guest.getTitle() || tab.state.title : tab.state.title,
      url: live ? sanitizeUrl(tab.guest.guest.getURL()) : tab.state.url,
      active: tab === this.current,
      ...(tab.activity.userActive() ? { userActive: true } : {})
    }
  }

  private claim(tab: SessionTab): void {
    if (tab === this.anchor || !this.port) return
    tab.guest = this.port.claim(tab.uiTabId, this.threadId, this.id, this.ownThreadOnly)
    tab.claimed = true
  }

  /**
   * The first call of a new turn moves the session to the thread's tab the person shows (`AttachedTabsPort.front`), so
   * the agent works where they look. Only between turns: a tab they switch to mid-turn waits for the next one, and a
   * step still running, a hand-over, or a tab another session drives keeps the session where it is.
   */
  private async followFront(turn: string | undefined): Promise<void> {
    if (!turn || turn === this.turn) return
    this.turn = turn
    const uiTabId = this.port?.front?.(this.threadId)
    if (!uiTabId || uiTabId === this.current.uiTabId || this.inFlight || this.controlOwner !== 'agent' || this.heldTab) return
    if (this.port!.drivenByOther(uiTabId, this.id)) return
    this.refreshTabs()
    const tab = [...this.tabs.values()].find((candidate) => candidate.uiTabId === uiTabId)
    if (!tab) return
    try {
      this.claim(tab)
      await this.assertBinding(tab)
      await this.attach(tab)
      this.current = tab
      this.touch()
      this.emitControl(tab)
    } catch { /* The tab went away or is another's: the session stays on its tab. */ }
  }

  /** The tab a call names (the current one when it names none). Reading never moves the session to another tab. */
  private async resolveTab(tabId: unknown): Promise<SessionTab> {
    let tab = this.current
    if (typeof tabId === 'string' && tabId !== this.current.state.publicId) {
      const named = this.tabs.get(tabId)
      if (!named) fail('stale_ref', 'Unknown attached tab')
      if (this.port && named !== this.anchor && !this.port.visible(this.threadId, this.ownThreadOnly).includes(named.uiTabId)) {
        this.forget(named)
        fail('stale_ref', 'This tab is no longer one of the thread\'s tabs')
      }
      this.claim(named)
      tab = named
    }
    await this.assertBinding(tab)
    await this.attach(tab)
    return tab
  }

  /** Attaches the debugger to a tab the session uses, once. */
  private async attach(tab: SessionTab): Promise<void> {
    if (tab.transport?.connected) return
    // The session used this tab before and its debugger left (`handleDisconnect`): this attaches it again.
    const reattaching = tab.attached
    tab.stopNav?.()
    const transport = new ElectronDebuggerTransport(tab.guest.guest.debugger, {
      interceptCommand: this.interceptCommand,
      beforeKeyboardDispatch: async () => {
        if (!this.keyboardFocus) fail('invalid_action', 'Keyboard input requires an owned focus scope')
        await this.keyboardFocus.focus()
      }
    })
    transport.attach()
    tab.transport = transport
    tab.attached = true
    transport.on('disconnect', () => this.handleDisconnect(tab, transport))
    transport.on('Page.frameNavigated', (params) => this.handleFrameNavigated(tab, params))
    tab.stopNav = tab.guest.guest.onNavigated((url, inPage) => {
      tab.state.url = sanitizeUrl(url)
      tab.state.routeSeq += 1
      // A hash or history change keeps the document, its refs, and the step running in it.
      if (inPage) {
        // Another view of the same document: refs stay, but an old screenshot's points may now land on other controls.
        for (const entry of this.observations.values()) {
          if (entry.tabId !== tab.state.publicId) continue
          delete entry.screenshot
          delete entry.captureScroll
        }
        this.touch(); this.emitControl(tab); return
      }
      this.invalidateDocument(tab, 'guest')
    })
    const cdp = this.requireCdp(tab)
    const enabling = Promise.all([
      cdp.send('Page.enable', {}, { sessionId: ATTACHED_CDP_SESSION }),
      cdp.send('DOM.enable', {}, { sessionId: ATTACHED_CDP_SESSION }),
      cdp.send('Runtime.enable', {}, { sessionId: ATTACHED_CDP_SESSION }),
      cdp.send('Accessibility.enable', {}, { sessionId: ATTACHED_CDP_SESSION }),
      cdp.send('Page.setLifecycleEventsEnabled', { enabled: true }, { sessionId: ATTACHED_CDP_SESSION })
    ])
    if (!reattaching) {
      await enabling
    } else {
      try {
        await enabling
        tab.reattachFailures = 0
      } catch (error) {
        // The next call tries again from a fresh attach; past the limit the session ends.
        if (tab.transport === transport) {
          tab.stopNav?.()
          tab.stopNav = null
          tab.transport = null
          try { transport.releaseAttachment() } catch { /* already gone */ }
        }
        tab.reattachFailures += 1
        if (tab.reattachFailures >= MAX_REATTACH_FAILURES) {
          this.markDisconnected('debugger')
          fail('worker_disconnected', 'Attached debugger could not attach to the tab again')
        }
        throw error
      }
    }
    if (tab.guest.botPartition !== undefined) await this.holdForTurn(tab, cdp)
  }

  /**
   * A bot's tab keeps painting out of sight and has emulated focus for as long as the session's debugger is on it (the
   * bot's turn: its run closes the session when it ends). Its window may be hidden or the tab parked behind the app.
   */
  private async holdForTurn(tab: SessionTab, cdp: CdpTransport): Promise<void> {
    if (!tab.turnHold) tab.turnHold = tab.guest.guest.holdBackgroundPainting?.() ?? (() => {})
    try {
      await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true }, { sessionId: ATTACHED_CDP_SESSION, timeoutMs: 2_000 })
    } catch {
      // A page that refused it still works where focus is not needed; the hold stays for its painting.
    }
  }

  /**
   * The session leaves a tab it drove: the person's take over of it ends with it, since no toggle shows on a tab no agent
   * is on. A tab it only listed, or one another live session still drives, keeps it.
   */
  private endTakeOver(tab: SessionTab): void {
    if (!tab.claimed || this.port?.drivenByOther(tab.uiTabId, this.id)) return
    tab.activity.endTakeOver()
  }

  /** The bot's turn hold on a tab ends (`holdForTurn`): background throttling comes back once nothing else holds the page. */
  private releaseTurnHold(tab: SessionTab): void {
    const release = tab.turnHold
    tab.turnHold = null
    release?.()
  }

  /** Keeps a page out of sight painting while `run` works in it (a step, a screenshot), whatever session it is. */
  private async painting<T>(tab: SessionTab, run: () => Promise<T>): Promise<T> {
    const release = tab.guest.guest.holdBackgroundPainting?.()
    try { return await run() }
    finally { release?.() }
  }

  /** Asks a page out of sight for a fresh frame before it is pictured, and waits (briefly) for it to be drawn. */
  private async nudgePaint(tab: SessionTab, cdp: CdpTransport): Promise<void> {
    tab.guest.guest.invalidate?.()
    await cdp.send('Runtime.evaluate', {
      expression: 'new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))',
      awaitPromise: true,
      returnByValue: true
    }, { sessionId: ATTACHED_CDP_SESSION, timeoutMs: 500 }).catch(() => undefined)
  }

  private async resolveActionTarget(request: BrowserActionRequest, tab: SessionTab): Promise<ActionableTarget | { from: ActionableTarget; to: ActionableTarget } | undefined> {
    const action = request.action
    if (action.type === 'drag') return { from: await this.resolveOneTarget(request, tab, action.from), to: await this.resolveOneTarget(request, tab, action.to) }
    const target = 'target' in action ? action.target : undefined
    if (!target) return undefined
    return this.resolveOneTarget(request, tab, target)
  }

  private async resolveOneTarget(request: BrowserActionRequest, tab: SessionTab, target: BrowserTarget): Promise<ActionableTarget> {
    const state = tab.state
    const cdp = this.requireCdp(tab)
    if (target.kind === 'image-point') {
      const observation = this.observations.get(request.observationId)
      if (!observation || observation.tabId !== state.publicId || observation.generation !== this.generation || observation.documentId !== state.documentId) {
        fail('stale_observation', 'Image point geometry is stale')
      }
      if (!observation.screenshot) fail('stale_observation', 'Observation has no screenshot; take a screenshot before using image-point targeting')
      await this.assertCaptureScroll(tab, observation.captureScroll)
      let mapped: { x: number; y: number }
      try { mapped = imagePointToViewport(target.point, observation.screenshot, observation.viewport) }
      catch { fail('invalid_geometry', 'Image point is outside the screenshot') }
      // CDP takes whole pixels here; the exact point is kept for the hit test and the input.
      const located = await cdp.send<{ backendNodeId?: number }>('DOM.getNodeForLocation', {
        x: Math.round(mapped.x), y: Math.round(mapped.y), includeUserAgentShadowDOM: false
      }, { sessionId: ATTACHED_CDP_SESSION, signal: this.inFlight?.abort.signal })
      if (!located.backendNodeId) fail('not_actionable', 'No DOM target exists at the image point')
      const prepared = await prepareActionableTarget(cdp, ATTACHED_CDP_SESSION, {
        backendNodeId: located.backendNodeId, frameRef: 'frame_' + state.frameId, cdpSessionId: ATTACHED_CDP_SESSION, frameId: state.frameId, fingerprint: 'image-point'
      }, this.inFlight?.abort.signal, { point: mapped })
      const hit = await cdp.send<{ result?: { value?: { ok?: boolean } } }>('Runtime.callFunctionOn', {
        objectId: prepared.objectId,
        functionDeclaration: 'function(x, y) { const hit = document.elementFromPoint(x, y); return { ok: this === hit || this.contains(hit) }; }',
        arguments: [{ value: mapped.x }, { value: mapped.y }],
        returnByValue: true
      }, { sessionId: ATTACHED_CDP_SESSION, signal: this.inFlight?.abort.signal })
      if (!hit.result?.value?.ok) fail('not_actionable', 'Image point is intercepted by an overlay')
      return { ...prepared, point: mapped }
    }
    if (!this.refs.hasObservation(request.observationId)) fail('stale_observation', 'Observation is not in the reference store')
    const identity: ReferenceIdentity = {
      profileId: this.profileId,
      sessionId: this.id,
      generation: this.generation,
      tabId: state.publicId,
      documentId: state.documentId,
      observationId: request.observationId
    }
    let stored
    try {
      stored = this.refs.resolve({ ...identity, documentId: state.documentId }, target.kind === 'ref' ? target.ref : '')
    } catch (error) {
      if (error instanceof Error && error.message === 'stale_observation') fail('stale_observation', 'Observation is not in the reference store')
      if (error instanceof Error && error.message === 'stale_ref') fail('stale_ref', 'Element reference is stale')
      throw error
    }
    if (stored.identity.documentId !== state.documentId) fail('stale_ref', 'Reference belongs to a previous document')
    // A file input takes its files without a click: one hidden behind a styled button still takes them.
    return prepareActionableTarget(cdp, stored.cdpSessionId ?? ATTACHED_CDP_SESSION, stored, this.inFlight?.abort.signal,
      request.action.type === 'upload' ? { fileInput: true } : undefined)
  }

  /**
   * The agent cursor moves to the resolved target over the tab, and glides there for a moment
   * before the input is sent, so the person watching sees where the agent acts.
   */
  private async glideCursor(request: BrowserActionRequest, tab: SessionTab, target: ActionableTarget | { from: ActionableTarget; to: ActionableTarget } | undefined, signal: AbortSignal): Promise<void> {
    if (!this.onAgentCursor) return
    if (target && !('from' in target) && target.unplaced) return
    const point = target ? ('from' in target ? target.from.point : target.point) : undefined
    const viewport = this.observations.get(request.observationId)?.viewport
    if (!viewport) return
    const cursor = agentCursorFor(request.action, point, { width: viewport.cssWidth, height: viewport.cssHeight }, this.clock().getTime(), tab.state.publicId)
    if (!cursor) return
    let shown = false
    try { shown = this.onAgentCursor({ uiTabId: tab.uiTabId, cursor }) } catch { /* a view never fails an action */ }
    if (!shown) return
    try {
      await sleep(AGENT_CURSOR_GLIDE_MS, signal)
    } catch {
      fail('cancelled', 'Action cancelled before dispatch')
    }
    if (target && 'from' in target) {
      const dropped = { ...cursor, x: target.to.point.x, y: target.to.point.y }
      setTimeout(() => { try { this.onAgentCursor?.({ uiTabId: tab.uiTabId, cursor: { ...dropped, at: this.clock().getTime() } }) } catch { /* view only */ } }, 150)
    }
  }

  /**
   * The ref an earlier observation of this tab and document gave, from the one named first, then the newest. Refused
   * as stale when no held observation knows it.
   */
  private resolveHeldRef(tab: SessionTab, ref: string, observationId?: unknown): Readonly<ObservedNode> {
    const ids = [...this.observations.keys()].reverse()
    if (typeof observationId === 'string') ids.unshift(observationId)
    for (const id of ids) {
      const entry = this.observations.get(id)
      if (!entry || entry.tabId !== tab.state.publicId || entry.generation !== this.generation || entry.documentId !== tab.state.documentId || !this.refs.hasObservation(id)) continue
      try {
        return this.refs.resolve({ profileId: this.profileId, sessionId: this.id, generation: this.generation, tabId: tab.state.publicId, documentId: entry.documentId, observationId: id }, ref)
      } catch {
        continue
      }
    }
    fail('stale_ref', 'Observed ref is not valid for this session')
  }

  /** An image point is where it was only while the page stays scrolled as it was when its screenshot was taken. */
  private async assertCaptureScroll(tab: SessionTab, captureScroll: ViewportScroll | undefined): Promise<void> {
    if (!captureScroll) fail('stale_observation', 'The page moved while that screenshot was taken; take a new screenshot')
    const now = await readViewportScroll(this.requireCdp(tab), ATTACHED_CDP_SESSION, this.inFlight?.abort.signal)
    if (!sameScroll(captureScroll, now)) fail('stale_observation', 'The page scrolled since that screenshot; take a new screenshot')
  }

  /** Checks again, just before input is sent, that the page has not scrolled under an action's image points. */
  private async recheckImagePoints(request: BrowserActionRequest, tab: SessionTab): Promise<void> {
    const action = request.action
    const targets = action.type === 'drag' ? [action.from, action.to] : 'target' in action && action.target ? [action.target] : []
    if (!targets.some((target) => target.kind === 'image-point')) return
    await this.assertCaptureScroll(tab, this.observations.get(request.observationId)?.captureScroll)
  }

  /** The node of an `expected` element condition, when it names one. */
  private expectedNode(tab: SessionTab, request: BrowserActionRequest): number | undefined {
    if (request.expected?.type !== 'element') return undefined
    try { return this.resolveHeldRef(tab, request.expected.ref, request.observationId).backendNodeId } catch { return undefined }
  }

  /** The box of an element in the tab's viewport, or null when it is not laid out. */
  private async nodeViewportBounds(tab: SessionTab, node: ObservedNode): Promise<Bounds | null> {
    try {
      const quads = await this.requireCdp(tab).send<{ quads?: number[][] }>('DOM.getContentQuads', { backendNodeId: node.backendNodeId }, { sessionId: ATTACHED_CDP_SESSION })
      const points = (quads.quads ?? []).filter((quad) => quad.length >= 8)
      if (!points.length) return null
      const xs = points.flatMap((quad) => [quad[0]!, quad[2]!, quad[4]!, quad[6]!])
      const ys = points.flatMap((quad) => [quad[1]!, quad[3]!, quad[5]!, quad[7]!])
      return { x: Math.min(...xs), y: Math.min(...ys), width: Math.max(...xs) - Math.min(...xs), height: Math.max(...ys) - Math.min(...ys) }
    } catch {
      return null
    }
  }

  /** Whether a URL is the tab's current document with another `#fragment`, as its guest or its last observation knows it. */
  private sameDocumentAs(tab: SessionTab, target: string): boolean {
    let live = ''
    try { live = tab.guest.guest.isDestroyed() ? '' : tab.guest.guest.getURL() } catch { /* gone */ }
    return (!!live && sameDocumentUrl(live, target)) || sameDocumentUrl(tab.state.url, target)
  }

  /** Whether the page's document has been parsed (`interactive`) or fully loaded. */
  private async documentReady(tab: SessionTab): Promise<boolean> {
    try {
      const ready = await this.requireCdp(tab).send<{ result?: { value?: unknown } }>('Runtime.evaluate', { expression: 'document.readyState', returnByValue: true }, { sessionId: ATTACHED_CDP_SESSION, timeoutMs: 2_000 })
      return ready.result?.value === 'complete' || ready.result?.value === 'interactive'
    } catch {
      return false
    }
  }

  /** The element the observation shows for a node, through its refs. */
  private elementOfNode(observation: BrowserObservation, backendNodeId: number): BrowserElement | undefined {
    const identity: ReferenceIdentity = { profileId: this.profileId, sessionId: this.id, generation: this.generation, tabId: observation.tabId, documentId: observation.documentId, observationId: observation.observationId }
    return observation.elements.find((element) => {
      try { return this.refs.resolve(identity, element.ref).backendNodeId === backendNodeId } catch { return false }
    })
  }

  private async matchWait(observation: BrowserObservation, condition: BrowserWaitCondition, tab: SessionTab, node?: number): Promise<boolean> {
    switch (condition.type) {
      case 'url':
        if (condition.equals) return observation.url === condition.equals
        return observation.url.includes(condition.includes ?? '')
      case 'text': {
        const haystack = `${observation.title} ${observation.elements.map((element) => `${element.name ?? ''} ${element.text ?? ''}`).join(' ')}`
        if (haystack.includes(condition.text)) return condition.present
        // Cut short by its budget, the observation may not reach the text: the whole page is searched for it.
        if (!observation.truncated) return !condition.present
        return condition.present === await this.pageHasText(tab, condition.text)
      }
      case 'element': {
        const element = node === undefined ? undefined : this.elementOfNode(observation, node)
        if (!element) return condition.state === 'hidden'
        if (condition.state === 'visible') return element.states.includes('visible')
        if (condition.state === 'hidden') return element.states.includes('hidden')
        if (condition.state === 'enabled') return element.states.includes('enabled')
        return element.states.includes('disabled')
      }
      case 'document-ready':
        return this.documentReady(tab)
    }
  }

  /** Whether the page shows `text` anywhere, read from its whole tree (no refs are given out). */
  private async pageHasText(tab: SessionTab, text: string): Promise<boolean> {
    const collected = await collectStructuredObservation(this.requireCdp(tab), ATTACHED_CDP_SESSION, { visibleOnly: false, maxElements: 50, match: { text } })
    return collected.title.includes(text) || collected.elements.some((element) => `${element.name ?? ''} ${element.text ?? ''}`.includes(text))
  }

  private classifyActError(error: unknown, dispatched: boolean): BrowserActionResult['outcome'] {
    if (error instanceof CdpDisconnectedError) return dispatched ? 'unknown-effect' : 'failed'
    if (isBrowserWorkerError(error) && error.code === 'cancelled') return dispatched ? 'unknown-effect' : 'failed'
    if (error && typeof error === 'object' && 'code' in error && (error as { code?: unknown }).code === 'cancelled') return dispatched ? 'unknown-effect' : 'failed'
    if (error && typeof error === 'object' && 'code' in error && (error as { code?: unknown }).code === 'timeout') return dispatched ? 'unknown-effect' : 'failed'
    if (isBrowserWorkerError(error) && error.code === 'human_controlled') return dispatched ? 'unknown-effect' : 'failed'
    return 'failed'
  }

  /** Ends the hold this session placed for the person (`takeControl`), and no other session's. */
  private endHold(): void {
    const held = this.heldTab
    this.heldTab = null
    held?.activity.setHumanHold(false)
  }

  private fenceInFlight(reason: 'cancelled' | 'human_controlled'): void {
    if (!this.inFlight) return
    this.inFlight.abort.abort(reason)
  }

  private handleDisconnect(tab: SessionTab, transport: ElectronDebuggerTransport): void {
    if (this.closed || tab.transport !== transport) return
    this.releaseTurnHold(tab)
    // The first tab itself is gone: the session ends (the registry dropping the tab says the same).
    if (tab === this.anchor && tab.guest.guest.isDestroyed()) { this.markDisconnected('debugger'); return }
    // Only the debugger went away and the tab is still there. The session detaches it itself when a command times out
    // (`detachOnTimeout`, a page frozen past the timeout) and when a failed focus restore lets it go
    // (`releaseAttachment`). The session attaches it again when it next uses that tab (ending after
    // `MAX_REATTACH_FAILURES` failed tries in a row). What was read of it before may be stale, so its refs go; a step
    // running in it stops.
    if (this.inFlight?.tab === tab) this.fenceInFlight('cancelled')
    this.dropViewer(tab)
    tab.stopNav?.()
    tab.stopNav = null
    tab.transport = null
    this.refs.invalidateTab(tab.state.publicId)
  }

  private handleFrameNavigated(tab: SessionTab, params: unknown): void {
    const frame = (params as { frame?: { id?: string; parentId?: string; loaderId?: string; url?: string } })?.frame
    if (!frame || frame.parentId) return
    // The same loader in the same frame is the document already known: nothing to invalidate.
    if (frame.loaderId && frame.loaderId === tab.state.loaderId && (frame.id ?? tab.state.frameId) === tab.state.frameId) return
    tab.state.loaderId = frame.loaderId ?? tab.state.loaderId
    tab.state.frameId = frame.id ?? tab.state.frameId
    tab.state.url = sanitizeUrl(frame.url ?? tab.state.url)
    this.invalidateDocument(tab, 'cdp')
  }

  /**
   * A new document in a tab: its refs and pictures go, and a step in that tab that did not navigate it is fenced. The
   * generation stays (only a change of control moves it): the document id fences what belonged to the old page. One
   * navigation is reported by both the debugger and the guest; the second report changes nothing.
   */
  private invalidateDocument(tab: SessionTab, source: 'cdp' | 'guest'): void {
    const now = Date.now()
    const last = tab.state.lastNavigation
    if (last && last.source !== source && last.url === tab.state.url && now - last.at < NAVIGATION_DEDUPE_MS) {
      tab.state.lastNavigation = undefined
      return
    }
    tab.state.lastNavigation = { url: tab.state.url, source, at: now }
    const inFlight = this.inFlight?.tab === tab ? this.inFlight : null
    const ownNavigation = inFlight?.dispatched === true && NAVIGATING_ACTIONS.has(inFlight.actionType)
    if (inFlight && !ownNavigation) this.fenceInFlight('cancelled')
    tab.state.documentId = 'doc_' + randomUUID()
    tab.viewer?.committed()
    this.refs.invalidateTab(tab.state.publicId)
    for (const [id, entry] of this.observations) if (entry.tabId === tab.state.publicId) this.observations.delete(id)
    this.touch()
    this.emitControl(tab)
  }

  private async assertBinding(tab: SessionTab): Promise<void> {
    if (this.closed) fail('session_closed', 'Attached browser session is closed')
    if (this.disconnected || this.lifecycle === 'disconnected') fail('worker_disconnected', 'Attached debugger is disconnected')
    const record = await this.registry.assertDispatchAllowed({
      uiTabId: tab.uiTabId,
      profileId: this.profileId,
      profileEpoch: this.profileEpoch,
      threadId: this.threadId
    })
    tab.guest = record
  }

  private requireCdp(tab: SessionTab): CdpTransport {
    if (!tab.transport || this.closed) fail('session_closed', 'Attached browser session is closed')
    if (this.disconnected || !tab.transport.connected) fail('worker_disconnected', 'Attached debugger is disconnected')
    return tab.transport
  }

  private touch(): void {
    this.updatedAt = nowIso(this.clock)
  }

  /** The window hears each tab the session has used (`all`), or one tab. */
  private emitControl(which: SessionTab | 'all' = this.current): void {
    if (!this.onControlStateChange) return
    const tabs = which === 'all' ? [...this.tabs.values()].filter((tab) => tab.attached || tab === this.current) : [which]
    for (const tab of tabs) this.onControlStateChange(this.controlState(tab))
  }
}
