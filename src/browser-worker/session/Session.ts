import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { ensureWindowsBrowserSandboxAccess } from '../../shared/browser/windowsSandboxPermissions.mjs'
import {
  type BrowserActionRequest,
  type BrowserAction,
  type BrowserTarget,
  type BrowserActionResult,
  type BrowserElement,
  type BrowserHumanInput,
  type BrowserHumanInputResult,
  type BrowserLifecycle,
  type BrowserMouseButton,
  type BrowserObservation,
  type BrowserPageDialog,
  type BrowserPoint,
  type BrowserPictureHits,
  type BrowserPictureSpot,
  type BrowserSelectPicker,
  type BrowserSessionRecord,
  type BrowserTab,
  type BrowserTakeoverEffect,
  type BrowserViewerFrame,
  type BrowserViewerUpdate,
  type BrowserWaitCondition,
  type BrowserWorkerRequest,
  browserTakeoverMessage
} from '../../shared/browser/types'
import { AGENT_CURSOR_GLIDE_MS, agentCursorFor, agentCursorLive, type BrowserAgentCursor } from '../../shared/browser/agentCursor'
import { imagePointToViewport } from '../../shared/browser/geometry'
import { validateBrowserActionRequest, validateBrowserHumanInput, validateBrowserWait } from '../../shared/browser/validation'
import { ScopedArtifactWriter } from '../artifacts'
import { launchManagedChrome, type LaunchedChrome } from '../cdp/launch'
import { fail } from '../errors'
import { readWorkspaceLock, WorkspaceLock } from '../lifecycle/lock'
import { isProcessAlive } from '../lifecycle/process'
import { ephemeralUserDataDir, workspaceLockPath, workspaceUserDataDir } from '../lifecycle/paths'
import { BrowserReferenceStore, type ObservedNode, type ReferenceIdentity } from '../observation/ReferenceStore'
import { collectStructuredObservation, MAX_OBSERVATION_ELEMENTS, readViewportScroll, type CollectedObservation, type ObservationCandidate, type ViewportScroll } from '../observation/collect'
import { captureViewportScreenshot } from '../observation/screenshot'
import { framesInside, placeAttachedFrame, type FrameBounds, type FrameTreeEntry, type FrameTreeNode } from './frameTree'
import { MAX_WAIT_MS, SCREENCAST_MAX_HEIGHT, ViewerCaptures, type ViewerTabInfo } from '../observation/screencast'
import { labelledControl, prepareActionableTarget, readControlValue, TRUSTED_HIT, type ActionableTarget } from '../action/actionability'
import { frameStepAt, pointInFrame } from '../action/framePoint'
import { dispatchAction, dispatchHumanInput, navigateHistory, navigateTab, navigationPace, readOpenedPageSigns, readPageSigns, readSelectedText, type DispatchedHumanInput, type NavigationOptions } from '../action/dispatch'
import { BROWSER_PROBLEM_CODES, browserNoteForPerson, browserProblemMessage, classifyOpenedPage, hostOf, type BrowserNavigation, type BrowserProblem } from '../../shared/browser/navigation'
import { ScopedActionJournal } from '../action/journal'
import { forgetSelect, pickerOpener, pickOption, readOpenedSelect } from '../action/selectPicker'
import { CdpDisconnectedError, isCdpTargetGoneError } from '../cdp/connection'
import { boundText, nowIso, optionalBoolean, optionalString, requiredId, sanitizeUrl, sleep, workerWarning } from '../util'
import { BrowserWorkerError, isBrowserWorkerError } from '../errors'
import { NO_PROGRESS_MESSAGE, RepeatedActionTracker, sameDocumentUrl } from './progress'
import { browserWindowDisplay, type BrowserWindowDisplay, type BrowserWindowEnd, type BrowserWindowState } from '../../shared/browser/window'
import { WATCHED_BROWSER_PAGE, WATCHED_BROWSER_PANE, sameWatchedBrowserPageSize, watchedBrowserPageSize, type WatchedBrowserPageSize } from '../../shared/browser/watched'

export interface SessionConfig {
  profileId: string
  browserRoot: string
  artifactRoot: string
  executablePath: string
  browserVersion: string
  chromeExtraArgs?: string[]
  clock?: () => Date
}

interface TabState {
  publicId: string
  targetId: string
  cdpSessionId: string
  url: string
  title: string
  documentId: string
  loaderId: string
  frameId: string
  /**
   * The page the tab shows, renewed only when another page commits (an observation renews
   * `documentId` each time): a person's input on a picture is checked against it.
   */
  page: string
  /** Counts same-document route changes: a screenshot taken before one has no known geometry. */
  routeSeq: number
}

interface AttachedFrameState {
  sessionId: string
  frameId: string
  parentFrameId?: string
  targetId: string
  url: string
  /** The session of the page (a tab or a page a site opened) this frame is in: it belongs to that page alone. */
  pageSessionId: string
  /**
   * The session whose document holds this frame's `<iframe>`, as Chromium attached it: the page's, or
   * that of a frame from another site, whose `<iframe>` may sit in a same-site frame of its own (one
   * with no session, so `parentFrameId` alone names no session to ask).
   */
  ownerSessionId: string
}

/** The element an observation is narrowed to (`observe({ ref })`): an `<iframe>` brings the frame it shows. */
interface ObserveScope { node: ObservedNode; sessionId: string; contentFrameId?: string }

/** Chromium's answer to `DOM.getNodeForLocation` when nothing is at the point. */
function isNoNodeAtLocation(error: unknown): boolean {
  return !!error && typeof error === 'object' && 'cdpCode' in error && /no node found at given location/i.test(String((error as { message?: unknown }).message ?? ''))
}

/** A frame's URL as frame trees give it: without credentials or fragment. */
function frameUrlKey(value: string): string {
  const url = sanitizeUrl(value)
  const hash = url.indexOf('#')
  return hash >= 0 ? url.slice(0, hash) : url
}

/** Whether two scroll positions are the same, to the CSS pixel. */
function sameScroll(a: ViewportScroll, b: ViewportScroll): boolean {
  return Math.abs(a.scrollX - b.scrollX) <= 1 && Math.abs(a.scrollY - b.scrollY) <= 1
}

function boundsOverlap(a: FrameBounds, b: FrameBounds): boolean {
  return a.x <= b.x + b.width && a.x + a.width >= b.x && a.y <= b.y + b.height && a.y + a.height >= b.y
}

/** Whether `outer` holds all of `inner` and more (half a pixel of rounding aside): a box around it, not on it. */
function encloses(outer: FrameBounds, inner: FrameBounds): boolean {
  return outer.x <= inner.x + 0.5 && outer.y <= inner.y + 0.5 && outer.x + outer.width >= inner.x + inner.width - 0.5
    && outer.y + outer.height >= inner.y + inner.height - 0.5 && outer.width * outer.height > inner.width * inner.height + 1
}

/** How many frames from other sites, one inside the next, an image point is followed into. */
const MAX_IMAGE_POINT_FRAME_DEPTH = 8

/**
 * Actions that need the field itself: one aimed at a label's words acts on the field the label names. Not `check`: a
 * styled checkbox hides its input, and a click on its label's words already toggles it.
 */
const FIELD_ACTIONS = new Set<BrowserActionRequest['action']['type']>(['fill', 'type', 'select'])

/** A target that is only a viewport point (a wheel at a spot): no element stands behind it. */
function pointTarget(cdpSessionId: string, point: { x: number; y: number }): ActionableTarget {
  return { cdpSessionId, backendNodeId: 0, objectId: '', point, bounds: { x: point.x, y: point.y, width: 0, height: 0 }, disabled: false, hidden: false, readOnly: false, tag: '', type: '', secret: false }
}

function originOf(value: string): string | undefined {
  try {
    const origin = new URL(value).origin
    return origin && origin !== 'null' ? origin : undefined
  } catch {
    return undefined
  }
}

/**
 * A page or frame carrying the automation mark (`navigator.webdriver`), by its CDP session: every one
 * Chromium attached, each held before its first script until its mark was set.
 */
interface MarkedTarget {
  sessionId: string
  targetId: string
  type: 'page' | 'iframe'
  /** The page it is, or the page whose frame it is (through every level of nested frames). */
  pageSessionId: string
}

/** A cookie as `Storage.getCookies` read it, ready for `Storage.setCookies`. */
type CarriedCookie = Record<string, unknown>

/** What a restart carries: the cookies, and the tabs it keeps (by id, in order) with the one in front. */
interface Carried {
  cookies: CarriedCookie[]
  tabs: string[]
  front?: string
}

/** The browser in a window on the person's screen: copies of its cookies, and its tabs that left it. */
interface WindowRun {
  display?: BrowserWindowDisplay
  /** The cookies as read lately, oldest first, each with when it was asked for. */
  shots: Array<{ at: number; cookies: CarriedCookie[] }>
  /** When each of the session's tabs left the window (the person closed it, or the window closed). */
  gone: Map<string, number>
  /** It is closing (`closeWindow`, `windowClosed`): nothing else ends it. */
  ending: boolean
  timer?: ReturnType<typeof setInterval>
  soon?: ReturnType<typeof setTimeout>
  check?: ReturnType<typeof setTimeout>
}

type Settled<T> = { ok: true; value: T } | { ok: false; error: unknown }

const MAX_ATTACHED_FRAMES_PER_OBSERVATION = 32
/** An observation's warning while its page is still loading (`browser_wait` `document-ready` waits it out). */
export const PAGE_STILL_LOADING = 'page-still-loading'
/** What every use of a session hears once its Chromium went away by itself. */
const BROWSER_STOPPED = 'The browser stopped'
/** How long a new page or frame is held for its mark before it is let go. A page a site opens without an opener has no renderer yet: it answers only once it runs. */
const MARK_BEFORE_RUN_MS = 1_000
/** How long after that its mark may still take before the page is closed: it never runs on unmarked. */
const MARK_AFTER_RUN_MS = 10_000
/** How long Take over and Give back wait for each page or frame to take its mark, per try (a page with an open dialog never answers). */
const MARK_ANSWER_MS = 2_000
/** How long a starting session waits for Chromium's own window before it opens its first tab (`startupWindow`); it is up in well under a second. */
const STARTUP_WINDOW_MS = 5_000
/** How often a browser in a window has its cookies read (and soon after each page commits): what its own close button can lose. */
const WINDOW_SHOT_MS = 1_000
const WINDOW_SHOT_SOON_MS = 150
const MAX_WINDOW_SHOTS = 8
/** Copies read this close to the window beginning to close may already lack them: Chromium drops them as its last window closes. */
const WINDOW_SHOT_MARGIN_MS = 300
/** Tabs that leave the window within this long of each other are the window closing, not the person closing one tab. */
const WINDOW_CLOSE_BURST_MS = 1_500
/** How long after a tab of the window closes it is checked whether any page is left. */
const WINDOW_CHECK_MS = 400
/** How long a restart waits for its tabs' pages to commit before it answers. */
const WINDOW_RELOAD_MS = 15_000
/** The longest `window.wait`. */
const MAX_WINDOW_WAIT_MS = 25_000

function settle<T>(promise: Promise<T>): Promise<Settled<T>> {
  return promise.then((value) => ({ ok: true as const, value }), (error: unknown) => ({ ok: false as const, error }))
}

export class ManagedSession {
  readonly id: string
  readonly profileId: string
  readonly persistent: boolean
  readonly workspaceId?: string
  generation = 1
  lifecycle: BrowserLifecycle = 'starting'
  controlLeaseId: string
  controlOwner: 'agent' | 'human' = 'agent'
  createdAt: string
  updatedAt: string
  private chrome: LaunchedChrome | null = null
  private lock: WorkspaceLock | null = null
  private refs: BrowserReferenceStore
  private tabs = new Map<string, TabState>()
  private frames = new Map<string, AttachedFrameState>()
  private frameLoaders = new Map<string, string>()
  private activeTabId = ''
  private inFlight: { requestId: string; dispatched: boolean; abort: AbortController; tabSessionId: string } | null = null
  private readonly artifacts: ScopedArtifactWriter
  private readonly journal: ScopedActionJournal
  private readonly clock: () => Date
  private closed = false
  private closing = false
  /** Chromium went away by itself (`browserEnded`). */
  private ended = false
  private closeWork: Promise<void> | null = null
  private readonly sessionAbort = new AbortController()
  private readonly ops = new Set<Promise<unknown>>()
  private readonly frameEnables = new Map<string, Promise<void>>()
  private userDataDir = ''
  /** Observations still held, by id; `captureScroll` is where the page was scrolled as its screenshot was taken (unset when it moved meanwhile). */
  private observations = new Map<string, { tabId: string; generation: number; documentId: string; viewport: BrowserObservation['viewport']; sizeSeq: number; routeSeq: number; screenshot?: BrowserObservation['screenshot']; captureScroll?: ViewportScroll }>()
  private readonly repeats = new RepeatedActionTracker()
  private downloadDir = ''
  private downloadNames = new Map<string, string>()
  private downloadStates = new Map<string, 'inProgress' | 'completed' | 'canceled' | 'interrupted'>()
  /** Where the agent last acted (`agentCursor.ts`): held here, drawn by viewers over `frame()`, never in the page. */
  private cursor: BrowserAgentCursor | undefined
  /**
   * The target Chromium paints: the tab last brought to the front (`toFront`) or opened. Kept true:
   * a tab a site opens while the agent has the browser is sent behind again at once (nobody uses it);
   * one it opens while a person holds it comes to the front for them (`adoptOpened`). When the front
   * tab closes, the tab in front before it comes back (`frontGone`), rather than the one Chromium would pick.
   */
  private frontTargetId = ''
  /** Tabs in the order they came to the front, the latest last. */
  private frontHistory: string[] = []
  /**
   * Tabs a site opened while a person held the browser (a sign-in pop-up), each with the tab that opened it, oldest
   * first: a person watching the opener is told (`opened` in `frame.next`), so their view moves to it.
   */
  private readonly openedBy = new Map<string, string>()
  /** The pictures of the tabs people watch (`frame.next`, `frame`), created on the first one asked for. */
  private viewers: ViewerCaptures | null = null
  /**
   * The size every tab's page is laid out at, in CSS pixels, and its pixel ratio: the default, or a
   * person's large view of it (`page.resize`), as a window would be resized. New tabs take it too.
   */
  private page: WatchedBrowserPageSize = { ...WATCHED_BROWSER_PAGE.default }
  /** Counts the page's resizes: a picture or a screenshot from before the last one places nothing. */
  private sizeSeq = 0
  /** The screen of the running Chromium (`screenAt`): its id, its size in CSS pixels and its pixel ratio. */
  private screen?: { chrome: LaunchedChrome; id: string; width: number; height: number; scale: number }
  /** Screen changes, one after another. */
  private screenWork: Promise<void> = Promise.resolve()
  /** Each tab's title as its page last set it, by target id, for people watching. */
  private readonly viewerTitles = new Map<string, string>()
  /** Tabs whose page is still loading (its main frame started and has not stopped), by CDP session. */
  private readonly loadingTabs = new Set<string>()
  /** What each tab's last navigation ran into, or what its opened page needs, by CDP session: for people watching. */
  private readonly tabProblems = new Map<string, BrowserProblem>()
  /** A tab's page to be read again for what it needs (`recheckPage`), by CDP session. */
  private readonly pageRechecks = new Map<string, ReturnType<typeof setTimeout>>()
  /** Tabs with a navigation under way that reads its page (watchNavigation), and how many, by CDP session. */
  private readonly readingTabs = new Map<string, number>()
  /** How the session's first page went (`start` with a URL): a slow or failed page never fails the session. */
  firstNavigation: BrowserNavigation | undefined
  /** Pages and frames carrying the automation mark (`markAutomation`), by CDP session. */
  private readonly marked = new Map<string, MarkedTarget>()
  /**
   * Pages that read as automated whoever holds the browser: a tab the agent was still opening when a
   * person took over, until it closes. Keyed by page session.
   */
  private readonly agentPages = new Set<string>()
  /** Each new page's hold until its mark is set (`holdUntilMarked`), by target id: resolves true when it runs marked. */
  private readonly attachWork = new Map<string, { sessionId: string; work: Promise<boolean> }>()
  private readonly attachWaiters = new Map<string, Array<() => void>>()
  /** Tabs the agent is opening (`newTab`): a person taking over stops and closes them. */
  private readonly openingTabs = new Set<{ abort: AbortController; pageSessionId?: string }>()
  /** Each tab's open dialog (alert, confirm, prompt, leave page), by CDP session: the page waits for its answer. */
  private readonly tabDialogs = new Map<string, BrowserPageDialog>()
  /** Each tab's file picker waiting for the person, and the site that asks, by CDP session. */
  private readonly tabChoosers = new Map<string, PageChooser>()
  /** The dropdown the person's last press or key opened in each tab (its handle in the page), for their `pick`. */
  private readonly tabSelects = new Map<string, string>()
  /** A person's input waiting on a tab that may open a dialog (`untilDialog`), by CDP session. */
  private readonly dialogWaiters = new Map<string, Set<() => void>>()
  /** What the person holds down now, so it is let go of when they leave (`releaseHuman`). */
  private humanPressed: HumanPressed = { keys: new Map(), buttons: new Set(), composing: false }
  /** What the person held when they left while the page showed a dialog: let go of once it is answered, by CDP session. */
  private readonly owedRelease = new Map<string, HumanPressed>()
  /** Each tab's own world for reading what is under a point (`readHits`), by CDP session, for its current page. */
  private readonly hitWorlds = new Map<string, { page: string; contextId: Promise<number> }>()
  /** Whether pages are refused the clipboard now (a person holds the browser: `guardClipboard`). */
  private clipboardGuarded = false
  /** The browser has a window on the person's screen ("Open in a window"), and what that window carries when it closes. */
  private windowed: WindowRun | null = null
  /** Chromium is starting again (into a window, or out of one): other calls wait for it to finish. */
  private switching = false
  private windowSerial = 0
  private windowEnded: BrowserWindowEnd | undefined
  private readonly windowWaiters = new Set<() => void>()

  constructor(private readonly config: SessionConfig, options: { persistent: boolean; workspaceId?: string; runId?: string; threadId?: string }) {
    this.id = 'sess_' + randomUUID()
    this.profileId = config.profileId
    this.persistent = options.persistent
    this.workspaceId = options.workspaceId
    this.controlLeaseId = 'lease_' + randomUUID()
    this.createdAt = nowIso(config.clock)
    this.updatedAt = this.createdAt
    this.clock = config.clock ?? (() => new Date())
    this.refs = new BrowserReferenceStore({ profileId: this.profileId, sessionId: this.id, generation: this.generation })
    this.artifacts = new ScopedArtifactWriter(config.artifactRoot)
    this.journal = new ScopedActionJournal(config.browserRoot)
    this.runId = options.runId
    this.threadId = options.threadId
  }

  readonly runId?: string
  readonly threadId?: string

  record(): BrowserSessionRecord {
    return {
      id: this.id,
      profileId: this.profileId,
      ...(this.runId ? { runId: this.runId } : {}),
      ...(this.threadId ? { threadId: this.threadId } : {}),
      ...(this.workspaceId ? { workspaceId: this.workspaceId } : {}),
      persistent: this.persistent,
      backend: 'managed-chromium',
      browserVersion: this.config.browserVersion,
      generation: this.generation,
      lifecycle: this.lifecycle,
      controlLeaseId: this.controlLeaseId,
      createdAt: this.createdAt,
      updatedAt: this.updatedAt
    }
  }

  async start(initialUrl?: string, signal?: AbortSignal): Promise<BrowserSessionRecord> {
    return this.trackOp(signal, (opSignal) => this.startOwned(initialUrl, opSignal))
  }

  private async startOwned(initialUrl: string | undefined, signal: AbortSignal): Promise<BrowserSessionRecord> {
    this.throwIfUnavailable(signal)
    if (this.persistent) {
      if (!this.workspaceId) fail('invalid_action', 'Persistent sessions require a workspaceId')
      const lockPath = workspaceLockPath(this.config.browserRoot, this.profileId, this.workspaceId)
      const previous = readWorkspaceLock(lockPath)
      if (previous && previous.pid !== process.pid) this.generation = Math.max(this.generation, previous.generation + 1)
      this.refs = new BrowserReferenceStore({ profileId: this.profileId, sessionId: this.id, generation: this.generation })
      this.lock = new WorkspaceLock(lockPath)
      this.lock.acquire(this.id, this.generation)
      this.userDataDir = workspaceUserDataDir(this.config.browserRoot, this.profileId, this.workspaceId)
    } else {
      this.userDataDir = ephemeralUserDataDir(this.config.browserRoot, this.profileId, this.id)
    }
    this.downloadDir = join(this.userDataDir, 'quarantine-downloads')
    mkdirSync(this.downloadDir, { recursive: true })
    this.clearDownloadQuarantine()
    const chrome = await this.launch(false, undefined, signal)
    this.chrome = chrome
    this.throwIfUnavailable(signal)
    this.wire(chrome)
    await this.prepare(chrome, signal)
    const created = await this.openPage(signal)
    const tabId = 'tab_' + randomUUID()
    const tab: TabState = {
      publicId: tabId,
      targetId: created.targetId,
      cdpSessionId: created.sessionId,
      url: 'about:blank',
      title: '',
      page: 'doc_' + randomUUID(),
      documentId: 'doc_' + randomUUID(),
      loaderId: '',
      frameId: '',
      routeSeq: 0
    }
    await this.enableTab(tab, signal)
    this.throwIfUnavailable(signal)
    this.tabs.set(tabId, tab)
    this.activeTabId = tabId
    if (initialUrl) {
      // A slow or failed first page never fails the session: the caller gets the session and how the page went.
      this.firstNavigation = await this.navigateTabOf(tab, initialUrl, { signal }).catch((error: unknown) => {
        if (isBrowserWorkerError(error) && error.problem) return { url: initialUrl, state: 'failed' as const, problem: error.problem }
        throw error
      })
    }
    this.throwIfUnavailable(signal)
    this.lifecycle = 'agent-controlled'
    this.touch()
    return this.record()
  }

  /**
   * Starts Chromium on the session's profile: without a window, or with one on the person's screen
   * (`display` names it on Linux). The same flags either way, the private pipe alone included.
   */
  private async launch(windowed: boolean, display: BrowserWindowDisplay | undefined, signal: AbortSignal): Promise<LaunchedChrome> {
    ensureWindowsBrowserSandboxAccess(this.config.browserRoot, dirname(this.config.executablePath))
    // Tests check the restarts on a desktop where nobody may see a window: the "window" then has none.
    const headless = !windowed || process.env.MOUSSE_BROWSER_TEST_WINDOW_HEADLESS === '1'
    const wayland = !headless && display?.WAYLAND_DISPLAY && !display.DISPLAY ? ['--ozone-platform=wayland'] : []
    return launchManagedChrome({
      executablePath: this.config.executablePath,
      userDataDir: this.userDataDir,
      headless,
      browserVersion: this.config.browserVersion,
      automationMarkedPerPage: true,
      extraArgs: [...(this.config.chromeExtraArgs ?? []), ...wayland],
      ...(display && !headless ? { env: { ...display } } : {}),
      signal
    })
  }

  /** Chromium's targets, its own window first (`startupWindow`), each new one held for its mark, and downloads into quarantine. */
  private async prepare(chrome: LaunchedChrome, signal: AbortSignal): Promise<void> {
    const startupWindow = this.startupWindow(signal)
    await chrome.cdp.send('Target.setDiscoverTargets', { discover: true }, { signal })
    await startupWindow
    await chrome.cdp.send('Target.setAutoAttach', {
      autoAttach: true,
      waitForDebuggerOnStart: true,
      flatten: true
    }, { signal })
    await chrome.cdp.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: this.downloadDir, eventsEnabled: true }, { signal })
  }

  /** What the session hears from one Chromium. Nothing from a Chromium it has stopped using (`restart`) counts. */
  private wire(chrome: LaunchedChrome): void {
    const cdp = chrome.cdp
    const live = () => this.chrome === chrome && !this.closed && !this.closing
    cdp.on('disconnect', () => {
      if (!live()) return
      // A browser in a window ends when the person closes it (or it stops): it comes back without one.
      if (this.windowed) {
        this.background(this.windowClosed('exit', chrome))
        return
      }
      this.lifecycle = 'disconnected'
      this.browserEnded()
    })
    // Every target Chromium attaches on its own (the session's tabs too) waits until `onAttached` marks it and lets it run.
    cdp.on('Target.attachedToTarget', (params: unknown, parentSessionId?: string) => {
      if (this.chrome === chrome) this.onAttached(params, parentSessionId)
    })
    cdp.on('Browser.downloadWillBegin', (params: unknown) => {
      if (!live()) return
      const record = params as { guid?: string; suggestedFilename?: string }
      if (record.guid) {
        this.downloadNames.set(record.guid, sanitizeDisplayName(record.suggestedFilename ?? 'download.bin'))
        this.downloadStates.set(record.guid, 'inProgress')
      }
    })
    cdp.on('Browser.downloadProgress', (params: unknown) => {
      if (!live()) return
      const record = params as { guid?: string; state?: string }
      if (!record.guid) return
      const state = record.state === 'completed' ? 'completed' : record.state === 'canceled' ? 'canceled' : record.state === 'interrupted' ? 'interrupted' : 'inProgress'
      this.downloadStates.set(record.guid, state)
    })
    // The tab in front closed (by itself, or a site's): the one in front before it comes back. In a window the person decides.
    cdp.on('Target.targetDestroyed', (params: unknown) => {
      const targetId = (params as { targetId?: string })?.targetId
      if (!targetId || !live()) return
      if (this.windowed) this.windowCheckSoon()
      else this.frontGone(targetId)
    })
    cdp.on('Page.frameNavigated', (params: unknown, sessionId?: string) => {
      if (!live()) return
      const frame = (params as { frame?: { id?: string; parentId?: string; loaderId?: string; url?: string; unreachableUrl?: string } })?.frame
      if (!frame) return
      if (sessionId && this.frames.has(sessionId)) {
        const child = this.frames.get(sessionId)!
        const previousFrameId = child.frameId
        if (previousFrameId) this.refs.invalidateFrame('frame_' + previousFrameId)
        child.frameId = frame.id ?? child.frameId
        child.parentFrameId = frame.parentId ?? child.parentFrameId
        child.url = sanitizeUrl(frame.url ?? child.url)
        if (child.frameId && child.frameId !== previousFrameId) this.refs.invalidateFrame('frame_' + child.frameId)
        this.touch()
        return
      }
      if (frame.parentId) return
      // A page committed in the window: a sign-in it carried is read now, so the window's own close loses none of it.
      if (this.windowed) this.windowShotSoon()
      const navigated = [...this.tabs.values()].find((entry) => entry.cdpSessionId === sessionId)
      if (!navigated) return
      navigated.loaderId = frame.loaderId ?? navigated.loaderId
      navigated.frameId = frame.id ?? navigated.frameId
      // Chromium's error page is at `chrome-error://`: the tab is where it tried to go, so the person can correct it.
      navigated.url = sanitizeUrl(frame.unreachableUrl || frame.url || navigated.url)
      navigated.documentId = 'doc_' + randomUUID()
      navigated.page = 'doc_' + randomUUID()
      // A file picker of the page before is no longer waiting.
      if (this.tabChoosers.has(navigated.cdpSessionId)) this.pageChooser(navigated.cdpSessionId, undefined)
      // Chromium may send no more screencast pictures once a new page commits: a watched tab's starts again.
      this.viewers?.committed(navigated.cdpSessionId, navigated.url, navigated.page)
      // A person watching sees a page that could not be loaded as such (Chromium's error page has no code to show).
      const unreachable = frame.unreachableUrl ? hostOf(frame.unreachableUrl) : undefined
      const known = this.tabProblems.get(navigated.cdpSessionId)
      // The navigation's own answer (with Chromium's code) may have come first: it stands.
      if (!frame.unreachableUrl || known?.kind !== 'unreachable' || known.host !== unreachable)
        this.tabProblem(navigated.cdpSessionId, frame.unreachableUrl ? { kind: 'unreachable', ...(unreachable ? { host: unreachable } : {}) } : undefined)
      // A new page no navigation reads (a redirect, the page's own reload, the person's navigation): it is read itself.
      if (!frame.unreachableUrl && !this.readingTabs.has(navigated.cdpSessionId)) this.readCommitted(navigated)
      this.refs.invalidateTab(navigated.publicId)
      this.touch()
    })
    // Whether a tab's page is still loading: a page target's main frame has the target's id. A tab opened
    // on a URL starts loading before it is one of the session's tabs, so every page Chromium attached counts.
    const loading = (started: boolean) => (params: unknown, sessionId?: string) => {
      if (!live() || !sessionId) return
      const frameId = (params as { frameId?: string } | undefined)?.frameId
      const page = this.marked.get(sessionId)
      if (!page || page.type !== 'page' || frameId !== page.targetId) return
      if (started) this.loadingTabs.add(sessionId)
      else this.loadingTabs.delete(sessionId)
      this.viewers?.loading(sessionId, started)
    }
    cdp.on('Page.frameStartedLoading', loading(true))
    cdp.on('Page.frameStoppedLoading', loading(false))
    // A page that moved without loading another (a sign-in done in place): what it needs is read again.
    cdp.on('Page.navigatedWithinDocument', (params: unknown, sessionId?: string) => {
      if (!live() || !sessionId) return
      if (this.windowed) this.windowShotSoon()
      const tab = [...this.tabs.values()].find((entry) => entry.cdpSessionId === sessionId)
      if (tab && (params as { frameId?: string } | undefined)?.frameId === tab.targetId) {
        tab.routeSeq += 1
        this.recheckPage(tab)
      }
    })
    // What a person watching sees of a tab: its title as the page sets it (kept apart from what agents are told), and its size.
    cdp.on('Target.targetInfoChanged', (params: unknown) => {
      if (!live()) return
      const info = (params as { targetInfo?: { targetId?: string; title?: string } })?.targetInfo
      const tab = info?.targetId ? [...this.tabs.values()].find((entry) => entry.targetId === info.targetId) : undefined
      if (!tab || typeof info?.title !== 'string') return
      const title = boundText(info.title, 512)
      this.viewerTitles.set(tab.targetId, title)
      this.viewers?.titled(tab.cdpSessionId, title)
    })
    cdp.on('Page.frameResized', (_params: unknown, sessionId?: string) => {
      if (sessionId && live()) this.viewers?.resized(sessionId)
    })
    // A page's dialog (alert, confirm, prompt, leave page) stops it until it is answered: a person watching is shown it.
    cdp.on('Page.javascriptDialogOpening', (params: unknown, sessionId?: string) => {
      if (!sessionId || !live() || ![...this.tabs.values()].some((entry) => entry.cdpSessionId === sessionId)) return
      const opened = params as { type?: string; message?: string; defaultPrompt?: string }
      const type = opened.type === 'confirm' || opened.type === 'prompt' || opened.type === 'beforeunload' ? opened.type : 'alert'
      this.pageDialog(sessionId, { type, message: boundText(String(opened.message ?? ''), 2_000), ...(type === 'prompt' ? { defaultPrompt: boundText(String(opened.defaultPrompt ?? ''), 2_000) } : {}) })
    })
    cdp.on('Page.javascriptDialogClosed', (_params: unknown, sessionId?: string) => {
      if (sessionId && live() && this.tabDialogs.has(sessionId)) this.pageDialog(sessionId, undefined)
    })
    // The page asks for files while a person holds the browser (`interceptChooser`): their view answers
    // it, and names the site that asks (the frame's own, which may be another site's inside the page).
    cdp.on('Page.fileChooserOpened', (params: unknown, sessionId?: string) => {
      if (!sessionId || !live() || this.controlOwner !== 'human') return
      const opened = params as { mode?: string; backendNodeId?: number; frameId?: string }
      if (typeof opened.backendNodeId !== 'number') return
      const chooser: PageChooser = { mode: opened.mode === 'selectMultiple' ? 'selectMultiple' : 'selectSingle', backendNodeId: opened.backendNodeId }
      void this.chooserSite(sessionId, opened.frameId).then((site) => {
        if (!live() || this.controlOwner !== 'human') return
        this.pageChooser(sessionId, { ...chooser, ...(site ? { site } : {}) })
      })
    })
    // Chromium does not always report a page's own title as it changes: a watched page's is read once it has loaded.
    cdp.on('Page.lifecycleEvent', (params: unknown, sessionId?: string) => {
      if (!sessionId || !live() || !this.viewers?.watching(sessionId)) return
      const name = (params as { name?: string } | undefined)?.name
      if (name !== 'DOMContentLoaded' && name !== 'load') return
      const tab = [...this.tabs.values()].find((entry) => entry.cdpSessionId === sessionId)
      if (tab) void this.refreshViewerTitle(tab)
    })
    cdp.on('Target.detachedFromTarget', (params: unknown) => {
      if (!live()) return
      const sessionId = (params as { sessionId?: string })?.sessionId
      if (sessionId) {
        const target = this.marked.get(sessionId)
        this.marked.delete(sessionId)
        this.agentPages.delete(sessionId)
        this.loadingTabs.delete(sessionId)
        if (target && this.attachWork.get(target.targetId)?.sessionId === sessionId) this.attachWork.delete(target.targetId)
      }
      if (sessionId && this.frames.has(sessionId)) {
        const child = this.frames.get(sessionId)!
        this.frames.delete(sessionId)
        if (child.frameId) this.refs.invalidateFrame('frame_' + child.frameId)
        return
      }
      const detached = [...this.tabs.values()].find((entry) => entry.cdpSessionId === sessionId)
      if (detached && this.windowed) {
        // The person closed it, or the whole window is closing: which one is decided when the window ends (`windowClosed`).
        this.windowed.gone.set(detached.publicId, Date.now())
        this.windowCheckSoon()
        return
      }
      if (detached) {
        this.loadingTabs.delete(detached.cdpSessionId)
        this.tabProblems.delete(detached.cdpSessionId)
        this.tabDialogs.delete(detached.cdpSessionId)
        this.tabChoosers.delete(detached.cdpSessionId)
        this.owedRelease.delete(detached.cdpSessionId)
        this.hitWorlds.delete(detached.cdpSessionId)
        this.tabSelects.delete(detached.cdpSessionId)
        this.viewers?.forget(detached.cdpSessionId)
        this.refs.invalidateTab(detached.publicId)
        this.tabs.delete(detached.publicId)
        this.openedBy.delete(detached.publicId)
        if (this.activeTabId === detached.publicId) this.activeTabId = this.tabs.keys().next().value ?? ''
        this.frontGone(detached.targetId)
      }
    })
  }

  // -- a real window on the person's screen ("Open in a window")

  /** Whether the browser has a window now, how the last one ended, and a count of changes (`window.wait`). */
  windowState(): BrowserWindowState {
    return { open: this.windowed !== null, serial: this.windowSerial, ...(this.windowEnded ? { ended: this.windowEnded } : {}) }
  }

  private windowChanged(ended?: BrowserWindowEnd): void {
    this.windowSerial += 1
    this.windowEnded = ended
    for (const wake of [...this.windowWaiters]) wake()
  }

  /** Answers the window's state once it changed from `after`, or when `waitMs` ran out. */
  private async waitWindow(params: Record<string, unknown>, signal: AbortSignal): Promise<BrowserWindowState> {
    const after = typeof params.after === 'number' ? params.after : -1
    const waitMs = Math.min(MAX_WINDOW_WAIT_MS, Math.max(0, typeof params.waitMs === 'number' && Number.isFinite(params.waitMs) ? params.waitMs : 0))
    if (this.windowSerial !== after || !waitMs) return this.windowState()
    await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer)
        this.windowWaiters.delete(done)
        signal.removeEventListener('abort', done)
        resolve()
      }
      const timer = setTimeout(done, waitMs)
      this.windowWaiters.add(done)
      signal.addEventListener('abort', done, { once: true })
      if (signal.aborted) done()
    })
    return this.windowState()
  }

  /**
   * Shows the browser as a real window on the person's screen, while they hold it: Chromium starts again with a
   * window on the same profile. Its tabs come back, under the same ids, at their addresses (each page loads again),
   * and its cookies are carried across, session-only ones included. Refused while a
   * page waits on the person in a way a reload would lose without anyone seeing (a dialog, a file request) or a
   * download is under way. When no window comes up, the browser comes back without one and the call says so.
   */
  private async openWindow(display: BrowserWindowDisplay | undefined, signal: AbortSignal): Promise<BrowserWindowState> {
    if (this.windowed) return this.windowState()
    this.requireChrome()
    if (this.controlOwner !== 'human') fail('human_controlled', 'Take the browser over first: only the person who holds it opens it in a window.')
    if (this.tabDialogs.size) fail('not_actionable', 'A page is asking something. Answer it first, then open the window.')
    if (this.tabChoosers.size) fail('not_actionable', 'A page is asking for a file. Choose it or cancel first, then open the window.')
    if ([...this.downloadStates.values()].some((state) => state === 'inProgress')) fail('not_actionable', 'A download is still running. Open the window when it ends.')
    if (process.platform === 'linux' && !display && process.env.MOUSSE_BROWSER_TEST_WINDOW_HEADLESS !== '1') fail('unsupported', 'There is no screen here to open the window on.')
    const carried = await this.carry(await this.readCookies())
    const run: WindowRun = { ...(display ? { display } : {}), shots: [{ at: Date.now(), cookies: carried.cookies }], gone: new Map(), ending: false }
    this.windowed = run
    try {
      await this.restart(true, display, carried, signal)
    } catch (error) {
      this.windowed = null
      const why = (error instanceof Error ? error.message : String(error)).replace(/\s+/g, ' ').slice(0, 200)
      workerWarning('a browser window did not open', { session: this.id, error: why })
      // No window came up: the browser comes back as it was, without one.
      await this.restart(false, undefined, carried, signal).catch((again: unknown) => {
        workerWarning('a browser could not come back after its window did not open', { session: this.id, error: again instanceof Error ? again.message : String(again) })
        this.lifecycle = 'disconnected'
        this.browserEnded()
      })
      fail('not_actionable', 'The window did not open on this computer, so the browser stays here.')
    }
    run.timer = setInterval(() => this.windowShot(run), WINDOW_SHOT_MS)
    run.timer.unref?.()
    this.windowChanged()
    this.touch()
    return this.windowState()
  }

  /**
   * Closes the window for the person (Close window, Give back, or the agent getting the browser back): its
   * cookies are read now, while the window still has them, and Chromium starts again without a window with the
   * window's tabs at their addresses. A tab the person closed in the window stays closed.
   */
  private async closeWindow(signal: AbortSignal): Promise<BrowserWindowState> {
    const run = this.windowed
    if (!run || run.ending) return this.windowState()
    run.ending = true
    this.stopWindowRun(run)
    const cookies = await this.readCookies().catch(() => run.shots.at(-1)?.cookies ?? [])
    const carried = await this.carry(cookies)
    this.windowed = null
    await this.restart(false, undefined, carried, signal).catch((error: unknown) => {
      this.windowChanged('given-back')
      this.lifecycle = 'disconnected'
      this.browserEnded()
      throw error
    })
    this.windowChanged('given-back')
    this.touch()
    return this.windowState()
  }

  /**
   * The window went away by itself: the person closed it (Chromium ended normally, or, on macOS, kept running with no
   * window left), or it stopped (a crash, or someone ended the process). Its session-only cookies are gone with it:
   * Chromium drops them as its last window closes, before anything can be read. The latest copy read before the window
   * began to close goes back in, with the window's tabs at their addresses; a tab the person had closed earlier stays
   * closed. Chromium starts again without a window, and the change is told (`ended`: `closed` or `crashed`).
   */
  private async windowClosed(how: 'exit' | 'closed', chrome?: LaunchedChrome): Promise<void> {
    const run = this.windowed
    if (!run || run.ending) return
    run.ending = true
    this.stopWindowRun(run)
    const ended: BrowserWindowEnd = how === 'closed' ? 'closed' : chrome ? await exitOf(chrome) : 'crashed'
    const now = Date.now()
    const times = [...run.gone.values()]
    const last = times.length ? Math.max(...times) : now
    // Tabs that left together, as the window closed, come back; one the person closed on its own before does not.
    const burst = times.filter((at) => at >= last - WINDOW_CLOSE_BURST_MS)
    const closing = burst.length && last >= now - 10_000 ? Math.min(...burst) : now
    for (const [id, at] of run.gone) if (at < closing) this.tabs.delete(id)
    const shot = [...run.shots].reverse().find((entry) => entry.at <= closing - WINDOW_SHOT_MARGIN_MS) ?? run.shots[0]
    const carried: Carried = { cookies: shot?.cookies ?? [], tabs: [...this.tabs.keys()], ...(this.frontTab() ? { front: this.frontTab() } : {}) }
    this.windowed = null
    try {
      await this.restart(false, undefined, carried, this.sessionAbort.signal)
      this.windowChanged(ended)
      this.touch()
    } catch (error) {
      workerWarning('a browser could not come back after its window closed', { session: this.id, error: error instanceof Error ? error.message : String(error) })
      this.windowChanged(ended)
      this.lifecycle = 'disconnected'
      this.browserEnded()
    }
  }

  /** A tab of the window closed: once the dust settles, whether any page is left in it. */
  private windowCheckSoon(): void {
    const run = this.windowed
    if (!run || run.ending) return
    if (run.check) clearTimeout(run.check)
    run.check = setTimeout(() => {
      run.check = undefined
      void this.windowLeft(run)
    }, WINDOW_CHECK_MS)
    run.check.unref?.()
  }

  /** No page is left in the window (macOS keeps Chromium running then): the person closed it. */
  private async windowLeft(run: WindowRun): Promise<void> {
    const chrome = this.chrome
    if (this.windowed !== run || run.ending || !chrome || this.switching || this.closing || this.closed) return
    let pages: number
    try {
      const { targetInfos } = await chrome.cdp.send<{ targetInfos?: Array<{ type?: string }> }>('Target.getTargets', {}, { timeoutMs: 2_000 })
      pages = (targetInfos ?? []).filter((info) => info.type === 'page').length
    } catch {
      // Chromium is going: its end says how (`disconnect`).
      return
    }
    if (!pages) this.background(this.windowClosed('closed'))
  }

  /** Reads the window's cookies soon (a page just committed), once for a burst of pages. */
  private windowShotSoon(): void {
    const run = this.windowed
    if (!run || run.ending || run.soon) return
    run.soon = setTimeout(() => {
      run.soon = undefined
      this.windowShot(run)
    }, WINDOW_SHOT_SOON_MS)
    run.soon.unref?.()
  }

  /** Keeps a copy of the window's cookies, as they were when it was asked for. */
  private windowShot(run: WindowRun): void {
    if (this.windowed !== run || run.ending || this.switching) return
    const at = Date.now()
    void this.readCookies().then((cookies) => {
      if (this.windowed !== run || run.ending) return
      run.shots.push({ at, cookies })
      if (run.shots.length > MAX_WINDOW_SHOTS) run.shots.splice(0, run.shots.length - MAX_WINDOW_SHOTS)
    }, () => undefined)
  }

  private stopWindowRun(run: WindowRun): void {
    if (run.timer) clearInterval(run.timer)
    if (run.soon) clearTimeout(run.soon)
    if (run.check) clearTimeout(run.check)
    run.timer = undefined
    run.soon = undefined
    run.check = undefined
  }

  /**
   * The browser's cookies, as `Storage.setCookies` takes them again: session-only ones (which a restart would lose)
   * and the ones kept on disk too, so a sign-in a page set a moment ago is carried even before Chromium wrote it out.
   */
  private async readCookies(): Promise<CarriedCookie[]> {
    const chrome = this.chrome
    if (!chrome) return []
    const { cookies } = await chrome.cdp.send<{ cookies?: Array<Record<string, unknown>> }>('Storage.getCookies', {}, { timeoutMs: 5_000 })
    return (cookies ?? []).map((cookie) => {
      const { size: _size, session, expires, ...kept } = cookie
      return session === true || typeof expires !== 'number' || expires <= 0 ? kept : { ...kept, expires }
    })
  }

  /** What a restart carries: these cookies, and the session's tabs still open, in order, with the one in front. */
  private async carry(cookies: CarriedCookie[]): Promise<Carried> {
    const gone = this.windowed?.gone
    const tabs = [...this.tabs.keys()].filter((id) => !gone?.has(id))
    const front = this.frontTab()
    return { cookies, tabs, ...(front && tabs.includes(front) ? { front } : {}) }
  }

  /** The session's tab in front now. */
  private frontTab(): string | undefined {
    return [...this.tabs.values()].find((tab) => tab.targetId === this.frontTargetId)?.publicId ?? (this.tabs.has(this.activeTabId) ? this.activeTabId : undefined)
  }

  /**
   * Chromium starts again on the same profile, with a window or without, and the session carries on in it: the same
   * session, lock, lease and generation; the carried tabs under the same ids, each loading its address again; the
   * carried cookies set again. Whatever was in flight is fenced first (a person holds the browser, so
   * nothing of the agent's runs). Every page reads as the person's or the agent's as before (`onAttached`).
   */
  private async restart(windowed: boolean, display: BrowserWindowDisplay | undefined, carried: Carried, signal: AbortSignal): Promise<void> {
    this.switching = true
    try {
      const old = this.chrome
      this.chrome = null
      this.resetTargets()
      if (old) await old.stop().catch((error: unknown) => workerWarning('a browser did not stop cleanly before it started again', { session: this.id, error: error instanceof Error ? error.message : String(error) }))
      const keep = new Set(carried.tabs)
      for (const id of [...this.tabs.keys()]) if (!keep.has(id)) this.tabs.delete(id)
      this.throwIfUnavailable(signal)
      const chrome = await this.launch(windowed, display, signal)
      if (this.closed || this.closing || signal.aborted || this.sessionAbort.signal.aborted) {
        await chrome.stop().catch(() => undefined)
        this.throwIfUnavailable(signal)
      }
      this.chrome = chrome
      this.wire(chrome)
      await this.prepare(chrome, signal)
      if (carried.cookies.length) {
        await chrome.cdp.send('Storage.setCookies', { cookies: carried.cookies }, { signal, timeoutMs: 5_000 })
          .catch((error: unknown) => workerWarning('session cookies could not be carried across a restart', { session: this.id, error: error instanceof Error ? error.message : String(error) }))
      }
      const loads: Array<Promise<unknown>> = []
      for (const id of carried.tabs) {
        const tab = this.tabs.get(id)
        if (!tab) continue
        const url = tab.url
        const page = await this.openPage(signal)
        Object.assign(tab, { targetId: page.targetId, cdpSessionId: page.sessionId, page: 'doc_' + randomUUID(), documentId: 'doc_' + randomUUID(), loaderId: '', frameId: '', routeSeq: 0 })
        await this.enableTab(tab, signal)
        if (url && url !== 'about:blank') loads.push(this.navigateTabOf(tab, url, { signal, untilCommit: true }).catch(() => undefined))
      }
      // Each page loads again; a slow one carries on loading after this answers.
      await Promise.race([Promise.allSettled(loads), new Promise((resolve) => setTimeout(resolve, WINDOW_RELOAD_MS).unref?.())])
      // Chromium's own first tab in the window is not one of the session's: only the session's tabs are shown.
      if (windowed && this.tabs.size) {
        const ours = new Set([...this.tabs.values()].map((tab) => tab.targetId))
        const { targetInfos } = await chrome.cdp.send<{ targetInfos?: Array<{ type?: string; targetId?: string }> }>('Target.getTargets', {}, { timeoutMs: 5_000 }).catch(() => ({ targetInfos: [] }))
        for (const info of targetInfos ?? []) if (info.type === 'page' && info.targetId && !ours.has(info.targetId))
          await chrome.cdp.send('Target.closeTarget', { targetId: info.targetId }, { timeoutMs: 5_000 }).catch(() => undefined)
      }
      const front = carried.front ? this.tabs.get(carried.front) : undefined
      if (front) await this.toFront(front).catch(() => undefined)
      if (!this.tabs.has(this.activeTabId)) this.activeTabId = this.tabs.keys().next().value ?? ''
      // While a person holds a browser without a window, no page reads or writes a clipboard; a window uses the computer's own.
      if (this.controlOwner === 'human' && !windowed) await this.guardClipboard(true)
      this.refs = new BrowserReferenceStore({ profileId: this.profileId, sessionId: this.id, generation: this.generation })
      this.observations.clear()
    } finally {
      this.switching = false
    }
  }

  /** Forgets everything one Chromium's targets held: a restart (`restart`) attaches them all again. */
  private resetTargets(): void {
    this.fenceInFlight('human_controlled')
    for (const opening of this.openingTabs) opening.abort.abort('human_controlled')
    this.viewers?.dispose()
    this.viewers = null
    for (const timer of this.pageRechecks.values()) clearTimeout(timer)
    this.pageRechecks.clear()
    this.frames.clear()
    this.frameLoaders.clear()
    this.frameEnables.clear()
    this.marked.clear()
    this.agentPages.clear()
    this.attachWork.clear()
    for (const waiters of this.attachWaiters.values()) for (const wake of waiters) wake()
    this.attachWaiters.clear()
    for (const waiters of this.dialogWaiters.values()) for (const wake of waiters) wake()
    this.dialogWaiters.clear()
    this.loadingTabs.clear()
    this.tabProblems.clear()
    this.tabDialogs.clear()
    this.tabChoosers.clear()
    this.owedRelease.clear()
    this.hitWorlds.clear()
    this.tabSelects.clear()
    this.readingTabs.clear()
    this.humanPressed = { keys: new Map(), buttons: new Set(), composing: false }
    this.frontTargetId = ''
    this.frontHistory = []
    this.clipboardGuarded = false
    this.downloadNames.clear()
    this.downloadStates.clear()
  }

  async close(): Promise<void> {
    if (this.closeWork) return this.closeWork
    if (this.closed && !this.chrome && !this.lock) return
    this.closing = true
    this.closeWork = this.closeOwned().finally(() => {
      if (!this.closed) this.closeWork = null
    })
    return this.closeWork
  }

  /**
   * Chromium went away by itself (it crashed, or the system or someone ended it): whoever waits on
   * it hears so now (`worker_disconnected`, "The browser stopped"), and once its process is gone the
   * session lets go of everything it held, the profile's lock too, so the next use starts it again.
   */
  private browserEnded(): void {
    if (this.ended) return
    this.ended = true
    this.viewers?.dispose()
    this.viewers = null
    const chrome = this.chrome
    void (async () => {
      const child = chrome?.process
      if (child && child.exitCode === null && child.signalCode === null) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 5_000)
          child.once('exit', () => { clearTimeout(timer); resolve() })
        })
      }
      await this.close()
    })().catch((error: unknown) => console.warn('a browser that stopped could not be closed', { sessionId: this.id, error: error instanceof Error ? error.message : String(error) }))
  }

  /** Work the session does on its own (a window that closed by itself): a close waits for it. */
  private background(work: Promise<void>): void {
    this.ops.add(work)
    void work.finally(() => this.ops.delete(work))
  }

  /** Whether Chromium went away by itself (`browserEnded`). */
  get browserGone(): boolean {
    return this.ended
  }

  private async closeOwned(): Promise<void> {
    if (this.windowed) {
      this.stopWindowRun(this.windowed)
      this.windowed.ending = true
      this.windowed = null
    }
    for (const wake of [...this.windowWaiters]) wake()
    this.fenceInFlight('cancelled')
    if (!this.sessionAbort.signal.aborted) {
      try { this.sessionAbort.abort('cancelled') } catch { /* already aborted */ }
    }
    await Promise.allSettled([...this.ops])
    await Promise.allSettled([...this.frameEnables.values()])
    this.viewers?.dispose()
    this.viewers = null
    this.loadingTabs.clear()
    this.tabProblems.clear()
    this.tabDialogs.clear()
    this.tabChoosers.clear()
    this.owedRelease.clear()
    this.hitWorlds.clear()
    this.tabSelects.clear()
    for (const timer of this.pageRechecks.values()) clearTimeout(timer)
    this.pageRechecks.clear()
    const chrome = this.chrome
    try {
      if (chrome) await chrome.stop()
    } catch (error) {
      throw error instanceof Error ? error : new Error(String(error))
    }
    if (chrome && chrome.process.exitCode === null && chrome.process.signalCode === null) {
      throw new Error(`Managed Chromium still alive after stop (pid ${chrome.pid})`)
    }
    if (chrome && isProcessAlive(chrome.pid)) {
      throw new Error(`Managed Chromium pid ${chrome.pid} is still alive after stop`)
    }
    this.chrome = null
    this.frames.clear()
    this.marked.clear()
    this.agentPages.clear()
    this.attachWork.clear()
    this.attachWaiters.clear()
    this.frameLoaders.clear()
    this.tabs.clear()
    if (this.downloadDir) this.clearDownloadQuarantine()
    this.lock?.release()
    this.lock = null
    if (!this.persistent && this.userDataDir) {
      await this.removeEphemeralUserData()
    }
    this.refs.clear()
    this.closed = true
    this.lifecycle = 'closed'
    this.touch()
  }

  private async removeEphemeralUserData(): Promise<void> {
    for (let attempt = 0; attempt < 20; attempt += 1) {
      try { rmSync(this.userDataDir, { recursive: true, force: true }) } catch { /* Windows handles may release shortly after exit */ }
      if (!existsSync(this.userDataDir)) return
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    throw new Error(`Managed Chromium user-data directory is still owned after process exit: ${this.userDataDir}`)
  }

  listTabs(): BrowserTab[] {
    return [...this.tabs.values()].map((tab) => ({ id: tab.publicId, title: tab.title, url: tab.url }))
  }

  /**
   * The session's tabs as a person watching sees them (`tabs.list` with `viewer`): each one's title as its page set it
   * now, read from Chromium (kept apart from what agents are told, as a watched tab's title is), in the order they
   * opened. Not an observation: nothing a model reads.
   */
  private async viewerTabList(): Promise<{ tabs: BrowserTab[] }> {
    const titles = new Map<string, string>()
    const infos = await this.requireChrome().cdp.send<{ targetInfos?: Array<{ targetId?: string; title?: string }> }>('Target.getTargets', {}, { timeoutMs: 5_000 }).catch(() => undefined)
    for (const info of infos?.targetInfos ?? []) if (info.targetId && typeof info.title === 'string') titles.set(info.targetId, boundText(info.title, 512))
    return {
      tabs: [...this.tabs.values()].map((tab) => ({
        id: tab.publicId,
        title: titles.get(tab.targetId) ?? this.viewerTitles.get(tab.targetId) ?? boundText(tab.title, 512),
        url: tab.url
      }))
    }
  }

  /**
   * A tab the agent opens. Nothing the agent opens runs while a person holds the browser: a new tab
   * is refused then, and one still opening when a person takes over is closed (`takeControl`), reading
   * as automated until it is gone. The person's own new tab (`person`, while they hold the browser) opens
   * blank, unmarked as theirs, in front, with its file picker answered in their view.
   */
  async newTab(url?: string, signal?: AbortSignal, options: { person?: boolean } = {}): Promise<BrowserTab & { navigation?: BrowserNavigation }> {
    const chrome = this.requireChrome()
    this.throwIfUnavailable(signal)
    if (options.person) return this.personTab(signal)
    this.refuseWhileHeld()
    const opening: { abort: AbortController; pageSessionId?: string } = { abort: new AbortController() }
    this.openingTabs.add(opening)
    const opSignal = signal ? AbortSignal.any([signal, opening.abort.signal]) : opening.abort.signal
    let targetId: string | undefined
    try {
      // The tab opens blank, held until it is marked, and loads `url` once it is: a page created on a
      // URL is not held, so its first script could run before its mark.
      const created = await this.openPage(opSignal, (page) => {
        targetId = page.targetId
        opening.pageSessionId = page.sessionId
      })
      const tabId = 'tab_' + randomUUID()
      const tab: TabState = {
        publicId: tabId,
        targetId: created.targetId,
        cdpSessionId: created.sessionId,
        url: url ?? 'about:blank',
        title: '',
        page: 'doc_' + randomUUID(),
        documentId: 'doc_' + randomUUID(),
        loaderId: '',
        frameId: '',
        routeSeq: 0
      }
      await this.enableTab(tab, opSignal)
      this.throwIfUnavailable(opSignal)
      this.refuseWhileHeld()
      const navigation = url ? await this.loadNewTab(tab, url, opSignal) : undefined
      this.tabs.set(tabId, tab)
      this.activeTabId = tabId
      // It came to the front when it was created (`openPage`), unless another tab was brought forward since.
      this.viewers?.frontChanged()
      this.touch()
      return { id: tabId, title: tab.title, url: tab.url, ...(navigation ? { navigation } : {}) }
    } catch (error) {
      if (targetId) {
        try { await chrome.cdp.send('Target.closeTarget', { targetId }, { timeoutMs: 5_000 }) } catch { /* compensate failed tab */ }
      }
      if (opening.abort.signal.aborted && !signal?.aborted) fail('human_controlled', 'A person took over the browser while the tab opened; it was closed')
      throw error
    } finally {
      this.openingTabs.delete(opening)
    }
  }

  /**
   * The person's own new tab while they hold the browser (`newTab` with `person`). It is never one the agent opens: it
   * reads as theirs from its first script (`automated`: a person holds the browser and it is not an agent's page), and
   * takes the automation mark with every other page when the browser goes back to the agent. It comes to the front, so
   * Chromium paints what they do there; the agent's own tab stays where it was.
   */
  private async personTab(signal?: AbortSignal): Promise<BrowserTab> {
    const opSignal = signal ?? this.sessionAbort.signal
    const created = await this.openPage(opSignal)
    const tabId = 'tab_' + randomUUID()
    const tab: TabState = {
      publicId: tabId,
      targetId: created.targetId,
      cdpSessionId: created.sessionId,
      url: 'about:blank',
      title: '',
      page: 'doc_' + randomUUID(),
      documentId: 'doc_' + randomUUID(),
      loaderId: '',
      frameId: '',
      routeSeq: 0
    }
    try {
      await this.enableTab(tab, opSignal)
      this.throwIfUnavailable(opSignal)
    } catch (error) {
      await this.requireChrome().cdp.send('Target.closeTarget', { targetId: created.targetId }, { timeoutMs: 5_000 }).catch(() => undefined)
      throw error
    }
    this.tabs.set(tabId, tab)
    // Its file picker is answered in the person's view, as the tab they took over is.
    if (this.controlOwner === 'human') await this.interceptChooser(tab, true)
    this.viewers?.frontChanged()
    this.touch()
    return { id: tabId, title: '', url: tab.url }
  }

  private refuseWhileHeld(): void {
    if (this.controlOwner === 'human') fail('human_controlled', 'A person holds the browser: nothing new opens until they give it back')
  }

  /**
   * The new tab's first page, followed like any navigation (`navigateTab`): done once it committed
   * and its document is ready, still loading after that, and a failure in its class (the tab is then
   * closed). The blank page it opened on is dropped from its history, so Back in a fresh tab has
   * nowhere to go, as for a tab opened on a URL.
   */
  private async loadNewTab(tab: TabState, url: string, signal: AbortSignal): Promise<BrowserNavigation> {
    const cdp = this.requireChrome().cdp
    const navigation = await this.navigateTabOf(tab, url, { signal })
    if (signal.aborted) this.throwIfUnavailable(signal)
    tab.url = sanitizeUrl(navigation.url)
    const forgetBlankPage = async (): Promise<void> => {
      // Just after the page commits, Chromium may answer "not attached" for a moment.
      let history: { currentIndex: number; entries: Array<{ url: string }> } | undefined
      for (let attempt = 0; !history && attempt < 20; attempt += 1) {
        history = await cdp.send<{ currentIndex: number; entries: Array<{ url: string }> }>('Page.getNavigationHistory', {}, { sessionId: tab.cdpSessionId, timeoutMs: 5_000 })
          .catch(() => sleep(25).then(() => undefined))
      }
      if (!history) return
      // Only the blank page and this one: anything more is history someone made since.
      if (history.entries.length === 2 && history.currentIndex === 1 && history.entries[0]!.url === 'about:blank') {
        await cdp.send('Page.resetNavigationHistory', {}, { sessionId: tab.cdpSessionId, timeoutMs: 5_000 })
      }
    }
    // A site that has not answered yet has only the blank page in its history: nothing to forget.
    await forgetBlankPage().catch(() => undefined)
    return navigation
  }

  async closeTab(tabId: string, signal?: AbortSignal): Promise<void> {
    const tab = this.requireTab(tabId)
    const chrome = this.requireChrome()
    this.throwIfUnavailable(signal)
    this.refs.invalidateTab(tabId)
    await chrome.cdp.send('Target.closeTarget', { targetId: tab.targetId }, { signal })
    this.viewers?.forget(tab.cdpSessionId)
    this.tabs.delete(tabId)
    if (this.activeTabId === tabId) this.activeTabId = this.tabs.keys().next().value ?? ''
    this.frontGone(tab.targetId)
    this.viewers?.frontChanged()
    this.touch()
  }

  switchTab(tabId: string): BrowserTab {
    const tab = this.requireTab(tabId)
    this.activeTabId = tabId
    this.touch()
    return { id: tab.publicId, title: tab.title, url: tab.url }
  }

  async observe(params: Record<string, unknown>): Promise<BrowserObservation> {
    const tab = this.requireTab(typeof params.tabId === 'string' ? params.tabId : this.activeTabId)
    const includeScreenshot = optionalBoolean(params.includeScreenshot) === true
    // Narrowed to one element seen before: resolved first, as reading the page mints new refs.
    const scopeRef = optionalString(params.ref, 160)
    const scope = scopeRef ? await this.resolveObserveScope(tab, scopeRef, params.observationId) : undefined
    if (typeof params.deviceScaleFactor === 'number' && params.deviceScaleFactor > 0) {
      await this.requireChrome().cdp.send('Emulation.setDeviceMetricsOverride', {
        width: this.page.width,
        height: this.page.height,
        deviceScaleFactor: params.deviceScaleFactor,
        mobile: false
      }, { sessionId: tab.cdpSessionId })
    }
    const requestedMax = Math.min(MAX_OBSERVATION_ELEMENTS, Math.max(1,
      Math.floor(typeof params.maxElements === 'number' ? params.maxElements : MAX_OBSERVATION_ELEMENTS)))
    // Narrowed to one element: what belongs to it is decided before the page is read, so nothing else
    // on the page (an element, or a frame) spends the element budget or the frame cap.
    const scopeFrames = scope ? await this.framesWithin(tab, scope.contentFrameId ?? scope.node.frameId ?? tab.frameId) : undefined
    // A plain element keeps what lies on it; an `<iframe>` keeps all its frame shows.
    const scopeBox = scope && !scope.contentFrameId ? await this.scopeViewportBounds(tab, scope) : undefined
    const scopeWarnings = scope && !scope.contentFrameId && !scopeBox ? ['scope-not-laid-out'] : []
    const inScope = (sessionId: string) => scope && scopeFrames
      ? (node: ObservationCandidate) => {
        if (node.backendNodeId === scope.node.backendNodeId && sessionId === scope.sessionId) return true
        if (!scopeFrames.has(node.frameId)) return false
        if (scope.contentFrameId) return true
        // What lies on it, not what it lies in: the page, and the boxes around it, are not part of it.
        return !!scopeBox && !!node.bounds && boundsOverlap(node.bounds, scopeBox) && !encloses(node.bounds, scopeBox)
      }
      : undefined
    const collected = await collectStructuredObservation(this.requireChrome().cdp, tab.cdpSessionId, {
      visibleOnly: optionalBoolean(params.visibleOnly),
      continuation: optionalString(params.continuation, 64),
      maxElements: requestedMax,
      include: inScope(tab.cdpSessionId)
    })
    const previousUrl = tab.url
    tab.url = collected.url
    tab.title = collected.title
    // Reading the page again is not a new document: its id (and the refs and pictures of it) stay until it changes.
    if (!tab.loaderId || tab.loaderId !== collected.loaderId || tab.frameId !== collected.frameId) {
      tab.documentId = collected.documentId
      tab.loaderId = collected.loaderId
      tab.frameId = collected.frameId
    } else if (previousUrl && previousUrl !== collected.url) {
      tab.routeSeq += 1
    }
    const documentId = tab.documentId
    // Only this tab's frames: every page attaches its own, and one tab never reads another's. Narrowed
    // to an element, only the frames inside it count toward the cap.
    const attachedFrames = this.framesOf(tab).filter((frame) => !scopeFrames || scopeFrames.has(frame.frameId))
    const childCollections: CollectedObservation[] = []
    let remainingElements = requestedMax - collected.elements.length
    let childObservationTruncated = attachedFrames.length > MAX_ATTACHED_FRAMES_PER_OBSERVATION
    // Frames read, and frames that could not be (not placed in the page, or gone meanwhile).
    let observedFrames = 0
    let skippedFrames = 0
    for (const frame of attachedFrames.slice(0, MAX_ATTACHED_FRAMES_PER_OBSERVATION)) {
      if (collected.truncated || remainingElements <= 0) {
        childObservationTruncated = true
        break
      }
      // A frame still enabling its domains is read once they are on, not halfway.
      await this.frameEnables.get(frame.sessionId)?.catch(() => undefined)
      if (!this.frames.has(frame.sessionId)) {
        skippedFrames += 1
        continue
      }
      const offset = await this.frameViewportOffset(tab, frame)
      if (!offset) {
        skippedFrames += 1
        continue
      }
      try {
        const child = await collectStructuredObservation(this.requireChrome().cdp, frame.sessionId, {
          visibleOnly: optionalBoolean(params.visibleOnly),
          continuation: undefined,
          maxElements: remainingElements,
          viewportOffset: offset,
          include: inScope(frame.sessionId)
        })
        const previousLoader = this.frameLoaders.get(frame.sessionId)
        if (previousLoader && previousLoader !== child.loaderId) this.refs.invalidateFrame('frame_' + frame.frameId)
        this.frameLoaders.set(frame.sessionId, child.loaderId)
        childCollections.push(child)
        observedFrames += 1
        remainingElements -= child.elements.length
        if (child.truncated) {
          childObservationTruncated = true
          break
        }
      } catch (error) {
        // The frame went away while it was read (removed from its page meanwhile): it is skipped and the
        // reader told. A browser that is gone (the pipe closed) fails the observation.
        if (isCdpTargetGoneError(error)) {
          skippedFrames += 1
          continue
        }
        throw error
      }
    }
    const mergedNodes = [collected, ...childCollections]
    const mergedElements = mergedNodes.flatMap((item) => item.elements)
    const mergedObservedNodes = mergedNodes.flatMap((item) => item.nodes)
    const observationId = 'obs_' + randomUUID()
    const identity: ReferenceIdentity = {
      profileId: this.profileId,
      sessionId: this.id,
      generation: this.generation,
      tabId: tab.publicId,
      documentId,
      observationId
    }
    const refs = this.refs.observe(identity, mergedObservedNodes)
    const elements: BrowserElement[] = mergedElements.map((element, index) => ({ ...element, ref: refs[index] }))
    let screenshot: BrowserObservation['screenshot']
    let captureScroll: ViewportScroll | undefined
    const captureWarnings: string[] = []
    const routeAtCapture = tab.routeSeq
    if (includeScreenshot) {
      const cdp = this.requireChrome().cdp
      const clip = params.clip && typeof params.clip === 'object' ? params.clip as { x: number; y: number; width: number; height: number } : undefined
      // The scroll is read again as the picture is taken, not when the page was read: a page that
      // scrolls by itself may have moved since, and the picture is of where it is now.
      const before = await readViewportScroll(cdp, tab.cdpSessionId)
      // At the page's CSS size whatever its pixel ratio (a person's view may raise it): the model sees what it saw before.
      const captured = await captureViewportScreenshot(cdp, tab.cdpSessionId, { ...collected.viewport, ...before }, clip, this.page.scale !== 1 ? { scale: 1 / this.page.scale } : {})
      const after = await readViewportScroll(cdp, tab.cdpSessionId)
      // Still moving as it was taken: where its points are is not known, and image points on it are refused.
      if (sameScroll(before, after)) captureScroll = before
      else captureWarnings.push('viewport-moved-during-screenshot')
      if (!sameScroll(before, collected.viewport)) captureWarnings.push('viewport-moved-during-observe')
      if (tab.routeSeq !== routeAtCapture) {
        captureScroll = undefined
        captureWarnings.push('route-changed-during-screenshot')
      }
      const written = this.artifacts.write(this.profileId, this.id, captured.bytes, 'image/png', 'png')
      screenshot = { artifactId: written.artifactId, ...captured.screenshot }
    }
    this.observations.set(observationId, { tabId: tab.publicId, generation: this.generation, documentId, viewport: collected.viewport, sizeSeq: this.sizeSeq, routeSeq: routeAtCapture, ...(screenshot ? { screenshot } : {}), ...(captureScroll ? { captureScroll } : {}) })
    this.touch()
    return {
      sessionId: this.id,
      tabId: tab.publicId,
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
      truncated: collected.truncated || childObservationTruncated,
      ...(collected.continuation ? { continuation: collected.continuation } : {}),
      warnings: [...new Set([...collected.warnings.filter((warning) => warning !== 'unsupported-oopif' && warning !== 'iframe-observation-limited'), ...childCollections.flatMap((item) => item.warnings), ...(observedFrames ? ['oopif-attached'] : []), ...(skippedFrames ? ['oopif-observation-skipped'] : []), ...(childObservationTruncated ? ['frame-observation-truncated'] : []), ...scopeWarnings, ...captureWarnings, ...(this.loadingTabs.has(tab.cdpSessionId) ? [PAGE_STILL_LOADING] : [])])],
      provenance: 'untrusted-page'
    }
  }

  async find(params: Record<string, unknown>): Promise<{ observationId: string; generation: number; controlLeaseId: string; elements: BrowserElement[]; truncated: boolean }> {
    const observation = await this.observe({ ...params, includeScreenshot: false })
    const role = optionalString(params.role, 64)?.toLowerCase()
    const name = optionalString(params.name, 240)?.toLowerCase()
    const text = optionalString(params.text, 240)?.toLowerCase()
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
    const observation = await this.observe({ ...params, includeScreenshot: false })
    // With a ref the observation is already narrowed to that element and what it holds.
    const text = boundText(observation.elements.map((element) => [element.role, element.name, element.text].filter(Boolean).join(' ')).join('\n'), 8_000)
    // Cut short either way: the page held more than the observation read, or the text more than it returns.
    return { provenance: 'untrusted-page', text, truncated: observation.truncated || text.length >= 8_000 }
  }

  async wait(params: Record<string, unknown>, signal?: AbortSignal): Promise<BrowserObservation> {
    const condition = validateBrowserWait(params.condition ?? params)
    const timeoutMs = typeof params.timeoutMs === 'number' ? params.timeoutMs : 5_000
    const deadline = Date.now() + Math.min(timeoutMs, 30_000)
    const startedAt = Date.now()
    // The element waited for, by its node: every observation mints new refs, so the caller's ref never reappears.
    const tab = this.requireTab(typeof params.tabId === 'string' ? params.tabId : this.activeTabId)
    const node = condition.type === 'element' ? this.resolveHeldNode(tab, condition.ref, params.observationId) : undefined
    // An element condition's ref is what it waits for, not a narrowing of what it reads.
    const observeParams = { ...params, ref: undefined }
    let observation = await this.observe(observeParams)
    while (Date.now() < deadline) {
      if (signal?.aborted) fail('cancelled', 'Wait cancelled')
      if (this.matchWait(observation, condition, node)) return observation
      await new Promise((resolve) => setTimeout(resolve, 100))
      observation = await this.observe(observeParams)
    }
    // A page that never stops loading (a stream, a script that keeps fetching) is still usable.
    if (observation.warnings.includes(PAGE_STILL_LOADING)) {
      const seconds = Math.round((Date.now() - startedAt) / 1000)
      fail('timeout', condition.type === 'document-ready'
        ? `The page is still loading after ${seconds} s. It can be used as it is: carry on with what is there, or wait again if you need what is still coming.`
        : `The condition was not met in ${seconds} s, and the page is still loading. Carry on with what is there, or wait again.`)
    }
    fail('timeout', 'Wait condition was not met')
  }

  takeControl(owner: 'human' | 'agent'): { controlLeaseId: string; generation: number; lifecycle: BrowserLifecycle } {
    // A closing, closed or disconnected session keeps that state; control cannot move on it.
    this.requireChrome()
    if (owner === 'human') {
      // A tab the agent is still opening never becomes the person's: it stays automated until it closes.
      for (const opening of this.openingTabs) {
        if (opening.pageSessionId) this.agentPages.add(opening.pageSessionId)
        opening.abort.abort('human_controlled')
      }
    }
    this.fenceInFlight('human_controlled')
    this.generation += 1
    this.refs = new BrowserReferenceStore({ profileId: this.profileId, sessionId: this.id, generation: this.generation })
    this.controlLeaseId = 'lease_' + randomUUID()
    // What a site opened during a hold is told to that hold alone, never to the next one.
    if (this.controlOwner !== owner) this.openedBy.clear()
    this.controlOwner = owner
    this.lifecycle = owner === 'human' ? 'human-controlled' : 'agent-controlled'
    this.touch()
    return { controlLeaseId: this.controlLeaseId, generation: this.generation, lifecycle: this.lifecycle }
  }

  releaseControl(controlLeaseId: string): void {
    this.releasable(controlLeaseId)
    this.openedBy.clear()
    this.controlOwner = 'agent'
    this.lifecycle = 'agent-controlled'
    this.touch()
  }

  /** Refuses a release on a session that is not available, or by a lease that is not the current one. */
  private releasable(controlLeaseId: string): void {
    this.requireChrome()
    if (controlLeaseId !== this.controlLeaseId) fail('stale_generation', 'Control lease does not match')
  }

  async act(params: Record<string, unknown>, signal?: AbortSignal, humanLease = false): Promise<BrowserActionResult> {
    if (this.lifecycle === 'human-controlled' && !humanLease) fail('human_controlled', 'A human control lease is active')
    // An upload's staged copies come only from the MMS broker, which checked and staged them (`BrowserBroker.call`).
    const request = validateBrowserActionRequest({
      requestId: params.requestId ?? 'req_' + randomUUID(),
      sessionId: params.sessionId ?? this.id,
      tabId: params.tabId ?? this.activeTabId,
      generation: params.generation ?? this.generation,
      observationId: params.observationId,
      controlLeaseId: params.controlLeaseId ?? this.controlLeaseId,
      action: params.action,
      timeoutMs: params.timeoutMs ?? 8_000,
      ...(params.expected === undefined ? {} : { expected: params.expected })
    }, { files: true })
    if (request.sessionId !== this.id) fail('session_closed', 'Action session does not match')
    if (request.generation !== this.generation) fail('stale_generation', 'Action generation is stale')
    if (request.controlLeaseId !== this.controlLeaseId) fail('human_controlled', 'Control lease was replaced')
    if (this.inFlight) fail('not_actionable', 'Another action is already in flight for this session')
    // A wheel that moves nothing would be reported as done while nothing happened.
    if (request.action.type === 'scroll' && request.action.deltaX === 0 && request.action.deltaY === 0) fail('invalid_action', 'Scroll needs a non-zero deltaX or deltaY')
    const tab = this.requireTab(request.tabId)
    await this.toFront(tab)
    // A person took the browser over while its tab came forward: the action never ran.
    if (!humanLease && this.controlOwner === 'human') return this.takenOver(request, false, 'not-applied')
    if (request.generation !== this.generation) fail('stale_generation', 'Action generation is stale')
    const abort = new AbortController()
    const onAbort = () => abort.abort(signal?.reason)
    if (signal) {
      if (signal.aborted) fail('cancelled', 'Action cancelled before dispatch')
      signal.addEventListener('abort', onAbort, { once: true })
    }
    this.inFlight = { requestId: request.requestId, dispatched: false, abort, tabSessionId: tab.cdpSessionId }
    // How far it got, for an agent whose action a person's Take over cuts short.
    let effect: BrowserTakeoverEffect = 'not-applied'
    const pageBefore = tab.page
    this.clearDownloadQuarantine()
    this.downloadNames.clear()
    this.downloadStates.clear()
    const at = nowIso(this.clock)
    this.journal.append({
      at, profileId: this.profileId, sessionId: this.id, requestId: request.requestId,
      generation: this.generation, phase: 'intent', actionType: request.action.type, dispatched: false
    })
    let dispatched = false
    try {
      if (abort.signal.aborted) fail('cancelled', 'Action cancelled before dispatch')
      const target = await this.resolveActionTarget(request, tab)
      if (abort.signal.aborted) fail('cancelled', 'Action cancelled before dispatch')
      if (!humanLease) await this.glideCursor(request, tab, target, abort.signal)
      if (abort.signal.aborted) fail('cancelled', 'Action cancelled before dispatch')
      // The page may have moved while the cursor glided: an image point is acted on only where it still lands.
      await this.recheckImagePoints(request, tab, target, abort.signal)
      if (abort.signal.aborted) fail('cancelled', 'Action cancelled before dispatch')
      // Resolved while its observation is still held: the observation after the action may evict it.
      const expectedNode = this.expectedNode(tab, request)
      this.inFlight.dispatched = true
      dispatched = true
      effect = 'unknown'
      this.journal.append({
        at: nowIso(this.clock), profileId: this.profileId, sessionId: this.id, requestId: request.requestId,
        generation: this.generation, phase: 'dispatched', actionType: request.action.type, dispatched: true
      })
      const actionSessionId = target && 'from' in target
        ? target.from.cdpSessionId === target.to.cdpSessionId
          ? target.from.cdpSessionId
          : (fail('unsupported', 'Cross-frame drag is not certified'), tab.cdpSessionId)
        : target?.cdpSessionId ?? tab.cdpSessionId
      this.viewers?.acted(tab.publicId)
      // A navigation is done once its page committed and is ready; later loading is reported, not waited for.
      const ceilingMs = Math.min(request.timeoutMs, navigationPace.ceilingMs())
      // A hash change keeps its document: its refs stay (its screenshots' points are fenced by `routeSeq`).
      const sameDocument = request.action.type === 'navigate' && sameDocumentUrl(tab.url, request.action.url)
      let navigation: BrowserNavigation | undefined
      if (request.action.type === 'navigate') navigation = await this.navigateTabOf(tab, request.action.url, { signal: abort.signal, ceilingMs })
      else if (request.action.type === 'reload' || request.action.type === 'back' || request.action.type === 'forward')
        navigation = await this.navigateHistoryOf(tab, request.action.type, { signal: abort.signal, ceilingMs })
      else await dispatchAction(this.requireChrome().cdp, actionSessionId, request.action, target, abort.signal)
      effect = 'applied'
      const downloads = await this.publishCompletedDownloads(request.timeoutMs, abort.signal)
      if (navigation && !sameDocument) this.refs.invalidateTab(tab.publicId)
      else this.recheckPage(tab)
      if (request.action.type === 'drag') {
        await new Promise((resolve) => setTimeout(resolve, 100))
        // The cursor ends where the drag dropped.
        if (this.cursor && target && 'from' in target) this.cursor = { ...this.cursor, x: target.to.point.x, y: target.to.point.y, at: this.clock().getTime() }
      }
      if (request.action.type === 'fill' && target && !('from' in target) && !target.secret) {
        const value = await readControlValue(this.requireChrome().cdp, target.cdpSessionId, target.objectId, abort.signal)
        if (value.value !== request.action.text) fail('not_actionable', 'Fill did not stick')
      }
      const observation = await this.observe({ tabId: tab.publicId })
      if (this.repeats.record(request.action, observation) && !request.expected) fail('no_progress', NO_PROGRESS_MESSAGE)
      if (request.expected && !this.matchWait(observation, request.expected, expectedNode)) {
        const result: BrowserActionResult = {
          requestId: request.requestId, outcome: 'unverified', dispatched: true, observation, artifactIds: [],
          code: 'timeout', message: 'Expected state was not observed', ...(navigation ? { navigation } : {})
        }
        this.journal.append({
          at: nowIso(this.clock), profileId: this.profileId, sessionId: this.id, requestId: request.requestId,
          generation: this.generation, phase: 'outcome', actionType: request.action.type, dispatched: true, outcome: 'unverified'
        })
        return result
      }
      // A page that opened but is nothing but a check or a wall (or that the site refused): the action failed, the tab shows it.
      const failedPage = navigation?.state === 'failed' && navigation.problem ? navigation.problem : undefined
      const result: BrowserActionResult = {
        requestId: request.requestId, outcome: failedPage ? 'failed' : 'verified', dispatched: true, observation,
        artifactIds: [...(observation.screenshot ? [observation.screenshot.artifactId] : []), ...downloads.map((item) => item.artifactId)],
        ...(downloads.length ? { artifacts: downloads } : {}),
        ...(failedPage ? { code: BROWSER_PROBLEM_CODES[failedPage.kind], message: browserProblemMessage(failedPage) } : {}),
        ...(navigation ? { navigation } : {})
      }
      this.journal.append({
        at: nowIso(this.clock), profileId: this.profileId, sessionId: this.id, requestId: request.requestId,
        generation: this.generation, phase: 'outcome', actionType: request.action.type, dispatched: true, outcome: 'verified'
      })
      return result
    } catch (error) {
      if (dispatched) {
        await this.cancelInProgressDownloads()
        await new Promise((resolve) => setTimeout(resolve, 250))
        this.clearDownloadQuarantine()
      }
      // A person took the browser over meanwhile: the agent is told so, and whether its action took
      // effect (a navigation whose page committed did), so it does not blindly do it again.
      if (!humanLease && abort.signal.reason === 'human_controlled') {
        const navigates = ['navigate', 'reload', 'back', 'forward'].includes(request.action.type)
        return this.takenOver(request, dispatched, effect === 'unknown' && navigates && tab.page !== pageBefore ? 'applied' : effect)
      }
      const outcome = this.classifyActError(error, dispatched)
      this.journal.append({
        at: nowIso(this.clock), profileId: this.profileId, sessionId: this.id, requestId: request.requestId,
        generation: this.generation, phase: 'outcome', actionType: request.action.type, dispatched, outcome
      })
      if (outcome === 'unknown-effect') {
        return { requestId: request.requestId, outcome, dispatched: true, artifactIds: [], code: 'worker_disconnected', message: error instanceof Error ? error.message : String(error) }
      }
      throw error
    } finally {
      signal?.removeEventListener('abort', onAbort)
      if (this.inFlight?.requestId === request.requestId) this.inFlight = null
    }
  }

  /**
   * An agent's action a person's Take over cut short, or kept from running, with whether it took
   * effect: `blocked` when it never went, `unknown-effect` once it was sent (as any action cut short
   * after it went), and `takeover` says what is known.
   */
  private takenOver(request: BrowserActionRequest, dispatched: boolean, takeover: BrowserTakeoverEffect): BrowserActionResult {
    const outcome = dispatched ? 'unknown-effect' : 'blocked'
    this.journal.append({
      at: nowIso(this.clock), profileId: this.profileId, sessionId: this.id, requestId: request.requestId,
      generation: this.generation, phase: 'outcome', actionType: request.action.type, dispatched, outcome
    })
    return { requestId: request.requestId, outcome, dispatched, takeover, code: 'human_controlled', message: browserTakeoverMessage(takeover), artifactIds: [] }
  }

  /**
   * The agent cursor moves to the resolved target and glides there for a moment before the input is
   * sent, so a person watching sees where the agent acts. Cancelling meanwhile sends nothing.
   */
  private async glideCursor(request: BrowserActionRequest, tab: TabState, target: ActionableTarget | { from: ActionableTarget; to: ActionableTarget } | undefined, signal: AbortSignal): Promise<void> {
    const point = target ? ('from' in target ? target.from.point : target.point) : undefined
    const viewport = this.observations.get(request.observationId)?.viewport
    const cursor = agentCursorFor(request.action, point, { width: viewport?.cssWidth ?? 1280, height: viewport?.cssHeight ?? 720 }, this.clock().getTime(), tab.publicId)
    if (!cursor) return
    this.cursor = cursor
    // Watchers hear of it now, while it glides: it is drawn over their picture, not painted in the page.
    this.viewers?.cursorMoved(tab.publicId)
    try {
      await sleep(AGENT_CURSOR_GLIDE_MS, signal)
    } catch {
      fail('cancelled', 'Action cancelled before dispatch')
    }
  }

  /**
   * A headless browser paints only its front tab: a tab behind is hidden, runs no animation frames,
   * and its page may never settle for an action. The tab an action acts on comes to the front. A
   * person watching never moves it: their view of a tab behind is a still (`ViewerCaptures`).
   */
  private async toFront(tab: TabState): Promise<void> {
    if (this.frontTargetId === tab.targetId) return
    await this.requireChrome().cdp.send('Target.activateTarget', { targetId: tab.targetId }, { timeoutMs: 5_000 })
    this.setFront(tab.targetId)
  }

  /** Chromium paints `targetId` now. */
  private setFront(targetId: string): void {
    this.frontTargetId = targetId
    this.frontHistory = [...this.frontHistory.filter((entry) => entry !== targetId), targetId].slice(-64)
    this.viewers?.frontChanged()
  }

  /** A tab a site opened may have taken the front: the tab in front before is brought back. */
  private async keepFront(): Promise<void> {
    const front = this.frontTargetId
    if (!front || this.closed || this.closing) return
    await this.chrome?.cdp.send('Target.activateTarget', { targetId: front }, { timeoutMs: 5_000 }).catch(() => undefined)
  }

  /**
   * A page a site opened (`openerId`), now marked, becomes one of the session's tabs: listed, laid out at the session's
   * size, and closed through the same path as any tab (`frontGone` brings back the tab in front before). While a person
   * holds the browser it comes to the front, answers its file picker in their view, and a person watching the tab that
   * opened it is told (`opened`), so they see and use it: a sign-in pop-up is theirs to finish. While the agent has the
   * browser it stays behind (`keepFront`).
   */
  private async adoptOpened(target: MarkedTarget, openerTargetId: string, url: string | undefined): Promise<void> {
    if (this.closed || this.closing || this.windowed || this.marked.get(target.sessionId) !== target) return
    if ([...this.tabs.values()].some((entry) => entry.targetId === target.targetId)) return
    const tab: TabState = {
      publicId: 'tab_' + randomUUID(),
      targetId: target.targetId,
      cdpSessionId: target.sessionId,
      url: sanitizeUrl(url || 'about:blank'),
      title: '',
      page: 'doc_' + randomUUID(),
      documentId: 'doc_' + randomUUID(),
      loaderId: '',
      frameId: '',
      routeSeq: 0
    }
    try {
      await this.enableTab(tab, this.sessionAbort.signal)
    } catch {
      return
    }
    // It closed, or the browser did, while it was being set up.
    if (this.closed || this.closing || this.windowed || this.marked.get(target.sessionId) !== target) return
    this.tabs.set(tab.publicId, tab)
    this.touch()
    if (this.controlOwner !== 'human') {
      void this.keepFront()
      return
    }
    const opener = [...this.tabs.values()].find((entry) => entry.targetId === openerTargetId)
    await this.toFront(tab).catch(() => undefined)
    await this.interceptChooser(tab, true)
    if (!opener || !this.tabs.has(tab.publicId)) return
    this.openedBy.set(tab.publicId, opener.publicId)
    this.viewers?.changed(opener.cdpSessionId)
  }

  /** The newest tab still open that a site opened from `tab` while a person holds the browser (`openedBy`). */
  private openedFrom(tab: TabState): string | undefined {
    if (this.controlOwner !== 'human') return undefined
    let newest: string | undefined
    for (const [opened, from] of this.openedBy) if (from === tab.publicId && this.tabs.has(opened)) newest = opened
    return newest
  }

  /**
   * A target closed. When it was the one in front, Chromium puts another in front by its own rule
   * (the tab next to it); the session's tab most recently in front is brought there instead, so
   * which tab is in front is always known.
   */
  private frontGone(targetId: string): void {
    this.frontHistory = this.frontHistory.filter((entry) => entry !== targetId)
    if (targetId !== this.frontTargetId) return
    const open = new Set([...this.tabs.values()].map((tab) => tab.targetId))
    const next = [...this.frontHistory].reverse().find((entry) => open.has(entry)) ?? [...open].at(-1)
    if (!next) {
      this.frontTargetId = ''
      this.viewers?.frontChanged()
      return
    }
    this.setFront(next)
    void this.chrome?.cdp.send('Target.activateTarget', { targetId: next }, { timeoutMs: 5_000 }).catch(() => undefined)
  }

  /** Whether a tab is not the one in front, so Chromium does not paint it. */
  private behind(cdpSessionId: string): boolean {
    const tab = [...this.tabs.values()].find((entry) => entry.cdpSessionId === cdpSessionId)
    return Boolean(tab && this.frontTargetId && tab.targetId !== this.frontTargetId)
  }

  private viewerCaptures(): ViewerCaptures {
    this.viewers ??= new ViewerCaptures(this.requireChrome().cdp, {
      behind: (cdpSessionId) => this.behind(cdpSessionId),
      loading: (cdpSessionId) => this.loadingTabs.has(cdpSessionId),
      problem: (cdpSessionId) => this.tabProblems.get(cdpSessionId),
      document: (cdpSessionId) => [...this.tabs.values()].find((entry) => entry.cdpSessionId === cdpSessionId)?.page,
      dialog: (cdpSessionId) => this.tabDialogs.get(cdpSessionId),
      chooser: (cdpSessionId) => {
        const chooser = this.tabChoosers.get(cdpSessionId)
        return chooser ? { multiple: chooser.mode === 'selectMultiple', ...(chooser.site ? { site: chooser.site } : {}) } : undefined
      },
      hits: (cdpSessionId) => this.readHits(cdpSessionId),
      page: () => ({ width: this.page.width, height: this.page.height, scale: this.page.scale, seq: this.sizeSeq }),
      // A window keeps its own size.
      resize: async (cdpSessionId) => {
        const tab = [...this.tabs.values()].find((entry) => entry.cdpSessionId === cdpSessionId)
        if (tab && !this.windowed) await this.sizeTab(tab)
      },
      now: () => this.clock().getTime()
    })
    return this.viewers
  }

  /** Reads a tab's title as its page set it, for people watching. */
  private async refreshViewerTitle(tab: TabState): Promise<void> {
    try {
      const { targetInfo } = await this.requireChrome().cdp.send<{ targetInfo?: { title?: string } }>('Target.getTargetInfo', { targetId: tab.targetId }, { timeoutMs: 5_000 })
      if (typeof targetInfo?.title !== 'string') return
      const title = boundText(targetInfo.title, 512)
      this.viewerTitles.set(tab.targetId, title)
      this.viewers?.titled(tab.cdpSessionId, title)
    } catch {
      // The tab closed meanwhile: its title no longer matters.
    }
  }

  private viewerTab(tab: TabState): ViewerTabInfo {
    return { cdpSessionId: tab.cdpSessionId, tabId: tab.publicId, url: tab.url, title: this.viewerTitles.get(tab.targetId) ?? boundText(tab.title, 512), page: tab.page }
  }

  private liveCursor(tab: TabState): BrowserAgentCursor | undefined {
    return this.cursor?.tabId === tab.publicId && agentCursorLive(this.cursor, this.clock().getTime()) ? this.cursor : undefined
  }

  /**
   * A watcher's next picture of a tab (`frame.next`, a bot's browser view): a long-poll answered when
   * the page paints (at most `maxFps` a second), when the tab's state or the agent cursor changes, or
   * with `idle` after `waitMs`. Not an observation: no refs, no artifact, nothing a model reads. One
   * capture per tab is shared by its watchers; it never brings the tab to the front.
   */
  async viewerNext(params: Record<string, unknown>, signal: AbortSignal): Promise<BrowserViewerUpdate> {
    const tab = this.requireTab(typeof params.tabId === 'string' ? params.tabId : this.activeTabId)
    const watchKey = requiredId(params.watchKey)
    // A tab watched for the first time: its title as it is now.
    if (!this.viewers?.watching(tab.cdpSessionId)) await this.refreshViewerTitle(tab)
    const count = (value: unknown, min: number, max: number, fallback: number) => typeof value === 'number' && Number.isFinite(value) ? Math.min(max, Math.max(min, Math.floor(value))) : fallback
    const update = await this.viewerCaptures().next(this.viewerTab(tab), {
      watchKey,
      maxWidth: count(params.maxWidth, 160, WATCHED_BROWSER_PANE.maxWidth, 960),
      maxFps: count(params.maxFps, 1, 30, 15),
      afterFrame: count(params.afterFrame, 0, Number.MAX_SAFE_INTEGER, 0),
      afterState: count(params.afterState, 0, Number.MAX_SAFE_INTEGER, 0),
      waitMs: count(params.waitMs, 0, MAX_WAIT_MS, 20_000),
      signal
    })
    // The browser stopped while this waited: the watcher hears that, not that nothing changed.
    if (this.ended) fail('worker_disconnected', BROWSER_STOPPED)
    const cursor = this.tabs.has(tab.publicId) ? this.liveCursor(tab) : undefined
    const opened = this.tabs.has(tab.publicId) ? this.openedFrom(tab) : undefined
    const opener = this.controlOwner === 'human' ? this.openedBy.get(tab.publicId) : undefined
    const openedBy = opener && this.tabs.has(opener) ? opener : undefined
    return { ...update, ...(cursor ? { cursor } : {}), ...(opened ? { opened } : {}), ...(openedBy ? { openedBy } : {}) }
  }

  /** A watcher stops (`frame.stop`): a tab nobody watches stops its screencast. */
  viewerStop(params: Record<string, unknown>): { ok: true } {
    this.viewers?.stop(requiredId(params.watchKey))
    return { ok: true }
  }

  /**
   * A live picture of a tab for a view that asks each time (`frame`, the bot browser view of an
   * older app): a JPEG of the visible viewport, and the agent cursor while it is recent. It is the
   * tab's latest painted picture, from the same capture as `frame.next`, so asking often costs a
   * local read; only before the first one is a picture taken here. It never brings the tab to the front.
   */
  async frame(params: Record<string, unknown>): Promise<BrowserViewerFrame> {
    const tab = this.requireTab(typeof params.tabId === 'string' ? params.tabId : this.activeTabId)
    const cdp = this.requireChrome().cdp
    const maxWidth = typeof params.maxWidth === 'number' && params.maxWidth >= 160 ? Math.min(params.maxWidth, WATCHED_BROWSER_PANE.maxWidth) : 960
    const viewers = this.viewerCaptures()
    const { url, page } = this.viewerTab(tab)
    const navigation = { url, page }
    const { picture: painted, viewport } = await viewers.latest(this.viewerTab(tab), maxWidth)
    const cursor = this.liveCursor(tab)
    const picture = { tabId: tab.publicId, url: tab.url, page: tab.page, title: this.viewerTab(tab).title, mimeType: 'image/jpeg' as const, viewport, ...(cursor ? { cursor } : {}) }
    if (painted) return { ...picture, data: painted.data, width: painted.width, height: painted.height, capturedAt: new Date(painted.at).toISOString(), navigation: painted.navigation ?? navigation, ...(painted.spot ? { spot: painted.spot } : {}) }
    const sizedAt = this.sizeSeq
    const metrics = await cdp.send<{ cssVisualViewport?: { pageX?: number; pageY?: number } }>('Page.getLayoutMetrics', {}, { sessionId: tab.cdpSessionId, timeoutMs: 5_000 })
    // The clip's scale is of CSS pixels: the page's pixel ratio multiplies it.
    const ratio = this.page.scale
    const scale = Math.min(1, maxWidth / (viewport.width * ratio), SCREENCAST_MAX_HEIGHT / (viewport.height * ratio))
    // The clip is in page coordinates: the visible viewport starts at the scroll offset.
    const shot = await cdp.send<{ data: string }>('Page.captureScreenshot', {
      format: 'jpeg', quality: 60, fromSurface: true, captureBeyondViewport: false,
      clip: { x: metrics.cssVisualViewport?.pageX ?? 0, y: metrics.cssVisualViewport?.pageY ?? 0, width: viewport.width, height: viewport.height, scale }
    }, { sessionId: tab.cdpSessionId, timeoutMs: 10_000 })
    const hits = await this.readHits(tab.cdpSessionId)
    const spot = { documentId: tab.page, scrollX: metrics.cssVisualViewport?.pageX ?? 0, scrollY: metrics.cssVisualViewport?.pageY ?? 0, ...(hits ? { hits } : {}), sizeSeq: sizedAt === this.sizeSeq ? sizedAt : -1 }
    const taken = { data: shot.data, navigation, width: Math.round(viewport.width * scale), height: Math.round(viewport.height * scale), viewport: { ...viewport }, at: this.clock().getTime(), sharp: false, spot }
    viewers.keep(tab.cdpSessionId, taken)
    return { ...picture, data: taken.data, width: taken.width, height: taken.height, capturedAt: nowIso(this.clock), navigation, spot }
  }

  /**
   * A person's input while they hold the session (`control.take` as human): trusted input on the tab.
   * One input (`input`, answered as before) or several in order (`inputs`, each answered on its own in
   * `results`). An input made on a picture (`spot`: its document and scroll) lands on what the person
   * saw: on another document it is refused (`page_changed`); scrolled since, its point moves by the
   * scroll, and is refused when that takes it out of view. While the page shows a dialog, only an
   * answer to it is taken (the page takes no other input until then).
   */
  async humanInput(params: Record<string, unknown>, signal?: AbortSignal): Promise<{ ok: true; navigation?: BrowserNavigation; results?: BrowserHumanInputResult[] }> {
    if (this.lifecycle !== 'human-controlled') fail('human_controlled', 'A human control lease is not active')
    if (params.controlLeaseId !== this.controlLeaseId) fail('human_controlled', 'Control lease was replaced')
    const tab = this.requireTab(typeof params.tabId === 'string' ? params.tabId : this.activeTabId)
    const batch = Array.isArray(params.inputs)
    const entries = (batch ? params.inputs as unknown[] : [{ input: params.input }]).slice(0, 64).map((entry) => {
      const record = entry && typeof entry === 'object' ? entry as Record<string, unknown> : {}
      // A positioned input names the picture it was made on (`spot`); one without is refused below.
      return { input: validateBrowserHumanInput(record.input), spot: pictureSpot(record.spot) }
    })
    // What the person's input changes reaches the view at once, even a picture the page showed before.
    this.viewers?.acted(tab.publicId)
    // A tab in the back takes no input in a browser without a window (the event never completes): it comes forward first.
    await this.toFront(tab)
    const results: BrowserHumanInputResult[] = []
    for (const entry of entries) results.push(await this.humanInputOne(tab, entry.input, entry.spot, signal))
    // What the person did may change the page under any ref the agent holds, and what it needs of them.
    this.refs.invalidateTab(tab.publicId)
    if (!results.some((result) => result.applied && result.navigation)) this.recheckPage(tab)
    this.touch()
    if (batch) return { ok: true, results }
    const only = results[0]!
    // One input refused: an error, as before.
    if (!only.applied) fail(only.code === 'page_changed' ? 'stale_observation' : 'not_actionable', only.message)
    return { ok: true, ...(only.navigation ? { navigation: only.navigation } : {}) }
  }

  private async humanInputOne(tab: TabState, input: BrowserHumanInput, spot: BrowserPictureSpot | undefined, signal?: AbortSignal): Promise<BrowserHumanInputResult> {
    const cdp = this.requireChrome().cdp
    const pressed = this.humanPressed
    const dialog = this.tabDialogs.get(tab.cdpSessionId)
    if (input.kind === 'dialog') {
      if (!dialog) return { applied: false, code: 'dialog_open', message: 'The page has no dialog open' }
      await cdp.send('Page.handleJavaScriptDialog', { accept: input.accept, ...(input.text !== undefined && dialog.type === 'prompt' ? { promptText: input.text } : {}) }, { sessionId: tab.cdpSessionId, signal, timeoutMs: 5_000 })
      this.pageDialog(tab.cdpSessionId, undefined)
      return { applied: true }
    }
    // The page waits for its dialog and takes nothing else meanwhile (an event sent now would never complete).
    if (dialog && input.kind !== 'release') return { applied: false, code: 'dialog_open', message: 'Answer the page\'s dialog first' }
    switch (input.kind) {
      case 'navigate':
      case 'back':
      case 'forward':
      case 'reload': {
        // The person's own navigation answers once the page has committed: their view shows it loading from there.
        // A page that asks first (leave this page?) waits for the person's answer: the navigation is under way.
        const navigation = await this.untilDialog(tab, input.kind === 'navigate'
          ? this.navigateTabOf(tab, input.url, { signal, untilCommit: true })
          : this.navigateHistoryOf(tab, input.kind, { signal, untilCommit: true }))
        if (!navigation) return { applied: true }
        // The page it committed, known now (Chromium's commit event may come a moment after the answer).
        if (navigation.state !== 'failed') tab.url = sanitizeUrl(navigation.url)
        return { applied: true, navigation }
      }
      case 'release':
        await this.releaseHuman(tab)
        return { applied: true }
      case 'files': {
        const chooser = this.tabChoosers.get(tab.cdpSessionId)
        if (!chooser) return { applied: false, code: 'no_chooser', message: 'The page is not asking for a file now' }
        this.pageChooser(tab.cdpSessionId, undefined)
        // None chosen: the picker was cancelled, and the page keeps what it had.
        if (!input.paths.length) return { applied: true }
        if (input.paths.length > 1 && chooser.mode !== 'selectMultiple') return { applied: false, code: 'too_large', message: 'The page takes one file here' }
        await cdp.send('DOM.setFileInputFiles', { files: input.paths, backendNodeId: chooser.backendNodeId }, { sessionId: tab.cdpSessionId, signal, timeoutMs: 10_000 })
        return { applied: true }
      }
      case 'pick': {
        const objectId = this.tabSelects.get(tab.cdpSessionId)
        if (!objectId) return { applied: false, code: 'page_changed', message: 'The list is not open now' }
        this.tabSelects.delete(tab.cdpSessionId)
        // A page that opens a dialog as it hears the choice (an alert on input) has it already: its answer comes next.
        const picked = await this.untilDialog(tab, pickOption(cdp, tab.cdpSessionId, objectId, input.index, input.label, signal))
        forgetSelect(cdp, tab.cdpSessionId, objectId)
        return picked !== false ? { applied: true } : { applied: false, code: 'page_changed', message: 'The list changed: open it again' }
      }
      case 'copy': {
        // The selection is read as plain text for the person's clipboard alone. The browser's own copy
        // never runs: its clipboard never holds what the person copied, for a page or the bot to read
        // back, and the page hears no copy. Cut then deletes the selection in an editable field.
        const frameId = tab.frameId || (await cdp.send<{ frameTree?: { frame?: { id?: string } } }>('Page.getFrameTree', {}, { sessionId: tab.cdpSessionId, signal, timeoutMs: 5_000 })).frameTree?.frame?.id
        const copied = frameId ? await readSelectedText(cdp, tab.cdpSessionId, frameId, signal, input.cut === true) : ''
        return { applied: true, copied }
      }
      default:
        break
    }
    let sent: DispatchedHumanInput = input
    let shifted: { x: number; y: number } | undefined
    if ('x' in input && 'y' in input) {
      // A button the person holds is let go of where the pointer is, whatever the picture: nothing is left pressed.
      const letGo = input.kind === 'pointer' && input.type === 'up' && pressed.buttons.has(input.button as BrowserMouseButton)
      const fenced = spot
        ? await this.untilDialog(tab, this.fencePoint(tab, input, spot, signal, { wheel: input.kind === 'scroll', press: input.kind === 'click' || (input.kind === 'pointer' && input.type === 'down') }))
        : { ok: false as const, message: 'No picture places this input' }
      // A dialog opened while the point was checked: its answer goes first.
      if (!fenced) return { applied: false, code: 'dialog_open', message: 'Answer the page\'s dialog first' }
      if (!fenced.ok) {
        if (!letGo) return { applied: false, code: 'page_changed', message: fenced.message }
        const last = pressed.point ?? { x: input.x, y: input.y }
        sent = { ...input, x: last.x, y: last.y }
      } else if (fenced.dx || fenced.dy) {
        shifted = { x: fenced.dx, y: fenced.dy }
        sent = { ...input, x: input.x + fenced.dx, y: input.y + fenced.dy } as DispatchedHumanInput
      }
    }
    // An input that opens a dialog (a click on a button that alerts) is done once the dialog is open:
    // the page waits for its answer, which comes next.
    await this.untilDialog(tab, dispatchHumanInput(cdp, tab.cdpSessionId, sent, signal))
    this.notePressed(tab, sent)
    const picker = await this.openedSelect(tab, sent, signal)
    return { applied: true, ...(picker ? { picker } : {}), ...(shifted ? { shifted } : {}) }
  }

  /**
   * The dropdown a press or key of the person's opened, read once the input went to the page, for their view to
   * draw its list (a browser without a window never does). Any other press or key that could open one forgets
   * the last. Nothing while the page waits on its dialog.
   */
  private async openedSelect(tab: TabState, sent: DispatchedHumanInput, signal?: AbortSignal): Promise<BrowserSelectPicker | undefined> {
    const opener = pickerOpener(sent)
    if (!opener) return undefined
    const cdp = this.requireChrome().cdp
    const last = this.tabSelects.get(tab.cdpSessionId)
    if (last) {
      this.tabSelects.delete(tab.cdpSessionId)
      forgetSelect(cdp, tab.cdpSessionId, last)
    }
    if (this.tabDialogs.has(tab.cdpSessionId)) return undefined
    const world = this.hitWorld(tab, signal, 2_000)
    try {
      const opened = await this.untilDialog(tab, readOpenedSelect(cdp, tab.cdpSessionId, await world.contextId, opener, signal))
      if (!opened) return undefined
      this.tabSelects.set(tab.cdpSessionId, opened.objectId)
      return opened.picker
    } catch (error) {
      // The page did not answer, or moved on: the press went to it all the same, and opens no list. A world
      // Chromium says is gone is made again next time.
      if ((error as { cdpCode?: unknown } | null)?.cdpCode !== undefined && this.hitWorlds.get(tab.cdpSessionId) === world) this.hitWorlds.delete(tab.cdpSessionId)
      return undefined
    }
  }

  /**
   * Waits for input the page takes, or until the page opens a dialog because of it: the page then
   * stops until the dialog is answered, so the input is under way (Chromium answers it after), and
   * the answer must not wait behind it. Undefined when a dialog opened.
   */
  private async untilDialog<T>(tab: TabState, work: Promise<T>): Promise<T | undefined> {
    const sessionId = tab.cdpSessionId
    let wake!: () => void
    const opened = new Promise<typeof DIALOG_OPENED>((resolve) => { wake = () => resolve(DIALOG_OPENED) })
    const waiting = this.dialogWaiters.get(sessionId) ?? new Set<() => void>()
    waiting.add(wake)
    this.dialogWaiters.set(sessionId, waiting)
    try {
      const done = await Promise.race([work, opened])
      if (done !== DIALOG_OPENED) return done as T
      void work.catch(() => undefined)
      return undefined
    } finally {
      waiting.delete(wake)
      if (!waiting.size) this.dialogWaiters.delete(sessionId)
    }
  }

  /**
   * Checks a point the person picked on a picture against the page as it is now: the same document,
   * and how far it has scrolled since (the point moves with it, so it lands on what they saw). For a
   * press, what was on top at the picture's grid points around it must still be there, where it was
   * on the page (`pressChanged`): a modal, a shift of the layout or an inner scroll since is refused.
   */
  private async fencePoint(tab: TabState, input: { x: number; y: number }, spot: BrowserPictureSpot, signal: AbortSignal | undefined, options: { wheel: boolean; press: boolean }): Promise<{ ok: true; dx: number; dy: number } | { ok: false; message: string }> {
    if (spot.documentId !== tab.page) return { ok: false, message: 'The page changed since that picture' }
    // A picture from before the page was resized shows another layout: what was under the point is elsewhere now.
    // A wheel turn is never lost to it: it turns where the person pointed.
    if ((spot.sizeSeq ?? 0) !== this.sizeSeq) return options.wheel ? { ok: true, dx: 0, dy: 0 } : { ok: false, message: 'The page was resized since that picture' }
    const metrics = await this.requireChrome().cdp.send<{ cssVisualViewport?: { pageX?: number; pageY?: number; clientWidth?: number; clientHeight?: number } }>('Page.getLayoutMetrics', {}, { sessionId: tab.cdpSessionId, signal, timeoutMs: 5_000 })
    const visual = metrics.cssVisualViewport ?? {}
    const dx = Math.round((spot.scrollX - (visual.pageX ?? 0)) * 100) / 100
    const dy = Math.round((spot.scrollY - (visual.pageY ?? 0)) * 100) / 100
    const width = visual.clientWidth ?? Number.POSITIVE_INFINITY
    const height = visual.clientHeight ?? Number.POSITIVE_INFINITY
    const x = input.x + dx
    const y = input.y + dy
    if ((dx || dy) && (x < 0 || y < 0 || x > width || y > height)) {
      // A wheel turn is never lost to a scroll it helped make: it turns where the person pointed.
      if (options.wheel) return { ok: true, dx: 0, dy: 0 }
      return { ok: false, message: 'What that picture showed there has scrolled out of view' }
    }
    if (options.press && spot.hits && await this.pressChanged(tab, input, spot.hits, dx, dy, { width, height }, signal)) {
      return { ok: false, message: 'What was there has changed since that picture' }
    }
    return { ok: true, dx, dy }
  }

  /**
   * Whether what was on top around a press, as the picture's grid read it, has changed: at each of the
   * (up to four) grid points around it that are still in view, the element on top now must be the same
   * one, where it was on the page (within `HIT_SLACK_PX`). Unknown (another reading world, a page that
   * does not answer) counts as unchanged: the scroll check alone stands then.
   */
  private async pressChanged(tab: TabState, point: { x: number; y: number }, hits: BrowserPictureHits, dx: number, dy: number, view: { width: number; height: number }, signal?: AbortSignal): Promise<boolean> {
    const { cols, rows, width, height, samples } = hits
    const column = Math.min(Math.max(0, Math.floor(point.x * cols / width - 0.5)), Math.max(0, cols - 2))
    const row = Math.min(Math.max(0, Math.floor(point.y * rows / height - 0.5)), Math.max(0, rows - 2))
    const around: Array<{ at: [number, number]; was: [number, number, number] }> = []
    for (const r of [row, Math.min(rows - 1, row + 1)]) {
      for (const c of [column, Math.min(cols - 1, column + 1)]) {
        const index = (r * cols + c) * 3
        const at: [number, number] = [(c + 0.5) * width / cols + dx, (r + 0.5) * height / rows + dy]
        if (at[0] < 0 || at[1] < 0 || at[0] >= view.width || at[1] >= view.height) continue
        if (!around.some((entry) => entry.at[0] === at[0] && entry.at[1] === at[1])) around.push({ at, was: [samples[index]!, samples[index + 1]!, samples[index + 2]!] })
      }
    }
    if (!around.length) return false
    const now = await this.inHitWorld(tab, `(${READ_HITS})(${JSON.stringify(around.map((entry) => entry.at))})`, signal).catch(() => undefined) as { world?: string; samples?: number[] } | undefined
    if (!now || now.world !== hits.world || !Array.isArray(now.samples) || now.samples.length !== around.length * 3) return false
    return around.some((entry, index) => {
      const [id, left, top] = now.samples!.slice(index * 3, index * 3 + 3) as [number, number, number]
      return id !== entry.was[0] || Math.abs(left - entry.was[1]) > HIT_SLACK_PX || Math.abs(top - entry.was[2]) > HIT_SLACK_PX
    })
  }

  /**
   * What is on top at a grid of points of a tab's page now (`BrowserPictureHits`), read with each
   * picture while a person holds the browser, in the tab's own isolated world (the page's scripts never
   * see it). Undefined while the agent has it, or when the page does not answer within a moment.
   */
  private async readHits(cdpSessionId: string): Promise<BrowserPictureHits | undefined> {
    if (this.controlOwner !== 'human' || this.closed || this.closing) return undefined
    const tab = [...this.tabs.values()].find((entry) => entry.cdpSessionId === cdpSessionId)
    if (!tab) return undefined
    const read = await this.inHitWorld(tab, `(${READ_HITS})(null, ${HIT_COLS}, ${HIT_ROWS})`, undefined, 2_000).catch(() => undefined) as Partial<BrowserPictureHits> | undefined
    if (!read || typeof read.world !== 'string' || !Array.isArray(read.samples) || read.samples.length !== HIT_COLS * HIT_ROWS * 3 || !(Number(read.width) > 0) || !(Number(read.height) > 0)) return undefined
    return { world: read.world, width: Number(read.width), height: Number(read.height), cols: HIT_COLS, rows: HIT_ROWS, samples: read.samples.map((value) => Number(value) || 0) }
  }

  /** The tab's own isolated world for its current page: made once a page, and again once it went. */
  private hitWorld(tab: TabState, signal?: AbortSignal, timeoutMs = 5_000): { page: string; contextId: Promise<number> } {
    const known = this.hitWorlds.get(tab.cdpSessionId)
    if (known && known.page === tab.page) return known
    const contextId = this.requireChrome().cdp.send<{ executionContextId: number }>('Page.createIsolatedWorld', { frameId: tab.frameId || tab.targetId, worldName: 'mousse-hits', grantUniveralAccess: false }, { sessionId: tab.cdpSessionId, signal, timeoutMs })
      .then((made) => made.executionContextId)
    const world = { page: tab.page, contextId }
    this.hitWorlds.set(tab.cdpSessionId, world)
    contextId.catch(() => { if (this.hitWorlds.get(tab.cdpSessionId) === world) this.hitWorlds.delete(tab.cdpSessionId) })
    return world
  }

  /** Runs `expression` in the tab's own isolated world for its current page (made once a page, and again if it went). */
  private async inHitWorld(tab: TabState, expression: string, signal?: AbortSignal, timeoutMs = 5_000): Promise<unknown> {
    const cdp = this.requireChrome().cdp
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const world = this.hitWorld(tab, signal, timeoutMs)
      try {
        const read = await cdp.send<{ result?: { value?: unknown }; exceptionDetails?: unknown }>('Runtime.evaluate', { contextId: await world.contextId, expression, returnByValue: true }, { sessionId: tab.cdpSessionId, signal, timeoutMs })
        if (read.exceptionDetails) throw new Error('the reading failed')
        return read.result?.value
      } catch (error) {
        // A page that does not answer in time keeps its world; one Chromium says is gone is made again, once.
        const gone = (error as { cdpCode?: unknown } | null)?.cdpCode !== undefined
        if (gone && this.hitWorlds.get(tab.cdpSessionId) === world) this.hitWorlds.delete(tab.cdpSessionId)
        if (attempt || !gone || signal?.aborted) throw error
      }
    }
    return undefined
  }

  /** Keeps what the person holds down (keys, buttons, a composition), so it is let go of when they leave. */
  private notePressed(tab: TabState, input: DispatchedHumanInput): void {
    const pressed = this.humanPressed
    pressed.tabSessionId = tab.cdpSessionId
    if (input.kind === 'pointer') {
      pressed.point = { x: input.x, y: input.y }
      if (input.type === 'down' && input.button !== 'none') pressed.buttons.add(input.button)
      if (input.type === 'up' && input.button !== 'none') pressed.buttons.delete(input.button)
    } else if (input.kind === 'keys') {
      if (input.type === 'down') pressed.keys.set(input.code || input.key, { key: input.key, code: input.code, keyCode: input.keyCode })
      else pressed.keys.delete(input.code || input.key)
    } else if (input.kind === 'compose') pressed.composing = input.text.length > 0
    else if (input.kind === 'type' || input.kind === 'paste') pressed.composing = false
  }

  /**
   * Lets go of everything the person left down: each key goes up, each button is released where the
   * pointer was, and a composition under way is dropped. Bounded: a page that does not answer does not
   * hold the browser up. A page that shows a dialog takes no input until it is answered: what was held
   * then is let go of as soon as the dialog closes (`owedRelease`), never forgotten.
   */
  private async releaseHuman(tab?: TabState): Promise<void> {
    const pressed = this.humanPressed
    this.humanPressed = { keys: new Map(), buttons: new Set(), composing: false }
    const sessionId = tab?.cdpSessionId ?? pressed.tabSessionId
    if (!sessionId || !this.chrome?.cdp) return
    if (!pressed.keys.size && !pressed.buttons.size && !pressed.composing) return
    if (this.tabDialogs.has(sessionId)) {
      const owed = this.owedRelease.get(sessionId)
      this.owedRelease.set(sessionId, owed ? {
        keys: new Map([...owed.keys, ...pressed.keys]),
        buttons: new Set([...owed.buttons, ...pressed.buttons]),
        composing: owed.composing || pressed.composing,
        ...(pressed.point ?? owed.point ? { point: pressed.point ?? owed.point } : {})
      } : pressed)
      return
    }
    await this.sendRelease(sessionId, pressed)
  }

  /** Sends the key ups, button releases and the end of a composition for what was held. */
  private async sendRelease(sessionId: string, pressed: HumanPressed): Promise<void> {
    const cdp = this.chrome?.cdp
    if (!cdp) return
    const send = (method: string, params: Record<string, unknown>) => cdp.send(method, params, { sessionId, timeoutMs: MARK_ANSWER_MS }).catch(() => undefined)
    for (const key of pressed.keys.values()) await send('Input.dispatchKeyEvent', { type: 'keyUp', key: key.key, code: key.code, windowsVirtualKeyCode: key.keyCode })
    const at = pressed.point ?? { x: 0, y: 0 }
    for (const button of pressed.buttons) await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: at.x, y: at.y, button, buttons: 0, clickCount: 1 })
    if (pressed.composing) await send('Input.imeSetComposition', { text: '', selectionStart: 0, selectionEnd: 0 })
  }

  /** The page opened a dialog, or it was answered: kept per tab, for the person watching. Once answered, what was owed is let go of. */
  private pageDialog(cdpSessionId: string, dialog: BrowserPageDialog | undefined): void {
    if (dialog) this.tabDialogs.set(cdpSessionId, dialog)
    else this.tabDialogs.delete(cdpSessionId)
    this.viewers?.dialog(cdpSessionId, dialog)
    if (dialog) for (const wake of [...this.dialogWaiters.get(cdpSessionId) ?? []]) wake()
    const owed = dialog ? undefined : this.owedRelease.get(cdpSessionId)
    if (owed) {
      this.owedRelease.delete(cdpSessionId)
      void this.sendRelease(cdpSessionId, owed)
    }
  }

  /** The page asks for files (while a person holds the browser), or was answered. */
  private pageChooser(cdpSessionId: string, chooser: PageChooser | undefined): void {
    if (chooser) this.tabChoosers.set(cdpSessionId, chooser)
    else this.tabChoosers.delete(cdpSessionId)
    this.viewers?.chooser(cdpSessionId, chooser ? { multiple: chooser.mode === 'selectMultiple', ...(chooser.site ? { site: chooser.site } : {}) } : undefined)
  }

  /** The site whose frame asks for files: the frame's own address, else the tab's. */
  private async chooserSite(cdpSessionId: string, frameId: string | undefined): Promise<string | undefined> {
    const tab = [...this.tabs.values()].find((entry) => entry.cdpSessionId === cdpSessionId)
    try {
      type Tree = { frame?: { id?: string; url?: string }; childFrames?: Tree[] }
      const { frameTree } = await this.requireChrome().cdp.send<{ frameTree?: Tree }>('Page.getFrameTree', {}, { sessionId: cdpSessionId, timeoutMs: 2_000 })
      const find = (tree: Tree | undefined): string | undefined => {
        if (!tree) return undefined
        if (tree.frame?.id === frameId) return tree.frame?.url
        for (const child of tree.childFrames ?? []) {
          const url = find(child)
          if (url) return url
        }
        return undefined
      }
      return hostOf((frameId ? find(frameTree) : undefined) ?? frameTree?.frame?.url ?? tab?.url)
    } catch {
      return hostOf(tab?.url)
    }
  }

  /**
   * While a person holds the browser, no page may read or write a clipboard (`navigator.clipboard`):
   * the person's copy reaches their clipboard through their view alone. When the agent has it again
   * the browser's own defaults stand (its clipboard is its own, never this computer's).
   */
  private async guardClipboard(held: boolean): Promise<void> {
    const cdp = this.chrome?.cdp
    if (!cdp || this.clipboardGuarded === held) return
    this.clipboardGuarded = held
    if (held) {
      for (const name of ['clipboard-read', 'clipboard-write']) await cdp.send('Browser.setPermission', { permission: { name }, setting: 'denied' }, { timeoutMs: MARK_ANSWER_MS }).catch(() => undefined)
    } else await cdp.send('Browser.resetPermissions', {}, { timeoutMs: MARK_ANSWER_MS }).catch(() => undefined)
  }

  /**
   * While a person holds the browser, the tab they took answers its file picker through their view
   * (`Page.fileChooserOpened`); otherwise a picker opens nothing, as a browser without a window has
   * none to show.
   */
  private async interceptChooser(tab: TabState | undefined, enabled: boolean): Promise<void> {
    const cdp = this.chrome?.cdp
    if (!cdp) return
    const tabs = tab ? [tab] : [...this.tabs.values()]
    for (const entry of tabs) {
      if (!enabled) this.pageChooser(entry.cdpSessionId, undefined)
      await cdp.send('Page.setInterceptFileChooserDialog', { enabled }, { sessionId: entry.cdpSessionId, timeoutMs: MARK_ANSWER_MS }).catch(() => undefined)
    }
  }

  /**
   * Navigates a tab (`navigateTab`): its pace and the page's signs for every caller, and its outcome
   * for anyone watching (a problem it ran into, or what an opened page needs).
   */
  private async navigateTabOf(tab: TabState, url: string, options: NavigationOptions): Promise<BrowserNavigation> {
    return this.watchNavigation(tab, navigateTab(this.requireChrome().cdp, tab.cdpSessionId, url, this.navigationOptions(tab, options)), !options.untilCommit)
  }

  private async navigateHistoryOf(tab: TabState, kind: 'back' | 'forward' | 'reload', options: NavigationOptions): Promise<BrowserNavigation> {
    return this.watchNavigation(tab, navigateHistory(this.requireChrome().cdp, tab.cdpSessionId, kind, tab.url, this.navigationOptions(tab, options)), !options.untilCommit)
  }

  private navigationOptions(tab: TabState, options: NavigationOptions): NavigationOptions {
    const cdp = this.requireChrome().cdp
    return { ...options, ...(options.untilCommit ? {} : { signs: (frameId: string) => readOpenedPageSigns(cdp, tab.cdpSessionId, frameId) }) }
  }

  private async watchNavigation(tab: TabState, navigation: Promise<BrowserNavigation>, reads: boolean): Promise<BrowserNavigation> {
    // While a navigation that reads its page runs, that read says what the tab's page is (`readCommitted` waits).
    if (reads) this.readingTabs.set(tab.cdpSessionId, (this.readingTabs.get(tab.cdpSessionId) ?? 0) + 1)
    try {
      const outcome = await navigation
      // A person watching is told of a failure, or of a sign-in or check on the page that is theirs to do.
      this.tabProblem(tab.cdpSessionId, outcome.problem ?? browserNoteForPerson(outcome.notes, hostOf(outcome.url)))
      return outcome
    } catch (error) {
      if (isBrowserWorkerError(error) && error.problem) this.tabProblem(tab.cdpSessionId, error.problem)
      throw error
    } finally {
      if (reads) {
        const left = (this.readingTabs.get(tab.cdpSessionId) ?? 1) - 1
        if (left > 0) this.readingTabs.set(tab.cdpSessionId, left)
        else this.readingTabs.delete(tab.cdpSessionId)
      }
    }
  }

  /**
   * A tab's main document changed with no navigation reading it (a redirect, a reload the page does
   * itself, the person's own navigation): what the view says follows the page the tab shows now. The
   * old problem was dropped at the commit; the new page is read once its document has had a moment.
   */
  private readCommitted(tab: TabState, delayMs = 700): void {
    const documentId = tab.documentId
    const pending = this.pageRechecks.get(tab.cdpSessionId)
    if (pending) clearTimeout(pending)
    const current = () => !this.closed && !this.closing && !this.ended && this.tabs.get(tab.publicId) === tab && tab.documentId === documentId && !this.readingTabs.has(tab.cdpSessionId)
    const timer = setTimeout(() => {
      this.pageRechecks.delete(tab.cdpSessionId)
      if (!current()) return
      void (async () => {
        const cdp = this.requireChrome().cdp
        const frameId = tab.frameId || (await cdp.send<{ frameTree?: { frame?: { id?: string } } }>('Page.getFrameTree', {}, { sessionId: tab.cdpSessionId, timeoutMs: 5_000 })).frameTree?.frame?.id
        if (!frameId) return
        const signs = await readOpenedPageSigns(cdp, tab.cdpSessionId, frameId)
        if (!signs || !current()) return
        const opened = classifyOpenedPage({ ...signs, url: signs.url ?? tab.url })
        this.tabProblem(tab.cdpSessionId, opened.problem ?? browserNoteForPerson(opened.notes, hostOf(signs.url ?? tab.url)))
      })().catch(() => undefined)
    }, delayMs)
    timer.unref?.()
    this.pageRechecks.set(tab.cdpSessionId, timer)
  }

  /**
   * What a tab's page needs from a person follows the page as it is now: after the person's or the
   * agent's input, or a same-page navigation, a tab told it needs a sign-in or a check is read again
   * (the person signed in by typing and clicking, say), a moment after.
   */
  private recheckPage(tab: TabState, delayMs = 700): void {
    if (this.tabProblems.get(tab.cdpSessionId)?.kind !== 'needs-you') return
    const pending = this.pageRechecks.get(tab.cdpSessionId)
    if (pending) clearTimeout(pending)
    const timer = setTimeout(() => {
      this.pageRechecks.delete(tab.cdpSessionId)
      if (this.closed || this.closing || !this.tabs.has(tab.publicId) || this.tabProblems.get(tab.cdpSessionId)?.kind !== 'needs-you') return
      void (async () => {
        const cdp = this.requireChrome().cdp
        const frameId = tab.frameId || (await cdp.send<{ frameTree?: { frame?: { id?: string } } }>('Page.getFrameTree', {}, { sessionId: tab.cdpSessionId, timeoutMs: 5_000 })).frameTree?.frame?.id
        if (!frameId) return
        const signs = await readPageSigns(cdp, tab.cdpSessionId, frameId)
        if (!signs || this.tabProblems.get(tab.cdpSessionId)?.kind !== 'needs-you') return
        const opened = classifyOpenedPage({ ...signs, url: signs.url ?? tab.url })
        this.tabProblem(tab.cdpSessionId, opened.problem ?? browserNoteForPerson(opened.notes, hostOf(signs.url ?? tab.url)))
      })().catch(() => undefined)
    }, delayMs)
    timer.unref?.()
    this.pageRechecks.set(tab.cdpSessionId, timer)
  }

  /** Keeps what a tab's navigation ran into (with Chromium's code when it is known), for people watching. */
  private tabProblem(cdpSessionId: string, problem: BrowserProblem | undefined): void {
    if (problem) this.tabProblems.set(cdpSessionId, problem)
    else this.tabProblems.delete(cdpSessionId)
    this.viewers?.problem(cdpSessionId, problem)
  }

  handle(method: BrowserWorkerRequest['method'], params: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> | unknown {
    // A browser that stopped by itself answers every use with that until it is closed (then the next use starts it again).
    if (this.ended && method !== 'session.close' && method !== 'frame.stop' && method !== 'window.wait') fail('worker_disconnected', BROWSER_STOPPED)
    if (this.switching && method !== 'session.close' && method !== 'frame.stop' && method !== 'window.wait') fail('not_actionable', 'The browser is starting again. Try again in a moment.')
    // A browser in a window is used there: nothing of it is pictured or driven from a view.
    if (this.windowed && (method === 'frame' || method === 'frame.next')) fail('human_controlled', 'The browser is open in a window.')
    if (this.windowed && (method === 'human.input' || method === 'human.act')) fail('not_actionable', 'The browser is open in a window: use it there.')
    switch (method) {
      case 'window.open': {
        let display: BrowserWindowDisplay | undefined
        try {
          display = browserWindowDisplay(params.display)
        } catch (error) {
          fail('invalid_action', error instanceof Error ? error.message : String(error))
        }
        return this.trackOp(signal, (opSignal) => this.openWindow(display, opSignal))
      }
      case 'window.close': return this.trackOp(signal, (opSignal) => this.closeWindow(opSignal))
      case 'window.wait': return this.trackOp(signal, (opSignal) => this.waitWindow(params, opSignal))
      case 'session.close': return this.close()
      case 'tabs.list': return params.viewer === true ? this.trackOp(signal, () => this.viewerTabList()) : { tabs: this.listTabs(), activeTabId: this.activeTabId }
      case 'tabs.new':
        // The person's own new tab, while they hold the browser (their lease): theirs from its first script.
        if (params.person === true) {
          if (this.lifecycle !== 'human-controlled') fail('human_controlled', 'A human control lease is not active')
          if (params.controlLeaseId !== this.controlLeaseId) fail('human_controlled', 'Control lease was replaced')
          return this.trackOp(signal, (opSignal) => this.newTab(undefined, opSignal, { person: true }))
        }
        return this.trackOp(signal, (opSignal) => this.newTab(optionalString(params.url, 8192), opSignal))
      case 'tabs.close': return this.trackOp(signal, (opSignal) => this.closeTab(requiredId(params.tabId), opSignal))
      case 'tabs.switch': return this.switchTab(requiredId(params.tabId))
      case 'observe': return this.trackOp(signal, () => this.observe(params))
      case 'find': return this.trackOp(signal, () => this.find(params))
      case 'extract': return this.trackOp(signal, () => this.extract(params))
      case 'wait': return this.trackOp(signal, (opSignal) => this.wait(params, opSignal))
      case 'act': return this.trackOp(signal, (opSignal) => this.act(params, opSignal))
      case 'human.act':
        if (this.lifecycle !== 'human-controlled') fail('human_controlled', 'A human control lease is not active')
        return this.trackOp(signal, (opSignal) => this.act(params, opSignal, true))
      case 'frame': return this.trackOp(signal, () => this.frame(params))
      case 'frame.next': return this.trackOp(signal, (opSignal) => this.viewerNext(params, opSignal))
      case 'frame.stop': return this.viewerStop(params)
      case 'human.input': return this.trackOp(signal, (opSignal) => this.humanInput(params, opSignal))
      case 'page.resize': return this.trackOp(signal, (opSignal) => this.resizePage(params, opSignal))
      case 'control.take': {
        const owner = params.owner === 'human' ? 'human' : 'agent'
        if (owner === 'agent' && this.windowed) return this.trackOp(signal, (opSignal) => this.closeWindow(opSignal)).then(() => this.handle(method, params, signal))
        // A closing, closed or disconnected session refuses at once, before anything is let go of.
        this.requireChrome()
        // A page the agent's action was still loading never commits for the person.
        const loadingForAgent = owner === 'human' && this.inFlight?.dispatched ? this.inFlight.tabSessionId : undefined
        // Given back: what the person left down is let go of first, while the page is still theirs.
        const leaving = owner === 'agent' && this.controlOwner === 'human'
        const released = leaving ? this.releaseHuman().then(() => this.interceptChooser(undefined, false)) : Promise.resolve()
        return released.then(() => {
          const taken = this.takeControl(owner)
          // The tab a person takes comes to the front: Chromium paints only that one, so they see what they do.
          const held = owner === 'human' && typeof params.tabId === 'string' ? this.tabs.get(params.tabId) : undefined
          return this.guardClipboard(owner === 'human')
            .then(() => this.afterControlMoved(loadingForAgent))
            .then(() => held && this.tabs.has(held.publicId) ? this.toFront(held).catch(() => undefined) : undefined)
            // Its file picker is answered in the person's view (`chooser`), when that view can.
            .then(() => held && params.chooser === true ? this.interceptChooser(held, true) : undefined)
            .then(() => taken)
        })
      }
      case 'control.release': {
        const controlLeaseId = requiredId(params.controlLeaseId)
        // Refused at once, before what the person holds down is let go of.
        this.releasable(controlLeaseId)
        return this.releaseHuman().then(() => this.interceptChooser(undefined, false)).then(() => {
          this.releaseControl(controlLeaseId)
          return this.guardClipboard(false).then(() => this.afterControlMoved()).then(() => ({ ok: true, lifecycle: this.lifecycle }))
        })
      }
      default:
        fail('unsupported', 'Unsupported method')
    }
  }

  private async enableTab(tab: TabState, signal?: AbortSignal): Promise<void> {
    const delayMs = process.env.MOUSSE_BROWSER_TEST_DELAY_TAB_ENABLE_MS
      ? Math.min(30_000, Math.max(0, Number(process.env.MOUSSE_BROWSER_TEST_DELAY_TAB_ENABLE_MS) || 0))
      : 0
    if (delayMs) await sleep(delayMs, signal ?? this.sessionAbort.signal)
    this.throwIfUnavailable(signal)
    const cdp = this.requireChrome().cdp
    // Its mark, and the hold on frames from other sites inside it, were set when it attached (`onAttached`).
    await Promise.all([
      cdp.send('Page.enable', {}, { sessionId: tab.cdpSessionId, signal }),
      cdp.send('DOM.enable', {}, { sessionId: tab.cdpSessionId, signal }),
      cdp.send('Runtime.enable', {}, { sessionId: tab.cdpSessionId, signal }),
      cdp.send('Accessibility.enable', {}, { sessionId: tab.cdpSessionId, signal }),
      cdp.send('Page.setLifecycleEventsEnabled', { enabled: true }, { sessionId: tab.cdpSessionId, signal })
    ])
    // A window keeps its own size: only a browser without one is laid out at the session's (`page`).
    if (this.windowed) return
    await this.sizeTab(tab, signal)
  }

  /** Lays a tab's page out at the session's size (`page`), on a screen of its pixel ratio (`screenAt`). */
  private async sizeTab(tab: TabState, signal?: AbortSignal): Promise<unknown> {
    await this.screenAt(tab.cdpSessionId, this.page.scale, signal)
    return this.requireChrome().cdp.send('Emulation.setDeviceMetricsOverride', {
      width: this.page.width,
      height: this.page.height,
      deviceScaleFactor: this.page.scale,
      mobile: false
    }, { sessionId: tab.cdpSessionId, signal, timeoutMs: 5_000 })
  }

  /**
   * Chromium paints its screencast at its screen's pixel ratio, not at the ratio a page is laid out at: on its own
   * screen (ratio 1) every live picture is the page's size in CSS pixels, which a view on a screen of a higher ratio
   * stretches (blurred text). So the screen of a browser without a window takes the page's ratio, at the same size in
   * CSS pixels, before its pages are laid out at it. Where Chromium cannot (the call is experimental), the pictures stay
   * the CSS size, as before.
   */
  private screenAt(cdpSessionId: string, scale: number, signal?: AbortSignal): Promise<void> {
    const chrome = this.chrome
    if (!chrome) return Promise.resolve()
    const work = this.screenWork.then(async () => {
      if (this.chrome !== chrome) return
      let screen = this.screen?.chrome === chrome ? this.screen : undefined
      if (!screen) {
        const read = { chrome, id: '', width: 0, height: 0, scale: 1 }
        let screenInfos: Array<{ id: string; width: number; height: number; devicePixelRatio?: number; isPrimary?: boolean }> | undefined
        try {
          ({ screenInfos } = await chrome.cdp.send<{ screenInfos?: typeof screenInfos }>(
            'Emulation.getScreenInfos', {}, { sessionId: cdpSessionId, signal, timeoutMs: 5_000 }))
        } catch (error) {
          // Chromium refused it (it has no such call): pictures stay the CSS size for this browser. Cancelled or timed
          // out: it is read again at the next resize.
          if (error && typeof error === 'object' && 'cdpCode' in error) this.screen = read
          return
        }
        screen = this.screen = read
        const info = screenInfos?.find((entry) => entry.isPrimary) ?? screenInfos?.[0]
        if (!info) return
        Object.assign(screen, { id: info.id, width: info.width, height: info.height, scale: info.devicePixelRatio ?? 1 })
      }
      if (!screen.id || screen.scale === scale) return
      await chrome.cdp.send('Emulation.updateScreen', {
        screenId: screen.id, devicePixelRatio: scale, width: Math.round(screen.width * scale), height: Math.round(screen.height * scale)
      }, { sessionId: cdpSessionId, signal, timeoutMs: 5_000 })
      screen.scale = scale
    }).catch(() => undefined)
    this.screenWork = work
    return work
  }

  /**
   * Every tab's page is laid out at a new size (`page.resize`), as a window resized: a person's large
   * view of the browser, at its own size and the screen's pixel ratio (within `WATCHED_BROWSER_PAGE`),
   * or the default without one. Its caller gives it a turn of its own, so it never lands in the middle
   * of an action. Pictures and screenshots from before it place nothing (`sizeSeq`); the agent's next
   * observation sees the new size.
   */
  async resizePage(params: Record<string, unknown>, signal?: AbortSignal): Promise<WatchedBrowserPageSize> {
    const next = watchedBrowserPageSize(params)
    if (sameWatchedBrowserPageSize(next, this.page)) return { ...this.page }
    this.page = next
    this.sizeSeq += 1
    this.viewers?.pageResizing()
    // A window keeps its own size; the browser takes this one when it is without a window again.
    if (!this.windowed) await Promise.all([...this.tabs.values()].map((tab) => this.sizeTab(tab, signal).catch(() => undefined)))
    this.viewers?.pageResized()
    return { ...this.page }
  }

  /**
   * What `navigator.webdriver` reads on a page or frame: true while the agent holds the browser,
   * false only while a person holds it (`control.take` as human), except on a page the agent was
   * still opening then (`agentPages`). Frames follow the page they are in.
   */
  private automated(target: MarkedTarget): boolean {
    return this.controlOwner !== 'human' || this.agentPages.has(target.pageSessionId)
  }

  private async markAutomation(target: MarkedTarget, timeoutMs: number): Promise<boolean> {
    const enabled = this.automated(target)
    await this.requireChrome().cdp.send('Emulation.setAutomationOverride', { enabled }, { sessionId: target.sessionId, timeoutMs })
    return enabled
  }

  /**
   * After Take over or Give back, every page and frame takes the mark for who now holds the browser.
   * Each has a short time to answer (a page with an open dialog cannot), so neither waits long on one.
   * One that should read as automated and did not take it is asked once more, then its page is
   * closed: no page is left reading false under the agent. One that should read false and did not
   * keeps reading true, the safe side.
   */
  private async afterControlMoved(loadingForAgent?: string): Promise<void> {
    const cdp = this.chrome?.cdp
    if (!cdp) return
    if (loadingForAgent) await cdp.send('Page.stopLoading', {}, { sessionId: loadingForAgent, timeoutMs: MARK_ANSWER_MS }).catch(() => undefined)
    const unmarked = await this.markEach([...this.marked.values()])
    if (!unmarked.length) return
    const still = await this.markEach(unmarked)
    await Promise.all(still.map((target) => this.closePageOf(target, 'its page did not take the automation mark when the agent got the browser back')))
  }

  /** Marks each target, answering with those that should read as automated and did not confirm it. */
  private async markEach(targets: MarkedTarget[]): Promise<MarkedTarget[]> {
    const results = await Promise.all(targets.map(async (target) => {
      const marked = await settle(this.markAutomation(target, MARK_ANSWER_MS))
      if (marked.ok || !this.marked.has(target.sessionId)) return undefined
      if (!this.automated(target)) {
        workerWarning('a page kept reading as automated after a person took over', { session: this.id, type: target.type })
        return undefined
      }
      return target
    }))
    return results.filter((target): target is MarkedTarget => target !== undefined)
  }

  /** Closes the page (a tab, or a page a site opened) a target is or is in: the way it fails closed. */
  private async closePageOf(target: MarkedTarget, reason: string): Promise<void> {
    if (!this.marked.has(target.sessionId) || !this.automated(target)) return
    const page = this.marked.get(target.pageSessionId)
    workerWarning(`closed a page: ${reason}`, { session: this.id, type: target.type })
    await this.chrome?.cdp.send('Target.closeTarget', { targetId: page?.targetId ?? target.targetId }, { timeoutMs: 5_000 }).catch(() => undefined)
  }

  /**
   * A target Chromium attached on its own, held before its first script: a page (one of this
   * session's tabs, or a page a site opened, with or without an opener), a frame from another site at
   * any depth, a worker. A page or frame belongs to the page it is or is in (its parent session, as
   * Chromium attached it), takes that page's mark, and holds the frames inside it the same way,
   * before it runs. A worker has no `navigator.webdriver` and runs at once.
   */
  private onAttached(params: unknown, parentSessionId?: string): void {
    const record = params as { sessionId?: string; waitingForDebugger?: boolean; targetInfo?: { type?: string; targetId?: string; parentFrameId?: string; url?: string; openerId?: string } }
    const sessionId = record.sessionId
    const info = record.targetInfo
    const cdp = this.chrome?.cdp
    if (!sessionId || !cdp) return
    const run = (): Promise<void> => record.waitingForDebugger
      ? cdp.send('Runtime.runIfWaitingForDebugger', {}, { sessionId }).then(() => undefined, () => undefined)
      : Promise.resolve()
    const type = info?.type
    if (this.closed || this.closing || (type !== 'page' && type !== 'iframe') || !info?.targetId) {
      void run()
      return
    }
    const parent = parentSessionId ? this.marked.get(parentSessionId) : undefined
    const target: MarkedTarget = {
      sessionId,
      targetId: info.targetId,
      type,
      pageSessionId: type === 'page' ? sessionId : parent?.pageSessionId ?? parentSessionId ?? sessionId
    }
    this.marked.set(sessionId, target)
    // A tab a site opened (a link to a new tab, `window.open`) may take the front. While the agent has the browser
    // nobody uses it, so the tab in front before goes back there, and the agent and the view stay on it. Either way
    // it becomes one of the session's tabs once its mark landed (`adoptOpened`): listed, and the person's to use.
    const openerId = type === 'page' && !this.windowed ? info.openerId : undefined
    if (openerId && this.controlOwner !== 'human') void this.keepFront()
    if (type === 'iframe') {
      this.frames.set(sessionId, {
        sessionId,
        frameId: info.targetId,
        parentFrameId: info.parentFrameId,
        targetId: info.targetId,
        url: sanitizeUrl(info.url ?? ''),
        pageSessionId: target.pageSessionId,
        ownerSessionId: parentSessionId ?? target.pageSessionId
      })
      const work = this.enableFrame(sessionId)
      this.frameEnables.set(sessionId, work)
      void work.finally(() => {
        if (this.frameEnables.get(sessionId) === work) this.frameEnables.delete(sessionId)
      })
    }
    const work = this.holdUntilMarked(target, run).catch(() => false)
    if (openerId) void work.then((marked) => marked ? this.adoptOpened(target, openerId, info.url) : undefined).catch(() => undefined)
    this.attachWork.set(info.targetId, { sessionId, work })
    for (const wake of this.attachWaiters.get(info.targetId) ?? []) wake()
    this.attachWaiters.delete(info.targetId)
  }

  /**
   * Sets a held target's mark and the hold on frames inside it, then lets it run. A page a site
   * opened without an opener has no renderer until it runs, so its mark is answered only after: it
   * still lands before the page's first script, and if it never does, the page is closed. A target
   * whose mark fails is never let run unmarked: a frame stays held (it never loads), a page is closed.
   * Answers whether it runs marked.
   */
  private async holdUntilMarked(target: MarkedTarget, run: () => Promise<void>): Promise<boolean> {
    let cdp: LaunchedChrome['cdp']
    try {
      cdp = this.requireChrome().cdp
    } catch {
      await run()
      return false
    }
    const mark = settle(this.markAutomation(target, MARK_BEFORE_RUN_MS + MARK_AFTER_RUN_MS))
    const nested = await settle(cdp.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }, { sessionId: target.sessionId, timeoutMs: MARK_AFTER_RUN_MS }))
    const waited = new AbortController()
    const early = await Promise.race([mark, sleep(MARK_BEFORE_RUN_MS, waited.signal).then(() => undefined, () => undefined)])
    waited.abort()
    const failed = async (released: boolean): Promise<false> => {
      if (!this.marked.has(target.sessionId) || this.closed || this.closing) return false
      // Unmarked reads false: harmless only while a person holds the browser and the frames inside are held.
      if (nested.ok && !this.automated(target)) {
        if (!released) await run()
        return false
      }
      if (target.type === 'iframe' && !released) {
        workerWarning('a frame stays held: it could not be marked as automated', { session: this.id })
        return false
      }
      await this.closePageOf(target, 'it could not be marked as automated before it ran')
      return false
    }
    if (!nested.ok || (early && !early.ok)) return failed(false)
    await run()
    const answered = early ?? await mark
    if (!answered.ok) return failed(true)
    return true
  }

  /**
   * Waits, briefly, for the tab Chromium opens on its own at start (its window). A tab created before
   * that window is up gets a window of its own (seen on Windows): every such tab is painted and reads
   * visible, so which tab is in front (`behind`) would not hold. Created after it, every tab is a tab
   * of that one window. Resolves on its own after `STARTUP_WINDOW_MS`, and on a disconnect.
   */
  private startupWindow(signal: AbortSignal): Promise<void> {
    const cdp = this.requireChrome().cdp
    return new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer)
        cdp.off('Target.targetCreated', created)
        cdp.off('disconnect', done)
        signal.removeEventListener('abort', done)
        resolve()
      }
      const created = (params: unknown) => {
        if ((params as { targetInfo?: { type?: string } } | undefined)?.targetInfo?.type === 'page') done()
      }
      const timer = setTimeout(done, STARTUP_WINDOW_MS)
      cdp.on('Target.targetCreated', created)
      cdp.once('disconnect', done)
      signal.addEventListener('abort', done, { once: true })
      if (signal.aborted) done()
    })
  }

  /**
   * Opens a blank page for a tab, held until it is marked (`onAttached`), and answers its session:
   * the session's tabs are the very sessions Chromium attached, so each page has one session and its
   * frames attach once.
   */
  private async openPage(signal: AbortSignal, created?: (page: { targetId: string; sessionId?: string }) => void): Promise<{ targetId: string; sessionId: string }> {
    const cdp = this.requireChrome().cdp
    const { targetId } = await cdp.send<{ targetId: string }>('Target.createTarget', { url: 'about:blank' }, { signal })
    // Chromium puts a new tab in front.
    this.setFront(targetId)
    created?.({ targetId })
    if (!this.attachWork.has(targetId)) {
      await new Promise<void>((resolve, reject) => {
        const waiters = this.attachWaiters.get(targetId) ?? []
        const done = (error?: Error) => {
          clearTimeout(timer)
          signal.removeEventListener('abort', onAbort)
          const left = (this.attachWaiters.get(targetId) ?? []).filter((entry) => entry !== wake)
          if (left.length) this.attachWaiters.set(targetId, left)
          else this.attachWaiters.delete(targetId)
          if (error) reject(error)
          else resolve()
        }
        const wake = () => done()
        const onAbort = () => done(new BrowserWorkerError('cancelled', 'Opening the tab was cancelled'))
        const timer = setTimeout(() => done(new BrowserWorkerError('worker_disconnected', 'The new tab never attached')), MARK_AFTER_RUN_MS)
        waiters.push(wake)
        this.attachWaiters.set(targetId, waiters)
        signal.addEventListener('abort', onAbort, { once: true })
        if (signal.aborted) onAbort()
      })
    }
    const attached = this.attachWork.get(targetId)
    if (!attached) fail('worker_disconnected', 'The new tab closed while it opened')
    created?.({ targetId, sessionId: attached.sessionId })
    if (!await attached.work) fail('worker_disconnected', 'The new tab could not be marked as automated and was closed')
    this.throwIfUnavailable(signal)
    return { targetId, sessionId: attached.sessionId }
  }

  private async enableFrame(sessionId: string): Promise<void> {
    try {
      if (this.closed || this.closing) return
      const delayMs = process.env.MOUSSE_BROWSER_TEST_DELAY_OOPIF_ENABLE_MS
        ? Math.min(30_000, Math.max(0, Number(process.env.MOUSSE_BROWSER_TEST_DELAY_OOPIF_ENABLE_MS) || 0))
        : 0
      if (delayMs) await sleep(delayMs, this.sessionAbort.signal)
      if (this.closed || this.closing) return
      await Promise.all([
        this.requireChrome().cdp.send('Page.enable', {}, { sessionId, signal: this.sessionAbort.signal }),
        this.requireChrome().cdp.send('DOM.enable', {}, { sessionId, signal: this.sessionAbort.signal }),
        this.requireChrome().cdp.send('Runtime.enable', {}, { sessionId, signal: this.sessionAbort.signal }),
        this.requireChrome().cdp.send('Accessibility.enable', {}, { sessionId, signal: this.sessionAbort.signal })
      ])
    } catch {
        this.frames.delete(sessionId)
        this.frameLoaders.delete(sessionId)
    }
  }

  private trackOp<T>(signal: AbortSignal | undefined, work: (signal: AbortSignal) => Promise<T> | T): Promise<T> {
    if (this.closed || this.closing) fail('session_closed', 'Browser session is closed')
    const combined = signal ? AbortSignal.any([this.sessionAbort.signal, signal]) : this.sessionAbort.signal
    if (combined.aborted) fail('cancelled', 'Browser session work cancelled')
    const promise = Promise.resolve().then(() => work(combined))
    this.ops.add(promise)
    return promise.finally(() => this.ops.delete(promise))
  }

  private throwIfUnavailable(signal?: AbortSignal): void {
    if (this.closed || this.closing) fail('session_closed', 'Browser session is closed')
    if (signal?.aborted || this.sessionAbort.signal.aborted) fail('cancelled', 'Browser session work cancelled')
  }

  /** The frames from other sites in one tab, nested ones included. */
  private framesOf(tab: TabState): AttachedFrameState[] {
    return [...this.frames.values()].filter((frame) => frame.pageSessionId === tab.cdpSessionId)
  }

  private async frameViewportOffset(tab: TabState, frame: AttachedFrameState, visited = new Set<string>()): Promise<{ x: number; y: number } | null> {
    const bounds = await this.frameViewportBounds(tab, frame, visited)
    return bounds ? { x: bounds.x, y: bounds.y } : null
  }

  /**
   * Where an attached frame from another site sits in its tab's viewport (CSS pixels), or null when
   * it cannot be placed or is not laid out (a 0×0 or hidden `<iframe>`). Its `<iframe>` is asked for
   * in the session that attached it (`ownerSessionId`), placed inside where that session's own frame
   * sits (`placeAttachedFrame`).
   */
  private async frameViewportBounds(tab: TabState, frame: AttachedFrameState, visited = new Set<string>()): Promise<FrameBounds | null> {
    try {
      if (frame.pageSessionId !== tab.cdpSessionId) return null
      const attached = (sessionId: string) => {
        const owner = this.frames.get(sessionId)
        return owner?.pageSessionId === tab.cdpSessionId ? owner : undefined
      }
      return await placeAttachedFrame(frame, tab.cdpSessionId, attached, (placed, ownerSessionId) => this.frameBoxInOwner(tab, placed, ownerSessionId), visited)
    } catch {
      return null
    }
  }

  /**
   * The box of an attached frame's `<iframe>` in the viewport of the session that attached it: by the
   * frame id it was attached with, then by the id its own frame tree gives. For a frame the tab's own
   * document holds, the tab's frame tree is a last resort, matched by URL then by origin among frames
   * that are laid out, so a hidden helper frame from the same site is never taken for it; that only
   * places it, and never gives it another frame's id.
   */
  private async frameBoxInOwner(tab: TabState, frame: AttachedFrameState, ownerSessionId: string): Promise<FrameBounds | null> {
    const cdp = this.requireChrome().cdp
    const place = async (id: string | undefined): Promise<FrameBounds | null> => id ? this.frameOwnerBounds(ownerSessionId, id) : null
    // The id it was attached with is the frame's own: its `<iframe>` is asked for directly.
    const direct = await place(frame.frameId)
    if (direct) return direct
    const own = await cdp.send<{ frameTree?: FrameTreeNode }>('Page.getFrameTree', {}, { sessionId: frame.sessionId }).catch(() => undefined)
    const root = own?.frameTree?.frame
    if (root?.id && root.id !== frame.frameId) {
      const placed = await place(root.id)
      if (placed) {
        frame.frameId = root.id
        frame.parentFrameId = root.parentId ?? frame.parentFrameId
        frame.url = sanitizeUrl(root.url ?? frame.url) || frame.url
        return placed
      }
    }
    // Last resort, for a frame the tab's own document holds: the tab's frame tree, by URL then by origin, among frames not claimed by another.
    if (ownerSessionId !== tab.cdpSessionId) return null
    const url = frameUrlKey(root?.url ?? frame.url)
    if (!url) return null
    const siblings = this.framesOf(tab)
    const candidates: FrameTreeEntry[] = []
    const tree = await cdp.send<{ frameTree?: FrameTreeNode }>('Page.getFrameTree', {}, { sessionId: tab.cdpSessionId })
    const visit = (node: FrameTreeNode | undefined) => {
      for (const child of Array.isArray(node?.childFrames) ? node.childFrames as FrameTreeNode[] : []) {
        if (child.frame) candidates.push(child.frame)
        visit(child)
      }
    }
    visit(tree.frameTree)
    const open = candidates.filter((entry) => entry.id && entry.id !== frame.frameId && entry.id !== root?.id && !siblings.some((other) => other !== frame && other.frameId === entry.id))
    const blank = url === 'about:blank'
    const byUrl = open.filter((entry) => {
      const entryUrl = frameUrlKey(entry.url ?? '')
      return entryUrl === url && (blank || entryUrl !== 'about:blank')
    })
    const origin = originOf(url)
    const byOrigin = origin ? open.filter((entry) => !byUrl.includes(entry) && originOf(entry.url ?? '') === origin) : []
    for (const entry of [...byUrl, ...byOrigin]) {
      const placed = await place(entry.id)
      if (placed) return placed
    }
    return null
  }

  /** The box of the `<iframe>` holding a frame, in the viewport of the session that holds that element; null when it has no area. */
  private async frameOwnerBounds(sessionId: string, frameId: string): Promise<FrameBounds | null> {
    try {
      const cdp = this.requireChrome().cdp
      const owner = await cdp.send<{ backendNodeId?: number }>('DOM.getFrameOwner', { frameId }, { sessionId })
      if (!owner.backendNodeId) return null
      const quads = await cdp.send<{ quads?: number[][] }>('DOM.getContentQuads', { backendNodeId: owner.backendNodeId }, { sessionId })
      const quad = quads.quads?.[0]
      if (!quad || quad.length < 8) return null
      const xs = [quad[0], quad[2], quad[4], quad[6]]
      const ys = [quad[1], quad[3], quad[5], quad[7]]
      const bounds = { x: Math.min(...xs), y: Math.min(...ys), width: Math.max(...xs) - Math.min(...xs), height: Math.max(...ys) - Math.min(...ys) }
      // A 0×0 `<iframe>` shows nothing: its frame is not read, nor taken for another.
      if (bounds.width <= 0 || bounds.height <= 0) return null
      return bounds
    } catch {
      return null
    }
  }

  /** The node a ref names, from this tab's observations still held (the one given first, then the newest). */
  private resolveHeldNode(tab: TabState, ref: string, observationId: unknown): Readonly<ObservedNode> {
    const ids = [...this.observations.keys()].reverse()
    if (typeof observationId === 'string') ids.unshift(observationId)
    for (const id of ids) {
      const entry = this.observations.get(id)
      if (!entry || entry.tabId !== tab.publicId || entry.generation !== this.generation || !this.refs.hasObservation(id)) continue
      try {
        return this.refs.resolve({ profileId: this.profileId, sessionId: this.id, generation: this.generation, tabId: tab.publicId, documentId: entry.documentId, observationId: id }, ref)
      } catch {
        continue
      }
    }
    fail('stale_ref', 'Observed ref is not valid for this session')
  }

  /**
   * The element a ref names, from this tab's observations still held (the one given first, then the
   * newest), checked to be still there. Refused as stale when no held observation knows it.
   */
  private async resolveObserveScope(tab: TabState, ref: string, observationId: unknown): Promise<ObserveScope> {
    const stored = this.resolveHeldNode(tab, ref, observationId)
    const sessionId = stored.cdpSessionId ?? tab.cdpSessionId
    if (sessionId !== tab.cdpSessionId && this.frames.get(sessionId)?.pageSessionId !== tab.cdpSessionId) fail('stale_ref', 'Observed ref is not valid for this session')
    type Described = { node?: { nodeName?: string; frameId?: string; contentDocument?: { frameId?: string } } }
    let described: Described
    try {
      described = await this.requireChrome().cdp.send<Described>('DOM.describeNode', { backendNodeId: stored.backendNodeId }, { sessionId })
    } catch {
      fail('stale_ref', 'Observed ref is not valid for this session')
    }
    const nodeName = (described.node?.nodeName ?? '').toUpperCase()
    const contentFrameId = nodeName === 'IFRAME' || nodeName === 'FRAME' ? described.node?.frameId ?? described.node?.contentDocument?.frameId : undefined
    return { node: stored, sessionId, ...(contentFrameId ? { contentFrameId } : {}) }
  }

  /** A frame of a tab and every frame inside it (`framesInside`), from the frame trees of the tab and of every frame from another site attached in it. */
  private async framesWithin(tab: TabState, frameId: string): Promise<Set<string>> {
    const attached = this.framesOf(tab)
    const trees = await Promise.all([tab.cdpSessionId, ...attached.map((frame) => frame.sessionId)].map(async (sessionId) =>
      (await this.requireChrome().cdp.send<{ frameTree?: FrameTreeNode }>('Page.getFrameTree', {}, { sessionId }).catch(() => undefined))?.frameTree))
    return framesInside(frameId, trees, attached)
  }

  /** The box of a scope element in its tab's viewport, or null when it is not laid out. */
  private async scopeViewportBounds(tab: TabState, scope: ObserveScope): Promise<FrameBounds | null> {
    try {
      let offset = { x: 0, y: 0 }
      if (scope.sessionId !== tab.cdpSessionId) {
        const frame = this.frames.get(scope.sessionId)
        const placed = frame ? await this.frameViewportOffset(tab, frame) : null
        if (!placed) return null
        offset = placed
      }
      const quads = await this.requireChrome().cdp.send<{ quads?: number[][] }>('DOM.getContentQuads', { backendNodeId: scope.node.backendNodeId }, { sessionId: scope.sessionId })
      const points = (quads.quads ?? []).filter((quad) => quad.length >= 8)
      if (!points.length) return null
      const xs = points.flatMap((quad) => [quad[0], quad[2], quad[4], quad[6]])
      const ys = points.flatMap((quad) => [quad[1], quad[3], quad[5], quad[7]])
      return { x: offset.x + Math.min(...xs), y: offset.y + Math.min(...ys), width: Math.max(...xs) - Math.min(...xs), height: Math.max(...ys) - Math.min(...ys) }
    } catch {
      return null
    }
  }

  private async resolveActionTarget(request: BrowserActionRequest, tab: TabState): Promise<ActionableTarget | { from: ActionableTarget; to: ActionableTarget } | undefined> {
    const action = request.action
    if (action.type === 'drag') return { from: await this.resolveOneTarget(request, tab, action.from), to: await this.resolveOneTarget(request, tab, action.to) }
    const target = 'target' in action ? action.target : undefined
    if (!target) return undefined
    // A wheel goes to a point, whatever lies there: no element is looked up or made ready for it.
    if (action.type === 'scroll' && target.kind === 'image-point') return pointTarget(tab.cdpSessionId, await this.imagePointNow(request, tab, target.point, this.inFlight?.abort.signal))
    return this.resolveOneTarget(request, tab, target)
  }

  /** Where a point on an observation's screenshot is in the tab's viewport now; refused when that geometry is gone. */
  private imagePointInViewport(request: BrowserActionRequest, tab: TabState, point: BrowserPoint): BrowserPoint {
    const observation = this.observations.get(request.observationId)
    if (!observation || observation.tabId !== tab.publicId || observation.generation !== this.generation || observation.documentId !== tab.documentId || observation.sizeSeq !== this.sizeSeq || observation.routeSeq !== tab.routeSeq) fail('stale_observation', 'Image point geometry is stale')
    if (!observation.screenshot) fail('stale_observation', 'Observation has no screenshot; take a screenshot before using image-point targeting')
    return mapImagePoint({ sessionId: this.id, tabId: tab.publicId, generation: this.generation, observationId: request.observationId, documentId: tab.documentId, capturedAt: '', url: tab.url, title: tab.title, viewport: observation.viewport, tabs: [], elements: [], screenshot: observation.screenshot, truncated: false, warnings: [], provenance: 'untrusted-page' }, point)
  }

  /** `imagePointInViewport`, checked against where the page is scrolled now. */
  private async imagePointNow(request: BrowserActionRequest, tab: TabState, point: BrowserPoint, signal: AbortSignal | undefined): Promise<BrowserPoint> {
    const mapped = this.imagePointInViewport(request, tab, point)
    await this.assertImagePointScroll(request, tab, signal)
    return mapped
  }

  /**
   * An image point is where the screenshot showed it only while the page is scrolled as it was when
   * that picture was taken: a page that scrolled since (by itself, or by a wheel) refuses it.
   */
  private async assertImagePointScroll(request: BrowserActionRequest, tab: TabState, signal: AbortSignal | undefined): Promise<void> {
    const captured = this.observations.get(request.observationId)?.captureScroll
    if (!captured) fail('stale_observation', 'The page was scrolling while its screenshot was taken; take a new screenshot before using image points')
    const now = await readViewportScroll(this.requireChrome().cdp, tab.cdpSessionId, signal)
    if (!sameScroll(now, captured)) fail('stale_observation', 'The page scrolled since its screenshot; take a new screenshot before using image points')
  }

  /**
   * Checks, just before input is sent (after the agent cursor's glide), that each image point still
   * lands where it did: the page is scrolled as in the screenshot, and the element found there is
   * still the one hit at the point.
   */
  private async recheckImagePoints(request: BrowserActionRequest, tab: TabState, target: ActionableTarget | { from: ActionableTarget; to: ActionableTarget } | undefined, signal: AbortSignal): Promise<void> {
    const action = request.action
    const pairs: Array<[BrowserTarget | undefined, ActionableTarget | undefined]> = action.type === 'drag'
      ? [[action.from, target && 'from' in target ? target.from : undefined], [action.to, target && 'from' in target ? target.to : undefined]]
      : [['target' in action ? action.target : undefined, target && !('from' in target) ? target : undefined]]
    const resolved = pairs.filter(([asked, found]) => asked?.kind === 'image-point' && found).map(([, found]) => found!)
    if (!resolved.length) return
    await this.assertImagePointScroll(request, tab, signal)
    for (const found of resolved) if (found.objectId) await this.assertHitAt(found.cdpSessionId, found.objectId, found.framePoint ?? found.point, signal)
  }

  /**
   * Refuses a target that is no longer what the point hits in its frame (an overlay came over it, or it
   * moved). `point` is in the viewport of the target's own frame, as `prepareActionableTarget` checks it.
   */
  private async assertHitAt(sessionId: string, objectId: string, point: BrowserPoint, signal: AbortSignal | undefined): Promise<void> {
    const hit = await this.requireChrome().cdp.send<{ result?: { value?: { ok?: boolean } } }>('Runtime.callFunctionOn', {
      objectId,
      functionDeclaration: TRUSTED_HIT,
      arguments: [{ value: point.x }, { value: point.y }],
      returnByValue: true
    }, { sessionId, signal })
    if (!hit.result?.value?.ok) fail('not_actionable', 'Image point is intercepted by an overlay')
  }

  /**
   * The element at a point of a session's root viewport, and the frame it is in. Chromium looks the
   * point up through that session's same-process frames too, so the element may be in one of them. It
   * looks a point up in whole CSS pixels, so a half pixel (an odd screenshot pixel at a pixel ratio of
   * 2) is rounded here, and the caller hit-tests the point itself before acting. Only Chromium's answer
   * that nothing is there is the point's fault.
   */
  private async nodeAtPoint(sessionId: string, point: { x: number; y: number }, signal: AbortSignal | undefined): Promise<{ backendNodeId: number; frameId?: string }> {
    let located: { backendNodeId?: number; frameId?: string }
    try {
      located = await this.requireChrome().cdp.send<{ backendNodeId?: number; frameId?: string }>('DOM.getNodeForLocation', { x: Math.round(point.x), y: Math.round(point.y), includeUserAgentShadowDOM: false }, { sessionId, signal })
    } catch (error) {
      if (isNoNodeAtLocation(error)) fail('not_actionable', 'No actionable DOM target exists at the image point')
      throw error
    }
    if (!located.backendNodeId) fail('not_actionable', 'No actionable DOM target exists at the image point')
    return { backendNodeId: located.backendNodeId, ...(located.frameId ? { frameId: located.frameId } : {}) }
  }

  /**
   * A point of a session's root viewport (`rootPoint`) in the viewport of the frame of that session an
   * element was found in (`frameId`): that frame's root as is, a same-process frame inside it through
   * the content box of the `<iframe>` showing it. Chromium gives every box of a session in its root
   * viewport, whatever frame of it the box is in, so the `<iframe>`'s box as drawn carries every
   * transform and scroll between them.
   */
  private async pointInSessionFrame(sessionId: string, rootFrameId: string, frameId: string | undefined, rootPoint: BrowserPoint, signal: AbortSignal | undefined): Promise<{ frameId?: string; point: BrowserPoint }> {
    if (!frameId || frameId === rootFrameId) return { point: rootPoint }
    const cdp = this.requireChrome().cdp
    const tree = await cdp.send<{ frameTree?: FrameTreeNode }>('Page.getFrameTree', {}, { sessionId, signal }).catch((error: unknown) => {
      if (error && typeof error === 'object' && 'cdpCode' in error) return undefined
      throw error
    })
    if (tree?.frameTree?.frame?.id === frameId) return { frameId, point: rootPoint }
    const owner = await cdp.send<{ backendNodeId?: number }>('DOM.getFrameOwner', { frameId }, { sessionId, signal }).catch((error: unknown) => {
      if (error && typeof error === 'object' && 'cdpCode' in error) return undefined
      throw error
    })
    if (!owner?.backendNodeId) fail('not_actionable', 'The frame at the image point could not be found in its page; observe again')
    const inside = pointInFrame(await this.frameContentQuad(sessionId, owner.backendNodeId, signal), await this.frameViewportSize(sessionId, frameId, signal), rootPoint)
    if (inside.kind === 'outside') fail('not_actionable', 'The image point is on the edge of a frame; take a new screenshot or act on it by ref')
    return { frameId, point: inside.point }
  }

  /**
   * The element at a tab's viewport point, in the innermost frame there. An `<iframe>` the point falls
   * on is entered only when the attached frame it shows is known by its exact id, and the point is
   * carried into that frame through the `<iframe>`'s content box (scaled or rotated as it is drawn).
   * An element Chromium finds inside a same-process frame (a same-site overlay) is hit-tested at that
   * frame's own point; an `<iframe>` whose frame cannot be matched is refused, so input never reaches
   * a frame behind it.
   */
  private async elementAtPoint(tab: TabState, mapped: BrowserPoint, signal: AbortSignal | undefined): Promise<{ sessionId: string; frameId: string; point: BrowserPoint; backendNodeId: number }> {
    // `rootPoint` is in the session's root viewport (where elements are looked up and boxes given);
    // `point` is in the viewport of the frame the element was found in (where it is hit-tested).
    let at = { sessionId: tab.cdpSessionId, frameId: tab.frameId, rootPoint: mapped, point: mapped }
    /** Looks the element up at `at.rootPoint` (`at.frameId` is the session's root frame), and carries `at.point` into the same-process frame it is in. */
    const locate = async () => {
      const located = await this.nodeAtPoint(at.sessionId, at.rootPoint, signal)
      const local = await this.pointInSessionFrame(at.sessionId, at.frameId, located.frameId, at.rootPoint, signal)
      at = { ...at, frameId: local.frameId ?? at.frameId, point: local.point }
      return located.backendNodeId
    }
    let backendNodeId = await locate()
    const entered = new Set<string>([tab.cdpSessionId])
    for (let depth = 0; depth < MAX_IMAGE_POINT_FRAME_DEPTH; depth += 1) {
      const content = await this.contentFrameOf(at.sessionId, backendNodeId, signal)
      if (!content) break
      const attached = this.framesOf(tab).filter((frame) => !entered.has(frame.sessionId))
      const step = frameStepAt(content, attached, await this.inProcessFrameIds(at.sessionId, signal))
      if (step.kind === 'stay') break
      if (step.kind === 'refuse') fail('not_actionable', 'The image point is on a frame from another site that could not be matched to its page; observe again, or act on it by ref')
      const next = step.frame
      await this.frameEnables.get(next.sessionId)?.catch(() => undefined)
      if (!this.frames.has(next.sessionId)) fail('not_actionable', 'The frame at the image point is gone; observe again')
      // The `<iframe>`'s box is in its session's root viewport, even inside a same-process frame there.
      const inside = pointInFrame(await this.frameContentQuad(at.sessionId, backendNodeId, signal), await this.frameViewportSize(next.sessionId, next.frameId, signal), at.rootPoint)
      // On the `<iframe>`'s own border or padding: that element is what the point is on.
      if (inside.kind === 'outside') break
      entered.add(next.sessionId)
      at = { sessionId: next.sessionId, frameId: next.frameId, rootPoint: inside.point, point: inside.point }
      backendNodeId = await locate()
    }
    return { sessionId: at.sessionId, frameId: at.frameId, point: at.point, backendNodeId }
  }

  /** The content box of an `<iframe>` element, as drawn (after transforms), in its session's root viewport. */
  private async frameContentQuad(sessionId: string, backendNodeId: number, signal: AbortSignal | undefined): Promise<number[]> {
    // Chromium's refusal (no box: not laid out, or gone) is the point's fault; a closed pipe or a cancel is not.
    const model = await this.requireChrome().cdp.send<{ model?: { content?: number[] } }>('DOM.getBoxModel', { backendNodeId }, { sessionId, signal }).catch((error: unknown) => {
      if (error && typeof error === 'object' && 'cdpCode' in error) return undefined
      throw error
    })
    const quad = model?.model?.content
    if (!quad || quad.length < 8) fail('invalid_geometry', 'The frame at the image point has no box to map the point through')
    return quad
  }

  /** A frame's own viewport size in its CSS pixels, read in a world of its own (the page's scripts cannot change what it reads). */
  private async frameViewportSize(sessionId: string, frameId: string, signal: AbortSignal | undefined): Promise<{ width: number; height: number }> {
    const cdp = this.requireChrome().cdp
    try {
      const world = await cdp.send<{ executionContextId?: number }>('Page.createIsolatedWorld', { frameId, worldName: 'mousse-frame-size', grantUniveralAccess: false }, { sessionId, signal })
      if (!world.executionContextId) fail('invalid_geometry', 'The frame at the image point could not be measured')
      const read = await cdp.send<{ result?: { value?: unknown } }>('Runtime.evaluate', { contextId: world.executionContextId, expression: '[innerWidth, innerHeight]', returnByValue: true }, { sessionId, signal })
      const value = read.result?.value
      if (Array.isArray(value) && typeof value[0] === 'number' && typeof value[1] === 'number' && value[0] > 0 && value[1] > 0) return { width: value[0], height: value[1] }
    } catch (error) {
      if (!(error && typeof error === 'object' && 'cdpCode' in error)) throw error
    }
    fail('invalid_geometry', 'The frame at the image point could not be measured')
  }

  /** The frames a session's own process holds (its frame tree lists no frame of another process); undefined when they could not be listed. */
  private async inProcessFrameIds(sessionId: string, signal: AbortSignal | undefined): Promise<Set<string> | undefined> {
    try {
      const ids = new Set<string>()
      const tree = await this.requireChrome().cdp.send<{ frameTree?: FrameTreeNode }>('Page.getFrameTree', {}, { sessionId, signal })
      const visit = (node: FrameTreeNode | undefined) => {
        if (node?.frame?.id) ids.add(node.frame.id)
        for (const child of Array.isArray(node?.childFrames) ? node.childFrames as FrameTreeNode[] : []) visit(child)
      }
      visit(tree.frameTree)
      return ids
    } catch (error) {
      if (!(error && typeof error === 'object' && 'cdpCode' in error)) throw error
      return undefined
    }
  }

  /** The frame an `<iframe>` (or `<frame>`) element shows, or undefined for any other element. */
  private async contentFrameOf(sessionId: string, backendNodeId: number, signal: AbortSignal | undefined): Promise<string | undefined> {
    try {
      const described = await this.requireChrome().cdp.send<{ node?: { nodeName?: string; frameId?: string; contentDocument?: { frameId?: string } } }>('DOM.describeNode', { backendNodeId }, { sessionId, signal })
      const nodeName = (described.node?.nodeName ?? '').toUpperCase()
      return nodeName === 'IFRAME' || nodeName === 'FRAME' ? described.node?.frameId ?? described.node?.contentDocument?.frameId : undefined
    } catch {
      return undefined
    }
  }

  private async resolveOneTarget(request: BrowserActionRequest, tab: TabState, target: BrowserTarget): Promise<ActionableTarget> {
    if (target.kind === 'image-point') {
      const signal = this.inFlight?.abort.signal
      const mapped = await this.imagePointNow(request, tab, target.point, signal)
      const at = await this.elementAtPoint(tab, mapped, signal)
      // Made ready and hit-tested at the point itself: a tall element's middle may be off screen.
      const prepared = await prepareActionableTarget(this.requireChrome().cdp, at.sessionId, {
        backendNodeId: at.backendNodeId, frameRef: 'frame_' + at.frameId, cdpSessionId: at.sessionId, frameId: at.frameId, fingerprint: 'image-point'
      }, signal, { point: at.point })
      // Checked at the point as asked, not the whole pixel it was looked up at.
      await this.assertHitAt(at.sessionId, prepared.objectId, at.point, signal)
      // Pointer input goes to the tab at the point the screenshot showed: Chromium carries it into the
      // frame there. The element is hit-tested again, before input, at its own frame's point.
      return { ...prepared, point: mapped, pointerSessionId: tab.cdpSessionId, framePoint: at.point }
    }
    if (!this.refs.hasObservation(request.observationId)) fail('stale_observation', 'Observation is not in the reference store')
    const identity: ReferenceIdentity = {
      profileId: this.profileId,
      sessionId: this.id,
      generation: this.generation,
      tabId: tab.publicId,
      documentId: tab.documentId,
      observationId: request.observationId
    }
    let stored
    try {
      stored = this.refs.resolve({ ...identity, documentId: tab.documentId }, target.kind === 'ref' ? target.ref : '')
    } catch (error) {
      if (error instanceof Error && error.message === 'stale_observation') fail('stale_observation', 'Observation is not in the reference store')
      if (error instanceof Error && error.message === 'stale_ref') fail('stale_ref', 'Element reference is stale')
      throw error
    }
    if (stored.identity.documentId !== tab.documentId) fail('stale_ref', 'Reference belongs to a previous document')
    const sessionId = stored.cdpSessionId ?? tab.cdpSessionId
    if (sessionId !== tab.cdpSessionId && this.frames.get(sessionId)?.pageSessionId !== tab.cdpSessionId) fail('stale_ref', 'Frame session is detached')
    const signal = this.inFlight?.abort.signal
    // A form action on a label's words, which observations list beside the field they name, goes to that field.
    const control = FIELD_ACTIONS.has(request.action.type) ? await labelledControl(this.requireChrome().cdp, sessionId, stored.backendNodeId, signal) : undefined
    return prepareActionableTarget(this.requireChrome().cdp, sessionId, control ? { ...stored, backendNodeId: control } : stored, signal)
  }

  private requireObservationIdentity(request: BrowserActionRequest, tab: TabState): ReferenceIdentity {
    if (!this.refs.hasObservation(request.observationId)) fail('stale_observation', 'Observation is not in the reference store')
    return {
      profileId: this.profileId,
      sessionId: this.id,
      generation: this.generation,
      tabId: tab.publicId,
      documentId: tab.documentId,
      observationId: request.observationId
    }
  }

  /** The node of an `expected` element condition, when it names one still held. */
  private expectedNode(tab: TabState, request: BrowserActionRequest): ObservedNode | undefined {
    if (request.expected?.type !== 'element') return undefined
    try { return this.resolveHeldNode(tab, request.expected.ref, request.observationId) } catch { return undefined }
  }

  /** The element the observation shows for a node, through its refs. */
  private elementOfNode(observation: BrowserObservation, node: ObservedNode): BrowserElement | undefined {
    const identity: ReferenceIdentity = { profileId: this.profileId, sessionId: this.id, generation: this.generation, tabId: observation.tabId, documentId: observation.documentId, observationId: observation.observationId }
    return observation.elements.find((element) => {
      try {
        const stored = this.refs.resolve(identity, element.ref)
        return stored.backendNodeId === node.backendNodeId && (stored.cdpSessionId ?? '') === (node.cdpSessionId ?? '')
      } catch { return false }
    })
  }

  private matchWait(observation: BrowserObservation, condition: BrowserWaitCondition, node?: ObservedNode): boolean {
    switch (condition.type) {
      case 'url':
        if (condition.equals) return observation.url === condition.equals
        return observation.url.includes(condition.includes ?? '')
      case 'text': {
        const haystack = `${observation.title} ${observation.elements.map((element) => `${element.name ?? ''} ${element.text ?? ''}`).join(' ')}`
        return condition.present === haystack.includes(condition.text)
      }
      case 'element': {
        const element = node ? this.elementOfNode(observation, node) : undefined
        if (!element) return condition.state === 'hidden'
        if (condition.state === 'visible') return element.states.includes('visible')
        if (condition.state === 'hidden') return element.states.includes('hidden')
        if (condition.state === 'enabled') return element.states.includes('enabled')
        return element.states.includes('disabled')
      }
      case 'document-ready':
        // Ready once the page has finished loading (an agent told it is still loading waits with this).
        return !observation.warnings.includes(PAGE_STILL_LOADING)
    }
  }

  private classifyActError(error: unknown, dispatched: boolean): BrowserActionResult['outcome'] {
    if (error instanceof CdpDisconnectedError) return dispatched ? 'unknown-effect' : 'failed'
    if (isBrowserWorkerError(error) && error.code === 'cancelled') return dispatched ? 'unknown-effect' : 'failed'
    if (error && typeof error === 'object' && 'code' in error && (error as { code?: unknown }).code === 'cancelled') return dispatched ? 'unknown-effect' : 'failed'
    return 'failed'
  }

  private fenceInFlight(reason: 'cancelled' | 'human_controlled'): void {
    if (!this.inFlight) return
    this.inFlight.abort.abort(reason)
  }

  private requireChrome(): LaunchedChrome {
    if (this.ended) fail('worker_disconnected', BROWSER_STOPPED)
    if (!this.chrome || this.closed || this.closing || this.lifecycle === 'closed') fail('session_closed', 'Browser session is closed')
    if (this.lifecycle === 'disconnected') fail('worker_disconnected', 'Chromium disconnected')
    return this.chrome
  }

  private requireTab(tabId: string): TabState {
    const tab = this.tabs.get(tabId)
    if (!tab) fail('stale_ref', 'Unknown tab')
    return tab
  }

  private touch(): void {
    this.updatedAt = nowIso(this.clock)
  }

  private async publishCompletedDownloads(timeoutMs: number, signal: AbortSignal): Promise<Array<{ artifactId: string; byteLength: number; sha256: string; mediaType: string; displayName?: string }>> {
    if (!this.downloadDir) return []
    // Chrome may emit downloadWillBegin after the initiating click has returned.
    await waitForDelay(500, signal)
    const deadline = Date.now() + Math.min(timeoutMs, 10_000)
    while ([...this.downloadStates.values()].some((state) => state === 'inProgress') && Date.now() < deadline) {
      await waitForDelay(50, signal)
    }
    if ([...this.downloadStates.values()].some((state) => state === 'inProgress')) {
      await this.cancelInProgressDownloads()
      await new Promise((resolve) => setTimeout(resolve, 250))
      this.clearDownloadQuarantine()
      fail('download_failed', 'Browser download did not complete before the action timeout')
    }
    if ([...this.downloadStates.values()].some((state) => state === 'canceled' || state === 'interrupted')) {
      this.clearDownloadQuarantine()
      fail('download_failed', 'Browser download was canceled or interrupted')
    }
    const out = [] as Array<{ artifactId: string; byteLength: number; sha256: string; mediaType: string; displayName?: string }>
    for (const name of readdirSync(this.downloadDir)) {
      if (name.endsWith('.crdownload') || name.endsWith('.tmp')) continue
      const path = join(this.downloadDir, name)
      let size = 0
      try { size = statSync(path).size } catch { continue }
      if (!size || size > 50 * 1024 * 1024) {
        this.clearDownloadQuarantine()
        fail('download_failed', 'Download exceeds the quarantine size limit')
      }
      const written = this.artifacts.writeFile(this.profileId, this.id, path, mediaTypeForName(name), sanitizeDisplayName(name))
      out.push({ ...written, displayName: sanitizeDisplayName(name) })
      try { rmSync(path, { force: true }) } catch { /* quarantine cleanup is best effort */ }
    }
    if ([...this.downloadStates.values()].some((state) => state === 'completed') && out.length === 0) {
      fail('download_failed', 'Completed browser download was missing from quarantine')
    }
    return out
  }

  private async cancelInProgressDownloads(): Promise<void> {
    const chrome = this.chrome
    if (!chrome) return
    await Promise.allSettled([...this.downloadStates.entries()]
      .filter(([, state]) => state === 'inProgress')
      .map(([guid]) => chrome.cdp.send('Browser.cancelDownload', { guid })))
  }

  private clearDownloadQuarantine(): void {
    if (!this.downloadDir) return
    try {
      for (const name of readdirSync(this.downloadDir)) rmSync(join(this.downloadDir, name), { recursive: true, force: true })
    } catch { /* quarantine cleanup is best effort */ }
  }
}

function waitForDelay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
      reject(Object.assign(new Error('cancelled'), { code: 'cancelled' }))
    }
    if (signal.aborted) onAbort()
    else signal.addEventListener('abort', onAbort, { once: true })
  })
}

function sanitizeDisplayName(value: string): string {
  const name = value.replace(/[\\/\0]/g, '_').replace(/[^a-zA-Z0-9._ -]/g, '_').trim().slice(0, 160)
  return name || 'download.bin'
}

function mediaTypeForName(name: string): string {
  const lower = name.toLowerCase()
  if (lower.endsWith('.txt')) return 'text/plain'
  if (lower.endsWith('.json')) return 'application/json'
  if (lower.endsWith('.png')) return 'image/png'
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg'
  return 'application/octet-stream'
}

/** What `untilDialog` races the input against. */
const DIALOG_OPENED = Symbol('dialog opened')

/** What the person holds down (keys, buttons, a composition), and where the pointer was. */
interface HumanPressed {
  keys: Map<string, { key: string; code: string; keyCode: number }>
  buttons: Set<BrowserMouseButton>
  point?: { x: number; y: number }
  composing: boolean
  tabSessionId?: string
}

/** A page's file picker waiting for the person, and the site whose frame asks. */
interface PageChooser {
  mode: 'selectSingle' | 'selectMultiple'
  backendNodeId: number
  site?: string
}

/** The grid read with each picture while a person holds the browser: 16 by 9 points (80 px apart on a 1280 by 720 page). */
const HIT_COLS = 16
const HIT_ROWS = 9
/** How far, in CSS pixels, an element under a press may have moved on the page and still count as where it was. */
const HIT_SLACK_PX = 6

/**
 * Run in a tab's own isolated world: the element on top at each point (`points`, or the grid's
 * centres), as an id this world gives each element it meets (kept while the element lives), with its
 * left and top on the page. The world's name tells ids of another world apart. Nothing the page can see.
 */
const READ_HITS = `function (points, cols, rows) {
  const g = globalThis
  g.__mousseHitIds = g.__mousseHitIds || new WeakMap()
  g.__mousseHitWorld = g.__mousseHitWorld || Math.random().toString(36).slice(2, 12)
  g.__mousseHitNext = g.__mousseHitNext || 1
  const width = innerWidth
  const height = innerHeight
  const at = points || []
  if (!points) for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) at.push([(c + 0.5) * width / cols, (r + 0.5) * height / rows])
  const samples = []
  for (const [x, y] of at) {
    const element = document.elementFromPoint(x, y)
    if (!element) { samples.push(0, 0, 0); continue }
    let id = g.__mousseHitIds.get(element)
    if (!id) { id = g.__mousseHitNext++; g.__mousseHitIds.set(element, id) }
    const box = element.getBoundingClientRect()
    samples.push(id, Math.round(box.left + scrollX), Math.round(box.top + scrollY))
  }
  return { world: g.__mousseHitWorld, width, height, samples }
}`

/** The document and scroll of the picture a person acted on, and its grid when it has one, as the daemon sent them. */
function pictureSpot(value: unknown): BrowserPictureSpot | undefined {
  if (!value || typeof value !== 'object') return undefined
  const spot = value as Record<string, unknown>
  const finite = (entry: unknown) => typeof entry === 'number' && Number.isFinite(entry) && Math.abs(entry) <= 10_000_000
  if (typeof spot.documentId !== 'string' || !/^doc_[A-Za-z0-9-]{1,64}$/.test(spot.documentId) || !finite(spot.scrollX) || !finite(spot.scrollY)) return undefined
  const hits = spot.hits as Record<string, unknown> | undefined
  const grid = hits && typeof hits === 'object' && typeof hits.world === 'string' && hits.world.length <= 32
    && hits.cols === HIT_COLS && hits.rows === HIT_ROWS && finite(hits.width) && (hits.width as number) > 0 && finite(hits.height) && (hits.height as number) > 0
    && Array.isArray(hits.samples) && hits.samples.length === HIT_COLS * HIT_ROWS * 3 && hits.samples.every(finite)
    ? { world: hits.world as string, width: hits.width as number, height: hits.height as number, cols: HIT_COLS, rows: HIT_ROWS, samples: hits.samples as number[] }
    : undefined
  const sizeSeq = typeof spot.sizeSeq === 'number' && Number.isSafeInteger(spot.sizeSeq) && spot.sizeSeq >= -1 ? spot.sizeSeq : undefined
  return { documentId: spot.documentId, scrollX: spot.scrollX as number, scrollY: spot.scrollY as number, ...(grid ? { hits: grid } : {}), ...(sizeSeq !== undefined ? { sizeSeq } : {}) }
}

export function mapImagePoint(observation: BrowserObservation, point: { x: number; y: number }): { x: number; y: number } {
  if (!observation.screenshot) fail('invalid_geometry', 'Coordinate action requires a screenshot observation')
  return imagePointToViewport(point, observation.screenshot, observation.viewport)
}

/** How a window's Chromium ended: normally (the person closed its window, or quit it) or not (a crash, or ended from outside). */
async function exitOf(chrome: LaunchedChrome): Promise<BrowserWindowEnd> {
  const child = chrome.process
  if (child.exitCode === null && child.signalCode === null) {
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 5_000)
      child.once('exit', () => {
        clearTimeout(timer)
        resolve()
      })
    })
  }
  return child.exitCode === 0 && child.signalCode === null ? 'closed' : 'crashed'
}
