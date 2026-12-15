import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { ensureWindowsBrowserSandboxAccess } from '../../shared/browser/windowsSandboxPermissions.mjs'
import type { BrowserObservation, BrowserSessionRecord, BrowserTab, BrowserWorkerRequest } from '../../shared/browser/types'
import type { BrowserNavigation } from '../../shared/browser/navigation'
import { launchManagedChrome, type LaunchedChrome } from '../cdp/launch'
import type { CdpCommandOptions, CdpConnection } from '../cdp/connection'
import { fail } from '../errors'
import { readWorkspaceLock, WorkspaceLock } from '../lifecycle/lock'
import { isProcessAlive } from '../lifecycle/process'
import { ephemeralUserDataDir, workspaceLockPath, workspaceUserDataDir } from '../lifecycle/paths'
import { optionalString, requiredId } from '../util'
import { ManagedSession, readTargetTitles, type SessionConfig } from './Session'

/** How long a page Chromium attached waits to be claimed by a lane before it is closed (Chromium's own first page). */
const UNCLAIMED_PAGE_MS = 10_000
/** Chromium starts without a window of its own (independent tabs only). */
export const NO_STARTUP_WINDOW = '--no-startup-window'
/** How many confirmed closes are remembered. */
const CONFIRMED_CLOSES = 256

/** What one session of the worker answers: a browser whose tabs share one control (`ManagedSession`), or this one. */
export interface WorkerSession {
  readonly id: string
  readonly profileId: string
  readonly workspaceId?: string
  readonly browserGone: boolean
  readonly firstNavigation: BrowserNavigation | undefined
  start(initialUrl?: string, signal?: AbortSignal): Promise<BrowserSessionRecord>
  observe(params: Record<string, unknown>): Promise<BrowserObservation>
  listTabs(): BrowserTab[]
  handle(method: BrowserWorkerRequest['method'], params: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> | unknown
  close(): Promise<void>
}

/**
 * One lane's view of the shared Chromium: commands go straight through; events arrive only for this lane's
 * targets and their sessions, routed by the owner (`IndependentSession.route`).
 */
class LaneCdp extends EventEmitter {
  constructor(private readonly real: CdpConnection) {
    super()
    this.setMaxListeners(0)
  }

  get connected(): boolean {
    return this.real.connected
  }

  send<T = unknown>(method: string, params?: Record<string, unknown>, options?: CdpCommandOptions): Promise<T> {
    return this.real.send<T>(method, params, options)
  }

  deliver(method: string, params: unknown, sessionId: string | undefined): void {
    this.emit('event', method, params, sessionId)
    this.emit(method, params, sessionId)
  }

  async close(): Promise<void> { /* the owner's connection stays */ }
}

interface Lane {
  session: ManagedSession
  cdp: LaneCdp
}

interface PendingTarget {
  sessionId?: string
  events: Array<[string, unknown, string | undefined]>
  timer: ReturnType<typeof setTimeout>
}

/**
 * A browser whose tabs are independent (`session.open` with `independentTabs: true`). One Chromium on one profile;
 * each tab opened by `tabs.new` is a window of its own, painting by itself, and a lane of its own (a `ManagedSession`
 * on the shared browser): its own control lease and generation, references, viewport, capture, input and in-flight
 * action. A person can hold and type in tab A while the agent acts in tab B: neither resizes, fences or invalidates
 * the other. Pages a tab's site opens (a pop-up, a link to a new tab) join the lane of the tab that opened them.
 *
 * Requests name their tab (`tabId`); without one they go to the tab last named. `control.release` finds its lane by
 * the lease it names. The session's id is shared by all lanes, so refs and requests keep their shape.
 */
export class IndependentSession implements WorkerSession {
  readonly id = 'sess_' + randomUUID()
  readonly profileId: string
  readonly persistent: boolean
  readonly workspaceId?: string
  readonly runId?: string
  readonly threadId?: string
  firstNavigation: BrowserNavigation | undefined
  private generation = 1
  private chrome: LaunchedChrome | null = null
  private lock: WorkspaceLock | null = null
  private userDataDir = ''
  private downloadDir = ''
  private readonly lanes = new Set<Lane>()
  private activeLane: Lane | null = null
  private readonly targetLane = new Map<string, Lane>()
  private readonly sessionLane = new Map<string, Lane>()
  private readonly pendingTargets = new Map<string, PendingTarget>()
  private readonly pendingSessions = new Map<string, string>()
  private readonly downloadLane = new Map<string, Lane>()
  private ended = false
  private closing = false
  private closed = false
  private closeWork: Promise<void> | null = null
  private readonly createdAt = new Date().toISOString()
  /** Each tab's lane and target, by tab id; rebuilt from the lanes only when a tab is not found in it. */
  private readonly tabIndex = new Map<string, { lane: Lane; targetId: string }>()
  /** Tabs whose page Chromium confirmed destroyed, the latest `CONFIRMED_CLOSES` (closing one again answers the same). */
  private readonly confirmedClosed = new Set<string>()
  /** Lanes a person holds: Chromium's clipboard refusal is the browser's, kept while any of them is held. */
  private readonly heldLanes = new Set<Lane>()
  /** Startup, aborted and joined by `close` so a browser that finishes launching late is still stopped. */
  private readonly startAbort = new AbortController()
  private startWork: Promise<unknown> | null = null

  constructor(private readonly config: Omit<SessionConfig, 'lane'>, options: { persistent: boolean; workspaceId?: string; runId?: string; threadId?: string }) {
    this.profileId = config.profileId
    this.persistent = options.persistent
    this.workspaceId = options.workspaceId
    this.runId = options.runId
    this.threadId = options.threadId
  }

  get browserGone(): boolean {
    return this.ended
  }

  /** The browser's process id while it runs (for checks). */
  get browserPid(): number | undefined {
    return this.chrome?.pid
  }

  start(initialUrl?: string, signal?: AbortSignal): Promise<BrowserSessionRecord> {
    if (this.closing || this.closed) fail('session_closed', 'Browser session is closed')
    const work = this.startOwned(initialUrl, signal ? AbortSignal.any([signal, this.startAbort.signal]) : this.startAbort.signal)
    this.startWork = work
    return work
  }

  private async startOwned(initialUrl: string | undefined, abort: AbortSignal): Promise<BrowserSessionRecord> {
    if (this.persistent) {
      if (!this.workspaceId) fail('invalid_action', 'Persistent sessions require a workspaceId')
      const lockPath = workspaceLockPath(this.config.browserRoot, this.profileId, this.workspaceId)
      const previous = readWorkspaceLock(lockPath)
      if (previous && previous.pid !== process.pid) this.generation = Math.max(this.generation, previous.generation + 1)
      this.lock = new WorkspaceLock(lockPath)
      this.lock.acquire(this.id, this.generation)
      this.userDataDir = workspaceUserDataDir(this.config.browserRoot, this.profileId, this.workspaceId)
    } else {
      this.userDataDir = ephemeralUserDataDir(this.config.browserRoot, this.profileId, this.id)
    }
    this.downloadDir = join(this.userDataDir, 'quarantine-downloads')
    mkdirSync(this.downloadDir, { recursive: true })
    this.clearDownloadQuarantine()
    ensureWindowsBrowserSandboxAccess(this.config.browserRoot, dirname(this.config.executablePath))
    const chrome = await launchManagedChrome({
      executablePath: this.config.executablePath,
      userDataDir: this.userDataDir,
      headless: true,
      browserVersion: this.config.browserVersion,
      automationMarkedPerPage: true,
      // No window of Chromium's own at start: every page is a lane's window, so the blank one only cost memory.
      extraArgs: [...new Set([...(this.config.chromeExtraArgs ?? []), NO_STARTUP_WINDOW])],
      signal: abort
    })
    // Kept even when close came meanwhile: close joins startup, then stops it.
    this.chrome = chrome
    if (this.closing || this.closed || abort.aborted) fail('cancelled', 'Session open cancelled')
    chrome.cdp.on('event', (method: string, params: unknown, sessionId?: string) => this.route(method, params, sessionId))
    chrome.cdp.on('disconnect', () => {
      if (this.chrome !== chrome || this.closing || this.closed) return
      this.ended = true
      for (const lane of this.lanes) lane.cdp.emit('disconnect')
    })
    // Chromium ended by itself: once its process is gone, the session lets go of its lock and profile too.
    chrome.process.once('exit', () => {
      if (this.chrome !== chrome || this.closing || this.closed) return
      this.ended = true
      for (const lane of this.lanes) lane.cdp.emit('disconnect')
      void this.close().catch(() => undefined)
    })
    await chrome.cdp.send('Target.setDiscoverTargets', { discover: true }, { signal: abort })
    await chrome.cdp.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }, { signal: abort })
    // Downloads are refused here for now: Chromium's download folder is the whole browser's, so a file could not be
    // told apart between tabs. A tab's download reads as cancelled (`download_failed`) to the action that started it.
    await chrome.cdp.send('Browser.setDownloadBehavior', { behavior: 'deny', eventsEnabled: true }, { signal: abort })
    const lane = await this.openLane(initialUrl, abort)
    this.firstNavigation = lane.session.firstNavigation
    return this.record()
  }

  record(): BrowserSessionRecord {
    const lane = this.liveActive()
    if (lane) return lane.session.record()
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
      lifecycle: this.closed ? 'closed' : this.ended ? 'disconnected' : 'agent-controlled',
      controlLeaseId: '',
      createdAt: this.createdAt,
      updatedAt: new Date().toISOString()
    }
  }

  listTabs(): BrowserTab[] {
    return [...this.lanes].flatMap((lane) => lane.session.listTabs())
  }

  observe(params: Record<string, unknown>): Promise<BrowserObservation> {
    return this.laneFor(params).session.observe(params)
  }

  async handle(method: BrowserWorkerRequest['method'], params: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
    if (method === 'session.close') return this.close()
    if (this.closing || this.closed) fail('session_closed', 'Browser session is closed')
    if (this.ended && method !== 'frame.stop') fail('worker_disconnected', 'The browser stopped')
    this.reapEmptyLanes()
    switch (method) {
      case 'tabs.list': {
        for (const lane of this.lanes) this.indexLane(lane)
        // A person's list reads the browser's titles once for every lane, not once per lane; nothing is kept after.
        const titles = params.viewer === true && this.chrome ? await readTargetTitles(this.chrome.cdp, signal) : undefined
        if (signal?.aborted) fail('cancelled', 'Browser session work cancelled')
        const lists = await Promise.all([...this.lanes].map(async (lane) => {
          let listed: { tabs: BrowserTab[] }
          if (params.viewer !== true) listed = await lane.session.handle('tabs.list', params, signal) as { tabs: BrowserTab[] }
          else {
            // A lane closing meanwhile shows no tabs rather than failing the whole list.
            try { listed = lane.session.viewerTabsWith(titles) } catch { return [] }
          }
          const record = lane.session.record()
          // Each tab says who holds it now, and the lease and generation its requests must carry.
          return listed.tabs.map((tab) => ({ ...tab, available: lane.session.tabAvailable(tab.id), lifecycle: record.lifecycle, controlLeaseId: record.controlLeaseId, generation: record.generation }))
        }))
        const active = this.liveActive()?.session.listTabs()[0]?.id ?? ''
        return params.viewer === true ? { tabs: lists.flat() } : { tabs: lists.flat(), activeTabId: active }
      }
      case 'tabs.new': {
        // Every new tab is a window and a lane of its own: the person's own one (`person`) is theirs from the start.
        const lane = await this.openLane(params.person === true ? undefined : optionalString(params.url, 8192), signal)
        const tab = lane.session.listTabs()[0]!
        if (params.person === true) {
          const taken = await lane.session.handle('control.take', { owner: 'human', tabId: tab.id, ...(params.chooser === true ? { chooser: true } : {}) }, signal) as Record<string, unknown>
          return { ...tab, ...taken }
        }
        const record = lane.session.record()
        return { ...tab, ...(lane.session.firstNavigation ? { navigation: lane.session.firstNavigation } : {}), controlLeaseId: record.controlLeaseId, generation: record.generation }
      }
      case 'tabs.close': {
        // Closed as a person would close it, its leave-page check included (`requestTabClose`); never forced.
        const tabId = requiredId(params.tabId)
        if (this.confirmedClosed.has(tabId)) return { closed: true }
        const lane = this.laneOfTab(tabId)
        if (!lane) {
          // Its lane lost it (detached) without Chromium destroying it: closed only once Chromium no longer lists it.
          const entry = this.tabIndex.get(tabId)
          if (!entry) fail('stale_ref', 'Unknown tab')
          const listed = await entry.lane.session.targetListed(entry.targetId)
          if (listed !== false) return { closed: false, reason: 'stalled' }
          this.confirmClosed(tabId)
          return { closed: true }
        }
        const result = await lane.session.requestTabClose(tabId, signal)
        if (!result.closed) return result
        this.confirmClosed(tabId)
        // The lane's last page: the lane goes with it; the browser stays, even with no tab left.
        if (lane.session.tabCount === 0 && !this.laneHasTargets(lane)) await this.closeLane(lane).catch(() => undefined)
        return result
      }
      case 'tabs.switch': {
        const lane = this.laneFor(params)
        this.activeLane = lane
        return lane.session.handle(method, params, signal)
      }
      case 'frame.stop':
        // A watch is named by its key alone: whichever lane has it stops it.
        for (const lane of this.lanes) lane.session.handle(method, params, signal)
        return { ok: true }
      case 'control.release': {
        const controlLeaseId = requiredId(params.controlLeaseId)
        const lane = [...this.lanes].find((entry) => entry.session.controlLeaseId === controlLeaseId)
        if (!lane) fail('stale_generation', 'Control lease does not match')
        return lane.session.handle(method, params, signal)
      }
      case 'control.take': {
        const lane = this.laneFor(params)
        const taken = await lane.session.handle(method, params, signal) as Record<string, unknown>
        return { ...taken, tabId: typeof params.tabId === 'string' ? params.tabId : lane.session.listTabs()[0]?.id }
      }
      default: {
        const lane = this.laneFor(params)
        if (typeof params.tabId === 'string') this.activeLane = lane
        return lane.session.handle(method, params, signal)
      }
    }
  }

  close(): Promise<void> {
    if (this.closeWork) return this.closeWork
    if (this.closed) return Promise.resolve()
    this.closing = true
    this.closeWork = this.closeOwned().finally(() => {
      if (!this.closed) this.closeWork = null
    })
    return this.closeWork
  }

  private async closeOwned(): Promise<void> {
    try { this.startAbort.abort('cancelled') } catch { /* already aborted */ }
    await this.startWork?.catch(() => undefined)
    await Promise.allSettled([...this.lanes].map((lane) => lane.session.close()))
    this.lanes.clear()
    this.activeLane = null
    for (const pending of this.pendingTargets.values()) clearTimeout(pending.timer)
    this.pendingTargets.clear()
    this.pendingSessions.clear()
    const chrome = this.chrome
    if (chrome) {
      await chrome.stop()
      if (chrome.process.exitCode === null && chrome.process.signalCode === null) throw new Error(`Managed Chromium still alive after stop (pid ${chrome.pid})`)
      if (isProcessAlive(chrome.pid)) throw new Error(`Managed Chromium pid ${chrome.pid} is still alive after stop`)
    }
    this.chrome = null
    if (this.downloadDir) this.clearDownloadQuarantine()
    this.lock?.release()
    this.lock = null
    if (!this.persistent && this.userDataDir) {
      for (let attempt = 0; attempt < 20 && existsSync(this.userDataDir); attempt += 1) {
        try { rmSync(this.userDataDir, { recursive: true, force: true }) } catch { /* Windows handles may release shortly after exit */ }
        if (existsSync(this.userDataDir)) await new Promise((resolve) => setTimeout(resolve, 50))
      }
    }
    this.closed = true
  }

  /** A new lane on the shared browser, its first page a window of its own, loading `url` once it is marked. */
  private async openLane(url: string | undefined, signal?: AbortSignal): Promise<Lane> {
    const chrome = this.chrome
    if (!chrome || this.closing || this.closed) fail('session_closed', 'Browser session is closed')
    const cdp = new LaneCdp(chrome.cdp)
    const lane = {} as Lane
    const laneChrome: LaunchedChrome = {
      ...chrome,
      cdp: cdp as unknown as CdpConnection,
      // A lane stops by closing its own pages; the browser is the owner's.
      stop: async () => {
        const targets = [...this.targetLane].filter(([, entry]) => entry === lane).map(([targetId]) => targetId)
        await Promise.allSettled(targets.map((targetId) => chrome.cdp.send('Target.closeTarget', { targetId }, { timeoutMs: 5_000 })))
        this.forgetLane(lane)
      }
    }
    lane.cdp = cdp
    lane.session = new ManagedSession({
      ...this.config,
      lane: {
        id: this.id,
        chrome: laneChrome,
        userDataDir: this.userDataDir,
        downloadDir: this.downloadDir,
        generation: this.generation,
        claim: (targetId) => this.claim(lane, targetId),
        guardClipboard: (held) => this.guardClipboard(lane, held)
      }
    }, { persistent: this.persistent, workspaceId: this.workspaceId, runId: this.runId, threadId: this.threadId })
    this.lanes.add(lane)
    try {
      await lane.session.start(url, signal)
    } catch (error) {
      await lane.session.close().catch(() => undefined)
      this.forgetLane(lane)
      throw error
    }
    if (this.closing || this.closed) {
      await lane.session.close().catch(() => undefined)
      fail('cancelled', 'Session open cancelled')
    }
    this.activeLane = lane
    this.indexLane(lane)
    return lane
  }

  private indexLane(lane: Lane): void {
    for (const tab of lane.session.tabTargets()) this.tabIndex.set(tab.id, { lane, targetId: tab.targetId })
  }

  private async closeLane(lane: Lane): Promise<void> {
    await lane.session.close()
    this.forgetLane(lane)
  }

  private forgetLane(lane: Lane): void {
    this.lanes.delete(lane)
    if (this.activeLane === lane) this.activeLane = [...this.lanes].at(-1) ?? null
    for (const [key, entry] of this.targetLane) if (entry === lane) this.targetLane.delete(key)
    for (const [key, entry] of this.sessionLane) if (entry === lane) this.sessionLane.delete(key)
    for (const [key, entry] of this.downloadLane) if (entry === lane) this.downloadLane.delete(key)
    for (const [key, entry] of this.tabIndex) if (entry.lane === lane && !this.lanes.has(lane)) this.tabIndex.delete(key)
    lane.cdp.removeAllListeners()
    if (this.heldLanes.delete(lane) && this.heldLanes.size === 0) void this.resetClipboard()
  }

  /**
   * A lane whose pages Chromium all destroyed (its site closed its window) is let go of. A lane that only lost its
   * tabs (a detach) keeps them: closing it would close a live page.
   */
  private reapEmptyLanes(): void {
    for (const lane of this.lanes) {
      if (lane.session.tabCount === 0 && !this.laneHasTargets(lane) && lane.session.record().lifecycle !== 'starting') void this.closeLane(lane).catch(() => undefined)
    }
  }

  private laneHasTargets(lane: Lane): boolean {
    for (const entry of this.targetLane.values()) if (entry === lane) return true
    return false
  }

  private confirmClosed(tabId: string): void {
    this.tabIndex.delete(tabId)
    this.confirmedClosed.delete(tabId)
    this.confirmedClosed.add(tabId)
    if (this.confirmedClosed.size > CONFIRMED_CLOSES) this.confirmedClosed.delete(this.confirmedClosed.values().next().value!)
  }

  /** Refuses pages the clipboard while the first lane is held, and gives it back when the last one is not. */
  private async guardClipboard(lane: Lane, held: boolean): Promise<void> {
    const cdp = this.chrome?.cdp
    if (!cdp) return
    if (held) {
      const first = this.heldLanes.size === 0
      this.heldLanes.add(lane)
      if (first) for (const name of ['clipboard-read', 'clipboard-write']) await cdp.send('Browser.setPermission', { permission: { name }, setting: 'denied' }, { timeoutMs: 2_000 }).catch(() => undefined)
    } else if (this.heldLanes.delete(lane) && this.heldLanes.size === 0) await this.resetClipboard()
  }

  private async resetClipboard(): Promise<void> {
    await this.chrome?.cdp.send('Browser.resetPermissions', {}, { timeoutMs: 2_000 }).catch(() => undefined)
  }

  private liveActive(): Lane | null {
    if (this.activeLane && this.lanes.has(this.activeLane)) return this.activeLane
    return [...this.lanes].at(-1) ?? null
  }

  /** The lane that has a tab now: from the index, rebuilt from the lanes only on a miss. */
  private laneOfTab(tabId: string): Lane | undefined {
    const known = this.tabIndex.get(tabId)
    if (known && this.lanes.has(known.lane) && known.lane.session.hasTab(tabId)) return known.lane
    for (const lane of this.lanes) this.indexLane(lane)
    const found = this.tabIndex.get(tabId)
    return found && this.lanes.has(found.lane) && found.lane.session.hasTab(tabId) ? found.lane : undefined
  }

  private laneFor(params: Record<string, unknown>): Lane {
    if (typeof params.tabId === 'string') {
      const lane = this.laneOfTab(params.tabId)
      if (!lane) fail('stale_ref', 'Unknown tab')
      return lane
    }
    const lane = this.liveActive()
    if (!lane) fail('stale_ref', 'The browser has no tab open')
    return lane
  }

  /** A page a lane created is that lane's: what Chromium already said about it reaches the lane now, in order. */
  private claim(lane: Lane, targetId: string): void {
    this.targetLane.set(targetId, lane)
    const pending = this.pendingTargets.get(targetId)
    if (!pending) return
    this.pendingTargets.delete(targetId)
    clearTimeout(pending.timer)
    if (pending.sessionId) {
      this.pendingSessions.delete(pending.sessionId)
      this.sessionLane.set(pending.sessionId, lane)
    }
    for (const [method, params, sessionId] of pending.events) this.deliver(lane, method, params, sessionId)
  }

  private deliver(lane: Lane, method: string, params: unknown, sessionId: string | undefined): void {
    if (method === 'Target.attachedToTarget') {
      const child = (params as { sessionId?: string })?.sessionId
      if (child) this.sessionLane.set(child, lane)
    }
    lane.cdp.deliver(method, params, sessionId)
  }

  /** Sends each event of the shared Chromium to the lane whose target or session it concerns. */
  private route(method: string, params: unknown, sessionId: string | undefined): void {
    if (this.closed) return
    const record = (params ?? {}) as { sessionId?: string; targetId?: string; frameId?: string; guid?: string; targetInfo?: { targetId?: string; openerId?: string; type?: string } }
    if (method === 'Target.attachedToTarget') {
      const child = record.sessionId
      const targetId = record.targetInfo?.targetId
      if (sessionId) {
        const lane = this.sessionLane.get(sessionId)
        if (lane) return this.deliver(lane, method, params, sessionId)
        const pendingTarget = this.pendingSessions.get(sessionId)
        if (pendingTarget && child) {
          this.pendingSessions.set(child, pendingTarget)
          this.pendingTargets.get(pendingTarget)?.events.push([method, params, sessionId])
        }
        return
      }
      if (!targetId) return
      const opener = record.targetInfo?.openerId
      const lane = this.targetLane.get(targetId) ?? (opener ? this.targetLane.get(opener) : undefined)
      if (lane) {
        this.targetLane.set(targetId, lane)
        return this.deliver(lane, method, params, sessionId)
      }
      // Only a page can be a lane's new tab. Anything else attached at the top (a worker) is let run, untouched.
      if (record.targetInfo?.type !== 'page') {
        if (child && (params as { waitingForDebugger?: boolean }).waitingForDebugger) void this.chrome?.cdp.send('Runtime.runIfWaitingForDebugger', {}, { sessionId: child }).catch(() => undefined)
        return
      }
      // Not claimed yet: Chromium attaches a lane's new page before it answers which page it made.
      const pending: PendingTarget = {
        sessionId: child,
        events: [[method, params, sessionId]],
        timer: setTimeout(() => this.unclaimed(targetId), UNCLAIMED_PAGE_MS)
      }
      this.pendingTargets.set(targetId, pending)
      if (child) this.pendingSessions.set(child, targetId)
      return
    }
    if (method === 'Target.detachedFromTarget') {
      const child = record.sessionId
      const lane = (child ? this.sessionLane.get(child) : undefined) ?? (sessionId ? this.sessionLane.get(sessionId) : undefined)
      if (lane) this.deliver(lane, method, params, sessionId)
      if (child) {
        this.sessionLane.delete(child)
        this.pendingSessions.delete(child)
      }
      return
    }
    if (sessionId) {
      const lane = this.sessionLane.get(sessionId)
      if (lane) return this.deliver(lane, method, params, sessionId)
      const pendingTarget = this.pendingSessions.get(sessionId)
      if (pendingTarget) this.pendingTargets.get(pendingTarget)?.events.push([method, params, sessionId])
      return
    }
    if (method.startsWith('Target.')) {
      const targetId = record.targetInfo?.targetId ?? record.targetId
      if (!targetId) return
      const lane = this.targetLane.get(targetId)
      if (lane) this.deliver(lane, method, params, sessionId)
      else this.pendingTargets.get(targetId)?.events.push([method, params, sessionId])
      if (method === 'Target.targetDestroyed') {
        this.targetLane.delete(targetId)
        // A tab's page destroyed by any route (a Leave answered on it, its own window.close): confirmed closed.
        for (const [tabId, entry] of this.tabIndex) if (entry.targetId === targetId) this.confirmClosed(tabId)
      }
      return
    }
    if (method === 'Browser.downloadWillBegin' || method === 'Browser.downloadProgress') {
      // A download is told only to the lane whose page started it; one from nowhere known reaches no lane.
      let lane = record.guid ? this.downloadLane.get(record.guid) : undefined
      if (!lane && record.frameId) lane = this.targetLane.get(record.frameId)
      if (lane && record.guid) this.downloadLane.set(record.guid, lane)
      if (lane) this.deliver(lane, method, params, sessionId)
      return
    }
    for (const lane of this.lanes) this.deliver(lane, method, params, sessionId)
  }

  /** A page no lane claimed in time (Chromium's own first window): nobody's tab, so it is closed unrun. */
  private unclaimed(targetId: string): void {
    const pending = this.pendingTargets.get(targetId)
    if (!pending) return
    this.pendingTargets.delete(targetId)
    if (pending.sessionId) this.pendingSessions.delete(pending.sessionId)
    void this.chrome?.cdp.send('Target.closeTarget', { targetId }, { timeoutMs: 5_000 }).catch(() => undefined)
  }

  private clearDownloadQuarantine(): void {
    try {
      for (const name of readdirSync(this.downloadDir)) rmSync(join(this.downloadDir, name), { recursive: true, force: true })
    } catch { /* quarantine cleanup is best effort */ }
  }
}
