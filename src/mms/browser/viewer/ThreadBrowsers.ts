import { randomUUID } from 'node:crypto'
import { hostname } from 'node:os'
import { BROWSER_AUTOMATION_TOOLS, type BrowserAutomationTool, type BrowserToolContext, type BrowserToolOutput, type BrowserToolResult } from '../../../shared/browser/automation'
import { MAX_BROWSER_VIEW_ASK_CHARS, type ThreadBrowserFrameEvent, type ThreadBrowserView } from '../../../shared/browser/threadView'
import { MAX_WATCHED_BROWSER_TABS, WATCHED_BROWSER_AGENT_WAIT_MS, type WatchedBrowserAck, type WatchedBrowserHold, type WatchedBrowserHoldRequest, type WatchedBrowserPageSize, type WatchedBrowserSent, type WatchedBrowserView } from '../../../shared/browser/watched'
import { browserTakeoverMessage, type BrowserSessionRecord } from '../../../shared/browser/types'
import type { BrowserProblem } from '../../../shared/browser/navigation'
import type { ExecutionPolicySnapshot } from '../../../shared/execution/types'
import { ExecutionPolicyService } from '../../execution/ExecutionPolicyService'
import { BrowserAutomationError } from '../automation/BrowserSessionManager'
import type { MmsBrowserService } from '../MmsBrowserService'
import { BrowserTurns } from './BrowserTurns'
import { BROWSER_SIDE_CALL_MS, WatchedBrowser, actsOrLoads } from './WatchedBrowser'

/**
 * A thread agent's browsers without a window, as the person sees them from that thread (`browser.view.*`).
 *
 * A thread's agent drives a managed browser when its turn has no app window to use: a turn sent from
 * the command line, a custom agent run from the command line, another computer, a schedule or a phone
 * (`resolveTarget` in `MousseMainService`). Each `browser_open` opens a new session on the thread, and
 * each session is a browser of its own here (`SessionBrowser`), for as long as it is open: its own
 * turns, its own view and its own hold. The thread's view shows one of them: the one a person holds
 * while they hold it, else the newest open one (the agent's latest browser), and says when none is open.
 *
 * - Watching, holds and input are the general viewer's (`WatchedBrowser`), one per session, under the
 *   same rules as a bot's browser: a hold belongs to one window and its connection, lasts while the
 *   window says it is there, and ends two minutes after it stops. A hold's renewal, input and Give back
 *   reach the session it took, wherever the thread's view has moved since.
 * - The agents' calls on a session go one at a time in that session's turns (`BrowserTurns`), and the
 *   person's input on it cuts in. While a person holds a session, an agent's call on it that acts,
 *   opens a tab or loads a page is refused in plain words; reads go on. The agent's calls on its other
 *   sessions go on too, and so does a `browser_open`: a person who holds one browser never stops the
 *   agent opening and using another, and nothing done in that one moves the held one's input.
 * - Only sessions a thread's agent opened through the thread's browser (`MmsBrowserService.dispatch`) are
 *   shown: never a bot's (kept apart), nor a group chat's, which opens its own.
 * - Each agent tab can also be watched on its own (`tabs`, `watchTab`), by a reference this computer
 *   gives it: one tab's lifetime in one session, in this thread alone, so a view never names a worker's
 *   session or tab. Such a watch only looks: it stays on its tab whatever the agent opens next, never
 *   brings it to the front (a tab behind is a still, and says so), and ends when its tab closes. The
 *   views of one tab share its capture.
 * - Nothing is captured while nobody watches; the agent's browser works the same whether or not anyone
 *   watches.
 */

export type ThreadBrowserService = Pick<MmsBrowserService, 'sessions'>

export interface ThreadBrowsersOptions {
  profileId: string
  /** The profile's browser composition; undefined while it shuts down. */
  browser(): ThreadBrowserService | undefined
  threadExists(threadId: string): boolean
  now?(): number
  /** How long a view's hold lasts without its heartbeat (tests). */
  holdLeaseMs?: number
  /** The timer of a hold's lease (tests). */
  leaseTimer?(fn: () => void, ms: number): { clear(): void }
  /** The computer's name for "Not reaching …" (default its network name). */
  computerName?: string
  /** How long an agent's action waits for the person to finish with the browser (default `WATCHED_BROWSER_AGENT_WAIT_MS`; tests). */
  personWaitMs?: number
}

/** One view that watches a thread's browser, on one connection. */
export interface ThreadBrowserViewer {
  emit(event: ThreadBrowserFrameEvent): Promise<void>
  lifetime?: AbortSignal
}

/** One agent tab a view may watch on its own (`tabs`), by this computer's reference to it. */
export interface ThreadBrowserTab {
  /** Names this tab's lifetime, in this thread alone: it stops resolving once the tab or its browser closes. */
  ref: string
  url: string
  title: string
  /** The tab the thread's own view follows now (the agent's latest browser): the one to show first. */
  latest?: true
}

/** What a view that watches one tab (`watchTab`) is sent: the thread's frame event, naming the tab's reference. */
export interface ThreadBrowserTabFrameEvent extends ThreadBrowserFrameEvent {
  ref: string
}

/** One view that watches one agent tab, on one connection. */
export interface ThreadBrowserTabViewer {
  emit(event: ThreadBrowserTabFrameEvent): Promise<void>
  lifetime?: AbortSignal
}

/** One tab of a session, as views watch it on its own: its reference, and its view while one watches. */
interface TabWatch {
  ref: string
  viewer?: WatchedBrowser
}

/**
 * One open session a thread's agent opened, as a browser of its own: the agents' calls on it take its turns, and its
 * view and hold are its own. It ends when the session closes.
 */
interface SessionBrowser {
  sessionId: string
  /** When the session opened: the newest is listed first. */
  createdAt: string
  /** The tab the agent used last in it: its view follows it while nobody holds it. */
  tab?: string
  turns: BrowserTurns
  viewer: WatchedBrowser
  /** The turn whose agent asked for a person (`browser_request_human`) last: a later turn's action ends the ask. */
  askedIn?: string
  /** Its tabs that were given a reference (`tabs`), by the worker's tab id, while they last. */
  tabs: Map<string, TabWatch>
}

interface ThreadBrowserState {
  threadId: string
  /** The thread's open sessions, each a browser of its own, by session. */
  sessions: Map<string, SessionBrowser>
  /**
   * The session the thread's view shows, and its watching views watch: the one a person holds while they hold it,
   * else the newest open one. Once it closes it stays shown (its last picture) until another opens.
   */
  shown?: SessionBrowser
  /** The thread's view before any session was shown: no browser is open. */
  none: WatchedBrowser
  /** The thread's pictures' count, shared by its sessions: a view that moves between them never sees one number twice. */
  pictures: number
  /** The references to its sessions' tabs: only this thread's resolve here. */
  refs: Map<string, { session: SessionBrowser; tabId: string }>
}

const LIVE: ReadonlySet<BrowserSessionRecord['lifecycle']> = new Set(['ready', 'agent-controlled', 'human-controlled', 'waiting-approval'])

/** What an agent hears when it tries to act, open a tab or load a page while the person holds the browser. */
function userHolds(): BrowserAutomationError {
  return new BrowserAutomationError({ code: 'human_controlled', message: 'The user is using this browser now. It comes back to you once they leave it for 15 seconds, reply or close it: carry on without it meanwhile, or ask them in your reply.' })
}

/** What a watch of one tab hears when it closes, and when its browser does. */
const TAB_CLOSED = 'The tab closed.'
const BROWSER_CLOSED = 'The browser closed.'

/** A reference that names no open tab of this thread: one that closed, and one of another thread, are refused alike. */
function tabNotOpen(): BrowserAutomationError {
  return new BrowserAutomationError({ code: 'stale_ref', message: 'That tab is no longer open.' })
}

/** The person's input waited too long for the agent's call under way. */
function inputBusy(): BrowserAutomationError {
  return new BrowserAutomationError({ code: 'timeout', message: 'The agent\'s browser is busy finishing a step. Try again in a moment.' })
}

const AGENT_TEXT = {
  busy: () => new BrowserAutomationError({ code: 'timeout', message: 'The browser is busy with other work on this thread right now. Try this again in a moment, or carry on without it.' }),
  ended: () => new BrowserAutomationError({ code: 'cancelled', message: 'This turn has ended.' })
}

function failure(error: unknown): BrowserToolResult {
  if (error instanceof BrowserAutomationError) return { ok: false, error: { code: error.code, message: error.message, ...(error.details ? { details: error.details } : {}) } }
  throw error
}

export class ThreadBrowsers {
  private readonly threads = new Map<string, ThreadBrowserState>()
  /** Sessions a thread's agent opened through the thread's browser, by session: the only ones a view shows. */
  private readonly opened = new Map<string, string>()
  private readonly policies = new ExecutionPolicyService()
  private readonly now: () => number
  private readonly computer: string

  constructor(private readonly options: ThreadBrowsersOptions) {
    this.now = options.now ?? Date.now
    this.computer = options.computerName ?? (hostname().replace(/\.local\.?$/i, '').trim() || 'this computer')
  }

  // -- the person's view (`browser.view.*`)

  async view(threadId: string, options: { viewId?: string; connectionId?: string } = {}): Promise<ThreadBrowserView> {
    const state = this.stateFor(threadId)
    const view = this.threadView(state, await this.shownViewer(state).view(options))
    this.prune(state)
    return view
  }

  async watch(threadId: string, watchId: string, input: { width: number; fps: number; connectionId: string; viewId?: string; page?: WatchedBrowserPageSize } & ThreadBrowserViewer): Promise<ThreadBrowserView> {
    const state = this.stateFor(threadId)
    const { emit, ...watcher } = input
    return this.threadView(state, await this.shownViewer(state).watch(watchId, { ...watcher, emit: (update) => emit({ threadId, ...update }) }))
  }

  unwatch(threadId: string, watchId: string, connectionId: string): void {
    const state = this.threads.get(threadId)
    if (!state) return
    this.shownViewer(state).unwatch(watchId, connectionId)
    this.prune(state)
  }

  /**
   * Take over takes the session the thread's view shows; a hold's renewal and Give back reach the session it took.
   * The answer is the view after it: given back, the view shows the newest open session again, which the agent may
   * have opened meanwhile.
   */
  async hold(threadId: string, viewId: string, request: WatchedBrowserHoldRequest, connectionId: string): Promise<{ browser: ThreadBrowserView; hold?: WatchedBrowserHold }> {
    const state = this.stateFor(threadId)
    const viewer = request.op === 'take' ? this.shownViewer(state) : this.holding(state, request.holdId)
    const { browser, hold } = await viewer.holdRequest(viewId, request, connectionId)
    const view = this.sync(state) ? await this.shownViewer(state).view({ viewId, connectionId }) : browser
    return { browser: this.threadView(state, view), ...(hold ? { hold } : {}) }
  }

  /** A hold's numbered inputs reach the session it took, never another. */
  async send(threadId: string, viewId: string, holdId: string, inputs: WatchedBrowserSent[], connectionId: string): Promise<{ acks: WatchedBrowserAck[]; lastSeq: number }> {
    return this.holding(this.stateFor(threadId), holdId).send(viewId, holdId, inputs, connectionId)
  }

  async chooseFiles(threadId: string, viewId: string, holdId: string, paths: string[], connectionId: string): Promise<{ token: string; count: number }> {
    return this.holding(this.stateFor(threadId), holdId).chooseFiles(viewId, holdId, paths, connectionId)
  }

  /** Every view stops watching and every hold ends with the browsers (the profile is stopping). */
  dispose(): void {
    for (const state of this.threads.values()) {
      for (const viewer of this.viewers(state)) {
        viewer.dropViewers()
        viewer.closed()
      }
      for (const session of state.sessions.values()) for (const watch of session.tabs.values()) watch.viewer?.dropViewers()
    }
    this.threads.clear()
    this.opened.clear()
  }

  // -- one agent tab on its own (`tabs`, `watchTab`)

  /**
   * The agent tabs a view may watch on its own: every tab of the thread's open sessions, newest session first, each
   * with this computer's reference to it (the same one while the tab lasts). The tab the thread's view follows is
   * marked `latest`. A tab no longer listed has ended: its reference stops resolving and its watches end. It only
   * reads the tabs: nothing is captured and no tab comes forward. A session whose tabs cannot be read now is left out.
   */
  async tabs(threadId: string): Promise<ThreadBrowserTab[]> {
    const state = this.stateFor(threadId)
    const browser = this.options.browser()
    if (!browser) return []
    const sessions = [...state.sessions.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.sessionId.localeCompare(a.sessionId))
    const read = await Promise.all(sessions.map((session) => this.personCall(threadId, session.sessionId, (context) => browser.sessions.viewerTabs(context, { sessionId: session.sessionId }), AbortSignal.timeout(BROWSER_SIDE_CALL_MS)).catch(() => undefined)))
    const latest = state.shown?.viewer.followedTab
    const listed: ThreadBrowserTab[] = []
    sessions.forEach((session, at) => {
      const tabs = read[at]
      // Not read, or closed meanwhile: nothing of it is listed or changed.
      if (!tabs || state.sessions.get(session.sessionId) !== session) return
      for (const tabId of [...session.tabs.keys()]) if (!tabs.some((tab) => tab.id === tabId)) this.endTab(state, session, tabId, TAB_CLOSED)
      for (const tab of tabs.slice(0, MAX_WATCHED_BROWSER_TABS)) {
        listed.push({ ref: this.tabRef(state, session, tab.id), url: tab.url, title: tab.title, ...(session === state.shown && tab.id === latest ? { latest: true as const } : {}) })
      }
    })
    return listed
  }

  /**
   * A view starts (or renews) watching one agent tab by its reference (`tabs`): that tab's pictures and state alone
   * are pushed to it, whatever the agent opens or brings forward meanwhile, and watching changes nothing in the
   * browser (no hold, no input, no page size). The views of one tab share its capture, and a connection watches a tab
   * once. A reference that names no open tab of this thread, because the tab closed or the reference is another
   * thread's, is refused alike. The watch ends with `unwatchTab`, its connection, a missed renewal, or its tab
   * closing, which the view is told (`stalled`).
   */
  async watchTab(threadId: string, ref: string, watchId: string, input: { width: number; fps: number; connectionId: string } & ThreadBrowserTabViewer): Promise<ThreadBrowserView> {
    const state = this.stateFor(threadId)
    const first = this.resolveTab(state, ref)
    // A tab nobody watches now may have closed by itself since it was listed: the worker is asked first.
    if (!first.watch.viewer && !await this.tabOpen(state, first.session, first.tabId)) throw tabNotOpen()
    const { session, tabId, watch } = this.resolveTab(state, ref)
    watch.viewer ??= this.tabViewer(state, session, tabId)
    const { emit, ...watcher } = input
    return this.viewOf(session, await watch.viewer.watch(watchId, { ...watcher, emit: (update) => emit({ threadId, ref, ...update }) }))
  }

  /** A view stops watching a tab. Once none does, the tab's capture stops; its reference lasts while the tab does. */
  unwatchTab(threadId: string, ref: string, watchId: string, connectionId: string): void {
    const state = this.threads.get(threadId)
    const known = state?.refs.get(ref)
    const watch = known?.session.tabs.get(known.tabId)
    if (!state || !watch?.viewer) return
    watch.viewer.unwatch(watchId, connectionId)
    if (!watch.viewer.watched()) watch.viewer = undefined
    this.prune(state)
  }

  /** The open tab of this thread a reference names, or the refusal that says it names none. */
  private resolveTab(state: ThreadBrowserState, ref: string): { session: SessionBrowser; tabId: string; watch: TabWatch } {
    const known = state.refs.get(ref)
    const watch = known && state.sessions.get(known.session.sessionId) === known.session ? known.session.tabs.get(known.tabId) : undefined
    if (!known || !watch || watch.ref !== ref) throw tabNotOpen()
    return { session: known.session, tabId: known.tabId, watch }
  }

  /** This computer's reference to a tab of one of the thread's sessions: given once, for the tab's lifetime. */
  private tabRef(state: ThreadBrowserState, session: SessionBrowser, tabId: string): string {
    const known = session.tabs.get(tabId)
    if (known) return known.ref
    const ref = `btab_${randomUUID()}`
    session.tabs.set(tabId, { ref })
    state.refs.set(ref, { session, tabId })
    return ref
  }

  /** Whether the session still has the tab, as the worker lists its tabs now; one that is gone ends here. */
  private async tabOpen(state: ThreadBrowserState, session: SessionBrowser, tabId: string): Promise<boolean> {
    const browser = this.options.browser()
    if (!browser) return false
    const tabs = await this.personCall(state.threadId, session.sessionId, (context) => browser.sessions.viewerTabs(context, { sessionId: session.sessionId }), AbortSignal.timeout(BROWSER_SIDE_CALL_MS))
    if (tabs.some((tab) => tab.id === tabId)) return true
    this.endTab(state, session, tabId, TAB_CLOSED)
    return false
  }

  /** A tab ended (it closed, or its browser did): its reference stops resolving, and its views are told why and stop. */
  private endTab(state: ThreadBrowserState, session: SessionBrowser, tabId: string, reason: string): void {
    const watch = session.tabs.get(tabId)
    if (!watch) return
    session.tabs.delete(tabId)
    state.refs.delete(watch.ref)
    watch.viewer?.endViewers(reason)
  }

  // -- the thread agents' calls

  /**
   * A thread agent's call on the managed browser (`MmsBrowserService.dispatch`; never a bot's, which
   * carries its keeper). A call on a session the thread's agent opened goes in that session's turn.
   * While a person holds that session, a call on it that acts, opens a tab or loads a page, or asks for
   * a person, is refused in plain words; reads go on. Opening a browser (`browser_open`) is on no session
   * yet: it goes whoever holds another. The session's view then follows the tab the agent used, and an
   * action Take over cut short tells the agent whether it took effect. An agent that asked for a person
   * waits for them: in a later turn (the person answered), its action ends the ask when no view holds
   * the session, and it has it again.
   */
  async agentCall(context: BrowserToolContext, name: BrowserAutomationTool, args: unknown, invoke: (held?: AbortSignal) => Promise<BrowserToolResult>): Promise<BrowserToolResult> {
    const threadId = context.execution.threadId
    if (context.keeper || !this.options.threadExists(threadId)) return invoke()
    const params = args && typeof args === 'object' && !Array.isArray(args) ? args as Record<string, unknown> : {}
    const known = this.threads.get(threadId)
    if (known) this.sync(known)
    const session = known && name !== 'browser_open' && typeof params.sessionId === 'string' ? known.sessions.get(params.sessionId) : undefined
    // The person is using this session: the action waits for them to finish (they stop for a while, reply or close it),
    // then goes; one that would wait too long is refused in plain words. Reads go on meanwhile.
    if (session?.viewer.personHas && (actsOrLoads(name, params) || name === 'browser_request_human')
      && !await session.viewer.whenFree(this.options.personWaitMs ?? WATCHED_BROWSER_AGENT_WAIT_MS, context.signal)) return failure(userHolds())
    let result: BrowserToolResult
    try {
      if (session && actsOrLoads(name, params) && session.askedIn !== context.execution.turnId && this.asking(session)) {
        session.askedIn = undefined
        await session.viewer.resumeAgent()
      }
      result = session
        ? await session.turns.run((held) => invoke(held), {
          ...(context.signal ? { signal: context.signal } : {}),
          yields: true,
          ...(typeof params.tabId === 'string' ? { tab: params.tabId } : {})
        })
        : await invoke()
    } catch (error) {
      return failure(error)
    }
    if (session && name === 'browser_request_human' && result.ok) session.askedIn = context.execution.turnId
    return this.after(threadId, name, params, result)
  }

  /** The session's view follows what the agent's call did; an action Take over cut short says so in the person's terms. */
  private after(threadId: string, name: BrowserAutomationTool, params: Record<string, unknown>, result: BrowserToolResult): BrowserToolResult {
    if (!result.ok) {
      const problem = result.error.details?.problem as BrowserProblem | undefined
      const state = this.threads.get(threadId)
      // A browser that could not open says why in the session the thread's view shows, unless a person is using that one.
      const target = !state ? undefined : name === 'browser_open' ? (state.shown?.viewer.held ? undefined : state.shown) : typeof params.sessionId === 'string' ? state.sessions.get(params.sessionId) : undefined
      if (problem && target && actsOrLoads(name, params)) target.viewer.noteProblem(problem)
      return result
    }
    const output = result.value
    // A session the agent opened here: the view shows it, the newest open one first.
    if (name === 'browser_open' && output.session?.backend === 'managed-chromium' && output.session.threadId === threadId) this.opened.set(output.session.id, threadId)
    const state = this.threads.get(threadId) ?? (name === 'browser_open' && output.session ? this.state(threadId) : undefined)
    if (!state) return result
    this.sync(state)
    const sessionId = name === 'browser_open' ? output.session?.id : typeof params.sessionId === 'string' ? params.sessionId : undefined
    const session = sessionId ? state.sessions.get(sessionId) : undefined
    if (!session) return result
    if (name === 'browser_tabs' && params.operation === 'close' && typeof params.tabId === 'string') {
      session.viewer.tabClosed(params.tabId)
      if (session.tab === params.tabId) session.tab = undefined
      this.endTab(state, session, params.tabId, TAB_CLOSED)
      return result
    }
    const tabId = output.observation?.tabId ?? output.action?.observation?.tabId ?? output.tab?.id ?? (name === 'browser_tabs' && params.operation === 'switch' && typeof params.tabId === 'string' ? params.tabId : undefined)
    if (tabId) {
      session.tab = tabId
      // While the person holds the session its view stays on the tab they took.
      if (!session.viewer.held) session.viewer.followTab(tabId)
    }
    const navigation = output.navigation ?? output.action?.navigation
    if (actsOrLoads(name, params) && navigation) session.viewer.noteProblem(navigation.problem)
    // The person took the browser over while this ran: the agent hears it in the person's terms, and whether it took effect.
    if (output.action?.takeover) return { ok: true, value: { ...output, action: { ...output.action, message: browserTakeoverMessage(output.action.takeover, 'The user') + ' It comes back to you once they leave it for 15 seconds, reply or close it.' } } }
    return result
  }

  // -- the sessions, and the one the thread's view shows

  /**
   * The thread's open sessions as browsers of their own (a session that closed ends: a hold on it ends with it), and
   * the one the thread's view shows: the one a person holds while they hold it, else the newest one a thread agent
   * opened that is open (sessions stay open across turns, and the agent uses its latest). The views watching the
   * thread's browser move with it. Answers whether the view moved to another session.
   */
  private sync(state: ThreadBrowserState): boolean {
    const browser = this.options.browser()
    if (!browser) return false
    const listed = browser.sessions.listThreadSessions({ profileId: this.options.profileId, threadId: state.threadId })
    // A session that closed is forgotten.
    for (const [sessionId, threadId] of this.opened) if (threadId === state.threadId && !listed.some((record) => record.id === sessionId)) this.opened.delete(sessionId)
    const open = listed
      .filter((record) => record.backend === 'managed-chromium' && LIVE.has(record.lifecycle) && this.opened.get(record.id) === state.threadId)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id))
    for (const [sessionId, session] of state.sessions) {
      if (open.some((record) => record.id === sessionId)) continue
      state.sessions.delete(sessionId)
      session.viewer.closed()
      for (const tabId of [...session.tabs.keys()]) this.endTab(state, session, tabId, BROWSER_CLOSED)
    }
    for (const record of open) if (!state.sessions.has(record.id)) state.sessions.set(record.id, this.sessionBrowser(state, record.id, record.createdAt))
    // A tab's own view whose views all went (their leases ran out, their connections closed) goes; its reference stays.
    for (const session of state.sessions.values()) for (const watch of session.tabs.values()) if (watch.viewer && !watch.viewer.watched()) watch.viewer = undefined
    const held = [...state.sessions.values()].find((session) => session.viewer.held)
    const next = held ?? (open[0] ? state.sessions.get(open[0].id) : undefined) ?? state.shown
    if (next === state.shown) return false
    this.shownViewer(state).moveViewers(next!.viewer)
    state.shown = next
    return true
  }

  /** The view of the session the thread's view shows (none before the first). */
  private shownViewer(state: ThreadBrowserState): WatchedBrowser {
    return state.shown?.viewer ?? state.none
  }

  /** The view of the session whose hold is `holdId`; the shown one when none is (it refuses the hold as ended). */
  private holding(state: ThreadBrowserState, holdId: string): WatchedBrowser {
    return [...state.sessions.values()].find((session) => session.viewer.holdId === holdId)?.viewer ?? this.shownViewer(state)
  }

  private viewers(state: ThreadBrowserState): Set<WatchedBrowser> {
    return new Set([state.none, ...(state.shown ? [state.shown.viewer] : []), ...[...state.sessions.values()].map((session) => session.viewer)])
  }

  /** What the person is told of the thread's browser: the general view, and whether the agent asks for them. */
  private threadView(state: ThreadBrowserState, view: WatchedBrowserView): ThreadBrowserView {
    return this.viewOf(state.shown, view)
  }

  /** A view of one session's browser (or of none), and whether its agent asks for a person. */
  private viewOf(session: SessionBrowser | undefined, view: WatchedBrowserView): ThreadBrowserView {
    const asks = view.open && session && this.asking(session) ? session.viewer.record()!.humanHandoff!.reason.slice(0, MAX_BROWSER_VIEW_ASK_CHARS) : undefined
    return { ...view, ...(asks !== undefined ? { asks } : {}) }
  }

  /** The agent asked for a person (`browser_request_human`) and waits, and no view holds the session. */
  private asking(session: SessionBrowser): boolean {
    const record = session.viewer.record()
    return !session.viewer.held && record?.lifecycle === 'human-controlled' && record.humanHandoff?.state === 'waiting-human'
  }

  // -- scopes

  private policy(): ExecutionPolicySnapshot {
    return this.policies.snapshot(this.options.profileId, {
      allowedTools: [...BROWSER_AUTOMATION_TOOLS],
      allowedCapabilities: ['browser.session', 'browser.observe', 'browser.action'],
      allowedEffects: ['read', 'external'],
      maxToolCalls: 1_000,
      maxElapsedMs: 30 * 60_000,
      maxArtifactBytes: 16 * 1024 * 1024
    })
  }

  /**
   * One call in the person's scope over one session of the thread's: the session's own thread and run,
   * as a person's view (`source: 'gui'`), whose budget is retired after each call. `signal` ends it early.
   */
  private async personCall<T>(threadId: string, sessionId: string | undefined, call: (context: BrowserToolContext) => Promise<T>, signal?: AbortSignal): Promise<T> {
    const browser = this.options.browser()
    if (!browser || !sessionId) throw new BrowserAutomationError({ code: 'session_closed', message: 'No browser is open for this thread.' })
    const scope = browser.sessions.trustedSessionScope({ profileId: this.options.profileId, threadId, sessionId })
    const policy = this.policy()
    const context: BrowserToolContext = {
      signal: signal ?? new AbortController().signal,
      execution: {
        profileId: this.options.profileId,
        threadId: scope.threadId,
        ...(scope.runId === undefined ? {} : { runId: scope.runId }),
        turnId: `viewer-${threadId}`,
        actor: { kind: 'main' },
        policySnapshotId: policy.id,
        source: 'gui',
        cancellationId: `viewer-${threadId}`
      },
      policy,
      target: { backend: 'managed-chromium' }
    }
    return await call(context)
  }

  private stateFor(threadId: string): ThreadBrowserState {
    if (!this.options.threadExists(threadId)) throw new BrowserAutomationError({ code: 'invalid_action', message: 'Thread does not belong to this profile' })
    const state = this.state(threadId)
    this.sync(state)
    return state
  }

  private state(threadId: string): ThreadBrowserState {
    const known = this.threads.get(threadId)
    if (known) return known
    const state = { threadId, sessions: new Map(), pictures: 0, refs: new Map() } as Omit<ThreadBrowserState, 'none'> as ThreadBrowserState
    state.none = this.watchedBrowser(state)
    this.threads.set(threadId, state)
    return state
  }

  /** One open session as a browser of its own: its turns, and its view, which answers it alone. */
  private sessionBrowser(state: ThreadBrowserState, sessionId: string, createdAt: string): SessionBrowser {
    const session = { sessionId, createdAt, turns: new BrowserTurns(AGENT_TEXT), tabs: new Map() } as Omit<SessionBrowser, 'viewer'> as SessionBrowser
    session.viewer = this.watchedBrowser(state, session)
    return session
  }

  /**
   * The view of one tab alone, for the views that watch it by its reference: it follows that tab and no other, takes
   * no hold and no input, and leaves the page's size alone. The worker no longer knowing the tab ends it.
   */
  private tabViewer(state: ThreadBrowserState, session: SessionBrowser, tabId: string): WatchedBrowser {
    const threadId = state.threadId
    const call = <T>(work: (context: BrowserToolContext) => Promise<T>, signal?: AbortSignal): Promise<T> =>
      this.personCall(threadId, session.sessionId, work, signal).catch((error: unknown) => {
        if (error instanceof BrowserAutomationError && error.code === 'stale_ref') this.endTab(state, session, tabId, TAB_CLOSED)
        throw error
      })
    const viewer = new WatchedBrowser({
      profileId: this.options.profileId,
      threadId,
      sessionId: () => session.sessionId,
      browser: () => this.options.browser(),
      call,
      input: () => Promise.reject(new BrowserAutomationError({ code: 'unsupported', message: 'This view only watches the tab.' })),
      pictureIds: () => ++state.pictures,
      text: { closed: 'That tab is no longer open.', tooManyViews: 'Too many windows are watching this tab. Close one, then try again.' },
      log: { name: 'thread browser tab', fields: { threadId } },
      now: this.now,
      computer: this.computer
    })
    viewer.followTab(tabId)
    return viewer
  }

  /** The view of one session of the thread's; without one, the thread's view of no browser. */
  private watchedBrowser(state: ThreadBrowserState, session?: SessionBrowser): WatchedBrowser {
    const threadId = state.threadId
    const call = <T>(work: (context: BrowserToolContext) => Promise<T>, signal?: AbortSignal): Promise<T> => this.personCall(threadId, session?.sessionId, work, signal)
    return new WatchedBrowser({
      profileId: this.options.profileId,
      threadId,
      sessionId: () => session?.sessionId,
      browser: () => this.options.browser(),
      call,
      input: (work, tabId) => session
        ? session.turns.personInput((held) => call(work, held), { holds: userHolds, busy: inputBusy, ...(tabId ? { tab: tabId } : {}) })
        : call(work),
      // The view's size: in the session's turn, after the agent's call under way (never stopping it).
      ...(session ? { resize: <T>(work: (context: BrowserToolContext) => Promise<T>) => session.turns.personCall((held) => call(work, held), { busy: inputBusy }) } : {}),
      // The agent has its browser again: the view follows the tab it used last.
      ...(session ? { givenBack: () => session.viewer.followTab(session.tab) } : {}),
      pictureIds: () => ++state.pictures,
      text: { closed: 'No browser is open for this thread.', tooManyViews: 'Too many windows are watching this browser. Close one, then try again.' },
      log: { name: 'thread browser', fields: { threadId } },
      now: this.now,
      ...(this.options.holdLeaseMs !== undefined ? { holdLeaseMs: this.options.holdLeaseMs } : {}),
      ...(this.options.leaseTimer ? { leaseTimer: this.options.leaseTimer } : {}),
      computer: this.computer
    })
  }

  /** A thread with no open session, no view and no hold keeps nothing here. */
  private prune(state: ThreadBrowserState): void {
    if (state.sessions.size || this.shownViewer(state).held || this.shownViewer(state).watched()) return
    this.threads.delete(state.threadId)
  }
}
