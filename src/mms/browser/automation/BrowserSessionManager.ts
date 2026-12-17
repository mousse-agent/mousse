import { browserBackendCapabilities } from '../../../shared/browser/capabilities'
import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import type { ExecutionContext, ExecutionPolicySnapshot } from '../../../shared/execution/types'
import type {
  BrowserAction,
  BrowserActionResult,
  BrowserObservation,
  BrowserResolvedArtifact,
  BrowserSessionRecord,
  BrowserHumanInput,
  BrowserHumanInputResult,
  BrowserPictureSpot,
  BrowserTab,
  BrowserViewerFrame,
  BrowserViewerUpdate,
  BrowserWaitCondition,
  BrowserWorkerResponse
} from '../../../shared/browser/types'
import { browserNavigationUrl } from '../../../shared/browser/validation'
import type { BrowserNavigation } from '../../../shared/browser/navigation'
import { watchedBrowserPageSize, type WatchedBrowserPageSize } from '../../../shared/browser/watched'
import type { BrowserAutomationTool, BrowserTabsOperation, BrowserToolContext, BrowserToolError, BrowserToolOutput, BrowserUploadFile } from '../../../shared/browser/automation'
import type { BrowserBroker } from '../BrowserBroker'
import { MAX_BROWSER_UPLOAD_BYTES } from '../uploads'
import { atomicWriteJsonSync } from '../../data/AtomicFs'
import { assertOwnedPath, assertProfileId } from '../../profiles/pathSafety'

export interface BrowserAutomationCancellation {
  resolve(profileId: string, cancellationId: string): AbortSignal
}

export interface BrowserAutomationPolicy {
  authorize(input: {
    context: ExecutionContext
    policy: ExecutionPolicySnapshot
    tool?: BrowserAutomationTool
    capability: string
    effect: 'read' | 'write' | 'external'
    request?: unknown
  }): void | BrowserToolError
}

export interface BrowserSessionManagerOptions {
  profileId: string
  profileRoot: string
  broker: Pick<BrowserBroker, 'call'>
  cancellation?: BrowserAutomationCancellation
  policy?: BrowserAutomationPolicy
  /** Host import hook; public observations never need to expose worker file paths. */
  decorateObservation?: (context: BrowserToolContext, observation: BrowserObservation) => Promise<BrowserObservation>
  /**
   * Stages a copy of one file an upload names, opened through the caller's file check (`BrowserToolContext.uploads`),
   * where the worker may read it (`BrowserArtifactService.stageUpload`). Absent: uploads are refused.
   */
  stageUpload?: (scope: { profileId: string; sessionId: string }, file: BrowserUploadFile, maxBytes: number) => Promise<BrowserResolvedArtifact>
  /** Drops a closed session's staged upload copies. */
  dropUploads?: (scope: { profileId: string; sessionId: string }) => Promise<void>
  /**
   * A saved sign-in password by name (`BrowserSignInSecrets`), for a `fill` that names one in a kept browser (a bot's own).
   * Without it no such fill runs.
   */
  signInSecrets?: BrowserSignInSecrets
  /**
   * The thread is a bot's home thread (`MmsBrowserService`): its in-app sessions run only in that bot's own partition,
   * which the window's main process enforces, so a saved password may be typed there too.
   */
  botHomeThread?: (threadId: string) => boolean
  /**
   * The thread's parent, when it is a subagent (`ThreadLineage.relationship` `subagent`), and the subagent's own title:
   * `browser_tabs` `take` lends it a session of that parent. Without it no session is lent.
   */
  helperParent?: (threadId: string) => { parentThreadId: string; title: string } | undefined
}

/** A session a subagent took from its parent (`browser_tabs` `take`): its thread drives it until it hands it back or its run ends. */
interface SessionLoan {
  threadId: string
  title: string
}

/**
 * The host's saved sign-in passwords: the one `name` the thread may use, its value and the one site it is for; `used`
 * once it was typed (a single-use secret is then gone). Refuses (throws a `BrowserAutomationError`) a secret the thread
 * may not use or one not saved for signing in.
 */
export interface BrowserSignInSecrets {
  resolve(input: { name: string; threadId: string }): { value: string; origin: string; used(): void }
}

interface StoredSession {
  record: BrowserSessionRecord
  /** Whether the backend itself captures screenshots, before the turn's vision is applied (`liveRecord`). */
  backendScreenshots?: boolean
  /** `keeper`: set by older versions on a bot's old browser (`legacyBotSession`). */
  owner: { threadId?: string; runId?: string; keeper?: string }
}


/**
 * The managed browser profiles bots had before they used the in-app browser (`botbrowser_<botId>`): they may still hold
 * a bot's sign-ins until that bot's data is erased (`BotTabs.removeBot`), so nothing opens one again.
 */
const LEGACY_BOT_WORKSPACE = /^botbrowser_/
const LEGACY_BOT_REFUSAL = 'This is a bot\'s old browser: it is no longer opened.'

/**
 * Whether a session is a bot's old browser: one opened for a bot under its keeper (`owner.keeper`, recorded by older
 * versions), or on a bot's old browser profile. No call reaches it.
 */
function legacyBotSession(entry: StoredSession): boolean {
  return entry.owner.keeper !== undefined || (entry.record.workspaceId !== undefined && LEGACY_BOT_WORKSPACE.test(entry.record.workspaceId))
}

export class BrowserAutomationError extends Error {
  readonly code: string
  readonly details?: Record<string, unknown>
  constructor(error: BrowserToolError) {
    super(error.message)
    this.name = 'BrowserAutomationError'
    this.code = error.code
    this.details = error.details
  }
}

export class BrowserSessionManager {
  private readonly sessions = new Map<string, StoredSession>()

  private readonly observations = new Map<string, BrowserObservation>()
  private readonly handoffs = new Map<string, Promise<{ requestId: string; state: 'waiting-human' }>>()
  /** Sessions lent to a subagent, by session id. In memory only: a restart gives every one back. */
  private readonly loans = new Map<string, SessionLoan>()
  private readonly stateFile: string

  constructor(private readonly options: BrowserSessionManagerOptions) {
    if (!options.profileId || !isAbsolute(options.profileRoot)) throw new Error('BrowserSessionManager requires profile identity and absolute profileRoot')
    assertProfileId(options.profileId)
    this.stateFile = assertOwnedPath(options.profileRoot, join(options.profileRoot, 'browser', 'automation-sessions.json'), 'browser automation inventory')
    this.load()
  }

  list(context: BrowserToolContext): BrowserSessionRecord[] {
    this.authorize(context, undefined, 'browser.session', 'read')
    return [...this.sessions.values()]
      .filter((entry) => this.ownedBy(entry.record, context.execution) && !legacyBotSession(entry))
      .map((entry) => ({ ...entry.record }))
  }

  /**
   * Every session with whether it is still open and its thread, for storage cleanup (host-side only; ids,
   * nothing else). A session that is not closed counts as open, including one left disconnected by a
   * restart, unless it has been disconnected since before `staleBefore`: no worker is left to close it
   * (the worker answers "Unknown browser session"), and a capture that old was imported when it was taken.
   */
  sessionStates(staleBefore?: number): Map<string, SessionState> {
    return sessionStatesOf([...this.sessions.values()].map((entry) => entry.record), staleBefore)
  }

  /** A bounded, already-authorized observation for the viewer; never persisted page content. */
  latestObservation(context: BrowserToolContext, sessionId: string): BrowserObservation | undefined {
    const entry = this.requireOwned(sessionId, context)
    const observation = this.observations.get(sessionId)
    return observation && observation.generation === entry.record.generation
      && !['closed', 'disconnected', 'recovering'].includes(entry.record.lifecycle)
      ? structuredClone(observation) : undefined
  }


  async requestHuman(context: BrowserToolContext, request: { sessionId: string; reason: string; operation?: string }): Promise<{ requestId: string; state: 'waiting-human' }> {
    this.assertHumanHandoffOwned(context, request)
    const entry = this.requireOwned(request.sessionId, context)
    const pending = this.handoffs.get(request.sessionId)
    if (pending) return pending
    const previous = entry.record.humanHandoff
    if (previous?.state === 'waiting-human' && entry.record.lifecycle === 'human-controlled') return { requestId: previous.requestId, state: 'waiting-human' }
    if (previous && (['requesting', 'unknown'].includes(previous.state) || (previous.state === 'waiting-human' && entry.record.lifecycle !== 'human-controlled'))) {
      throw new BrowserAutomationError({ code: 'unknown_effect', message: 'Human handoff needs explicit browser control recovery; it will not be replayed' })
    }
    const now = new Date().toISOString()
    const handoff = { requestId: randomUUID(), reason: request.reason, ...(request.operation ? { operation: request.operation } : {}), state: 'requesting' as const, createdAt: now, updatedAt: now }
    entry.record = { ...entry.record, humanHandoff: handoff }
    this.persist()
    const operation = (async () => {
      try {
        await this.changeControl(context, request.sessionId, 'human')
        entry.record = { ...entry.record, humanHandoff: { ...handoff, state: 'waiting-human', updatedAt: new Date().toISOString() } }
        this.persist()
        return { requestId: handoff.requestId, state: 'waiting-human' as const }
      } catch (error) {
        entry.record = { ...entry.record, humanHandoff: { ...handoff, state: 'unknown', updatedAt: new Date().toISOString() } }
        this.persist()
        throw error
      }
    })()
    this.handoffs.set(request.sessionId, operation)
    try { return await operation } finally { if (this.handoffs.get(request.sessionId) === operation) this.handoffs.delete(request.sessionId) }
  }

  /**
   * Why no call may reach session `sessionId`, in plain words, when it is a bot's old browser; undefined otherwise
   * (including a session that does not exist). For a caller that found no listed session by that id and wants to say
   * why: every session method refuses it anyway.
   */
  keptRefusal(sessionId: string): string | undefined {
    const entry = this.sessions.get(sessionId)
    return entry && entry.record.lifecycle !== 'closed' && legacyBotSession(entry) ? LEGACY_BOT_REFUSAL : undefined
  }

  /**
   * Trusted host listing of sessions on one profile thread, including native-run
   * sessions. Does not consume tool budgets; returned records are copies. A bot's old browser is never listed.
   */
  listThreadSessions(input: { profileId: string; threadId: string }): BrowserSessionRecord[] {
    if (input.profileId !== this.options.profileId) throw new BrowserAutomationError({ code: 'profile_mismatch', message: 'Browser context belongs to another profile' })
    if (!isIdentifier(input.threadId)) throw new BrowserAutomationError({ code: 'invalid_action', message: 'Browser thread identity is invalid' })
    return [...this.sessions.values()]
      .filter((entry) => entry.record.profileId === input.profileId && entry.record.threadId === input.threadId && entry.record.lifecycle !== 'closed' && !legacyBotSession(entry))
      .map((entry) => ({ ...entry.record }))
  }

  /**
   * Trusted host lookup of a session's recorded execution owner.
   * Validates profile and thread ownership before the returned scope may be used
   * as ExecutionContext. Never deserialize this from renderer/model claims. A bot's old browser answers no one.
   */
  trustedSessionScope(input: { profileId: string; threadId: string; sessionId: string }): { threadId: string; runId?: string; record: BrowserSessionRecord } {
    if (input.profileId !== this.options.profileId) throw new BrowserAutomationError({ code: 'profile_mismatch', message: 'Browser context belongs to another profile' })
    if (!isIdentifier(input.threadId) || !isIdentifier(input.sessionId)) throw new BrowserAutomationError({ code: 'invalid_action', message: 'Browser session identity is invalid' })
    const entry = this.sessions.get(input.sessionId)
    if (!entry || entry.record.lifecycle === 'closed') throw new BrowserAutomationError({ code: 'session_closed', message: 'Browser session is unavailable' })
    if (legacyBotSession(entry)) throw new BrowserAutomationError({ code: 'policy_denied', message: LEGACY_BOT_REFUSAL })
    if (entry.record.profileId !== input.profileId || entry.record.threadId !== input.threadId || entry.owner.threadId !== input.threadId) {
      throw new BrowserAutomationError({ code: 'profile_mismatch', message: 'Browser session is owned by another execution context' })
    }
    return {
      threadId: entry.owner.threadId,
      ...(entry.owner.runId === undefined ? {} : { runId: entry.owner.runId }),
      record: { ...entry.record }
    }
  }

  async open(context: BrowserToolContext, input: { url?: string; persistent?: boolean; workspaceId?: string }): Promise<BrowserToolOutput> {
    this.authorize(context, 'browser_open', 'browser.session', 'external', input)
    if (input.url !== undefined) browserNavigationUrl(input.url)
    if (input.persistent !== undefined && typeof input.persistent !== 'boolean') throw new BrowserAutomationError({ code: 'invalid_action', message: 'persistent must be a boolean' })
    if (input.workspaceId !== undefined && !/^[a-zA-Z0-9:_-]{1,160}$/.test(input.workspaceId)) throw new BrowserAutomationError({ code: 'invalid_action', message: 'workspaceId must be an identifier' })
    // A bot's old browser profile (its sign-ins and site data) is never opened again, only erased.
    if (input.workspaceId !== undefined && LEGACY_BOT_WORKSPACE.test(input.workspaceId)) throw new BrowserAutomationError({ code: 'policy_denied', message: LEGACY_BOT_REFUSAL })
    const execution = context.execution
    const target = resolveBrowserTarget(context, this.options.botHomeThread?.(context.execution.threadId) === true)
    if (target.backend === 'electron-attached' && (input.persistent !== undefined || input.workspaceId !== undefined)) throw new BrowserAutomationError({ code: 'invalid_action', message: 'The selected in-app tab retains its existing browser storage' })
    const signal = this.signal(context)
    const params: Record<string, unknown> = {
      backend: target.backend,
      ...(target.backend === 'electron-attached' ? { uiTabId: target.uiTabId } : {}),
      ...(input.url === undefined ? {} : { url: input.url }),
      ...(input.persistent === undefined ? {} : { persistent: input.persistent }),
      ...(input.workspaceId === undefined ? {} : { workspaceId: input.workspaceId }),
      ...(execution.runId === undefined ? {} : { runId: execution.runId }),
      ...(target.backend === 'electron-attached' ? { turn: stepTurn(execution) } : {}),
      // A run a person did not start (no tree grant: an editor try-run, an app-started workflow) keeps to its thread's
      // own in-app tabs for the whole session, never the tabs kept in every thread.
      ...(target.backend === 'electron-attached' && !execution.browserGrant ? { ownTabsOnly: true } : {}),
      threadId: execution.threadId
    }
    const result = await this.call(execution.profileId, 'session.open', params, signal)
    const payload = result as { session?: BrowserSessionRecord; observation?: BrowserObservation; navigation?: BrowserNavigation; capabilities?: { capabilities?: { screenshots?: boolean } } }
    if (!payload.session || payload.session.profileId !== this.options.profileId || payload.session.threadId !== execution.threadId || payload.session.runId !== execution.runId || payload.session.backend !== target.backend) {
      throw new BrowserAutomationError({ code: 'invalid_action', message: 'Worker returned an invalid session identity' })
    }
    const capabilities = browserBackendCapabilities(target.backend, context.vision, target.backend === 'electron-attached' ? { screenshots: payload.capabilities?.capabilities?.screenshots === true } : undefined)
    const session = { ...payload.session, capabilities }
    this.sessions.set(session.id, {
      record: session,
      ...(target.backend === 'electron-attached' ? { backendScreenshots: payload.capabilities?.capabilities?.screenshots === true } : {}),
      owner: { threadId: execution.threadId, runId: execution.runId }
    })
    this.persist()
    return {
      capabilities,
      session: { ...session },
      ...(payload.observation ? { observation: await this.observation(context, session.id, payload.observation) } : {}),
      // A slow or failed first page leaves the session open: the caller learns how the page went.
      ...(payload.navigation ? { navigation: payload.navigation } : {})
    }
  }

  /** `closeTab`: an in-app session's first tab closes in the window too, when an agent of its thread opened it. */
  async close(context: BrowserToolContext, sessionId: string, options: { closeTab?: boolean } = {}): Promise<BrowserToolOutput> {
    this.authorize(context, undefined, 'browser.session', 'external', { sessionId })
    // A session that already ended (its tab went to another thread) is closed: closing it again says so.
    const ended = this.sessions.get(sessionId)
    if (ended && ended.record.lifecycle === 'closed' && ended.owner.threadId === context.execution.threadId &&
        (!ended.owner.runId || ended.owner.runId === context.execution.runId) && !legacyBotSession(ended)) {
      return { session: { ...ended.record } }
    }
    const entry = this.requireOwned(sessionId, context)
    // A worker that no longer knows the session (it restarted or crashed) has nothing left to close.
    const closeTab = options.closeTab === true && entry.record.backend === 'electron-attached'
    try { await this.call(context.execution.profileId, 'session.close', { sessionId, ...(closeTab ? { closeTab: true } : {}) }, this.signal(context)) }
    catch (error) { if (!isUnknownSession(error)) throw error }
    entry.record = { ...entry.record, lifecycle: 'closed', humanHandoff: entry.record.humanHandoff ? { ...entry.record.humanHandoff, state: 'closed', updatedAt: new Date().toISOString() } : undefined, updatedAt: new Date().toISOString() }
    this.observations.delete(sessionId)
    this.persist()
    await this.options.dropUploads?.({ profileId: entry.record.profileId, sessionId }).catch(() => undefined)
    return { session: { ...entry.record } }
  }

  async tabs(context: BrowserToolContext, sessionId: string | undefined, input: { operation?: BrowserTabsOperation; tabId?: string; url?: string }): Promise<BrowserToolOutput> {
    const operation = input.operation ?? 'list'
    if (operation === 'take') return this.take(context, sessionId)
    if (operation === 'hand_back') return this.handBack(context, sessionId)
    if (sessionId === undefined) throw new BrowserAutomationError({ code: 'invalid_action', message: `browser_tabs ${operation} needs sessionId` })
    // Listing tabs only reads (`browser.read`); opening, switching and closing one acts.
    this.authorize(context, 'browser_tabs', 'browser.session', operation === 'list' ? 'read' : 'external', { sessionId, ...input })
    const entry = this.requireOwned(sessionId, context)
    const method = operation === 'list' ? 'tabs.list' : `tabs.${operation}`
    const result = await this.call(context.execution.profileId, method as Parameters<BrowserBroker['call']>[0]['method'], {
      sessionId, ...(input.tabId ? { tabId: input.tabId } : {}), ...(input.url ? { url: input.url } : {}),
      ...(entry.record.backend === 'electron-attached' ? { turn: stepTurn(context.execution) } : {})
    }, this.signal(context))
    const payload = result as { tabs?: BrowserTab[]; id?: unknown; title?: unknown; url?: unknown; navigation?: BrowserNavigation }
    const opened = operation === 'new' && typeof payload.id === 'string'
      ? { tab: { id: payload.id, title: typeof payload.title === 'string' ? payload.title : '', url: typeof payload.url === 'string' ? payload.url : '' }, ...(payload.navigation ? { navigation: payload.navigation } : {}) }
      : {}
    return { tabs: payload.tabs ?? (Array.isArray(result) ? result as BrowserTab[] : []), ...opened }
  }

  /**
   * A subagent takes a session of its direct parent thread (`browser_tabs` `take`): the one named, else the parent's
   * newest open one. Its thread drives it until it hands it back or its run ends (`releaseLoans`); meanwhile the
   * parent's agent calls on it are refused (`assertNotLent`). The person's take-over and input apply to it as to any
   * agent's, since its steps go through the same session. It only lists the session's tabs: it changes no page.
   */
  private async take(context: BrowserToolContext, sessionId: string | undefined): Promise<BrowserToolOutput> {
    this.authorize(context, 'browser_tabs', 'browser.session', 'external', { operation: 'take', ...(sessionId ? { sessionId } : {}) })
    const execution = context.execution
    if (execution.browserGrant?.lease !== true) throw new BrowserAutomationError({ code: 'policy_denied', message: 'This agent only reads pages and holds no tab, so it cannot take its parent\'s session.' })
    const helper = this.options.helperParent?.(execution.threadId)
    if (!helper) throw new BrowserAutomationError({ code: 'invalid_action', message: 'This thread is not a subagent: it has no parent thread whose session it could take.' })
    const parent = helper.parentThreadId
    if (this.options.botHomeThread?.(parent) === true) throw new BrowserAutomationError({ code: 'policy_denied', message: 'Your parent is a bot: its browser stays with the bot.' })
    let entry: StoredSession | undefined
    if (sessionId !== undefined) {
      entry = this.sessions.get(sessionId)
      if (!entry || !this.lendable(entry, execution.profileId)) throw new BrowserAutomationError({ code: 'session_closed', message: 'Browser session is unavailable' })
      if (entry.owner.threadId !== parent) throw new BrowserAutomationError({ code: 'policy_denied', message: `Session ${sessionId} is not your parent thread's: only a session of your parent (thread ${parent}) can be taken.` })
    } else {
      const newest = this.newestLendable(parent)
      entry = newest ? this.sessions.get(newest) : undefined
      if (!entry) throw new BrowserAutomationError({ code: 'session_closed', message: `Your parent thread (${parent}) has no open browser session.` })
    }
    // An in-app tab is the window's: only a run of a tree a person started there drives one.
    if (entry.record.backend === 'electron-attached' && execution.source !== 'gui') throw new BrowserAutomationError({ code: 'policy_denied', message: 'Your parent\'s session is an in-app tab, and this run uses the managed browser.' })
    const id = entry.record.id
    const loan = this.loans.get(id)
    if (loan && loan.threadId !== execution.threadId) throw new BrowserAutomationError({ code: 'browser_busy', message: `Another helper, "${loan.title}" (thread ${loan.threadId}), is using this session.` })
    this.loans.set(id, { threadId: execution.threadId, title: helper.title })
    const turn = entry.record.backend === 'electron-attached' ? { turn: stepTurn(execution) } : {}
    try {
      const listed = await this.call(execution.profileId, 'tabs.list', { sessionId: id, ...turn }, this.signal(context)) as { tabs?: BrowserTab[] } | BrowserTab[]
      return { session: this.liveRecord(context, entry), tabs: Array.isArray(listed) ? listed : listed?.tabs ?? [] }
    } catch (error) {
      // A take that did not reach the session lends nothing.
      if (!loan) this.loans.delete(id)
      throw error
    }
  }

  /** The subagent hands its parent's session back (`browser_tabs` `hand_back`): the named one, else every one it holds. */
  private handBack(context: BrowserToolContext, sessionId: string | undefined): BrowserToolOutput {
    this.authorize(context, 'browser_tabs', 'browser.session', 'external', { operation: 'hand_back', ...(sessionId ? { sessionId } : {}) })
    const threadId = context.execution.threadId
    const held = [...this.loans].filter(([id, loan]) => loan.threadId === threadId && (sessionId === undefined || id === sessionId)).map(([id]) => id)
    if (!held.length) throw new BrowserAutomationError({ code: 'invalid_action', message: sessionId ? `You do not hold session ${sessionId}.` : 'You hold no session of your parent\'s.' })
    for (const id of held) this.loans.delete(id)
    return { handedBack: held }
  }

  private lendable(entry: StoredSession, profileId: string): boolean {
    return entry.record.profileId === profileId && entry.record.lifecycle !== 'closed' && entry.record.lifecycle !== 'disconnected' && !legacyBotSession(entry)
  }

  /** The session `take` picks when none is named: the newest open session of `parentThreadId`. */
  newestLendable(parentThreadId: string): string | undefined {
    return [...this.sessions.values()].filter((entry) => this.lendable(entry, this.options.profileId) && entry.owner.threadId === parentThreadId)
      .sort((a, b) => b.record.updatedAt.localeCompare(a.record.updatedAt))[0]?.record.id
  }

  /** The sessions lent to `threadId` now. */
  lentSessions(threadId: string): string[] {
    return [...this.loans].filter(([, loan]) => loan.threadId === threadId).map(([id]) => id)
  }

  /** A run of `threadId` ended: every session it took goes back to its parent at once. Returns how many went back. */
  releaseLoans(threadId: string): number {
    let released = 0
    for (const [id, loan] of this.loans) if (loan.threadId === threadId) { this.loans.delete(id); released++ }
    return released
  }

  /** The thread a session is lent to, if any (`take`). */
  lentTo(sessionId: string): { threadId: string; title: string } | undefined {
    const loan = this.loans.get(sessionId)
    return loan ? { ...loan } : undefined
  }

  /**
   * An agent's call on a session lent to its subagent is refused while the subagent holds it, naming the subagent. Only
   * agents' tool calls meet this (`BrowserToolDispatcher`): the person's own use of the session goes on.
   */
  assertNotLent(execution: ExecutionContext, sessionId: string): void {
    const loan = this.loans.get(sessionId)
    const entry = this.sessions.get(sessionId)
    // Anyone else meets the session's own checks (another agent's session is refused as ever).
    if (!loan || !entry || entry.owner.threadId !== execution.threadId || entry.record.lifecycle === 'closed') return
    throw new BrowserAutomationError({ code: 'browser_busy', message: `Your helper "${loan.title}" (thread ${loan.threadId}) is using this browser session. It comes back when the helper hands it back or its run ends.` })
  }

  /**
   * The person closes a tab from a view of the session (`WatchedBrowser.closeTab`): an owner's action, past the checks an
   * agent's close meets; its last tab closes the session. Host-side only, like `viewerTabs`: never a model's call.
   */
  async ownerCloseTab(context: BrowserToolContext, sessionId: string, tabId: string): Promise<BrowserToolOutput> {
    this.authorize(context, undefined, 'browser.session', 'external', { sessionId, tabId })
    const entry = this.requireOwned(sessionId, context)
    if (entry.record.backend !== 'electron-attached') {
      const listed = await this.tabs(context, sessionId, { operation: 'list' })
      if ((listed.tabs ?? []).every((tab) => tab.id === tabId)) {
        await this.close(context, sessionId)
        return { tabs: [] }
      }
      return this.tabs(context, sessionId, { operation: 'close', tabId })
    }
    const result = await this.call(context.execution.profileId, 'tabs.close', { sessionId, tabId, owner: true }, this.signal(context)) as { tabs?: BrowserTab[] }
    // Its last tab closed the session in the window: the record says so too, as any close does.
    if (!result.tabs?.length) {
      // The window ended the session with its last tab: the record says closed even if the follow-up close fails.
      await this.close(context, sessionId).catch(() => {
        const entry = this.sessions.get(sessionId)
        if (entry && entry.record.lifecycle !== 'closed') {
          entry.record = { ...entry.record, lifecycle: 'closed', updatedAt: new Date().toISOString() }
          this.observations.delete(sessionId)
          this.persist()
        }
      })
    }
    return { tabs: result.tabs ?? [] }
  }

  /**
   * A managed session's tabs as a person watching sees them: each one's title as its page set it now. Host-side only,
   * like `frame`: never a model's call.
   */
  async viewerTabs(context: BrowserToolContext, input: { sessionId: string }): Promise<BrowserTab[]> {
    this.authorize(context, undefined, 'browser.observe', 'read', input)
    const entry = this.requireOwned(input.sessionId, context)
    if (!watchable(entry.record)) throw new BrowserAutomationError({ code: 'unsupported', message: 'Only a managed browser session or an in-app tab lists its tabs for a viewer' })
    const result = await this.call(context.execution.profileId, 'tabs.list', { sessionId: input.sessionId, viewer: true }, this.signal(context)) as { tabs?: BrowserTab[] }
    return Array.isArray(result?.tabs) ? result.tabs : []
  }

  /**
   * The person's own new tab in a managed session they hold (their control lease): blank, in front, theirs. Host-side
   * only, like `humanInput`: a model's `browser_tabs` never reaches it.
   */
  async personTab(context: BrowserToolContext, input: { sessionId: string }): Promise<BrowserTab> {
    this.authorize(context, undefined, 'browser.action', 'external', input)
    const entry = this.requireOwned(input.sessionId, context)
    if (entry.record.backend !== 'managed-chromium') throw new BrowserAutomationError({ code: 'unsupported', message: 'Only a managed browser session opens a tab for a person here' })
    if (entry.record.lifecycle !== 'human-controlled' || !entry.record.controlLeaseId) throw new BrowserAutomationError({ code: 'human_controlled', message: 'Take control of the browser first' })
    const result = await this.call(context.execution.profileId, 'tabs.new', { sessionId: input.sessionId, person: true, controlLeaseId: entry.record.controlLeaseId }, this.signal(context)) as { id?: unknown; title?: unknown; url?: unknown }
    if (typeof result?.id !== 'string') throw new BrowserAutomationError({ code: 'worker_disconnected', message: 'The new tab did not open' })
    return { id: result.id, title: typeof result.title === 'string' ? result.title : '', url: typeof result.url === 'string' ? result.url : '' }
  }

  async observe(context: BrowserToolContext, input: { sessionId: string; tabId?: string; ref?: string; includeScreenshot?: boolean; maxElements?: number; continuation?: string; visibleOnly?: boolean }, tool: 'browser_observe' | 'browser_screenshot' = 'browser_observe'): Promise<BrowserToolOutput> {
    this.authorize(context, tool, 'browser.observe', 'read', input)
    const entry = this.requireOwned(input.sessionId, context)
    const result = await this.call(context.execution.profileId, 'observe', {
      sessionId: input.sessionId,
      ...(input.tabId ? { tabId: input.tabId } : {}),
      ...(input.ref ? { ref: input.ref } : {}),
      ...(input.includeScreenshot === undefined ? {} : { includeScreenshot: input.includeScreenshot }),
      ...(input.maxElements === undefined ? {} : { maxElements: Math.min(1000, Math.max(1, Math.floor(input.maxElements))) }),
      ...(input.continuation === undefined ? {} : { continuation: input.continuation }),
      ...(input.visibleOnly === undefined ? {} : { visibleOnly: input.visibleOnly }),
      // An in-app session moves to the tab the person shows at a new turn: a look with no tab named sees that one.
      ...(entry.record.backend === 'electron-attached' ? { turn: stepTurn(context.execution) } : {})
    }, this.signal(context))
    // The observation first: it moves the session's generation, so both report the same one.
    const observation = await this.observation(context, input.sessionId, result as BrowserObservation)
    return { session: this.liveRecord(context, entry), observation }
  }

  /** A session's record with its capabilities as this turn sees them: screenshots follow the turn's vision, not the opening turn's. */
  private liveRecord(context: BrowserToolContext, entry: StoredSession): BrowserSessionRecord {
    const record = entry.record
    const backendScreenshots = entry.backendScreenshots ?? (record.backend === 'electron-attached' ? record.capabilities?.screenshots === true : undefined)
    const capabilities = browserBackendCapabilities(record.backend, context.vision, backendScreenshots === undefined ? undefined : { screenshots: backendScreenshots })
    return { ...record, capabilities }
  }

  async find(context: BrowserToolContext, input: { sessionId: string; tabId: string; query?: string; role?: string; ref?: string }): Promise<BrowserToolOutput> {
    this.authorize(context, 'browser_find', 'browser.observe', 'read', input)
    this.requireOwned(input.sessionId, context)
    if (!input.query && !input.role) throw new BrowserAutomationError({ code: 'invalid_action', message: 'browser_find needs query or role (or both)' })
    const result = await this.call(context.execution.profileId, 'find', { sessionId: input.sessionId, tabId: input.tabId, ...(input.query ? { text: input.query } : {}), ...(input.role ? { role: input.role } : {}), ...(input.ref ? { ref: input.ref } : {}) }, this.signal(context))
    const payload = result as { observationId?: string; elements?: unknown[]; truncated?: boolean; generation?: number; controlLeaseId?: string }
    return {
      observationId: payload.observationId,
      matches: payload.elements ?? [],
      ...(typeof payload.truncated === 'boolean' ? { truncated: payload.truncated } : {}),
      ...(typeof payload.generation === 'number' ? { generation: payload.generation } : {}),
      ...(typeof payload.controlLeaseId === 'string' ? { controlLeaseId: payload.controlLeaseId } : {})
    }
  }

  async act(context: BrowserToolContext, input: { sessionId: string; tabId: string; generation: number; observationId: string; controlLeaseId: string; action: BrowserAction; timeoutMs?: number; expected?: BrowserWaitCondition }): Promise<BrowserToolOutput> {
    this.authorize(context, 'browser_act', 'browser.action', 'external', input)
    const entry = this.requireOwned(input.sessionId, context)
    const staged = input.action.type === 'upload' ? await this.stagedUpload(context, entry, input.action) : input.action
    const requestId = `${context.execution.runId ?? context.execution.threadId}_${randomUUID()}`
    const signIn = input.action.type === 'fill' && 'secret' in input.action ? this.signInSecret(entry, context, input.action) : undefined
    const result = await this.call(context.execution.profileId, 'act', {
      requestId, sessionId: input.sessionId, tabId: input.tabId, generation: input.generation,
      observationId: input.observationId, controlLeaseId: input.controlLeaseId, action: signIn?.action ?? staged,
      timeoutMs: input.timeoutMs ?? 30_000, ...(input.expected ? { expected: input.expected } : {}),
      ...(entry.record.backend === 'electron-attached' ? { turn: stepTurn(context.execution) } : {})
    }, this.signal(context))
    const action = result as BrowserActionResult
    if (signIn && action.dispatched) signIn.used()
    return { action: await this.actionResult(context, input.sessionId, action) }
  }

  /**
   * A `fill` that names a saved sign-in password: only in a bot's own browser, and only a secret the thread may use that
   * was saved for signing in. A bot's own browser is an in-app session of the bot's home thread, whose tabs main keeps
   * to the bot's own partition (and checks again). The value goes to the worker with its one site, which types it only into a password field there; it is never in what comes back.
   */
  private signInSecret(entry: StoredSession, context: BrowserToolContext, action: Extract<BrowserAction, { secret: string }>): { action: BrowserAction; used(): void } {
    if (action.signInOrigin !== undefined || action.text) throw new BrowserAutomationError({ code: 'invalid_action', message: 'fill takes text or secret, not both' })
    const botInApp = entry.record.backend === 'electron-attached' && entry.owner.threadId === context.execution.threadId && this.options.botHomeThread?.(context.execution.threadId) === true
    if (!this.options.signInSecrets || !botInApp)
      throw new BrowserAutomationError({ code: 'unsupported', message: 'A saved password is typed only in a bot\'s own browser.' })
    const secret = this.options.signInSecrets.resolve({ name: action.secret, threadId: context.execution.threadId })
    return { action: { ...action, text: secret.value, signInOrigin: secret.origin }, used: () => secret.used() }
  }

  /**
   * An upload with a staged copy of each file it names: each opened only through the caller's file check
   * (`context.uploads`), never by a path the call supplies to the worker. The worker reads only the copies.
   */
  private async stagedUpload(context: BrowserToolContext, entry: StoredSession, action: Extract<BrowserAction, { type: 'upload' }>): Promise<BrowserAction> {
    if (action.resolvedArtifacts) throw new BrowserAutomationError({ code: 'artifact_denied', message: 'An upload names its files; their copies are made by Mousse' })
    const stage = this.options.stageUpload
    if (!context.uploads || !stage) throw new BrowserAutomationError({ code: 'artifact_denied', message: 'No files can be uploaded from this conversation: it has no folder to take them from.' })
    const maxBytes = Math.min(MAX_BROWSER_UPLOAD_BYTES, Number.isSafeInteger(context.policy.maxArtifactBytes) && context.policy.maxArtifactBytes > 0 ? context.policy.maxArtifactBytes : MAX_BROWSER_UPLOAD_BYTES)
    const resolvedArtifacts: BrowserResolvedArtifact[] = []
    for (const name of action.files) {
      const file = await context.uploads.open(name)
      try { resolvedArtifacts.push(await stage({ profileId: context.execution.profileId, sessionId: entry.record.id }, file, maxBytes)) }
      finally { await file.close().catch(() => undefined) }
    }
    return { ...action, resolvedArtifacts }
  }

  /** Execute one generation-fenced action while an explicit human lease is active. */
  async humanAct(context: BrowserToolContext, input: { sessionId: string; tabId: string; generation: number; observationId: string; action: BrowserAction; timeoutMs?: number; expected?: BrowserWaitCondition }): Promise<BrowserToolOutput> {
    this.authorize(context, undefined, 'browser.action', 'external', input)
    const entry = this.requireOwned(input.sessionId, context)
    if (entry.record.lifecycle !== 'human-controlled' || !entry.record.controlLeaseId) throw new BrowserAutomationError({ code: 'human_controlled', message: 'A human control lease is not active' })
    const requestId = `${context.execution.runId ?? context.execution.threadId}_human_${randomUUID()}`
    const result = await this.call(context.execution.profileId, 'human.act', {
      requestId, sessionId: input.sessionId, tabId: input.tabId, generation: input.generation,
      observationId: input.observationId, controlLeaseId: entry.record.controlLeaseId, action: input.action,
      timeoutMs: input.timeoutMs ?? 30_000, ...(input.expected ? { expected: input.expected } : {})
    }, this.signal(context))
    return { action: await this.actionResult(context, input.sessionId, result as BrowserActionResult) }
  }

  /**
   * A live picture of a managed tab for a person watching (`BrowserViewerFrame`), with the agent
   * cursor. Host-side only: it is no tool, takes no refs and is never shown to a model.
   */
  async frame(context: BrowserToolContext, input: { sessionId: string; tabId?: string; maxWidth?: number }): Promise<BrowserViewerFrame> {
    this.authorize(context, undefined, 'browser.observe', 'read', input)
    const entry = this.requireOwned(input.sessionId, context)
    if (!watchable(entry.record)) throw new BrowserAutomationError({ code: 'unsupported', message: 'Only a managed browser session or an in-app tab has viewer frames' })
    const result = await this.call(context.execution.profileId, 'frame', {
      sessionId: input.sessionId, ...(input.tabId ? { tabId: input.tabId } : {}), ...(input.maxWidth ? { maxWidth: input.maxWidth } : {})
    }, this.signal(context))
    return result as BrowserViewerFrame
  }

  /**
   * A viewer's next update of a managed tab (`BrowserViewerUpdate`): a long-poll the worker answers
   * when the page paints or the tab's state changes. Host-side only, like `frame`. It is ended early
   * by `viewerStop` for the same watcher, never by aborting the call (an aborted call counts as a
   * lost worker).
   */
  async viewerNext(context: BrowserToolContext, input: { sessionId: string; tabId?: string; watchKey: string; maxWidth: number; maxFps: number; afterFrame: number; afterState: number; waitMs: number; afterTab?: string }): Promise<BrowserViewerUpdate> {
    this.authorize(context, undefined, 'browser.observe', 'read', input)
    const entry = this.requireOwned(input.sessionId, context)
    if (!watchable(entry.record)) throw new BrowserAutomationError({ code: 'unsupported', message: 'Only a managed browser session or an in-app tab has viewer frames' })
    const result = await this.call(context.execution.profileId, 'frame.next', {
      sessionId: input.sessionId, ...(input.tabId ? { tabId: input.tabId } : {}), watchKey: input.watchKey, maxWidth: input.maxWidth, maxFps: input.maxFps,
      afterFrame: input.afterFrame, afterState: input.afterState, waitMs: input.waitMs
    }, this.signal(context))
    return result as BrowserViewerUpdate
  }

  /** A viewer stops: its waiting `viewerNext` is answered, and the worker stops a tab's screencast once nobody watches it. */
  async viewerStop(context: BrowserToolContext, input: { sessionId: string; watchKey: string }): Promise<void> {
    this.authorize(context, undefined, 'browser.observe', 'read', input)
    this.requireOwned(input.sessionId, context)
    await this.call(context.execution.profileId, 'frame.stop', { sessionId: input.sessionId, watchKey: input.watchKey }, this.signal(context))
  }

  /**
   * The size every page of a managed session is laid out at (`page.resize`): a person's large view of
   * it, as a window would be resized; none goes back to the default. Host-side only, like `frame`:
   * it takes no hold, and its caller puts it in the browser's turn so it never lands mid-action.
   */
  async resizePage(context: BrowserToolContext, input: { sessionId: string; page?: WatchedBrowserPageSize }): Promise<WatchedBrowserPageSize> {
    this.authorize(context, undefined, 'browser.observe', 'read', { sessionId: input.sessionId })
    const entry = this.requireOwned(input.sessionId, context)
    if (entry.record.backend !== 'managed-chromium') throw new BrowserAutomationError({ code: 'unsupported', message: 'Only a managed browser session is resized for a view' })
    const result = await this.call(context.execution.profileId, 'page.resize', { sessionId: input.sessionId, ...(input.page ?? {}) }, this.signal(context))
    return watchedBrowserPageSize(result as Partial<WatchedBrowserPageSize>)
  }

  /**
   * A person's input while they hold a managed session (`control` as human). Their navigation answers
   * once the page has committed, with whether it is still loading.
   */
  async humanInput(context: BrowserToolContext, input: { sessionId: string; tabId?: string; input: BrowserHumanInput }): Promise<{ navigation?: BrowserNavigation }> {
    // The policy hears which session and tab, and a navigation's address; never what the person types.
    this.authorize(context, undefined, 'browser.action', 'external', { sessionId: input.sessionId, ...(input.tabId ? { tabId: input.tabId } : {}), ...(input.input.kind === 'navigate' ? { url: input.input.url } : {}) })
    const entry = this.requireOwned(input.sessionId, context)
    if (entry.record.lifecycle !== 'human-controlled' || !entry.record.controlLeaseId) throw new BrowserAutomationError({ code: 'human_controlled', message: 'Take control of the browser first' })
    const result = await this.call(context.execution.profileId, 'human.input', {
      sessionId: input.sessionId, controlLeaseId: entry.record.controlLeaseId, input: input.input, ...(input.tabId ? { tabId: input.tabId } : {})
    }, this.signal(context)) as { navigation?: BrowserNavigation } | undefined
    return result?.navigation ? { navigation: result.navigation } : {}
  }

  /**
   * A person's inputs in order, each answered on its own (`BrowserHumanInputResult`): one made at a
   * point of a picture names where that picture was taken (`spot`); the worker refuses one without.
   */
  async humanInputs(context: BrowserToolContext, input: { sessionId: string; tabId: string; inputs: Array<{ input: BrowserHumanInput; spot?: BrowserPictureSpot; focus?: number }> }): Promise<BrowserHumanInputResult[]> {
    this.authorize(context, undefined, 'browser.action', 'external', { sessionId: input.sessionId, tabId: input.tabId })
    const entry = this.requireOwned(input.sessionId, context)
    if (entry.record.lifecycle !== 'human-controlled' || !entry.record.controlLeaseId) throw new BrowserAutomationError({ code: 'human_controlled', message: 'Take control of the browser first' })
    const result = await this.call(context.execution.profileId, 'human.input', {
      sessionId: input.sessionId, controlLeaseId: entry.record.controlLeaseId, tabId: input.tabId, inputs: input.inputs
    }, this.signal(context)) as { results?: BrowserHumanInputResult[] } | undefined
    if (!Array.isArray(result?.results) || result.results.length !== input.inputs.length) throw new BrowserAutomationError({ code: 'worker_disconnected', message: 'The browser did not answer each input' })
    return result.results
  }

  async wait(context: BrowserToolContext, input: { sessionId: string; tabId: string; condition: BrowserWaitCondition; timeoutMs?: number }): Promise<BrowserToolOutput> {
    this.authorize(context, 'browser_wait', 'browser.observe', 'read', input)
    this.requireOwned(input.sessionId, context)
    const result = await this.call(context.execution.profileId, 'wait', { sessionId: input.sessionId, tabId: input.tabId, condition: input.condition, timeoutMs: input.timeoutMs ?? 30_000 }, this.signal(context))
    return { observation: await this.observation(context, input.sessionId, result as BrowserObservation) }
  }

  async extract(context: BrowserToolContext, input: { sessionId: string; tabId: string; ref?: string; schema?: unknown }): Promise<BrowserToolOutput> {
    this.authorize(context, 'browser_extract', 'browser.extract', 'read', input)
    this.requireOwned(input.sessionId, context)
    const result = await this.call(context.execution.profileId, 'extract', { sessionId: input.sessionId, tabId: input.tabId, ...(input.ref ? { ref: input.ref } : {}) }, this.signal(context))
    return { extraction: result }
  }

  /**
   * Who holds the session. A person taking it may name the tab they take (`tabId`): it comes to the
   * front; with `chooser`, that tab's file picker is answered through their view.
   */
  async control(context: BrowserToolContext, sessionId: string, owner: 'agent' | 'human', options: { tabId?: string; chooser?: boolean } = {}): Promise<BrowserToolOutput> {
    this.authorize(context, undefined, 'browser.session', 'external', { sessionId, owner })
    return this.changeControl(context, sessionId, owner, owner === 'human' ? options.tabId : undefined, owner === 'human' && options.chooser === true)
  }

  private async changeControl(context: BrowserToolContext, sessionId: string, owner: 'agent' | 'human', tabId?: string, chooser = false): Promise<BrowserToolOutput> {
    const entry = this.requireOwned(sessionId, context)
    const result = await this.call(context.execution.profileId, 'control.take', { sessionId, owner, ...(tabId ? { tabId } : {}), ...(chooser ? { chooser: true } : {}) }, this.signal(context)) as { controlLeaseId?: string; generation?: number; lifecycle?: BrowserSessionRecord['lifecycle'] }
    entry.record = { ...entry.record, controlLeaseId: result.controlLeaseId, generation: result.generation ?? entry.record.generation, lifecycle: result.lifecycle ?? entry.record.lifecycle, updatedAt: new Date().toISOString() }
    if (owner === 'agent' && entry.record.humanHandoff) entry.record.humanHandoff = { ...entry.record.humanHandoff, state: 'resumed', updatedAt: new Date().toISOString() }
    this.observations.delete(sessionId)
    this.persist()
    return { session: { ...entry.record } }
  }

  async releaseControl(context: BrowserToolContext, sessionId: string, controlLeaseId: string): Promise<BrowserToolOutput> {
    this.authorize(context, undefined, 'browser.session', 'external', { sessionId, controlLeaseId })
    const entry = this.requireOwned(sessionId, context)
    await this.call(context.execution.profileId, 'control.release', { sessionId, controlLeaseId }, this.signal(context))
    entry.record = { ...entry.record, controlLeaseId: undefined, lifecycle: 'ready', updatedAt: new Date().toISOString() }
    this.persist()
    return { session: { ...entry.record } }
  }

  assertHumanHandoffOwned(context: BrowserToolContext, request: { sessionId: string; reason: string; operation?: string }): void {
    this.authorize(context, 'browser_request_human', 'browser.task', 'external', request)
    this.requireOwned(request.sessionId, context)
  }

  /** The backend a session runs on (trusted host lookup). */
  backendOf(sessionId: string): BrowserSessionRecord['backend'] | undefined {
    return this.sessions.get(sessionId)?.record.backend
  }

  /** The thread a session belongs to (trusted host lookup). */
  threadOf(sessionId: string): string | undefined {
    return this.sessions.get(sessionId)?.record.threadId
  }

  /**
   * Its window already ended the session (an in-app tab moved to another thread): the record closes here too, with no
   * call to the window. The agent then opens a new session, in a tab of its own thread.
   */
  markEnded(sessionId: string): void {
    const entry = this.sessions.get(sessionId)
    if (!entry || entry.record.lifecycle === 'closed') return
    const updatedAt = new Date().toISOString()
    entry.record = { ...entry.record, lifecycle: 'closed', updatedAt,
      ...(entry.record.humanHandoff ? { humanHandoff: { ...entry.record.humanHandoff, state: 'closed', updatedAt } } : {}) }
    this.observations.delete(sessionId)
    this.persist()
  }

  async closeAll(backend?: BrowserSessionRecord['backend']): Promise<void> {
    if (![...this.sessions.values()].some((entry) => (!backend || entry.record.backend === backend) && entry.record.lifecycle !== 'closed')) return
    await Promise.all([...this.sessions.values()].map(async (entry) => {
      if (backend && entry.record.backend !== backend) return
      this.observations.delete(entry.record.id)
      if (entry.record.lifecycle === 'closed') return
      try {
        await this.call(this.options.profileId, 'session.close', { sessionId: entry.record.id }, AbortSignal.timeout(5_000))
        const updatedAt = new Date().toISOString()
        entry.record = { ...entry.record, lifecycle: 'closed', updatedAt,
          ...(entry.record.humanHandoff ? { humanHandoff: { ...entry.record.humanHandoff, state: 'closed', updatedAt } } : {}) }
      } catch (error) {
        const updatedAt = new Date().toISOString()
        if (isUnknownSession(error)) {
          entry.record = { ...entry.record, lifecycle: 'closed', updatedAt,
            ...(entry.record.humanHandoff ? { humanHandoff: { ...entry.record.humanHandoff, state: 'closed', updatedAt } } : {}) }
          return
        }
        const handoff = entry.record.humanHandoff
        entry.record = { ...entry.record, lifecycle: 'disconnected', updatedAt,
          ...(handoff && (handoff.state === 'requesting' || handoff.state === 'waiting-human')
            ? { humanHandoff: { ...handoff, state: 'unknown', updatedAt } }
            : {}) }
      }
    }))
    this.persist()
  }

  private authorize(context: BrowserToolContext, tool: BrowserAutomationTool | undefined, capability: string, effect: 'read' | 'write' | 'external', request?: unknown): void {
    authorizeBrowserCall({ profileId: this.options.profileId, policy: this.options.policy }, context, tool, capability, effect, request)
  }

  private async actionResult(context: BrowserToolContext, sessionId: string, result: BrowserActionResult): Promise<BrowserActionResult> {
    return result.observation ? { ...result, observation: await this.observation(context, sessionId, result.observation) } : result
  }

  private async observation(context: BrowserToolContext, sessionId: string, observation: BrowserObservation): Promise<BrowserObservation> {
    const entry = this.requireOwned(sessionId, context)
    if (!observation || observation.sessionId !== sessionId) throw new BrowserAutomationError({ code: 'profile_mismatch', message: 'Browser observation does not belong to the requested session' })
    let decorated = observation
    try { if (this.options.decorateObservation && observation.screenshot) decorated = await this.options.decorateObservation(context, observation) }
    catch {
      // A screenshot import failure cannot erase an already-dispatched action's
      // verified outcome. Continue with structure and explicit unavailable vision.
      const { screenshot: _screenshot, ...withoutScreenshot } = observation
      decorated = { ...withoutScreenshot, warnings: [...(observation.warnings ?? []), 'Screenshot unavailable: artifact access or byte budget check failed.'] }
    }
    // A late observation from before a takeover cannot replace the new generation.
    const current = this.observations.get(sessionId)
    const capturedAt = Date.parse(decorated.capturedAt)
    if (!Number.isFinite(capturedAt)) throw new BrowserAutomationError({ code: 'invalid_action', message: 'Browser observation timestamp is invalid' })
    const currentCapturedAt = current ? Date.parse(current.capturedAt) : Number.NEGATIVE_INFINITY
    if (decorated.generation > entry.record.generation ||
        (decorated.generation === entry.record.generation && capturedAt >= currentCapturedAt)) {
      entry.record = { ...entry.record, generation: decorated.generation }
      this.observations.delete(sessionId)
      this.observations.set(sessionId, structuredClone(decorated))
      while (this.observations.size > 64) this.observations.delete(this.observations.keys().next().value!)
    }
    return decorated
  }

  private signal(context: BrowserToolContext): AbortSignal | undefined {
    const cancellation = context.signal ?? (this.options.cancellation ? this.options.cancellation.resolve(context.execution.profileId, context.execution.cancellationId) : undefined)
    // One call's deadline, from when it starts: a page that never answers does not hold the turn forever.
    const deadline = AbortSignal.timeout(Math.min(2_147_483_647, Math.max(1, context.policy.maxElapsedMs)))
    return cancellation ? AbortSignal.any([cancellation, deadline]) : deadline
  }


  private ownedBy(record: BrowserSessionRecord, context: ExecutionContext): boolean {
    return record.profileId === context.profileId
      && record.threadId === context.threadId
      && (record.runId === undefined ? context.runId === undefined : record.runId === context.runId)
  }

  /**
   * The session a call may use, or a refusal. Every session method goes through here, so a bot's old
   * browser (`legacyBotSession`) is refused to every call, whatever the method: one added later is refused too.
   */
  private requireOwned(sessionId: string, context: BrowserToolContext): StoredSession {
    const execution = context.execution
    const entry = this.sessions.get(sessionId)
    if (!entry || entry.record.lifecycle === 'closed') throw new BrowserAutomationError({ code: 'session_closed', message: 'Browser session is unavailable' })
    if (legacyBotSession(entry)) throw new BrowserAutomationError({ code: 'policy_denied', message: LEGACY_BOT_REFUSAL })
    // A subagent drives the session its parent lent it (`take`).
    if (entry.record.profileId === execution.profileId && this.loans.get(sessionId)?.threadId === execution.threadId) return entry
    // A tab has one driver: another agent's session is refused, naming the thread that drives it.
    if (entry.record.profileId === execution.profileId && entry.owner.threadId !== undefined && entry.owner.threadId !== execution.threadId)
      throw new BrowserAutomationError({ code: 'browser_busy', message: `This browser session is driven by another agent (thread ${entry.owner.threadId}). Open your own with browser_open.` })
    if (!this.ownedBy(entry.record, execution) || entry.owner.threadId !== execution.threadId || (!!entry.owner.runId && entry.owner.runId !== execution.runId)) throw new BrowserAutomationError({ code: 'profile_mismatch', message: 'Browser session is owned by another execution context' })
    return entry
  }

  private async call(profileId: string, method: Parameters<BrowserBroker['call']>[0]['method'], params: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
    try {
      const response = await this.options.broker.call({ version: 1, id: `mms_${randomUUID()}`, profileId, method, params }, { signal }) as BrowserWorkerResponse
      if (!response.ok) throw new BrowserAutomationError(response.error ?? { code: 'worker_disconnected', message: 'Browser worker request failed' })
      return response.result
    } catch (error) {
      const sessionId = typeof params.sessionId === 'string' ? params.sessionId : undefined
      const errorCode = String((error as { code?: unknown })?.code ?? '')
      // A request its caller stopped (a run that ended, or a call that gave way) says nothing about the worker.
      const cancelledByCaller = signal?.aborted === true && errorCode === 'cancelled'
      const workerDisconnected = !cancelledByCaller && (!(error instanceof BrowserAutomationError) || errorCode === 'worker_disconnected')
      if (sessionId && workerDisconnected) {
        const entry = this.sessions.get(sessionId)
        if (entry && entry.record.lifecycle !== 'closed') {
          entry.record = { ...entry.record, lifecycle: 'disconnected', updatedAt: new Date().toISOString() }
          this.persist()
        }
      }
      if (error instanceof BrowserAutomationError) throw error
      throw new BrowserAutomationError({ code: String((error as { code?: unknown })?.code ?? 'worker_disconnected'), message: error instanceof Error ? error.message : String(error) })
    }
  }

  private load(): void {
    const stateFile = assertOwnedPath(this.options.profileRoot, this.stateFile, 'browser automation inventory')
    if (!existsSync(stateFile)) return
    let raw: unknown
    try {
      raw = JSON.parse(readFileSync(stateFile, 'utf8')) as unknown
    } catch { throw new Error(`Browser automation inventory is corrupt: ${stateFile}`) }
    if (!Array.isArray(raw)) throw new Error(`Browser automation inventory is corrupt: ${stateFile}`)
    for (const item of raw) {
      if (!isStoredSession(item, this.options.profileId)) throw new Error(`Browser automation inventory is corrupt: ${stateFile}`)
      if (this.sessions.has(item.record.id)) throw new Error(`Browser automation inventory is corrupt: ${stateFile}`)
      this.sessions.set(item.record.id, { record: { ...item.record, controlLeaseId: undefined, lifecycle: item.record.lifecycle === 'closed' ? 'closed' : 'disconnected' }, owner: { ...item.owner }, ...(typeof item.backendScreenshots === 'boolean' ? { backendScreenshots: item.backendScreenshots } : {}) })
    }
  }

  private persist(): void {
    const stateFile = assertOwnedPath(this.options.profileRoot, this.stateFile, 'browser automation inventory')
    atomicWriteJsonSync(stateFile, [...this.sessions.values()], { mode: 0o600 })
  }
}

/**
 * The checks every browser call meets: the profile, the turn's policy snapshot, its tools, capabilities and effects, and the
 * host's own policy (`BrowserAutomationPolicy`). Shared by the session manager and the host browser tabs pilot.
 */
export function authorizeBrowserCall(host: { profileId: string; policy?: BrowserAutomationPolicy }, context: BrowserToolContext, tool: BrowserAutomationTool | undefined, capability: string, effect: 'read' | 'write' | 'external', request?: unknown): void {
  if (context.execution.profileId !== host.profileId || context.policy.profileId !== host.profileId) throw new BrowserAutomationError({ code: 'profile_mismatch', message: 'Browser context belongs to another profile' })
  if (context.execution.policySnapshotId !== context.policy.id) throw new BrowserAutomationError({ code: 'policy_denied', message: 'Browser policy snapshot mismatch' })
  if (tool && !context.policy.allowedTools.includes(tool)) throw new BrowserAutomationError({ code: 'policy_denied', message: `Browser tool denied: ${tool}` })
  if (!context.policy.allowedCapabilities.includes(capability)) throw new BrowserAutomationError({ code: 'policy_denied', message: `Browser capability denied: ${capability}` })
  if (!context.policy.allowedEffects.includes(effect)) throw new BrowserAutomationError({ code: 'policy_denied', message: `Browser effect denied: ${effect}` })
  const custom = host.policy?.authorize({ context: context.execution, policy: context.policy, tool, capability, effect, request })
  if (custom) throw new BrowserAutomationError(custom)
  if (context.policy.approvalEffects.includes(effect) && !host.policy) throw new BrowserAutomationError({ code: 'approval_required', message: `Browser ${effect} effect requires host approval` })
  // No count or time budget per turn: a turn uses the browser as long as it runs. Each call has its own deadline (`signal`).
}

export interface SessionState { open: boolean; threadId?: string }

function sessionStatesOf(records: BrowserSessionRecord[], staleBefore?: number): Map<string, SessionState> {
  const states = new Map<string, SessionState>()
  for (const record of records) {
    const stale = record.lifecycle === 'disconnected' && staleBefore !== undefined && Date.parse(record.updatedAt) < staleBefore
    states.set(record.id, { open: record.lifecycle !== 'closed' && !stale, ...(record.threadId ? { threadId: record.threadId } : {}) })
  }
  return states
}

/**
 * The same answer as `BrowserSessionManager.sessionStates()`, read from the persisted inventory, for a
 * profile whose browser composition has not been built in this process. Throws when the inventory is
 * unreadable so the caller treats every session as open.
 */
export function readSessionStates(profileRoot: string, profileId: string, staleBefore?: number): Map<string, SessionState> {
  const stateFile = assertOwnedPath(profileRoot, join(profileRoot, 'browser', 'automation-sessions.json'), 'browser automation inventory')
  if (!existsSync(stateFile)) return new Map()
  let raw: unknown
  try { raw = JSON.parse(readFileSync(stateFile, 'utf8')) as unknown } catch { throw new Error(`Browser automation inventory is corrupt: ${stateFile}`) }
  if (!Array.isArray(raw)) throw new Error(`Browser automation inventory is corrupt: ${stateFile}`)
  const records: BrowserSessionRecord[] = []
  for (const item of raw) {
    if (!isStoredSession(item, profileId)) throw new Error(`Browser automation inventory is corrupt: ${stateFile}`)
    // As `load()` does: nothing that was live before this process started is still connected.
    records.push({ ...item.record, lifecycle: item.record.lifecycle === 'closed' ? 'closed' : 'disconnected' })
  }
  return sessionStatesOf(records, staleBefore)
}

/** The worker answered `session_closed`: it has no such session, so there is nothing to close there. */
function isUnknownSession(error: unknown): boolean {
  return error instanceof BrowserAutomationError && error.code === 'session_closed'
}

/**
 * The turn an in-app step belongs to: the in-app browser stops an agent from waiting on a tab the person uses twice in
 * one turn (`USER_CONFLICT_REPEAT_MESSAGE`).
 */
function stepTurn(execution: ExecutionContext): string {
  return `${execution.runId ?? execution.threadId}/${execution.turnId}`.slice(0, 400)
}

function isIdentifier(value: string): boolean {
  return /^[a-zA-Z0-9:_-]{1,160}$/.test(value)
}

/**
 * The host's target for a session. An in-app tab is a person's window: only a run a person started there drives one,
 * and a bot's runs on its home thread (`botHome`), whose tabs are the bot's own, kept to that thread by main.
 */
function resolveBrowserTarget(context: BrowserToolContext, botHome = false): NonNullable<BrowserToolContext['target']> {
  const target = context.target
  if (!target) {
    if (context.execution.source === 'gui') throw new BrowserAutomationError({ code: 'setup_required', message: 'Select an in-app browser tab or an explicit managed session before running browser tools' })
    return { backend: 'managed-chromium' }
  }
  if (!target || typeof target !== 'object' || Array.isArray(target)
    || (Object.getPrototypeOf(target) !== Object.prototype && Object.getPrototypeOf(target) !== null)) {
    throw new BrowserAutomationError({ code: 'invalid_action', message: 'Host browser target is invalid' })
  }
  const keys = Object.keys(target)
  if (target.backend === 'managed-chromium') {
    if (keys.some((key) => key !== 'backend')) throw new BrowserAutomationError({ code: 'invalid_action', message: 'Host managed-browser target is invalid' })
    return { backend: 'managed-chromium' }
  }
  if (target.backend !== 'electron-attached' || keys.some((key) => key !== 'backend' && key !== 'uiTabId')
    || typeof target.uiTabId !== 'string' || !/^[a-zA-Z0-9:_-]{1,160}$/.test(target.uiTabId)) {
    throw new BrowserAutomationError({ code: 'invalid_action', message: 'Host attached-browser target is invalid' })
  }
  if (context.execution.source !== 'gui' && !botHome) {
    throw new BrowserAutomationError({ code: 'invalid_action', message: 'Unattended browser execution requires managed Chromium' })
  }
  return { backend: 'electron-attached', uiTabId: target.uiTabId }
}

function isStoredSession(value: unknown, profileId: string): value is StoredSession {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const item = value as Partial<StoredSession>
  const record = item.record
  const owner = item.owner
  if (!record || typeof record !== 'object' || Array.isArray(record)
    || !owner || typeof owner !== 'object' || Array.isArray(owner)) return false
  if (typeof record.id !== 'string' || !/^[a-zA-Z0-9:_-]{1,160}$/.test(record.id) || record.profileId !== profileId) return false
  if (record.backend !== 'managed-chromium' && record.backend !== 'electron-attached') return false
  if (record.threadId !== undefined && (typeof record.threadId !== 'string' || !record.threadId)) return false
  if (record.runId !== undefined && (typeof record.runId !== 'string' || !record.runId)) return false
  if (record.workspaceId !== undefined && (typeof record.workspaceId !== 'string' || !/^[a-zA-Z0-9:_-]{1,160}$/.test(record.workspaceId))) return false
  if (typeof record.persistent !== 'boolean' || typeof record.browserVersion !== 'string' || !record.browserVersion || record.browserVersion.length > 256) return false
  if (!Number.isSafeInteger(record.generation) || record.generation < 1) return false
  if (record.controlLeaseId !== undefined && (typeof record.controlLeaseId !== 'string' || !/^[a-zA-Z0-9:_-]{1,160}$/.test(record.controlLeaseId))) return false
  if (typeof record.createdAt !== 'string' || !Number.isFinite(Date.parse(record.createdAt))
    || typeof record.updatedAt !== 'string' || !Number.isFinite(Date.parse(record.updatedAt))) return false
  if (owner.threadId !== record.threadId || owner.runId !== record.runId) return false
  if (owner.keeper !== undefined && (typeof owner.keeper !== 'string' || !/^[a-zA-Z0-9:_-]{1,160}$/.test(owner.keeper))) return false
  if (record.humanHandoff) {
    const handoff = record.humanHandoff
    if (typeof handoff !== 'object' || typeof handoff.requestId !== 'string' || !isIdentifier(handoff.requestId) || typeof handoff.reason !== 'string' || handoff.reason.length > 4096
      || (handoff.operation !== undefined && (typeof handoff.operation !== 'string' || handoff.operation.length > 4096))
      || !['requesting', 'waiting-human', 'resumed', 'closed', 'unknown'].includes(handoff.state)
      || !Number.isFinite(Date.parse(handoff.createdAt)) || !Number.isFinite(Date.parse(handoff.updatedAt))) return false
  }
  return ['starting', 'ready', 'agent-controlled', 'human-controlled', 'waiting-approval', 'disconnected', 'recovering', 'closed'].includes(record.lifecycle)
}

/**
 * A session a person's view can watch and hold: a managed browser, or an in-app tab (watched from another computer or
 * a phone; the window on this computer shows the tab itself).
 */
function watchable(record: BrowserSessionRecord): boolean {
  return record.backend === 'managed-chromium' || record.backend === 'electron-attached'
}
