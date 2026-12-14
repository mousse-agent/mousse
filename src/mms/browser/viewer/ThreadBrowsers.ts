import { hostname } from 'node:os'
import { BROWSER_AUTOMATION_TOOLS, type BrowserAutomationTool, type BrowserToolContext, type BrowserToolOutput, type BrowserToolResult } from '../../../shared/browser/automation'
import { MAX_BROWSER_VIEW_ASK_CHARS, REMOTE_VIEW_CONNECTION_PREFIX, type ThreadBrowserFrameEvent, type ThreadBrowserView } from '../../../shared/browser/threadView'
import { WATCHED_BROWSER_AGENT_WAIT_MS, type WatchedBrowserAck, type WatchedBrowserHold, type WatchedBrowserHoldRequest, type WatchedBrowserPageSize, type WatchedBrowserSent, type WatchedBrowserTabRequest, type WatchedBrowserView } from '../../../shared/browser/watched'
import { browserTakeoverMessage, type BrowserSessionRecord } from '../../../shared/browser/types'
import type { BrowserProblem } from '../../../shared/browser/navigation'
import type { ExecutionPolicySnapshot } from '../../../shared/execution/types'
import { ExecutionPolicyService } from '../../execution/ExecutionPolicyService'
import { BrowserAutomationError } from '../automation/BrowserSessionManager'
import type { MmsBrowserService } from '../MmsBrowserService'
import { BrowserTurns } from './BrowserTurns'
import { WatchedBrowser, actsOrLoads } from './WatchedBrowser'

/**
 * A thread agent's browser without a window, as the person sees it from that thread (`browser.view.*`).
 *
 * A thread's agent drives a managed browser when its turn has no app window to use: a turn sent from
 * the command line, a custom agent run from the command line, another computer, a schedule or a phone
 * (`resolveTarget` in `MousseMainService`). Each `browser_open` opens a new session on the thread. The
 * view follows the newest open one (the agent's latest browser), stays on the one a person holds while they
 * hold it, and says when none is open.
 *
 * - Watching, holds and input are the general viewer's (`WatchedBrowser`), under the same rules as a
 *   bot's browser: a hold belongs to one window and its connection, lasts while the window says it is
 *   there, and ends two minutes after it stops.
 * - The agents' calls on the session go one at a time (`BrowserTurns`), and the person's input cuts in.
 *   While a person holds it, an agent's call that acts, opens or loads is refused in plain words, and an
 *   action Take over cut short says whether it took effect.
 * - Only sessions a thread's agent opened through the thread's browser (`MmsBrowserService.dispatch`) are
 *   shown: never a bot's (kept apart), nor a group chat's, which opens its own.
 * - Nothing is captured while nobody watches; the agent's browser works the same whether or not anyone
 *   watches.
 */

export type ThreadBrowserService = Pick<MmsBrowserService, 'sessions'> &
  Partial<Pick<MmsBrowserService, 'dispatch' | 'windowPresent' | 'threadOwnedTabs'>>

const VIEWER_IDLE_MS = 60_000

function viewerRunId(threadId: string): string {
  return `thread-viewer-${threadId}`
}

function remoteConnection(connectionId: string | undefined): boolean {
  return connectionId?.startsWith(REMOTE_VIEW_CONNECTION_PREFIX) === true
}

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
  /** How long a remote viewer's on-demand session on a thread's in-app tab stays with no remote watchers (default a minute). */
  viewerIdleMs?: number
}

/** One view that watches a thread's browser, on one connection. */
export interface ThreadBrowserViewer {
  emit(event: ThreadBrowserFrameEvent): Promise<void>
  lifetime?: AbortSignal
}

interface ThreadBrowserState {
  threadId: string
  /**
   * Which sessions the view follows: the thread's managed browser, or its in-app tab (`electron-attached`). An in-app
   * tab is watched from another computer or a phone alone: the window on this computer shows the tab itself.
   */
  kind: 'managed' | 'attached'
  /** The session the view follows; undefined when the thread has none open. */
  sessionId?: string
  /** The tab the agent used last in it: the view follows it while nobody holds the browser. */
  tab?: string
  turns: BrowserTurns
  viewer: WatchedBrowser
  /** The turn whose agent asked for a person (`browser_request_human`) last: a later turn's action ends the ask. */
  askedIn?: string
  /** On-demand session opened on a thread's owned in-app tab so remote views see it with no active agent session. */
  viewerSession?: { sessionId: string; uiTabId: string }
  following?: Promise<void>
  closing?: Promise<void>
  remoteWatches: Set<string>
  idle?: ReturnType<typeof setTimeout>
}

const LIVE: ReadonlySet<BrowserSessionRecord['lifecycle']> = new Set(['ready', 'agent-controlled', 'human-controlled', 'waiting-approval'])

/** What an agent hears when it tries to act, open or load a page while the person holds the browser. */
function userHolds(): BrowserAutomationError {
  return new BrowserAutomationError({ code: 'human_controlled', message: 'The user is using this browser now. It comes back to you once they leave it for 15 seconds, reply or close it: carry on without it meanwhile, or ask them in your reply.' })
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
  /** The threads' in-app tabs, as views on another computer or a phone see them (`ThreadBrowserState.kind`). */
  private readonly attached = new Map<string, ThreadBrowserState>()
  /** Sessions a thread's agent opened through the thread's browser, by session: the only ones a view shows. */
  private readonly opened = new Map<string, string>()
  private readonly policies = new ExecutionPolicyService()
  private readonly now: () => number
  private readonly computer: string
  private expired: ((threadId: string) => void) | undefined

  constructor(private readonly options: ThreadBrowsersOptions) {
    this.now = options.now ?? Date.now
    this.computer = options.computerName ?? (hostname().replace(/\.local\.?$/i, '').trim() || 'this computer')
  }

  // -- the person's view (`browser.view.*`)

  async view(threadId: string, options: { viewId?: string; connectionId?: string } = {}): Promise<ThreadBrowserView> {
    if (remoteConnection(options.connectionId)) await this.maybeFollowInApp(threadId, { touch: true })
    const state = this.stateFor(threadId, options.connectionId)
    const view = this.threadView(state, await state.viewer.view(options))
    this.prune(state)
    return view
  }

  async watch(threadId: string, watchId: string, input: { width: number; fps: number; connectionId: string; viewId?: string; page?: WatchedBrowserPageSize } & ThreadBrowserViewer): Promise<ThreadBrowserView> {
    const remote = remoteConnection(input.connectionId)
    if (remote) await this.maybeFollowInApp(threadId, { touch: true })
    const state = this.stateFor(threadId, input.connectionId)
    const watchKey = `${input.connectionId}|${watchId}`
    if (remote && state.kind === 'attached') {
      state.remoteWatches.add(watchKey)
      input.lifetime?.addEventListener('abort', () => this.watchEnded(state, watchKey), { once: true })
    }
    const { emit, ...watcher } = input
    try {
      return this.threadView(state, await state.viewer.watch(watchId, { ...watcher, emit: (update) => emit({ threadId, ...update }) }))
    } catch (error) {
      if (remote && state.kind === 'attached') this.watchEnded(state, watchKey)
      throw error
    }
  }

  unwatch(threadId: string, watchId: string, connectionId: string): void {
    const remote = remoteConnection(connectionId)
    const watchKey = `${connectionId}|${watchId}`
    for (const state of [this.threads.get(threadId), remote ? this.attached.get(threadId) : undefined]) {
      if (!state) continue
      state.viewer.unwatch(watchId, connectionId)
      if (remote && state.kind === 'attached') this.watchEnded(state, watchKey)
      this.prune(state)
    }
  }

  /** `inApp`: the thread's in-app tab, even while a browser without a window is open too (a bot's sign-in). */
  async hold(threadId: string, viewId: string, request: WatchedBrowserHoldRequest, connectionId: string, options: { inApp?: boolean } = {}): Promise<{ browser: ThreadBrowserView; hold?: WatchedBrowserHold }> {
    if (request.op === 'take' && remoteConnection(connectionId)) await this.maybeFollowInApp(threadId, { touch: true, forceInApp: options.inApp })
    const state = options.inApp && remoteConnection(connectionId) ? this.inAppState(threadId) : this.stateFor(threadId, connectionId)
    const { browser, hold } = await state.viewer.holdRequest(viewId, request, connectionId)
    return { browser: this.threadView(state, browser), ...(hold ? { hold } : {}) }
  }

  /**
   * A view's tab operation (`show`, `close`): a browser that lists its tabs answers it; a new tab opens from where the
   * browser is shown (the desktop app's Browser panel).
   */
  async tab(threadId: string, viewId: string, request: WatchedBrowserTabRequest, connectionId: string): Promise<{ browser: ThreadBrowserView; hold?: WatchedBrowserHold }> {
    if (remoteConnection(connectionId)) await this.maybeFollowInApp(threadId, { touch: true })
    const state = this.stateFor(threadId, connectionId)
    if (request.op === 'new') throw new BrowserAutomationError({ code: 'unsupported', message: 'Open a new tab from the Mousse window\'s Browser panel.' })
    if (request.op === 'show') await state.viewer.showTab(viewId, connectionId, request.tabId)
    else await state.viewer.closeTab(viewId, connectionId, request.tabId)
    return { browser: this.threadView(state, await state.viewer.viewAfterChange(viewId, connectionId)) }
  }

  /**
   * The person closes the thread's browser without a window: every session its agents opened here closes, whichever
   * turn or run opened it, and the view says none is open. Its agent opens a new one with its next `browser_open`.
   * `sessionId`: only that one (a bot closing the browser of a thread it started names the session it saw). `signal`
   * ends the close early (the bot's turn stopped).
   */
  async close(threadId: string, options: { sessionId?: string; signal?: AbortSignal } = {}): Promise<ThreadBrowserView> {
    const state = this.stateFor(threadId)
    const browser = this.options.browser()
    if (!browser) throw new BrowserAutomationError({ code: 'session_closed', message: 'No browser is open for this thread.' })
    const open = browser.sessions.listThreadSessions({ profileId: this.options.profileId, threadId })
      .filter((record) => record.backend === 'managed-chromium' && LIVE.has(record.lifecycle) && this.opened.get(record.id) === threadId)
      .filter((record) => options.sessionId === undefined || record.id === options.sessionId)
    if (options.sessionId !== undefined && !open.length) throw new BrowserAutomationError({ code: 'session_closed', message: 'That browser is already closed.' })
    try {
      for (const record of open) {
        try {
          await this.personCallOn(threadId, record.id, (context) => browser.sessions.close(context, record.id), options.signal)
        } catch (error) {
          // Closing them all: one that closed meanwhile (a bot closed it) is done, and the rest still close.
          if (options.sessionId !== undefined || !(error instanceof BrowserAutomationError && error.code === 'session_closed')) throw error
        }
        this.opened.delete(record.id)
      }
    } finally {
      this.sync(state)
    }
    return this.threadView(state, await state.viewer.view({}))
  }

  async send(threadId: string, viewId: string, holdId: string, inputs: WatchedBrowserSent[], connectionId: string): Promise<{ acks: WatchedBrowserAck[]; lastSeq: number }> {
    return this.stateFor(threadId, connectionId).viewer.send(viewId, holdId, inputs, connectionId)
  }

  async chooseFiles(threadId: string, viewId: string, holdId: string, paths: string[], connectionId: string, release?: () => unknown): Promise<{ token: string; count: number }> {
    return this.stateFor(threadId, connectionId).viewer.chooseFiles(viewId, holdId, paths, connectionId, release)
  }

  /** Throws unless `count` files may be chosen for the page's picker under this hold now (`WatchedBrowser.checkFiles`). */
  checkFiles(threadId: string, viewId: string, holdId: string, count: number, connectionId: string): void {
    this.stateFor(threadId, connectionId).viewer.checkFiles(viewId, holdId, count, connectionId)
  }

  /**
   * Every hold of `connectionId`'s ends, as if its lease ran out: another computer may no longer use the threads'
   * browsers here (`RemoteThreadBrowsers.reconcile`). With `threadIds`, only those threads' holds end.
   */
  async endHoldsOf(connectionId: string, threadIds?: Iterable<string>): Promise<void> {
    const states = threadIds
      ? [...threadIds].flatMap((threadId) => [this.threads.get(threadId), this.attached.get(threadId)].filter((state): state is ThreadBrowserState => !!state))
      : [...this.threads.values(), ...this.attached.values()]
    await Promise.all(states.map((state) => state.viewer.endHoldOf(connectionId)))
  }

  /** Every view stops watching and every hold ends with the browser (the profile is stopping). */
  dispose(): void {
    for (const state of [...this.threads.values(), ...this.attached.values()]) {
      if (state.idle) clearTimeout(state.idle)
      state.idle = undefined
      state.remoteWatches.clear()
      state.viewerSession = undefined
      state.viewer.dropViewers()
      state.viewer.closed()
    }
    this.threads.clear()
    this.attached.clear()
    this.opened.clear()
  }

  // -- the thread agents' calls

  /**
   * A thread agent's call on the managed browser (`MmsBrowserService.dispatch`). A call on the session the view follows goes in its turn. While a person holds
   * the thread's browser, a call that acts, opens or loads a page, or asks for a person, is refused in
   * plain words; reads go on. The view then follows the tab the agent used, and an action Take over cut
   * short tells the agent whether it took effect. An agent that asked for a person waits for them: in a later
   * turn (the person answered), its action ends the ask when no view holds the browser, and it has it again.
   */
  async agentCall(context: BrowserToolContext, name: BrowserAutomationTool, args: unknown, invoke: (held?: AbortSignal) => Promise<BrowserToolResult>): Promise<BrowserToolResult> {
    const threadId = context.execution.threadId
    if (!this.options.threadExists(threadId)) return invoke()
    const params = args && typeof args === 'object' && !Array.isArray(args) ? args as Record<string, unknown> : {}
    const sessionId = typeof params.sessionId === 'string' ? params.sessionId : undefined
    const isAttached = context.target?.backend === 'electron-attached'
    const isOwnViewer = context.execution.turnId === viewerRunId(threadId)
    if (isAttached && name === 'browser_open' && !isOwnViewer && context.target?.backend === 'electron-attached') {
      const yielded = await this.yieldInAppViewer(threadId, context.target.uiTabId, context.signal)
      if (yielded === 'held') return failure(userHolds())
    }
    const managed = this.threads.get(threadId)
    if (managed) this.sync(managed)
    const inApp = this.attached.get(threadId)
    if (inApp) this.sync(inApp)
    // An in-app target coordinates with the in-app view; a managed target coordinates with the managed view.
    const known = isAttached ? inApp : (inApp?.sessionId && sessionId === inApp.sessionId ? inApp : managed)
    const followed = Boolean(known?.sessionId && sessionId === known.sessionId)
    // The person is using the browser: the action waits for them to finish (they stop for a while, reply or close it),
    // then goes; one that would wait too long is refused in plain words. Reads go on meanwhile.
    if (known?.viewer.personHas && ((name === 'browser_open' && known.kind === 'managed') || (followed && (actsOrLoads(name, params) || name === 'browser_request_human')))
      && !await known.viewer.whenFree(this.options.personWaitMs ?? WATCHED_BROWSER_AGENT_WAIT_MS, context.signal)) return failure(userHolds())
    let result: BrowserToolResult
    try {
      if (known && followed && actsOrLoads(name, params) && known.askedIn !== context.execution.turnId && this.asking(known)) {
        known.askedIn = undefined
        await known.viewer.resumeAgent()
      }
      result = known && followed
        ? await known.turns.run((held) => invoke(held), {
          ...(context.signal ? { signal: context.signal } : {}),
          yields: true,
          ...(typeof params.tabId === 'string' ? { tab: params.tabId } : {})
        })
        : await invoke()
    } catch (error) {
      return failure(error)
    }
    if (known && followed && name === 'browser_request_human' && result.ok) known.askedIn = context.execution.turnId
    // An in-app tab's session a view elsewhere may follow, once an agent of the thread used it.
    if (!inApp && result.ok && result.value.session?.backend === 'electron-attached' && result.value.session.threadId === threadId) this.sync(this.state(threadId, 'attached'))
    return this.after(threadId, name, params, result)
  }

  /** The view follows what the agent's call did; an action Take over cut short says so in the person's terms. */
  private after(threadId: string, name: BrowserAutomationTool, params: Record<string, unknown>, result: BrowserToolResult): BrowserToolResult {
    const sessionId = name === 'browser_open' ? (result.ok ? result.value.session?.id : undefined) : typeof params.sessionId === 'string' ? params.sessionId : undefined
    const inApp = this.attached.get(threadId)
    const attachedCall = !!inApp && (sessionId === inApp.sessionId || (result.ok && result.value.session?.backend === 'electron-attached'))
    if (!result.ok) {
      const problem = result.error.details?.problem as BrowserProblem | undefined
      const state = attachedCall ? inApp : this.threads.get(threadId)
      if (problem && state && actsOrLoads(name, params) && (name === 'browser_open' || params.sessionId === state.sessionId)) state.viewer.noteProblem(problem)
      return result
    }
    const output = result.value
    // A session the agent opened here: the view shows it, the newest open one first.
    if (name === 'browser_open' && output.session?.backend === 'managed-chromium' && output.session.threadId === threadId) this.opened.set(output.session.id, threadId)
    const state = attachedCall ? inApp : this.threads.get(threadId) ?? (name === 'browser_open' && output.session?.backend === 'managed-chromium' ? this.state(threadId) : undefined)
    if (!state) return result
    this.sync(state)
    if (!sessionId || sessionId !== state.sessionId) return result
    if (name === 'browser_tabs' && params.operation === 'close' && typeof params.tabId === 'string') {
      state.viewer.tabClosed(params.tabId)
      if (state.tab === params.tabId) state.tab = undefined
      return result
    }
    const tabId = output.observation?.tabId ?? output.action?.observation?.tabId ?? output.tab?.id ?? (name === 'browser_tabs' && params.operation === 'switch' && typeof params.tabId === 'string' ? params.tabId : undefined)
    if (tabId) {
      state.tab = tabId
      // While the person holds the browser the view stays on the tab they took.
      if (!state.viewer.held) state.viewer.followTab(tabId)
    }
    const navigation = output.navigation ?? output.action?.navigation
    if (actsOrLoads(name, params) && navigation) state.viewer.noteProblem(navigation.problem)
    // The person took the browser over while this ran: the agent hears it in the person's terms, and whether it took effect.
    if (output.action?.takeover) return { ok: true, value: { ...output, action: { ...output.action, message: browserTakeoverMessage(output.action.takeover, 'The user') + ' It comes back to you once they leave it for 15 seconds, reply or close it.' } } }
    return result
  }

  // -- the session the view follows

  /**
   * The thread's open session the view follows: the one the person holds while they hold it, else the
   * newest one a thread agent opened that is open (sessions stay open across turns, and the agent uses
   * its latest).
   */
  private sync(state: ThreadBrowserState): void {
    const browser = this.options.browser()
    if (!browser) return
    const listed = browser.sessions.listThreadSessions({ profileId: this.options.profileId, threadId: state.threadId })
    // A session that closed is forgotten.
    for (const [sessionId, threadId] of this.opened) if (threadId === state.threadId && !listed.some((record) => record.id === sessionId)) this.opened.delete(sessionId)
    const open = state.kind === 'attached'
      ? listed.filter((record) => record.backend === 'electron-attached' && LIVE.has(record.lifecycle) && record.threadId === state.threadId)
      : listed.filter((record) => record.backend === 'managed-chromium' && LIVE.has(record.lifecycle) && this.opened.get(record.id) === state.threadId)
    const held = state.viewer.held && state.sessionId && open.some((record) => record.id === state.sessionId) ? state.sessionId : undefined
    const next = held ?? open.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id))[0]?.id
    if (next === state.sessionId) return
    if (state.sessionId) state.viewer.closed()
    state.sessionId = next
    state.tab = undefined
    if (next) state.viewer.opened(undefined)
  }

  /** What the person is told of the thread's browser: the general view, and whether the agent asks for them. */
  private threadView(state: ThreadBrowserState, view: WatchedBrowserView): ThreadBrowserView {
    const asks = view.open && this.asking(state) ? state.viewer.record()!.humanHandoff!.reason.slice(0, MAX_BROWSER_VIEW_ASK_CHARS) : undefined
    return { ...view, ...(asks !== undefined ? { asks } : {}) }
  }

  /** The agent asked for a person (`browser_request_human`) and waits, and no view holds the browser. */
  private asking(state: ThreadBrowserState): boolean {
    const record = state.viewer.record()
    return !state.viewer.held && record?.lifecycle === 'human-controlled' && record.humanHandoff?.state === 'waiting-human'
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
   * One call in the person's scope over the thread's session: the session's own thread and run, as a
   * person's view (`source: 'gui'`), whose budget is retired after each call. `signal` ends it early.
   */
  private async personCall<T>(state: ThreadBrowserState, call: (context: BrowserToolContext) => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (!state.sessionId) throw new BrowserAutomationError({ code: 'session_closed', message: 'No browser is open for this thread.' })
    return this.personCallOn(state.threadId, state.sessionId, call, signal)
  }

  /** `personCall` over one named session of the thread, followed by the view or not. */
  private async personCallOn<T>(threadId: string, sessionId: string, call: (context: BrowserToolContext) => Promise<T>, signal?: AbortSignal): Promise<T> {
    const browser = this.options.browser()
    if (!browser) throw new BrowserAutomationError({ code: 'session_closed', message: 'No browser is open for this thread.' })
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

  /**
   * The browser a view of the thread follows. A view on another computer or a phone follows the thread's managed
   * browser while one is open, else its in-app tab; a view in a window on this computer follows only the managed one
   * (the window shows the in-app tab itself, and would show it twice).
   */
  private stateFor(threadId: string, connectionId?: string): ThreadBrowserState {
    if (!this.options.threadExists(threadId)) throw new BrowserAutomationError({ code: 'invalid_action', message: 'Thread does not belong to this profile' })
    // The in-app tab a view elsewhere holds stays the one its views use while it is held.
    const heldInApp = remoteConnection(connectionId) ? this.attached.get(threadId) : undefined
    if (heldInApp?.viewer.held) return heldInApp
    const state = this.state(threadId)
    this.sync(state)
    if (!remoteConnection(connectionId) || state.sessionId) return state
    const inApp = this.state(threadId, 'attached')
    this.sync(inApp)
    if (inApp.sessionId || inApp.viewer.held || inApp.viewer.watched()) return inApp
    this.prune(inApp)
    return state
  }

  private inAppState(threadId: string): ThreadBrowserState {
    if (!this.options.threadExists(threadId)) throw new BrowserAutomationError({ code: 'invalid_action', message: 'Thread does not belong to this profile' })
    const inApp = this.state(threadId, 'attached')
    this.sync(inApp)
    return inApp
  }

  /** Whether a person holds the thread's in-app tab from a view elsewhere now (a bot's run leaves that tab alone). */
  inAppHeld(threadId: string): boolean {
    return this.attached.get(threadId)?.viewer.held === true
  }

  /** Called with the thread whose browser a view held until its window went away (its lease ran out). */
  onHoldExpired(listener: ((threadId: string) => void) | undefined): void {
    this.expired = listener
  }

  private state(threadId: string, kind: ThreadBrowserState['kind'] = 'managed'): ThreadBrowserState {
    const map = kind === 'attached' ? this.attached : this.threads
    const known = map.get(threadId)
    if (known) return known
    const state = { threadId, kind, turns: new BrowserTurns(AGENT_TEXT), remoteWatches: new Set<string>() } as Omit<ThreadBrowserState, 'viewer'> as ThreadBrowserState
    state.viewer = new WatchedBrowser({
      profileId: this.options.profileId,
      threadId,
      sessionId: () => state.sessionId,
      browser: () => this.options.browser(),
      call: (call, signal) => this.personCall(state, call, signal),
      input: (call, tabId) => state.turns.personInput((held) => this.personCall(state, call, held), { holds: userHolds, busy: inputBusy, ...(tabId ? { tab: tabId } : {}) }),
      tabs: true,
      person: <T>(call: (context: BrowserToolContext) => Promise<T>) => state.turns.personCall((held) => this.personCall(state, call, held), { busy: inputBusy }),
      // The view's size: in the person's turn, after the agent's call under way (never stopping it). An in-app tab
      // keeps the size its window gives it.
      ...(kind === 'managed' ? { resize: <T>(call: (context: BrowserToolContext) => Promise<T>) => state.turns.personCall((held) => this.personCall(state, call, held), { busy: inputBusy }) } : {}),
      // The agent has its browser again: the view follows the tab it used last.
      givenBack: () => state.viewer.followTab(state.tab),
      expired: () => this.expired?.(threadId),
      text: { closed: 'No browser is open for this thread.', tooManyViews: 'Too many windows are watching this browser. Close one, then try again.' },
      log: { name: 'thread browser', fields: { threadId } },
      now: this.now,
      ...(this.options.holdLeaseMs !== undefined ? { holdLeaseMs: this.options.holdLeaseMs } : {}),
      ...(this.options.leaseTimer ? { leaseTimer: this.options.leaseTimer } : {}),
      computer: this.computer
    })
    map.set(threadId, state)
    return state
  }

  // -- on-demand remote viewer session for a thread's owned in-app tab

  /**
   * Opens a viewer-owned session on one of the thread's own in-app tabs when a remote device asks and no managed or
   * attached session is live yet. Never touches a bot's home thread (`threadOwnedTabs` returns none) or shared tabs.
   */
  private async maybeFollowInApp(threadId: string, options: { touch?: boolean; forceInApp?: boolean } = {}): Promise<void> {
    if (!this.options.threadExists(threadId)) return
    const browser = this.options.browser()
    if (!browser?.dispatch || !browser.threadOwnedTabs || !browser.windowPresent?.()) return
    if (!options.forceInApp) {
      const managed = this.threads.get(threadId)
      if (managed) {
        this.sync(managed)
        if (managed.sessionId) return
      }
    }
    const owned = browser.threadOwnedTabs(threadId)
    if (!owned.length) return
    const state = this.state(threadId, 'attached')
    if (options.touch) this.touchViewer(state)
    const pending = state.following
    if (pending) {
      await pending.catch(() => undefined)
      return
    }
    const work = this.openInAppViewer(state)
    state.following = work
    try {
      await work.catch(() => undefined)
    } finally {
      if (state.following === work) state.following = undefined
    }
  }

  private async openInAppViewer(state: ThreadBrowserState): Promise<void> {
    const browser = this.options.browser()
    if (!browser?.dispatch || !browser.threadOwnedTabs || !browser.windowPresent?.()) return
    const live = browser.sessions.listThreadSessions({ profileId: this.options.profileId, threadId: state.threadId })
      .filter((record) => record.backend === 'electron-attached' && LIVE.has(record.lifecycle))
    if (state.viewerSession && !live.some((record) => record.id === state.viewerSession!.sessionId)) state.viewerSession = undefined
    if (live.length) return
    const uiTabId = browser.threadOwnedTabs(state.threadId)[0]
    if (!uiTabId) return
    const policy = this.policy()
    const run = viewerRunId(state.threadId)
    const opened = await browser.dispatch({
      execution: {
        profileId: this.options.profileId,
        threadId: state.threadId,
        runId: run,
        turnId: run,
        actor: { kind: 'main' },
        policySnapshotId: policy.id,
        source: 'schedule',
        cancellationId: run
      },
      policy,
      target: { backend: 'electron-attached', uiTabId }
    }, 'browser_open', {})
    if (opened.ok && opened.value.session) {
      state.viewerSession = { sessionId: opened.value.session.id, uiTabId }
      this.sync(state)
    }
  }

  /** Yields an on-demand viewer session on `uiTabId` when a thread agent calls `browser_open` on it. */
  private async yieldInAppViewer(threadId: string, uiTabId: string, signal?: AbortSignal): Promise<'ok' | 'held'> {
    const state = this.attached.get(threadId)
    if (!state) return 'ok'
    if (state.following) await state.following.catch(() => undefined)
    if (state.closing) await state.closing
    const viewer = state.viewerSession
    if (!viewer || viewer.uiTabId !== uiTabId) return 'ok'
    if (state.viewer.personHas && !await state.viewer.whenFree(this.options.personWaitMs ?? WATCHED_BROWSER_AGENT_WAIT_MS, signal)) {
      return 'held'
    }
    if (state.viewerSession?.sessionId !== viewer.sessionId) return 'ok'
    state.viewerSession = undefined
    await this.closeInAppViewer(state, viewer)
    this.sync(state)
    return 'ok'
  }

  private watchEnded(state: ThreadBrowserState, key: string): void {
    if (!state.remoteWatches.delete(key) || state.remoteWatches.size) return
    void this.releaseInAppViewer(state)
  }

  private touchViewer(state: ThreadBrowserState): void {
    if (state.idle) clearTimeout(state.idle)
    state.idle = setTimeout(() => {
      state.idle = undefined
      if (!state.remoteWatches.size) void this.releaseInAppViewer(state)
    }, this.options.viewerIdleMs ?? VIEWER_IDLE_MS)
    state.idle.unref?.()
  }

  private async releaseInAppViewer(state: ThreadBrowserState): Promise<void> {
    if (state.following) await state.following.catch(() => undefined)
    const viewer = state.viewerSession
    if (!viewer || state.remoteWatches.size) return
    if (state.viewer.held) {
      this.touchViewer(state)
      return
    }
    state.viewerSession = undefined
    await this.closeInAppViewer(state, viewer)
    this.sync(state)
    this.prune(state)
  }

  private closeInAppViewer(state: ThreadBrowserState, viewer: { sessionId: string }): Promise<void> {
    const before = state.closing
    const work: Promise<void> = (async () => {
      await before
      const browser = this.options.browser()
      if (!browser) return
      const policy = this.policy()
      const run = viewerRunId(state.threadId)
      await browser.sessions.close({
        execution: {
          profileId: this.options.profileId,
          threadId: state.threadId,
          runId: run,
          turnId: run,
          actor: { kind: 'main' },
          policySnapshotId: policy.id,
          source: 'schedule',
          cancellationId: run
        },
        policy,
        signal: AbortSignal.timeout(10_000)
      }, viewer.sessionId).catch(() => undefined)
    })().finally(() => {
      if (state.closing === work) state.closing = undefined
    })
    state.closing = work
    return work
  }

  /** A thread with no open session, no view and no hold keeps nothing here. */
  private prune(state: ThreadBrowserState): void {
    if (state.sessionId || state.viewer.held || state.viewer.watched() || state.viewerSession || state.following) return
    if (state.idle) clearTimeout(state.idle)
    state.idle = undefined
    const map = state.kind === 'attached' ? this.attached : this.threads
    if (map.get(state.threadId) === state) map.delete(state.threadId)
  }
}
