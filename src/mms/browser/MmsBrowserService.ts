import { browserBackendCapabilities } from '../../shared/browser/capabilities'
import { workspaceUserDataDir } from '../../browser-worker/lifecycle/paths'
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { botBrowserPartition, botPartitionHomeThread } from '../../shared/browser/botTabs'
import type { ExecutionContext } from '../../shared/execution/types'
import { BROWSER_WINDOW_PRESENCE_TTL_MS, type BrowserTabRequests } from '../../shared/browser/tabRequests'
import type { BrowserAutomationTool, BrowserToolContext, BrowserToolResult } from '../../shared/browser/automation'
import {
  MAX_BROWSER_ATTACHMENTS_PER_CONNECTION,
  MAX_BROWSER_ATTACHMENTS_PER_PROFILE,
  type BrowserAttachmentBotPage,
  type BrowserAttachmentRegisterResult,
  type BrowserSelectedTarget,
  type BrowserSessionPublicRecord
} from '../../shared/browser/host'
import type { BrowserSessionRecord } from '../../shared/browser/types'
import { BrowserBroker } from './BrowserBroker'
import { BrowserBackendRouter, type BrowserBackendPort } from './BrowserBackendRouter'
import { BrowserArtifactService } from './BrowserArtifactService'
import { createAllowHttpPolicy } from './defaultPorts'
import { BrowserAutomationError, BrowserSessionManager, type BrowserSignInSecrets } from './automation/BrowserSessionManager'
import { BrowserToolDispatcher } from './automation/BrowserToolDispatcher'
import { ManagedBrowserWorkflowAdapter } from './automation/BrowserWorkflowAdapter'
import { HostBrowserTabs, hostGrantKey, type HostBrowserOwner, type HostBrowserTabsOptions } from './host/HostBrowserTabs'
import { HostAgentSessions, HostViewSessions } from './host/hostAdapters'
import { ThreadBrowsers, type ThreadBrowsersOptions } from './viewer/ThreadBrowsers'
import {
  AttachedBrowserConnectionBackend,
  type AttachedCommandDispatchPort
} from './AttachedBrowserConnectionBackend'

/** How long after the window last asked for tab requests while on screen it still counts as open (`windowPresent`). */
export const BROWSER_WINDOW_SEEN_MS = 3_000
const BOT_PURGES_FILE = 'bot-browser-purges.json'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const IDENTIFIER = /^[a-zA-Z0-9:_-]{1,160}$/
const CLOSURE_TOKEN = /^[A-Za-z0-9_-]{43}$/

export interface BrowserAttachmentOwner {
  readonly connectionId: string
  readonly profileId: string
  readonly profileEpoch: number
}

interface LiveAttachment {
  registrationId: string
  registrationEpoch: number
  uiTabId: string
  connectionId: string
  profileId: string
  profileEpoch: number
  threadId?: string
  /** The tab runs in this bot's own browser session: it stays bound to the bot's home thread. */
  botHomeThreadId?: string
  selectedThreadId?: string
  /** The selection was a free tab a run borrowed (`selectedTarget`), not one the window chose for the thread. */
  borrowed?: boolean
  /** A bot's tab, as its window says (`setBotTab`): it shows no page yet, or its owner took it back from the bot. */
  blank?: boolean
  kept?: boolean
  /** A bot's tab: its page's title and host, as its window says (`setBotTab`), for the bot's entry in the bots list. */
  page?: BrowserAttachmentBotPage
}

/** One of a bot's in-app tabs, as its runs choose among them (`BotTabs.tabFor`). */
export interface BotTabState {
  uiTabId: string
  /** The tab in front of the bot's tab list in the window (the one its owner looks at, or last looked at). */
  front: boolean
  /** It shows no page (a new tab). */
  blank: boolean
  /** Its owner took it back: the bot's runs leave it alone until it is shared with the bot again. */
  kept: boolean
  /** Its page's title and host, once its window said them. */
  page?: BrowserAttachmentBotPage
}

interface PendingGuestClosure {
  registrationEpoch: number
  connectionId: string
  profileId: string
  profileEpoch: number
  tokenHash: Buffer
  disconnected: boolean
}

export interface MmsBrowserServiceOptions {
  profileId: string
  profileRoot: string
  workerArtifactRoot: string
  artifacts: BrowserArtifactService
  installationBrowserRoot: string
  workerModulePath?: string
  threadExists: (threadId: string) => boolean
  /** The thread is a bot's home thread: its runs use only tabs in that bot's own session, never a free owner tab. */
  isBotHomeThread?: (threadId: string) => boolean
  /** A subagent thread's parent and the subagent's title (`BrowserSessionManagerOptions.helperParent`): it may take that parent's session. */
  helperParent?: (threadId: string) => { parentThreadId: string; title: string } | undefined
  commandRouter?: AttachedCommandDispatchPort
  /** Saved sign-in passwords a bot's `fill` may name (`BrowserSignInSecrets`). */
  signInSecrets?: BrowserSignInSecrets
  createManagedBackend?: () => BrowserBackendPort
  admitManagedLaunch?: () => Promise<{ release(): void }>
  /** The thread browsers' view clock and hold lease (tests). */
  views?: Pick<ThreadBrowsersOptions, 'holdLeaseMs' | 'leaseTimer' | 'now' | 'computerName' | 'personWaitMs'>
  /** How long a thread agent waits for its window to open an in-app tab, and how often it looks (tests). */
  tabWait?: { timeoutMs?: number; pollMs?: number; now?: () => number; sleep?: (ms: number) => Promise<void> }
  /**
   * Host browser tabs pilot (#3182, `HostBrowserTabs`): off unless given. Only the owners it admits get a host-kept tab
   * list; every other browser path is unchanged.
   */
  hostBrowserPilot?: Pick<HostBrowserTabsOptions, 'isPilotOwner' | 'onChanged' | 'onRunTabClosed'>
}

function requireUuid(value: string, label: string): string {
  if (!UUID.test(value)) throw new BrowserAutomationError({ code: 'invalid_action', message: `Invalid ${label}` })
  return value
}

function requireIdentifier(value: string, label: string): string {
  if (!IDENTIFIER.test(value)) throw new BrowserAutomationError({ code: 'invalid_action', message: `Invalid ${label}` })
  return value
}

function requireEpoch(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 1) throw new BrowserAutomationError({ code: 'invalid_action', message: `Invalid ${label}` })
  return value
}

function publicSession(record: BrowserSessionRecord): BrowserSessionPublicRecord {
  return {
    id: record.id,
    profileId: record.profileId,
    ...(record.threadId === undefined ? {} : { threadId: record.threadId }),
    ...(record.runId === undefined ? {} : { runId: record.runId }),
    ...(record.workspaceId === undefined ? {} : { workspaceId: record.workspaceId }),
    persistent: record.persistent,
    backend: record.backend,
    browserVersion: record.browserVersion,
    generation: record.generation,
    lifecycle: record.lifecycle,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt
  }
}

/**
 * Profile-owned browser composition: attached GUI targets, managed broker, sessions, tools. A thread agent a person
 * started at the window (`source` `gui`) uses the in-app tabs with no question asked: its tree's grant
 * (`BrowserTreeGrants`) is the permission. A group chat's agents use its shared browser without asking either.
 */
export class MmsBrowserService {
  readonly sessions: BrowserSessionManager
  readonly tools: BrowserToolDispatcher
  readonly workflow: ManagedBrowserWorkflowAdapter
  readonly artifacts: BrowserArtifactService
  readonly workerArtifactRoot: string
  readonly attached: AttachedBrowserConnectionBackend
  readonly router: BrowserBackendRouter
  /** The person's view of each thread agent's browser without a window (`browser.view.*`). */
  readonly views: ThreadBrowsers
  /** The host browser tabs pilot; undefined unless `hostBrowserPilot` was given. */
  readonly hostTabs?: HostBrowserTabs
  /** The pilot's agent tools: the same argument checks as every browser tool, over the pilot's tabs. */
  private readonly hostTools?: BrowserToolDispatcher
  /** A thread's main-agent pilot grants, keyed by turn (`hostGrantKey`): its run's end ends them. */
  private readonly hostTurnGrants = new Map<string, Set<string>>()
  /** Pilot owners by id, with the thread whose views show them. */
  private readonly hostOwners = new Map<string, string>()
  private readonly live = new Map<string, LiveAttachment>()
  private readonly byUiTab = new Map<string, string>()
  private readonly byConnection = new Map<string, Set<string>>()
  private readonly selectedByThread = new Map<string, string>()
  /** The tab in front of each bot's tab list in the window, by its home thread (`selectAttachment`). */
  private readonly botFront = new Map<string, string>()
  /** Told the bot's home thread when its in-app tabs change: one opens or closes, comes in front, or shows another page. */
  private readonly botTabListeners = new Set<(homeThreadId: string) => void>()
  private readonly unproven = new Map<string, PendingGuestClosure>()
  private readonly managed: LazyManagedBrowserBackend
  private disposed = false
  /** Tabs agents wait for, by key: a thread's id, or a bot run's own key (`waitForBotTab`). */
  private readonly tabRequests = new Map<string, { requestId: string; threadId: string; bot?: true; waiters: number }>()
  /** When a window on screen last asked for tab requests (`windowPresent`): what an app without presence beats says. */
  private windowSeenAt: number | undefined
  /** When each window's main process last said the window is alive (`windowPresence`), by its connection. */
  private readonly windowsAlive = new Map<string, number>()
  /** Deleted bots' partitions the window's main process has yet to erase (read from disk on first use). */
  private botPurges: string[] | undefined

  constructor(private readonly options: MmsBrowserServiceOptions) {
    this.artifacts = options.artifacts
    this.workerArtifactRoot = options.workerArtifactRoot
    this.attached = new AttachedBrowserConnectionBackend({
      profileId: options.profileId,
      commandRouter: options.commandRouter,
      getRegistrationByUiTabId: (uiTabId) => this.liveByUiTab(uiTabId),
      getRegistration: (registrationId) => this.live.get(registrationId)
    })
    this.managed = new LazyManagedBrowserBackend(options.createManagedBackend ?? (() => this.createManagedBroker()), options.admitManagedLaunch)
    this.router = new BrowserBackendRouter({
      profileId: options.profileId,
      managed: this.managed,
      attached: this.attached
    })
    this.sessions = new BrowserSessionManager({
      profileId: options.profileId,
      profileRoot: options.profileRoot,
      broker: this.router,
      ...(options.signInSecrets ? { signInSecrets: options.signInSecrets } : {}),
      // Only a thread the profile names a bot's home: never one a window's tab alone says is.
      botHomeThread: (threadId) => this.options.isBotHomeThread?.(threadId) === true,
      ...(options.helperParent ? { helperParent: options.helperParent } : {}),
      decorateObservation: (context, observation) => this.artifacts.decorateObservation(context, observation),
      stageUpload: (scope, file, maxBytes) => this.artifacts.stageUpload(scope, file, maxBytes),
      dropUploads: (scope) => this.artifacts.dropUploads(scope)
    })
    if (options.hostBrowserPilot) {
      const pilot = options.hostBrowserPilot
      this.hostTabs = new HostBrowserTabs({ profileId: options.profileId, broker: this.router, ...pilot,
        // The views of the owner's thread re-read its tabs.
        onChanged: (ownerId, revision) => {
          const threadId = this.hostOwners.get(ownerId)
          if (threadId) this.views?.hostChanged(threadId)
          // A bot's list entry follows its browser's tabs.
          if (threadId && this.isBotHome(threadId)) this.botTabsChanged(threadId)
          pilot.onChanged?.(ownerId, revision)
        },
        // Another view took over a page a view held: that view hears its hold ended at once.
        onHoldTaken: (ownerId, _tabId, clientKey) => {
          const threadId = this.hostOwners.get(ownerId)
          if (threadId) void this.views?.hostHoldTaken(threadId, clientKey)
        } })
      const agents = new HostAgentSessions(this.hostTabs, (threadId) => this.hostOwnerOf(threadId), (key, threadId) => {
        if (!key.startsWith('turn_')) return
        const keys = this.hostTurnGrants.get(threadId) ?? new Set<string>()
        keys.add(key)
        this.hostTurnGrants.set(threadId, keys)
      })
      // A run's ask for a person: an open ask on the page it used last (`HostBrowserTabs.requestHuman`).
      this.hostTools = new BrowserToolDispatcher({ sessions: agents.asSessions(), requestHuman: async ({ context, request }) => {
        const asked = this.hostTabs!.requestHuman(context, { reason: request.reason })
        return { requestId: asked.requestId, state: asked.state }
      } })
    }
    this.tools = new BrowserToolDispatcher({ sessions: this.sessions,
      requestHuman: ({ context, request }) => this.sessions.requestHuman(context, request) })
    this.views = new ThreadBrowsers({ ...options.views, profileId: options.profileId, browser: () => (this.disposed ? undefined : this), threadExists: options.threadExists })
    // Workflow calls must pass through the same trusted target resolver as
    // native/GUI tool calls; direct dispatcher use could silently choose managed.
    this.workflow = new ManagedBrowserWorkflowAdapter({
      invoke: (name, args, context) => this.dispatch(context, name, args)
    } as BrowserToolDispatcher)
  }

  /**
   * The pilot owner of a thread, when the pilot admits it: a bot's home thread (the profile says so, never a display
   * flag or a creator) owns its bot's browser; any other thread its own. A bot's work threads are kept separate until
   * a trusted association exists.
   */
  hostOwnerOf(threadId: string): HostBrowserOwner | undefined {
    if (!this.hostTabs || !this.options.threadExists(threadId)) return undefined
    const ownerId = `${this.options.isBotHomeThread?.(threadId) === true ? 'bot' : 'thread'}_${threadId}`
    if (ownerId.length > 160 || !this.options.hostBrowserPilot?.isPilotOwner(ownerId)) return undefined
    this.hostOwners.set(ownerId, threadId)
    return { ownerId, threadId }
  }

  /**
   * Whether a turn's browser calls go to the host browser pilot's tabs: its thread is a pilot owner's (the profile's own
   * admission, never a display flag), and the call names its run or turn. No window's tab is waited for then.
   */
  hostAdmits(execution: ExecutionContext): boolean {
    return !!this.hostTools && execution.profileId === this.options.profileId && !!hostGrantKey(execution) && !!this.hostOwnerOf(execution.threadId)
  }

  /**
   * The browser a turn's tools use (the runtime's `resolveTarget`): a turn away from the window, or of a host browser
   * pilot thread, uses the managed browser (the pilot's tabs); a turn at the window its thread's selected in-app tab.
   */
  runtimeTarget(execution: ExecutionContext): NonNullable<BrowserToolContext['target']> {
    if (execution.source !== 'gui') return { backend: 'managed-chromium' }
    if (this.hostAdmits(execution)) return { backend: 'managed-chromium' }
    const selected = this.targetFor(execution)
    if (!selected) throw new BrowserAutomationError({ code: 'setup_required', message: 'No available in-app browser tab is connected. Open a browser tab and retry.' })
    return selected
  }

  /** What a turn's open browser can do (the runtime's `capabilities`): the pilot's tabs, or its own open session's. */
  runtimeCapabilities(execution: ExecutionContext): BrowserSessionRecord['capabilities'] | undefined {
    if (this.hostAdmits(execution)) return this.hostCapabilities()
    const target = execution.source === 'gui' ? this.targetFor(execution) : { backend: 'managed-chromium' as const }
    return this.sessions.listThreadSessions({ profileId: execution.profileId, threadId: execution.threadId })
      .find((session) => session.backend === target?.backend && session.runId === execution.runId && session.lifecycle !== 'closed' && session.lifecycle !== 'disconnected')?.capabilities
  }

  /** What a pilot turn's browser can do (no screenshots there yet). */
  hostCapabilities(): BrowserSessionRecord['capabilities'] {
    return browserBackendCapabilities('managed-chromium', false)
  }

  /**
   * A bot home's pilot browser as its entry in the bots list names it: the newest open page, its title as a person sees
   * it and its host alone (never the address). Read from the host's list in memory: it asks the browser nothing.
   */
  hostListed(homeThreadId: string): { title: string; site: string; asks?: string } | undefined {
    const owner = this.hostOwnerOf(homeThreadId)
    if (!owner || !this.hostTabs) return undefined
    const tabs = this.hostTabs.inventory({ owner, clientKey: 'bots-list', access: 'read' }).tabs.filter((tab) => tab.status === 'live')
    const tab = tabs[tabs.length - 1]
    if (!tab) return undefined
    // The newest open ask for a person, on any of its pages.
    const newest = tabs.flatMap((row) => row.asks ?? []).reduce<{ display: string; seq: number } | undefined>((latest, ask) => (!latest || ask.seq > latest.seq ? ask : latest), undefined)
    let site = ''
    try { site = /^https?:$/.test(new URL(tab.url).protocol) ? new URL(tab.url).host : '' } catch { site = '' }
    return { title: tab.title, site, ...(newest ? { asks: newest.display } : {}) }
  }

  /** One view's adapter for a pilot thread's browser (`ThreadBrowsers`), as pilot client `clientKey`; undefined for every other thread. */
  hostView(threadId: string, clientKey: string): HostViewSessions | undefined {
    const owner = this.hostOwnerOf(threadId)
    return owner && this.hostTabs ? new HostViewSessions(this.hostTabs, owner, this.options.profileId, clientKey) : undefined
  }

  /**
   * A run of `threadId` ended (any final status): its pilot grant goes, and so do the thread's main-agent grants kept by
   * turn (a thread runs one main turn at a time, and its end is told before the next turn starts). Its pages stay open.
   * Nothing for other browsers.
   */
  async runEnded(runId: string, threadId?: string, options: { stopped?: boolean } = {}): Promise<void> {
    // A subagent's run ended (done, failed or stopped): the sessions it took from its parent go back at once.
    if (threadId) this.sessions.releaseLoans(threadId)
    if (!this.hostTabs) return
    const turns = threadId ? this.hostTurnGrants.get(threadId) : undefined
    if (threadId) this.hostTurnGrants.delete(threadId)
    // A Stop of the work ends what it asked of a person; a run that just finished leaves its asks for the person.
    if (options.stopped) for (const key of [runId, ...(turns ?? [])]) this.hostTabs.cancelAsks(key)
    await Promise.all([runId, ...(turns ?? [])].map((key) => this.hostTabs!.endRun(key)))
  }

  /** Where the managed browser keeps a persistent workspace's profile (its sign-ins and site data). */
  workspaceDataDir(workspaceId: string): string {
    return workspaceUserDataDir(this.options.installationBrowserRoot, this.options.profileId, requireIdentifier(workspaceId, 'workspaceId'))
  }

  get managedBrokerStarted(): boolean { return this.managed.started }
  get managedDispatchAttempted(): boolean { return this.managed.attempted }
  getManagedActiveCount(): number { return this.managed.getActiveCount() }

  setCommandRouter(router: AttachedCommandDispatchPort | undefined): void {
    this.attached.setCommandRouter(router)
  }

  beginShutdown(): void {
    this.disposed = true
    this.router.beginShutdown()
    this.attached.beginShutdown()
  }

  getActiveCount(): number {
    return this.router.getActiveCount() + this.attached.getActiveCount() + this.unproven.size
  }

  async dispose(): Promise<void> {
    this.beginShutdown()
    this.views.dispose()
    await this.hostTabs?.dispose()
    await this.sessions.closeAll()
    const results = await Promise.allSettled([
      this.router.shutdown(),
      this.attached.shutdown(),
      this.managed.close()
    ])
    const errors = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected').map((result) => result.reason)
    if (this.unproven.size) {
      errors.push(Object.assign(new Error('Attached browser guests were not acknowledged closed'), {
        code: 'profile_busy',
        details: { unprovenRegistrations: this.unproven.size }
      }))
    }
    if (errors.length) throw new AggregateError(errors, 'Failed to dispose profile browser services')
  }

  /** Native/workflow tool hook. Context and policy are trusted host inputs. */
  async dispatch(context: BrowserToolContext, name: BrowserAutomationTool, args: unknown): Promise<BrowserToolResult> {
    this.assertActive()
    try {
      const lent = this.lentCall(context, name, args)
      if (lent) return await lent
      await this.requestAccess(context.execution, context.signal)
      // A run of a pilot owner's thread uses the host browser's tabs (its run grant and the turn's policy decide each call).
      if (this.hostTools && hostGrantKey(context.execution) && this.hostOwnerOf(context.execution.threadId)) return await this.hostTools.invoke(name, args, context)
      const target = this.resolveTarget(context)
      // While a subagent holds one of the thread's in-app sessions, the thread opens none: the window would reopen the
      // lent session on whichever of the thread's tabs it now drives.
      if (name === 'browser_open' && target.backend === 'electron-attached') {
        for (const record of this.sessions.listThreadSessions({ profileId: this.options.profileId, threadId: context.execution.threadId })) {
          if (record.backend === 'electron-attached') this.sessions.assertNotLent(context.execution, record.id)
        }
      }
      const signal = context.signal
      const invoke = (held?: AbortSignal): Promise<BrowserToolResult> => this.tools.invoke(name, args, { ...context, target, signal: held ? (signal ? AbortSignal.any([signal, held]) : held) : signal })
      // A thread agent's browser without a window: the person's view of it follows the call, and a hold refuses what acts.
      return await (target.backend === 'managed-chromium' ? this.views.agentCall({ ...context, target }, name, args, invoke) : invoke())
    } catch (error) {
      if (error instanceof BrowserAutomationError) {
        return { ok: false, error: { code: error.code, message: error.message, ...(error.details ? { details: error.details } : {}) } }
      }
      throw error
    }
  }

  /**
   * The target of a subagent's call on its parent's session (the runtime's `borrowedTarget`): `browser_tabs` take or
   * hand_back (the session it names, else the one it would take or holds), or any call naming a session lent to the
   * caller. Undefined for every other call, which goes on as before.
   */
  borrowedTarget(execution: ExecutionContext, name: BrowserAutomationTool, args: unknown): BrowserToolContext['target'] {
    if (execution.profileId !== this.options.profileId || this.hostAdmits(execution)) return undefined
    const params = args && typeof args === 'object' && !Array.isArray(args) ? args as Record<string, unknown> : {}
    const operation = name === 'browser_tabs' ? params.operation : undefined
    const named = typeof params.sessionId === 'string' ? params.sessionId : undefined
    if (operation === 'take' || operation === 'hand_back') {
      const parent = this.options.helperParent?.(execution.threadId)?.parentThreadId
      const sessionId = named ?? (operation === 'take' ? (parent ? this.sessions.newestLendable(parent) : undefined) : this.sessions.lentSessions(execution.threadId)[0])
      // Take and hand back reach no page through the target; one that finds no session says so itself.
      return (sessionId ? this.sessionTarget(sessionId) : undefined) ?? { backend: 'managed-chromium' }
    }
    if (!named || this.sessions.lentTo(named)?.threadId !== execution.threadId) return undefined
    // A lent in-app session whose tab went away answers that itself: the caller still asks for no tab of its own.
    return this.sessionTarget(named) ?? { backend: 'managed-chromium' }
  }

  /** Where a session's calls go: its in-app tab, or the managed browser. */
  private sessionTarget(sessionId: string): BrowserToolContext['target'] {
    const backend = this.sessions.backendOf(sessionId)
    if (backend === 'managed-chromium') return { backend }
    const binding = backend === 'electron-attached' ? this.attached.bindingForSession(sessionId) : undefined
    return binding ? { backend: 'electron-attached', uiTabId: binding.uiTabId } : undefined
  }

  /**
   * A subagent's call on its parent's session (`browser_tabs` `take`, `hand_back`, or a call naming a session lent to
   * it): it needs no tab of its own, so none is asked for. It goes to the session as the parent's calls do: through the
   * same in-app tab, or, on the managed browser, in the turn of the person's view of the parent's browser, so a person
   * holding that browser holds the subagent off as they hold the parent. Undefined for every other call.
   */
  private lentCall(context: BrowserToolContext, name: BrowserAutomationTool, args: unknown): Promise<BrowserToolResult> | undefined {
    if (this.hostTools && hostGrantKey(context.execution) && this.hostOwnerOf(context.execution.threadId)) return undefined
    const params = args && typeof args === 'object' && !Array.isArray(args) ? args as Record<string, unknown> : {}
    const operation = name === 'browser_tabs' ? params.operation : undefined
    if (operation === 'take' || operation === 'hand_back') return this.tools.invoke(name, args, context)
    const sessionId = typeof params.sessionId === 'string' ? params.sessionId : undefined
    const loan = sessionId ? this.sessions.lentTo(sessionId) : undefined
    if (!sessionId || !loan || loan.threadId !== context.execution.threadId) return undefined
    const owner = this.sessions.threadOf(sessionId)
    const backend = this.sessions.backendOf(sessionId)
    const invoke = (held?: AbortSignal): Promise<BrowserToolResult> => this.tools.invoke(name, args, { ...context, signal: held ? (context.signal ? AbortSignal.any([context.signal, held]) : held) : context.signal })
    if (backend !== 'managed-chromium' || !owner) return invoke()
    return this.views.agentCall({ ...context, target: { backend }, execution: { ...context.execution, threadId: owner } }, name, args, invoke)
  }

  /**
   * The in-app tabs agents wait for (`browser.tabRequests`): the window opens one for each. A window that asks while on
   * screen (`visible`) counts as open for a while (`windowPresent`). It also learns the deleted bots' partitions to erase.
   */
  tabRequestState(input: { visible?: boolean } = {}): BrowserTabRequests {
    if (input.visible) this.windowSeenAt = this.clock()
    const purges = this.pendingBotPurges()
    return {
      tabRequests: [...this.tabRequests.values()].map((request) => ({ requestId: request.requestId, threadId: request.threadId,
        ...(request.bot ? { bot: true as const, registeredTabs: this.botTabs(request.threadId).length } : {}) })),
      ...(purges.length ? { botPurges: [...purges] } : {})
    }
  }

  /**
   * A window's main process says the window is alive (`browser.windowPresence`), shown or not; `present: false` says it
   * is going. Its connection closing says so too (`revokeConnection`).
   */
  windowPresence(connectionId: string, present: boolean): void {
    if (present) this.windowsAlive.set(connectionId, this.clock())
    else this.windowsAlive.delete(connectionId)
  }

  /**
   * Whether a window of this profile is alive now, so an in-app tab can open and be used: a real window exists, whether
   * it is shown, hidden, minimized or covered, and its main process said so lately (`windowPresence`). A window of an
   * app without those reports counts while it asks for tab requests on screen (`browser.tabRequests`).
   */
  windowPresent(): boolean {
    const now = this.clock()
    for (const [connectionId, seenAt] of this.windowsAlive) {
      if (now - seenAt < BROWSER_WINDOW_PRESENCE_TTL_MS) return true
      this.windowsAlive.delete(connectionId)
    }
    return this.windowSeenAt !== undefined && now - this.windowSeenAt < BROWSER_WINDOW_SEEN_MS
  }

  /** The bot's in-app tabs registered now (in its own partition, bound to its home thread), oldest first. */
  botTabs(homeThreadId: string): string[] {
    return [...this.live.values()].filter((tab) => tab.botHomeThreadId === homeThreadId).map((tab) => tab.uiTabId)
  }

  /** The bot's in-app tabs registered now, oldest first, with what its window said of each (`setBotTab`). */
  botTabStates(homeThreadId: string): BotTabState[] {
    const front = this.botFront.get(homeThreadId)
    return [...this.live.values()].filter((tab) => tab.botHomeThreadId === homeThreadId)
      .map((tab) => ({ uiTabId: tab.uiTabId, front: tab.uiTabId === front, blank: tab.blank === true, kept: tab.kept === true, ...(tab.page ? { page: { ...tab.page } } : {}) }))
  }

  /** Calls `listener` with a bot's home thread when its in-app tabs change (`botTabStates` reads them); returns its removal. */
  onBotTabsChanged(listener: (homeThreadId: string) => void): () => void {
    this.botTabListeners.add(listener)
    return () => { this.botTabListeners.delete(listener) }
  }

  /**
   * Something about a thread's browser that a bot's list entry names changed outside a tab report (the person handed an
   * in-app tab back to its agent): told as a change of the bot's tabs when the thread is a bot's home thread.
   */
  threadBrowserChanged(threadId: string): void {
    if (this.isBotHome(threadId)) this.botTabsChanged(threadId)
  }

  private botTabsChanged(homeThreadId: string | undefined): void {
    if (homeThreadId === undefined) return
    for (const listener of [...this.botTabListeners]) {
      try {
        listener(homeThreadId)
      } catch {
        // A listener never undoes the window's report.
      }
    }
  }

  /**
   * The window says what a bot's tab shows (`blank`: no page yet) and who has it (`kept`: its owner took it back from the
   * bot, so the bot's runs leave it alone). Taking it back ends the bot's sessions on it, as when it closes: the bot's
   * next `browser_open` uses another tab. A tab that is not a bot's is refused.
   */
  setBotTab(params: { uiTabId: string; blank?: boolean; kept?: boolean; page?: BrowserAttachmentBotPage }, owner: BrowserAttachmentOwner): { ok: true } {
    this.assertActive()
    const uiTabId = requireIdentifier(params.uiTabId, 'uiTabId')
    const live = this.liveByUiTab(uiTabId)
    if (!live) return { ok: true }
    if (live.connectionId !== owner.connectionId || live.profileId !== owner.profileId || live.profileEpoch !== owner.profileEpoch) {
      throw new BrowserAutomationError({ code: 'policy_denied', message: 'This in-app tab is registered to another GUI connection' })
    }
    if (live.botHomeThreadId === undefined) throw new BrowserAutomationError({ code: 'invalid_action', message: 'Only a bot\'s tab is shared with it' })
    const next: LiveAttachment = { ...live }
    if (params.blank !== undefined) next.blank = params.blank
    if (params.kept !== undefined) next.kept = params.kept
    if (params.page !== undefined) next.page = { title: params.page.title, site: params.page.site }
    this.live.set(next.registrationId, next)
    if (next.kept && !live.kept) {
      for (const sessionId of this.attached.sessionsOnUiTab(uiTabId)) {
        this.sessions.markEnded(sessionId)
        this.attached.forgetSession(sessionId)
      }
    }
    // Only a real change is told: a page reported again unchanged sends the bots list nothing.
    if (next.blank !== live.blank || next.kept !== live.kept || JSON.stringify(next.page ?? null) !== JSON.stringify(live.page ?? null)) this.botTabsChanged(next.botHomeThreadId)
    return { ok: true }
  }

  /**
   * A bot tab for one run: `pick` chooses among the bot's registered tabs (one no other run drives). With none, the
   * window is asked for a new one in the bot's partition, under `key` (one request per run), until `pick` finds one.
   */
  async waitForBotTab(homeThreadId: string, key: string, pick: () => string | undefined, signal?: AbortSignal): Promise<string> {
    this.assertActive()
    const found = pick()
    if (found) return found
    let chosen: string | undefined
    await this.waitForTab(`bot:${key}`, { threadId: homeThreadId, bot: true }, () => (chosen = pick()) !== undefined, signal)
    return chosen!
  }

  /**
   * A deleted bot's in-app sign-ins and site data go: its partition waits here (on disk, so a restart keeps it) until a
   * window's main process says it erased it (`botPurged`).
   */
  queueBotPurge(homeThreadId: string): void {
    const partition = botBrowserPartition(this.options.profileId, homeThreadId)
    if (!partition) return
    const purges = this.pendingBotPurges()
    if (purges.includes(partition)) return
    // Kept only once it is on disk: a failed write throws, and the next try writes it again.
    this.writeBotPurges([...purges, partition])
  }

  /** The window erased a deleted bot's partition: it is no longer asked to. */
  botPurged(partition: string): boolean {
    if (!botPartitionHomeThread(this.options.profileId, partition)) return false
    const purges = this.pendingBotPurges()
    const index = purges.indexOf(partition)
    if (index < 0) return false
    this.writeBotPurges(purges.filter((item) => item !== partition))
    return true
  }

  private pendingBotPurges(): string[] {
    if (this.botPurges) return this.botPurges
    let read: unknown
    try { read = JSON.parse(readFileSync(join(this.options.profileRoot, BOT_PURGES_FILE), 'utf8')) } catch { read = [] }
    this.botPurges = Array.isArray(read) ? read.filter((item): item is string => !!botPartitionHomeThread(this.options.profileId, item)) : []
    return this.botPurges
  }

  /** Saves the list, then keeps it in memory; throws when it could not be saved. */
  private writeBotPurges(purges: string[]): void {
    const file = join(this.options.profileRoot, BOT_PURGES_FILE)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(`${file}.tmp`, JSON.stringify(purges), 'utf8')
    renameSync(`${file}.tmp`, file)
    this.botPurges = purges
  }

  private clock(): number {
    return (this.options.tabWait?.now ?? Date.now)()
  }

  /**
   * A thread agent's way into the in-app browser: no question to the person (the tree's grant is the permission), only
   * a tab of its thread, which the window opens when it has none.
   */
  async requestAccess(context: ExecutionContext, signal?: AbortSignal): Promise<'already-allowed'> {
    this.assertActive()
    if (context.profileId !== this.options.profileId) throw new BrowserAutomationError({ code: 'profile_mismatch', message: 'Browser context belongs to another profile' })
    if (context.source !== 'gui') return 'already-allowed'
    // A turn of a host browser pilot thread uses the host's tabs: no window's tab is asked for or waited on.
    if (this.hostAdmits(context)) return 'already-allowed'
    await this.waitForAttachedTab(context, signal)
    return 'already-allowed'
  }

  private async waitForAttachedTab(context: ExecutionContext, signal?: AbortSignal): Promise<void> {
    const threadId = context.threadId
    if (this.targetFor(context)) return
    // An agent that only reads pages holds no tab lease, so it gets no tab of its own (docs/plans/tool-api.md §2.6 "Tabs").
    if (context.browserGrant && !context.browserGrant.lease && !mayTakeFreeTab(context))
      throw new BrowserAutomationError({ code: 'setup_required', message: 'This agent only reads pages and has no browser tab of its own. Its parent can open pages.' })
    await this.waitForTab(threadId, { threadId, ...(this.isBotHome(threadId) ? { bot: true as const } : {}) }, () => this.targetFor(context) !== undefined, signal)
  }

  /** Asks the window for a tab under `key` until `ready`, the call's end or the wait's limit. */
  private async waitForTab(key: string, entry: { threadId: string; bot?: true }, ready: () => boolean, signal?: AbortSignal): Promise<void> {
    const request = this.tabRequests.get(key) ?? { requestId: randomUUID(), ...entry, waiters: 0 }
    request.waiters++
    this.tabRequests.set(key, request)
    const wait = this.options.tabWait ?? {}
    const now = wait.now ?? Date.now
    const pause = wait.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
    const deadline = now() + (wait.timeoutMs ?? 30_000)
    try {
      while (true) {
        this.assertActive()
        if (signal?.aborted) throw new BrowserAutomationError({ code: 'cancelled', message: 'Opening the in-app browser was cancelled' })
        if (ready()) return
        if (now() >= deadline) throw new BrowserAutomationError({ code: 'setup_required', message: 'The in-app browser did not connect in time. Keep the Mousse window open and retry.' })
        await pause(wait.pollMs ?? 100)
      }
    } finally {
      if (--request.waiters === 0) this.tabRequests.delete(key)
    }
  }


  resolveTarget(context: BrowserToolContext): NonNullable<BrowserToolContext['target']> {
    this.assertActive()
    if (context.execution.profileId !== this.options.profileId) {
      throw new BrowserAutomationError({ code: 'profile_mismatch', message: 'Browser context belongs to another profile' })
    }
    if (context.target) {
      if (context.target.backend === 'electron-attached') {
        const tab = this.liveByUiTab(context.target.uiTabId)
        if (tab) this.assertBotBinding(tab, context.execution.threadId)
      }
      if (context.execution.source === 'gui' && context.target.backend === 'electron-attached') {
        const selected = this.targetFor(context.execution)
        if (!selected || selected.uiTabId !== context.target.uiTabId) {
          throw new BrowserAutomationError({ code: 'setup_required', message: 'Host attached target does not match the selected in-app tab' })
        }
      }
      return context.target
    }
    if (context.execution.source === 'gui') {
      const selected = this.targetFor(context.execution)
      if (!selected) throw new BrowserAutomationError({ code: 'setup_required', message: 'Select an in-app browser tab or an explicit managed session before running browser tools' })
      return selected
    }
    return { backend: 'managed-chromium' }
  }

  /**
   * The in-app tab a run drives: its thread's own, or, for the agent at the root of its tree only, a free tab. A subagent,
   * and a run with no tree grant, never takes a free tab (docs/plans/tool-api.md §2.6 "Tabs"): it waits for one opened
   * for its own thread.
   */
  targetFor(execution: ExecutionContext): BrowserSelectedTarget | undefined {
    return this.selectedTarget(execution.threadId, { borrow: mayTakeFreeTab(execution) })
  }

  selectedTarget(threadId: string, options: { borrow?: boolean } = {}): BrowserSelectedTarget | undefined {
    // A bot never borrows: its runs use only tabs in its own session.
    if (this.isBotHome(threadId)) options = { ...options, borrow: false }
    let uiTabId = this.selectedByThread.get(threadId)
    // A run that may not borrow never inherits a shared tab another run of its thread borrowed: it needs the thread's own.
    const cached = uiTabId ? this.liveByUiTab(uiTabId) : undefined
    if (uiTabId && options.borrow === false && cached?.borrowed && cached.threadId !== threadId) {
      const own = [...this.live.values()].find((tab) => tab.threadId === threadId && (!tab.selectedThreadId || tab.selectedThreadId === threadId))
      if (!own) return undefined
      const borrowed = this.liveByUiTab(uiTabId)
      if (borrowed?.selectedThreadId === threadId) {
        const { selectedThreadId: _released, borrowed: _borrowed, ...released } = borrowed
        this.live.set(borrowed.registrationId, released)
      }
      this.selectedByThread.delete(threadId)
      uiTabId = undefined
    }
    if (!uiTabId) {
      // The thread's own tab wins over a tab shared by every thread.
      const free = [...this.live.values()].filter((tab) => (!tab.selectedThreadId || tab.selectedThreadId === threadId) && (!tab.threadId || tab.threadId === threadId)
        && (tab.botHomeThreadId === undefined || tab.botHomeThreadId === threadId))
      const available = free.find((tab) => tab.threadId === threadId) ?? (options.borrow === false ? undefined : free[0])
      if (available) {
        available.selectedThreadId = threadId
        available.borrowed = available.threadId !== threadId
        this.selectedByThread.set(threadId, available.uiTabId)
        uiTabId = available.uiTabId
      }
    }
    if (!uiTabId) return undefined
    const live = this.liveByUiTab(uiTabId)
    if (!live || live.selectedThreadId !== threadId || !this.botBindingAllows(live, threadId)) {
      this.selectedByThread.delete(threadId)
      return undefined
    }
    return { backend: 'electron-attached', uiTabId }
  }

  /** A bot's thread is one with the bot's own tab registered, or one the profile names a bot's home. */
  private isBotHome(threadId: string): boolean {
    if (this.options.isBotHomeThread?.(threadId)) return true
    for (const tab of this.live.values()) if (tab.botHomeThreadId === threadId) return true
    return false
  }

  /** A bot's tab only for its home thread, and a bot's thread only on its own tabs. */
  private botBindingAllows(tab: LiveAttachment, threadId: string): boolean {
    if (tab.botHomeThreadId !== undefined) return tab.botHomeThreadId === threadId
    return !this.isBotHome(threadId)
  }

  private assertBotBinding(tab: LiveAttachment, threadId: string): void {
    if (this.botBindingAllows(tab, threadId)) return
    throw new BrowserAutomationError({
      code: 'policy_denied',
      message: tab.botHomeThreadId !== undefined ? 'This in-app tab belongs to a bot' : 'A bot uses only its own browser tabs'
    })
  }

  listPublicSessions(threadId: string): BrowserSessionPublicRecord[] {
    this.assertActive()
    requireIdentifier(threadId, 'threadId')
    if (!this.options.threadExists(threadId)) throw new BrowserAutomationError({ code: 'invalid_action', message: 'Thread does not belong to this profile' })
    return this.sessions.listThreadSessions({ profileId: this.options.profileId, threadId }).map(publicSession)
  }

  registerAttachment(params: {
    registrationId: string
    registrationEpoch: number
    closureToken: string
    uiTabId: string
    threadId?: string
    botHomeThreadId?: string
  }, owner: BrowserAttachmentOwner): BrowserAttachmentRegisterResult {
    this.assertActive()
    if (owner.profileId !== this.options.profileId) throw new BrowserAutomationError({ code: 'profile_mismatch', message: 'Attachment profile does not match the bound profile' })
    const registrationId = requireUuid(params.registrationId, 'registrationId')
    const registrationEpoch = requireEpoch(params.registrationEpoch, 'registrationEpoch')
    if (!CLOSURE_TOKEN.test(params.closureToken)) throw new BrowserAutomationError({ code: 'invalid_action', message: 'Invalid closureToken' })
    const uiTabId = requireIdentifier(params.uiTabId, 'uiTabId')
    const threadId = params.threadId === undefined ? undefined : requireIdentifier(params.threadId, 'threadId')
    if (threadId !== undefined && !this.options.threadExists(threadId)) throw new BrowserAutomationError({ code: 'invalid_action', message: 'Thread does not belong to this profile' })
    const botHomeThreadId = params.botHomeThreadId === undefined ? undefined : requireIdentifier(params.botHomeThreadId, 'botHomeThreadId')
    if (botHomeThreadId !== undefined && threadId !== botHomeThreadId) {
      throw new BrowserAutomationError({ code: 'policy_denied', message: 'A bot\'s browser tab registers only in its home thread' })
    }
    const existingTab = this.liveByUiTab(uiTabId)
    if (existingTab && existingTab.connectionId !== owner.connectionId) {
      throw new BrowserAutomationError({ code: 'policy_denied', message: 'This in-app tab is registered to another GUI connection' })
    }
    const existingId = this.live.get(registrationId)
    if (existingId && existingId.connectionId !== owner.connectionId) {
      throw new BrowserAutomationError({ code: 'policy_denied', message: 'This browser registration belongs to another GUI connection' })
    }
    const existingPending = this.unproven.get(registrationId)
    if (existingPending) {
      const exactReplay = existingId
        && existingId.registrationEpoch === registrationEpoch
        && existingId.uiTabId === uiTabId
        && existingId.threadId === threadId
        && existingId.botHomeThreadId === botHomeThreadId
        && existingId.connectionId === owner.connectionId
        && existingId.profileEpoch === owner.profileEpoch
        && safeTokenEqual(existingPending.tokenHash, params.closureToken)
      if (!exactReplay) {
        throw new BrowserAutomationError({ code: 'policy_denied', message: 'This browser registration identity is already awaiting closure proof' })
      }
      return {
        uiTabId,
        registrationId,
        registrationEpoch,
        profileId: owner.profileId,
        profileEpoch: owner.profileEpoch,
        closureToken: params.closureToken,
        artifactRoot: this.workerArtifactRoot
      }
    }
    const connectionIds = this.byConnection.get(owner.connectionId) ?? new Set<string>()
    const replacing = existingTab?.registrationId ?? existingId?.registrationId
    if (!replacing && connectionIds.size >= MAX_BROWSER_ATTACHMENTS_PER_CONNECTION) {
      throw new BrowserAutomationError({ code: 'invalid_action', message: 'Too many attached browser tabs on this window' })
    }
    if (!replacing && this.unproven.size >= MAX_BROWSER_ATTACHMENTS_PER_PROFILE) {
      throw new BrowserAutomationError({ code: 'invalid_action', message: 'Too many attached browser tabs on this profile' })
    }
    if (existingTab) this.replaceLive(existingTab)
    if (existingId && existingId.registrationId !== existingTab?.registrationId) this.replaceLive(existingId)
    const record: LiveAttachment = {
      registrationId,
      registrationEpoch,
      uiTabId,
      connectionId: owner.connectionId,
      profileId: owner.profileId,
      profileEpoch: owner.profileEpoch,
      ...(threadId === undefined ? {} : { threadId }),
      // A bot's tab is its home thread's alone: always selected for it, so each of the bot's runs may open its own.
      ...(botHomeThreadId === undefined ? {} : { botHomeThreadId, selectedThreadId: botHomeThreadId })
    }
    this.live.set(registrationId, record)
    this.byUiTab.set(uiTabId, registrationId)
    const owned = this.byConnection.get(owner.connectionId) ?? new Set<string>()
    owned.add(registrationId)
    this.byConnection.set(owner.connectionId, owned)
    this.unproven.set(registrationId, {
      registrationEpoch,
      connectionId: owner.connectionId,
      profileId: owner.profileId,
      profileEpoch: owner.profileEpoch,
      tokenHash: tokenHash(params.closureToken),
      disconnected: false
    })
    this.botTabsChanged(botHomeThreadId)
    return {
      uiTabId,
      registrationId,
      registrationEpoch,
      profileId: owner.profileId,
      profileEpoch: owner.profileEpoch,
      closureToken: params.closureToken,
      artifactRoot: this.workerArtifactRoot
    }
  }

  unregisterAttachment(params: { registrationId: string; registrationEpoch: number }, owner: BrowserAttachmentOwner): { unregistered: true } {
    this.assertActive()
    const registrationId = requireUuid(params.registrationId, 'registrationId')
    const registrationEpoch = requireEpoch(params.registrationEpoch, 'registrationEpoch')
    const live = this.live.get(registrationId)
    if (live) {
      if (live.connectionId !== owner.connectionId || live.profileId !== owner.profileId || live.profileEpoch !== owner.profileEpoch) {
        throw new BrowserAutomationError({ code: 'policy_denied', message: 'Only the owning GUI connection can unregister this tab' })
      }
      if (live.registrationEpoch !== registrationEpoch) throw new BrowserAutomationError({ code: 'invalid_action', message: 'Attached registration epoch does not match' })
      this.revokeLive(live)
    } else {
      const pending = this.unproven.get(registrationId)
      if (!pending || pending.registrationEpoch !== registrationEpoch) {
        throw new BrowserAutomationError({ code: 'session_closed', message: 'Attached browser registration is not current' })
      }
      if (pending.connectionId !== owner.connectionId || pending.profileId !== owner.profileId || pending.profileEpoch !== owner.profileEpoch) {
        throw new BrowserAutomationError({ code: 'policy_denied', message: 'Only the owning GUI connection can unregister this tab' })
      }
    }
    this.unproven.delete(registrationId)
    return { unregistered: true }
  }

  selectAttachment(params: { uiTabId: string; threadId: string }, owner: BrowserAttachmentOwner): BrowserSelectedTarget {
    this.assertActive()
    const uiTabId = requireIdentifier(params.uiTabId, 'uiTabId')
    const threadId = requireIdentifier(params.threadId, 'threadId')
    if (!this.options.threadExists(threadId)) throw new BrowserAutomationError({ code: 'invalid_action', message: 'Thread does not belong to this profile' })
    const live = this.liveByUiTab(uiTabId)
    if (!live) throw new BrowserAutomationError({ code: 'setup_required', message: 'The selected in-app browser is not connected' })
    if (live.connectionId !== owner.connectionId || live.profileId !== owner.profileId || live.profileEpoch !== owner.profileEpoch) {
      throw new BrowserAutomationError({ code: 'policy_denied', message: 'This in-app tab is registered to another GUI connection' })
    }
    if (live.selectedThreadId !== undefined && live.selectedThreadId !== threadId) {
      throw new BrowserAutomationError({ code: 'invalid_action', message: 'This in-app tab is already bound to another thread' })
    }
    this.assertBotBinding(live, threadId)
    if (live.threadId !== undefined && live.threadId !== threadId) {
      throw new BrowserAutomationError({ code: 'invalid_action', message: 'This in-app tab is already bound to another thread' })
    }
    const current = this.selectedByThread.get(threadId)
    if (current && current !== uiTabId) this.selectedByThread.delete(threadId)
    const { borrowed: _borrowed, ...chosen } = live
    const selected: LiveAttachment = { ...chosen, selectedThreadId: threadId }
    this.live.set(selected.registrationId, selected)
    this.selectedByThread.set(threadId, uiTabId)
    // A bot's tab the window shows in front of its list: the one the bot's next run uses first (`BotTabs.tabFor`).
    if (live.botHomeThreadId === threadId && this.botFront.get(threadId) !== uiTabId) {
      this.botFront.set(threadId, uiTabId)
      this.botTabsChanged(threadId)
    }
    return { backend: 'electron-attached', uiTabId }
  }

  /**
   * The window moved an in-app tab to another thread (`threadId`), or kept it in every thread (none). A thread that had
   * it selected loses it, so its agent's next `browser_open` asks for a tab of its own; its sessions that ran through
   * the tab end (the window already ended them). The new thread's agent finds the tab as its own.
   */
  setAttachmentOwner(params: { uiTabId: string; threadId?: string }, owner: BrowserAttachmentOwner): { ok: true } {
    this.assertActive()
    const uiTabId = requireIdentifier(params.uiTabId, 'uiTabId')
    const threadId = params.threadId === undefined ? undefined : requireIdentifier(params.threadId, 'threadId')
    if (threadId !== undefined && !this.options.threadExists(threadId)) throw new BrowserAutomationError({ code: 'invalid_action', message: 'Thread does not belong to this profile' })
    const live = this.liveByUiTab(uiTabId)
    if (!live) return { ok: true }
    if (live.connectionId !== owner.connectionId || live.profileId !== owner.profileId || live.profileEpoch !== owner.profileEpoch) {
      throw new BrowserAutomationError({ code: 'policy_denied', message: 'This in-app tab is registered to another GUI connection' })
    }
    if (live.botHomeThreadId !== undefined && threadId !== live.botHomeThreadId) {
      throw new BrowserAutomationError({ code: 'policy_denied', message: 'A bot\'s browser tab stays in its home thread' })
    }
    const next: LiveAttachment = { ...live }
    if (threadId === undefined) delete next.threadId
    else next.threadId = threadId
    if (threadId !== undefined && live.selectedThreadId !== undefined && live.selectedThreadId !== threadId) {
      if (this.selectedByThread.get(live.selectedThreadId) === uiTabId) this.selectedByThread.delete(live.selectedThreadId)
      delete next.selectedThreadId
    }
    this.live.set(next.registrationId, next)
    if (threadId !== undefined) {
      for (const sessionId of this.attached.sessionsOnUiTab(uiTabId)) {
        if (this.sessions.threadOf(sessionId) === threadId) continue
        this.sessions.markEnded(sessionId)
        this.attached.forgetSession(sessionId)
      }
    }
    return { ok: true }
  }

  /** Connection close/rebind: revoke dispatch and selection. Guest-close proof stays with unregister/ack. */
  revokeConnection(connectionId: string): void {
    this.windowsAlive.delete(connectionId)
    const owned = [...(this.byConnection.get(connectionId) ?? [])]
    for (const registrationId of owned) {
      const live = this.live.get(registrationId)
      if (live) this.revokeLive(live)
    }
    for (const pending of this.unproven.values()) {
      if (pending.connectionId === connectionId) pending.disconnected = true
    }
    this.attached.forgetConnection(connectionId)
  }

  pendingAttachedGuestAcks(): ReadonlyArray<{ registrationId: string; registrationEpoch: number }> {
    return [...this.unproven.entries()].map(([registrationId, pending]) => ({ registrationId, registrationEpoch: pending.registrationEpoch }))
  }

  /**
   * Trusted host acknowledgement that Electron main actually closed the guest.
   * Empty transport counts are not this proof.
   */
  acknowledgeAttachedGuestClosed(
    input: { registrationId: string; registrationEpoch: number; closureToken: string },
    owner: BrowserAttachmentOwner
  ): { ok: true } {
    const registrationId = requireUuid(input.registrationId, 'registrationId')
    const registrationEpoch = requireEpoch(input.registrationEpoch, 'registrationEpoch')
    if (owner.profileId !== this.options.profileId) {
      throw new BrowserAutomationError({ code: 'profile_mismatch', message: 'Attachment profile does not match the bound profile' })
    }
    const pending = this.unproven.get(registrationId)
    if (!pending || pending.registrationEpoch !== registrationEpoch) {
      throw new BrowserAutomationError({ code: 'session_closed', message: 'Attached browser registration is not current' })
    }
    if (!pending.disconnected || (pending.connectionId === owner.connectionId && pending.profileEpoch === owner.profileEpoch)) {
      throw new BrowserAutomationError({ code: 'policy_denied', message: 'The original browser connection must be disconnected before closure acknowledgement' })
    }
    if (pending.profileId !== owner.profileId || !safeTokenEqual(pending.tokenHash, input.closureToken)) {
      throw new BrowserAutomationError({ code: 'policy_denied', message: 'Invalid attached browser closure proof' })
    }
    const live = this.live.get(registrationId)
    if (live) this.revokeLive(live)
    this.unproven.delete(registrationId)
    return { ok: true }
  }

  attachmentOwnerForSession(sessionId: string): { connectionId: string; uiTabId: string } | undefined {
    const binding = this.attached.bindingForSession(sessionId)
    if (!binding) return undefined
    const live = this.live.get(binding.registrationId)
    if (!live || live.registrationEpoch !== binding.registrationEpoch || live.connectionId !== binding.connectionId) return undefined
    return { connectionId: live.connectionId, uiTabId: live.uiTabId }
  }

  private liveByUiTab(uiTabId: string): LiveAttachment | undefined {
    const id = this.byUiTab.get(uiTabId)
    return id ? this.live.get(id) : undefined
  }

  private replaceLive(existing: LiveAttachment): void {
    this.revokeLive(existing)
  }

  private revokeLive(existing: LiveAttachment): void {
    this.live.delete(existing.registrationId)
    if (this.byUiTab.get(existing.uiTabId) === existing.registrationId) this.byUiTab.delete(existing.uiTabId)
    const owned = this.byConnection.get(existing.connectionId)
    if (owned) {
      owned.delete(existing.registrationId)
      if (!owned.size) this.byConnection.delete(existing.connectionId)
    }
    if (existing.selectedThreadId && this.selectedByThread.get(existing.selectedThreadId) === existing.uiTabId) {
      this.selectedByThread.delete(existing.selectedThreadId)
    }
    this.attached.forgetRegistration(existing.registrationId)
    this.botTabsChanged(existing.botHomeThreadId)
  }

  private createManagedBroker(): BrowserBroker {
    return new BrowserBroker({
      profileRoot: this.options.profileRoot,
      browserRoot: this.options.installationBrowserRoot,
      artifactRoot: this.options.workerArtifactRoot,
      policy: createAllowHttpPolicy(),
      ...(this.options.workerModulePath ? { workerModulePath: this.options.workerModulePath } : {})
    })
  }

  private assertActive(): void {
    if (this.disposed) throw new BrowserAutomationError({ code: 'session_closed', message: 'Profile browser services are stopped' })
  }
}

class LazyManagedBrowserBackend implements BrowserBackendPort {
  private broker: BrowserBackendPort | null = null
  attempted = false
  private closeOperation?: Promise<void>
  constructor(private readonly create: () => BrowserBackendPort, private readonly admitLaunch?: () => Promise<{ release(): void }>) {}
  get started(): boolean { return this.broker !== null }
  getActiveCount(): number {
    return this.broker && 'getActiveCount' in this.broker && typeof this.broker.getActiveCount === 'function'
      ? this.broker.getActiveCount() as number : 0
  }
  async call(request: Parameters<BrowserBackendPort['call']>[0], options?: Parameters<BrowserBackendPort['call']>[1]) {
    this.attempted = true
    const admission = request.method === 'session.open' ? await this.admitLaunch?.() : undefined
    try {
      if (options?.signal?.aborted) throw new BrowserAutomationError({ code: 'cancelled', message: 'Managed browser launch was cancelled' })
      if (!this.broker) this.broker = this.create()
      return await this.broker.call(request, options)
    } finally { admission?.release() }
  }
  async close(): Promise<void> {
    if (this.closeOperation) return this.closeOperation
    const broker = this.broker
    if (!broker || !('close' in broker) || typeof broker.close !== 'function') return
    const close = broker.close.bind(broker)
    const operation = (async () => {
      await close()
      if (this.broker === broker) this.broker = null
    })()
    this.closeOperation = operation
    try { await operation }
    finally { if (this.closeOperation === operation) this.closeOperation = undefined }
  }
}

/**
 * Only the agent at the root of a tree a person started may take a free in-app tab: the tree's grant is what lets it use
 * the browser unasked. A run with no grant (an editor try-run, a workflow the app started) asks nothing either, so it
 * never takes a tab it did not get: it waits for one the window opens for its own thread.
 */
function mayTakeFreeTab(execution: ExecutionContext): boolean {
  return execution.browserGrant?.rootThreadId === execution.threadId
}

function tokenHash(token: string): Buffer {
  return createHash('sha256').update(token, 'utf8').digest()
}

function safeTokenEqual(expectedHash: Buffer, token: string): boolean {
  const actual = tokenHash(token)
  return actual.byteLength === expectedHash.byteLength && timingSafeEqual(actual, expectedHash)
}
