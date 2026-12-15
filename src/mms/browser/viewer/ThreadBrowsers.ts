import { hostname } from 'node:os'
import { BROWSER_AUTOMATION_TOOLS, type BrowserAutomationTool, type BrowserToolContext, type BrowserToolOutput, type BrowserToolResult } from '../../../shared/browser/automation'
import { REMOTE_VIEW_CONNECTION_PREFIX, browserAskOf, type ThreadBrowserFrameEvent, type ThreadBrowserView } from '../../../shared/browser/threadView'
import { WATCHED_BROWSER_AGENT_WAIT_MS, type WatchedBrowserAck, type WatchedBrowserHold, type WatchedBrowserHoldRequest, type WatchedBrowserPageSize, type WatchedBrowserSent, type WatchedBrowserTabRequest, type WatchedBrowserView } from '../../../shared/browser/watched'
import { browserTakeoverMessage, type BrowserSessionRecord } from '../../../shared/browser/types'
import type { BrowserProblem } from '../../../shared/browser/navigation'
import type { ExecutionPolicySnapshot } from '../../../shared/execution/types'
import { ExecutionPolicyService } from '../../execution/ExecutionPolicyService'
import { BrowserAutomationError } from '../automation/BrowserSessionManager'
import type { MmsBrowserService } from '../MmsBrowserService'
import { BrowserTurns } from './BrowserTurns'
import { WatchedBrowser, actsOrLoads } from './WatchedBrowser'
import { createHash } from 'node:crypto'
import type { HostViewSessions } from '../host/hostAdapters'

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

export type ThreadBrowserService = Pick<MmsBrowserService, 'sessions'> & Partial<Pick<MmsBrowserService, 'hostView' | 'hostOwnerOf'>>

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

/**
 * A pilot view's tab request: the route's `WatchedBrowserTabRequest`, whose close may answer the leave prompt this view
 * was told (`answer`, matched to `closePrompt.promptId`). Local until the shared type carries it.
 */
type HostTabRequest = Exclude<WatchedBrowserTabRequest, { op: 'close' }> | { op: 'close'; tabId: string; answer?: { promptId: string; leave: boolean } }

/**
 * The device a pilot view belongs to. Another computer's live stream adds `:v<n>` to its device's connection
 * (`RemoteThreadBrowsers.accept`) so each stream ends on its own; its views are still that device's, as its actions are.
 */
function hostDevice(connectionId: string): string {
  return remoteConnection(connectionId) ? connectionId.replace(/:v\d+$/, '') : connectionId
}

/** A tab operation a pilot view may send (the route's `WatchedBrowserTabOperation`). */
export type HostTabOperation = 'show' | 'new' | 'close'

/** The most views of one pilot thread kept at once (each follows its own tab). */
const MAX_HOSTED_VIEWS = 32

type HostedState = ThreadBrowserState & { host: HostViewSessions; connectionId: string; viewKey: string }

export class ThreadBrowsers {
  private readonly threads = new Map<string, ThreadBrowserState>()
  /**
   * Threads whose browser is a host browser pilot owner's (`MmsBrowserService.hostView`): one state per view (its
   * connection and view id), so each view follows its own tab and holds only the tab it took.
   */
  private readonly hosted = new Map<string, Map<string, HostedState>>()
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
    const state = this.stateFor(threadId, options.connectionId, options.viewId)
    const view = this.threadView(state, await state.viewer.view(options))
    this.prune(state)
    return view
  }

  async watch(threadId: string, watchId: string, input: { width: number; fps: number; connectionId: string; viewId?: string; page?: WatchedBrowserPageSize } & ThreadBrowserViewer): Promise<ThreadBrowserView> {
    const state = this.stateFor(threadId, input.connectionId, input.viewId)
    const { emit, ...watcher } = input
    // A pilot view's updates say which tab operations it may send now.
    const extra = (): Record<string, unknown> => this.isHosted(state) ? { tabOperations: this.tabOperations(threadId) } : {}
    const view = this.threadView(state, await state.viewer.watch(watchId, { ...watcher, emit: (update) => emit({ threadId, ...update, ...extra() }) }))
    // Its watchers hear its asks from now on: an ask asked before it watched included (its answer says it already).
    if (this.isHosted(state)) this.tellAsks(state)
    return view
  }

  unwatch(threadId: string, watchId: string, connectionId: string): void {
    for (const state of [this.threads.get(threadId), ...this.hostedOf(threadId).filter((view) => view.connectionId === hostDevice(connectionId)), remoteConnection(connectionId) ? this.attached.get(threadId) : undefined]) {
      if (!state) continue
      state.viewer.unwatch(watchId, connectionId)
      this.prune(state)
    }
  }

  /** `inApp`: the thread's in-app tab, even while a browser without a window is open too (a bot's sign-in). */
  async hold(threadId: string, viewId: string, request: WatchedBrowserHoldRequest, connectionId: string, options: { inApp?: boolean } = {}): Promise<{ browser: ThreadBrowserView; hold?: WatchedBrowserHold }> {
    const state = options.inApp && remoteConnection(connectionId) ? this.inAppState(threadId) : this.stateFor(threadId, connectionId, viewId)
    const { browser, hold } = await state.viewer.holdRequest(viewId, request, connectionId)
    return { browser: this.threadView(state, browser), ...(hold ? { hold } : {}) }
  }

  /**
   * A view's tab operation (`show`, `close`): a browser that lists its tabs answers it; a new tab opens from where the
   * browser is shown (the desktop app's Browser panel).
   */
  async tab(threadId: string, viewId: string, request: WatchedBrowserTabRequest, connectionId: string): Promise<{ browser: ThreadBrowserView; hold?: WatchedBrowserHold }> {
    const state = this.stateFor(threadId, connectionId, viewId)
    if (this.isHosted(state)) return this.hostTab(state, viewId, request as HostTabRequest, connectionId)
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
    if (this.isHosted(state)) throw new BrowserAutomationError({ code: 'unsupported', message: 'Close this browser\'s pages one at a time.' })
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
    return this.stateFor(threadId, connectionId, viewId).viewer.send(viewId, holdId, inputs, connectionId)
  }

  async chooseFiles(threadId: string, viewId: string, holdId: string, paths: string[], connectionId: string, release?: () => unknown, options: { chooser?: number } = {}): Promise<{ token: string; count: number }> {
    return this.stateFor(threadId, connectionId, viewId).viewer.chooseFiles(viewId, holdId, paths, connectionId, release, options)
  }

  /** The picker a view's page shows now (`WatchedBrowser.chooserId`), for a file dialog opened for it. */
  chooserOf(threadId: string, viewId: string, connectionId: string): number | undefined {
    return this.stateFor(threadId, connectionId, viewId).viewer.chooserId
  }

  /** Throws unless `count` files may be chosen for the page's picker under this hold now (`WatchedBrowser.checkFiles`). */
  checkFiles(threadId: string, viewId: string, holdId: string, count: number, connectionId: string, options: { chooser?: number } = {}): void {
    this.stateFor(threadId, connectionId, viewId).viewer.checkFiles(viewId, holdId, count, connectionId, options)
  }

  /**
   * Every hold of `connectionId`'s ends, as if its lease ran out: another computer may no longer use the threads'
   * browsers here (`RemoteThreadBrowsers.reconcile`). With `threadIds`, only those threads' holds end.
   */
  async endHoldsOf(connectionId: string, threadIds?: Iterable<string>): Promise<void> {
    const states = threadIds
      ? [...threadIds].flatMap((threadId) => [this.threads.get(threadId), this.attached.get(threadId)].filter((state): state is ThreadBrowserState => !!state))
      : [...this.threads.values(), ...this.attached.values()]
    // A pilot view of that connection: its hold ends and the pilot forgets its access, so a take or open still under way gets nothing.
    const hosted = (threadIds ? [...threadIds] : [...this.hosted.keys()]).flatMap((threadId) => this.hostedOf(threadId)).filter((view) => view.connectionId === hostDevice(connectionId))
    await Promise.all([...states.map((state) => state.viewer.endHoldOf(connectionId)), ...hosted.map(async (view) => {
      await view.viewer.endHoldOf(connectionId)
      await view.host.revoke()
    })])
  }

  /** Every view stops watching and every hold ends with the browser (the profile is stopping). */
  dispose(): void {
    for (const state of [...this.threads.values(), ...this.attached.values(), ...[...this.hosted.values()].flatMap((views) => [...views.values()])]) {
      state.viewer.dropViewers()
      state.viewer.closed()
    }
    this.hosted.clear()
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
    const managed = this.threads.get(threadId)
    if (managed) this.sync(managed)
    const inApp = this.attached.get(threadId)
    if (inApp) this.sync(inApp)
    // A call on the in-app tab a view on another computer or a phone follows goes in that view's turn; any other, the managed one's.
    const known = inApp?.sessionId && sessionId === inApp.sessionId ? inApp : managed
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
    const asks = view.open ? browserAskOf(state.viewer.record(), state.viewer.held) : undefined
    // A pilot view's answers say which tab operations it may send (`tabOperations`, the route's field on the view).
    const prompt = this.isHosted(state) ? state.host.closePrompt() : undefined
    // A pilot view: the asks for a person on its owner's pages (each with its page and id, for Resume), and as `asks` the
    // newest on the page this view shows, never another page's.
    const operations = this.isHosted(state) ? {
      tabOperations: this.tabOperations(state.threadId), ...(prompt ? { closePrompt: prompt } : {}),
      // A full answer leaves out an ask it does not have; updates say `null` to clear one (`tellAsks`).
      ...(({ ask, ...rest }) => ({ ...rest, ...(ask ? { ask } : {}) }))(this.askFields(state, this.shownTab(state, view.tabId)))
    } : {}
    // A pilot view always names the page it shows (the first open one when it chose none), so its ask is its own.
    const shown = this.isHosted(state) ? this.shownTab(state, view.tabId) : undefined
    return { ...view, ...(shown ? { tabId: shown } : {}), ...(asks !== undefined ? { asks } : {}), ...operations } as ThreadBrowserView
  }

  /** The agent asked for a person (`browser_request_human`) and waits, and no view holds the browser. */
  private asking(state: ThreadBrowserState): boolean {
    return browserAskOf(state.viewer.record(), state.viewer.held) !== undefined
  }

  /** Whether a view holds the thread's browser now: its browser without a window, or its in-app tab from elsewhere. */
  held(threadId: string): boolean {
    return this.threads.get(threadId)?.viewer.held === true || this.attached.get(threadId)?.viewer.held === true || this.hostedOf(threadId).some((view) => view.viewer.held)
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
  private stateFor(threadId: string, connectionId?: string, viewId?: string): ThreadBrowserState {
    if (!this.options.threadExists(threadId)) throw new BrowserAutomationError({ code: 'invalid_action', message: 'Thread does not belong to this profile' })
    if (this.options.browser()?.hostOwnerOf?.(threadId)) return this.hostState(threadId, hostDevice(connectionId ?? 'local'), viewId ?? 'default')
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
    const state = { threadId, kind, turns: new BrowserTurns(AGENT_TEXT) } as Omit<ThreadBrowserState, 'viewer'> as ThreadBrowserState
    state.viewer = new WatchedBrowser({
      profileId: this.options.profileId,
      threadId,
      sessionId: () => state.sessionId,
      browser: () => this.options.browser(),
      call: (call, signal) => this.personCall(state, call, signal),
      input: (call, tabId) => state.turns.personInput((held) => this.personCall(state, call, held), { holds: userHolds, busy: inputBusy, ...(tabId ? { tab: tabId } : {}) }),
      // The view's size: in the person's turn, after the agent's call under way (never stopping it). An in-app tab
      // keeps the size its window gives it.
      ...(kind === 'managed' ? { resize: <T>(call: (context: BrowserToolContext) => Promise<T>) => state.turns.personCall((held) => this.personCall(state, call, held), { busy: inputBusy }) } : {}),
      // The views list the browser's tabs, and the person shows and closes them (`tab`): a bot's side panel on the
      // owner's other computer closes the bot's tab this way, from its Close or from dismissing the floating preview.
      tabs: true,
      // A tab closed while nobody holds the browser: in the person's turn, after the agent's action under way, so a tab
      // never closes under it.
      person: <T>(call: (context: BrowserToolContext) => Promise<T>) => state.turns.personCall((held) => this.personCall(state, call, held), { busy: inputBusy }),
      // The agent has its browser again: the view follows the tab it used last.
      givenBack: () => state.viewer.followTab(state.tab),
      // A tab that closed is never the one the views go back to.
      tabGone: (tabId) => { if (state.tab === tabId) state.tab = undefined },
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

  // -- a host browser pilot owner's browser

  /**
   * The tab operations a view of the thread may send (`browser.view.tab`), for answers and updates: each pilot view
   * follows its own tab (`show`) and opens tabs (`new`); it closes them (`close`) only when the browser runs a page's
   * leave check and confirms each close (`safeTabClose`). Undefined for every other browser (unchanged).
   */
  tabOperations(threadId: string): HostTabOperation[] | undefined {
    const browser = this.options.browser()
    const owner = browser?.hostOwnerOf?.(threadId)
    if (!owner) return undefined
    const running = this.hostedOf(threadId)[0]?.host.browser()
    return running?.safeTabClose ? ['show', 'new', 'close'] : ['show', 'new']
  }

  /** The pilot owner's tab list changed (`HostBrowserTabs` `onChanged`): every view of its thread re-reads it. */
  hostChanged(threadId: string): void {
    for (const view of this.hostedOf(threadId)) {
      // A page that closed for good, however it closed (a person, a run, the page itself, a list read): a view that
      // followed or held it lets it go at once (its hold ends, never moving to another page), and shows the first open one.
      for (const gone of new Set([view.viewer.heldTab, view.viewer.followedTab, view.viewer.picturedTab])) {
        if (!gone || view.host.listed(gone)) continue
        const held = view.viewer.heldTab === gone
        view.viewer.tabClosed(gone)
        // A hold on it ends (a pop-up's hold goes back to the page that opened it, as before).
        if (held && view.viewer.held && view.viewer.heldTab === undefined) void view.viewer.endHoldOf(view.connectionId).catch(() => undefined)
      }
      this.hostSync(view)
      view.viewer.tabsChanged()
      this.tellAsks(view)
    }
  }

  /**
   * A pilot view's asks for a person: every open one on its owner's pages, oldest first (`hostAsks`, `[]` for none), and
   * the newest on the page it shows (`ask` with its reason as `asks`; `ask: null` for none). Read from the host's list.
   */
  private askFields(state: HostedState, tabId: string | undefined): { hostAsks: Array<{ tabId: string; requestId: string; reason: string }>; ask: { tabId: string; requestId: string } | null; asks?: string } {
    const open = state.host.asks()
    const shown = tabId ? open.filter((ask) => ask.tabId === tabId).at(-1) : undefined
    return { hostAsks: open, ask: shown ? { tabId: shown.tabId, requestId: shown.requestId } : null, ...(shown ? { asks: shown.reason } : {}) }
  }

  /**
   * The page a pilot view shows: the one it follows, else the one its picture is of, else the first open page (what a
   * view that chose none is shown). `named` is what the view says already.
   */
  private shownTab(state: HostedState, named?: string): string | undefined {
    return named ?? state.viewer.followedTab ?? state.viewer.picturedTab ?? state.host.firstLiveTab()
  }

  /** Tells a pilot view's watchers its asks when they changed (asks arriving, answered, stopped; the page it shows moved). */
  private tellAsks(state: HostedState): void {
    if (!state.viewer.watched()) return
    const fields = this.askFields(state, this.shownTab(state))
    state.viewer.setExtra({ hostAsks: fields.hostAsks, ask: fields.ask, asks: fields.asks ?? null })
  }

  /**
   * The person resumes one ask for a person, deliberately: from the view that holds the page it is on, with that hold and
   * the ask's id. Anything else (no hold or another's, a stale or another page's id) is refused and nothing is answered.
   */
  async resumeAsk(threadId: string, viewId: string, holdId: string, requestId: string, connectionId: string): Promise<{ browser: ThreadBrowserView }> {
    const state = this.stateFor(threadId, connectionId, viewId)
    if (!this.isHosted(state)) throw new BrowserAutomationError({ code: 'unsupported', message: 'This browser resumes its agent as before.' })
    const current = await state.viewer.view({ viewId, connectionId })
    const tabId = state.viewer.heldTab
    if (current.hold?.id !== holdId || !tabId) throw new BrowserAutomationError({ code: 'hold_ended', message: 'You don\'t hold this page now.' })
    state.host.resumeAsk(tabId, requestId)
    return { browser: this.threadView(state, await state.viewer.viewAfterChange(viewId, connectionId)) }
  }

  /** Another view took over the page this view (`clientKey`) held: its hold ends now and its view is told. */
  async hostHoldTaken(threadId: string, clientKey: string): Promise<void> {
    const view = this.hostedOf(threadId).find((state) => state.host.clientKey === clientKey)
    if (view?.viewer.held) await view.viewer.endHoldOf(view.connectionId).catch(() => undefined)
  }

  /**
   * A pilot view's tab operation. `new` opens the page and holds it for this view (a hold this view had on another page
   * ends first, so no other page is handed over); `show` moves only this view; `close` asks the page and moves nothing
   * unless the worker confirmed it closed. A close carrying `answer` is Stay or Leave on the prompt this view was told
   * (`closePrompt.promptId`): it must match exactly, and is never taken as an ordinary close.
   */
  private async hostTab(state: HostedState, viewId: string, request: HostTabRequest, connectionId: string): Promise<{ browser: ThreadBrowserView; hold?: WatchedBrowserHold }> {
    let hold: WatchedBrowserHold | undefined
    if (request.op === 'new') {
      // Opening a tab is the person's own action: it may start the browser, and only this view moves to it, holding it.
      const opened = await state.host.openTab(request.url)
      this.hostSync(state)
      state.viewer.tabsChanged()
      if (state.viewer.holdingView === viewId) {
        // This view holds another page: its hold moves to the new one, as Show moves it (the same hold, never ended, so
        // nothing under way on it is given back). Its keys on the old page are let go there, and input made on the old
        // page's pictures is refused. If the new page cannot be taken, the hold stays where it was, followed as before.
        await state.viewer.showTab(viewId, connectionId, opened).catch(() => undefined)
      } else {
        state.viewer.followTab(opened)
        hold = (await state.viewer.holdRequest(viewId, { op: 'take', platform: request.platform ?? 'other' }, connectionId)).hold
      }
    } else if (request.op === 'show') {
      // This view alone follows the tab; while it holds a tab its hold moves there (its own, never another view's).
      await state.viewer.showTab(viewId, connectionId, request.tabId)
    } else {
      if (!this.tabOperations(state.threadId)?.includes('close')) throw new BrowserAutomationError({ code: 'unsupported', message: 'This browser cannot close a page safely from here yet; close it in the page.' })
      const answer = request.answer
        ? await state.host.answerClosePrompt(request.tabId, request.answer.promptId, request.answer.leave)
        : await state.host.closeTab(request.tabId)
      // Only a confirmed close moves anything; a page that asks to stay stays, followed and held as it was.
      if (answer.closed) await this.hostTabGone(state, request.tabId)
    }
    // The page this view shows may have moved: its shown ask follows.
    this.tellAsks(state)
    const browser = this.threadView(state, await state.viewer.viewAfterChange(viewId, connectionId))
    // New answers the view's hold (taken, or moved there).
    if (request.op === 'new' && !hold && browser.hold) hold = browser.hold
    return { browser, ...(hold ? { hold } : {}) }
  }

  /** A page closed for good: every view forgets it, and a hold on it ends (it never moves to another tab). */
  private async hostTabGone(state: HostedState, tabId: string): Promise<void> {
    for (const view of this.hostedOf(state.threadId)) {
      if (view.viewer.heldTab === tabId) await view.viewer.endHoldOf(view.connectionId)
      view.viewer.tabClosed(tabId)
      this.hostSync(view)
      this.tellAsks(view)
    }
  }

  private hostState(threadId: string, connectionId: string, viewId: string): HostedState {
    const views = this.hosted.get(threadId) ?? new Map<string, HostedState>()
    const key = `${connectionId}\u0000${viewId}`
    const known = views.get(key)
    if (known) { this.hostSync(known); return known }
    const clientKey = `view_${createHash('sha256').update(key).digest('hex').slice(0, 40)}`
    const host = this.options.browser()?.hostView?.(threadId, clientKey)
    if (!host) throw new BrowserAutomationError({ code: 'session_closed', message: 'No browser is open for this thread.' })
    const state = { threadId, kind: 'managed', host, connectionId, viewKey: key, turns: new BrowserTurns(AGENT_TEXT) } as Omit<HostedState, 'viewer'> as HostedState
    const policy = this.policy()
    const context = (): BrowserToolContext => ({
      signal: new AbortController().signal,
      execution: { profileId: this.options.profileId, threadId, turnId: `viewer-${threadId}`, actor: { kind: 'main' }, policySnapshotId: policy.id, source: 'gui', cancellationId: `viewer-${threadId}` },
      policy,
      target: { backend: 'managed-chromium' }
    })
    // The pilot orders each tab's work itself (per tab): a person's input never waits on the agent's work in another tab.
    const run = <T>(call: (context: BrowserToolContext) => Promise<T>): Promise<T> => call(context())
    state.viewer = new WatchedBrowser({
      profileId: this.options.profileId,
      threadId,
      sessionId: () => host.sessionId(),
      browser: () => ({ sessions: host.asSessions() }),
      call: (call) => run(call),
      input: (call) => run(call),
      person: (call) => run(call),
      // No `resize`: watching never lays a page out again.
      tabs: true,
      listTitles: true,
      isOpen: (tabId) => host.livePage(tabId),
      expired: () => this.expired?.(threadId),
      text: { closed: 'No page is open in this browser.', tooManyViews: 'Too many windows are watching this browser. Close one, then try again.' },
      log: { name: 'host browser', fields: { threadId } },
      now: this.now,
      ...(this.options.holdLeaseMs !== undefined ? { holdLeaseMs: this.options.holdLeaseMs } : {}),
      ...(this.options.leaseTimer ? { leaseTimer: this.options.leaseTimer } : {}),
      computer: this.computer
    })
    // Views that neither watch nor hold are dropped first once a thread has many; with every one busy, a new view waits.
    if (views.size >= MAX_HOSTED_VIEWS) {
      const idle = [...views.values()].find((view) => !view.viewer.held && !view.viewer.watched())
      if (!idle) throw new BrowserAutomationError({ code: 'browser_busy', message: 'Too many windows are watching this browser. Close one, then try again.' })
      idle.viewer.dropViewers(); idle.viewer.closed(); views.delete(idle.viewKey)
    }
    views.set(key, state)
    this.hosted.set(threadId, views)
    this.hostSync(state)
    return state
  }

  private hostSync(state: HostedState): void {
    const next = state.host.sessionId()
    if (next === state.sessionId) return
    // Its last page closed: the views are told at once that none is open, and keep watching for a new one.
    // (An interrupted browser keeps its pages listed, to reopen: its views close as before.)
    if (state.sessionId) {
      if (state.host.anyPage()) state.viewer.closed()
      else state.viewer.emptied()
    }
    state.sessionId = next
    if (next) state.viewer.opened(undefined)
  }

  private hostedOf(threadId: string): HostedState[] {
    return [...(this.hosted.get(threadId)?.values() ?? [])]
  }

  private isHosted(state: ThreadBrowserState): state is HostedState {
    return 'host' in state && this.hosted.get(state.threadId)?.get((state as HostedState).viewKey) === state
  }

  /** A thread with no open session, no view and no hold keeps nothing here. */
  private prune(state: ThreadBrowserState): void {
    if (state.sessionId || state.viewer.held || state.viewer.watched()) return
    if (this.isHosted(state)) {
      // A pilot view keeps its selection while the browser runs; it goes with the browser.
      const views = this.hosted.get(state.threadId)!
      views.delete(state.viewKey)
      if (!views.size) this.hosted.delete(state.threadId)
      return
    }
    const map = state.kind === 'attached' ? this.attached : this.threads
    if (map.get(state.threadId) === state) map.delete(state.threadId)
  }
}
