import { randomUUID } from 'node:crypto'
import type { BrowserWorkerRequest, BrowserWorkerResponse } from '../../../shared/browser/types'
import { BrowserAutomationError } from '../automation/BrowserSessionManager'
import type { BrowserBackendPort } from '../BrowserBackendRouter'

/**
 * Host browser tabs (pilot, #3182): one lazily started managed browser per browser owner, with a tab list the host keeps.
 *
 * - An owner is named by trusted host code (`HostBrowserOwner`): this module never guesses membership from a thread's
 *   display flags or creator. Only owners the pilot admits (`isPilotOwner`) get one; nothing else changes.
 * - Each tab has a stable logical id. It maps to the worker's current tab (`workerTabId`) and a generation that moves when
 *   the page is recreated, so a reference from before cannot reach the new page.
 * - The tab list has a revision that moves on every change.
 * - A run gets a grant (`beginRun`) with its own default tab, opened on first use. Ending the run (`endRun`) drops the
 *   grant and lets go of what it held; its pages stay open.
 * - Control is per tab: a person who takes a tab holds that tab only. Each client keeps its own selection.
 * - Pilot browsers are disposable: never persistent, so no sign-in is kept (real sign-in persistence is not verified yet).
 *
 * Worker contract (optional, see `docs` in the PR): `session.open` with `independentTabs: true`; a worker that supports it
 * answers `independentTabs: true` in its result and then holds control per tab (`control.take` with `tabId`,
 * `control.release` by lease). A worker that does not answer so keeps one control for the whole browser: then a person
 * may take a tab only while no other tab is held by someone else, and runs share that one control.
 */

export interface HostBrowserOwner {
  /** Trusted owner key (one thread's own browser, or a personal bot's home and work threads together). */
  ownerId: string
  /** The thread the worker records the browser under (the owner's home thread). */
  threadId: string
}

export type HostTabPrincipal =
  | { kind: 'run'; runId: string }
  /** A desktop window or phone the trusted caller already authorized for this owner, with its access. */
  | { kind: 'client'; ownerId: string; clientKey: string; access: 'read' | 'control' }

export interface HostTabRow {
  id: string
  title: string
  url: string
  status: 'live' | 'interrupted'
  generation: number
  openerId?: string
  /** The run whose default tab this is. */
  defaultFor?: string
  holder?: { kind: 'run'; runId: string } | { kind: 'person'; clientKey: string }
}

export interface HostTabInventory {
  ownerId: string
  revision: number
  /** The browser holds control per tab (worker answered `independentTabs`); false when it is not known or not running. */
  independentTabs: boolean
  running: boolean
  tabs: HostTabRow[]
}

interface Tab {
  id: string
  workerTabId?: string
  generation: number
  status: 'live' | 'interrupted'
  title: string
  url: string
  openerId?: string
  holder?: { kind: 'run'; runId: string } | { kind: 'person'; clientKey: string; leaseId: string }
}

interface Grant { runId: string; ownerId: string; defaultTab?: string; tabs: Set<string> }

interface Owner {
  owner: HostBrowserOwner
  sessionId?: string
  independentTabs: boolean
  revision: number
  tabs: Map<string, Tab>
  closed: string[]
  selections: Map<string, string>
  queue: Promise<unknown>
}

const MAX_CLOSED = 256
const ID = /^[a-zA-Z0-9:_-]{1,160}$/
/** Worker methods a run may send to one of its tabs. */
const AGENT_METHODS = new Set(['observe', 'find', 'extract', 'wait', 'act', 'frame'] as const)
type AgentMethod = 'observe' | 'find' | 'extract' | 'wait' | 'act' | 'frame'
/** Worker methods a watching client may send (watching never changes layout or control). */
const VIEW_METHODS = new Set(['frame', 'frame.next', 'frame.stop'] as const)
type ViewMethod = 'frame' | 'frame.next' | 'frame.stop'

export interface HostBrowserTabsOptions {
  profileId: string
  /** The managed backend (the service's router), so sessions are routed and drained like every other. */
  broker: Pick<BrowserBackendPort, 'call'>
  /** Owners admitted to the pilot. Default: none. */
  isPilotOwner: (ownerId: string) => boolean
  /** Told after every change to an owner's tab list (revision moved). */
  onChanged?: (ownerId: string, revision: number) => void
}

export class HostBrowserTabs {
  private readonly owners = new Map<string, Owner>()
  private readonly grants = new Map<string, Grant>()
  private disposed = false

  constructor(private readonly options: HostBrowserTabsOptions) {}

  /** Admits a run to an owner's browser. The browser itself starts only when a tab is first needed. */
  beginRun(owner: HostBrowserOwner, runId: string): void {
    this.requireId(runId, 'runId')
    const state = this.ownerState(owner)
    const existing = this.grants.get(runId)
    if (existing && existing.ownerId !== owner.ownerId) throw refusal('profile_mismatch', 'This run already uses another browser')
    if (!existing) this.grants.set(runId, { runId, ownerId: state.owner.ownerId, tabs: new Set() })
  }

  /** Ends a run's access: its grant goes and what it held is let go of. Its pages stay open. */
  async endRun(runId: string): Promise<void> {
    const grant = this.grants.get(runId)
    if (!grant) return
    this.grants.delete(runId)
    const state = this.owners.get(grant.ownerId)
    if (!state) return
    await this.serial(state, async () => {
      let changed = false
      for (const tab of state.tabs.values()) {
        if (tab.holder?.kind === 'run' && tab.holder.runId === runId) { tab.holder = undefined; changed = true }
      }
      if (changed) this.bump(state)
      await this.stopIfIdle(state)
    })
  }

  /** The run's own default tab, opened (and the browser started) on first use. Two runs never share one. */
  async agentTab(runId: string, input: { url?: string; signal?: AbortSignal } = {}): Promise<HostTabRow> {
    const grant = this.requireGrant(runId)
    const state = this.requireOwner(grant.ownerId)
    return this.serial(state, async () => {
      const current = grant.defaultTab ? state.tabs.get(grant.defaultTab) : undefined
      if (current) return this.row(state, current)
      const tab = await this.openTabLocked(state, input.url, undefined, input.signal)
      grant.defaultTab = tab.id
      grant.tabs.add(tab.id)
      return this.row(state, tab)
    })
  }

  /** A new tab: a run's joins its grant; a client's needs control access. `openerId` names the tab it came from. */
  async openTab(principal: HostTabPrincipal, input: { url?: string; openerId?: string; signal?: AbortSignal } = {}): Promise<HostTabRow> {
    const state = this.ownerFor(principal)
    if (principal.kind === 'client' && principal.access !== 'control') throw refusal('policy_denied', 'Watching does not open tabs')
    return this.serial(state, async () => {
      if (input.openerId !== undefined) this.requireAllowed(state, principal, input.openerId)
      const tab = await this.openTabLocked(state, input.url, input.openerId, input.signal)
      if (principal.kind === 'run') this.requireGrant(principal.runId).tabs.add(tab.id)
      return this.row(state, tab)
    })
  }

  /** Shares an existing tab of the owner with a run (a person's explicit choice). */
  shareTab(runId: string, tabId: string): void {
    const grant = this.requireGrant(runId)
    const state = this.requireOwner(grant.ownerId)
    if (!state.tabs.has(tabId)) throw refusal('session_closed', 'That tab is closed')
    grant.tabs.add(tabId)
  }

  /**
   * Closes the actual tab everywhere. Only a confirmed close removes it; a retry of a close that already happened answers
   * the same. The last tab leaves an empty list, and the browser stops once no run still holds a grant.
   */
  async closeTab(principal: HostTabPrincipal, tabId: string, signal?: AbortSignal): Promise<{ closed: true; revision: number }> {
    const state = this.ownerFor(principal)
    if (principal.kind === 'client' && principal.access !== 'control') throw refusal('policy_denied', 'Watching does not close tabs')
    return this.serial(state, async () => {
      if (state.closed.includes(tabId)) return { closed: true as const, revision: state.revision }
      const tab = this.requireAllowed(state, principal, tabId)
      if (tab.status === 'live' && tab.workerTabId && state.sessionId) {
        await this.call(state, 'tabs.close', { sessionId: state.sessionId, tabId: tab.workerTabId }, signal)
      }
      this.forgetTab(state, tab.id)
      await this.stopIfIdle(state)
      return { closed: true as const, revision: state.revision }
    })
  }

  /** A run's call on one of its tabs. A tab a person holds refuses the run until they let go. */
  async agentCall(runId: string, tabId: string, method: AgentMethod, params: Record<string, unknown> = {}, input: { generation?: number; signal?: AbortSignal } = {}): Promise<unknown> {
    if (!AGENT_METHODS.has(method)) throw refusal('unsupported', 'Not a tab method')
    const grant = this.requireGrant(runId)
    const state = this.requireOwner(grant.ownerId)
    const tab = this.liveTab(state, { kind: 'run', runId }, tabId, input.generation)
    if (tab.holder?.kind === 'person') throw refusal('human_controlled', 'A person is using this tab')
    if (!state.independentTabs && method === 'act' && [...state.tabs.values()].some((other) => other.holder?.kind === 'person')) {
      throw refusal('human_controlled', 'A person is using this browser')
    }
    if (method === 'act' && !(tab.holder?.kind === 'run' && tab.holder.runId === runId)) {
      tab.holder = { kind: 'run', runId }
      this.bump(state)
    }
    return this.call(state, method, { ...params, sessionId: state.sessionId, tabId: tab.workerTabId }, input.signal)
  }

  /** A client watching a tab: pictures only, never layout or control. */
  async viewCall(principal: Extract<HostTabPrincipal, { kind: 'client' }>, tabId: string, method: ViewMethod, params: Record<string, unknown> = {}, signal?: AbortSignal): Promise<unknown> {
    if (!VIEW_METHODS.has(method)) throw refusal('unsupported', 'Not a view method')
    const state = this.ownerFor(principal)
    const tab = this.liveTab(state, principal, tabId)
    return this.call(state, method, { ...params, sessionId: state.sessionId, tabId: tab.workerTabId }, signal)
  }

  /** A person takes one tab. The latest intentional taker wins; a run on that tab is refused until they let go. */
  async takeControl(principal: Extract<HostTabPrincipal, { kind: 'client' }>, tabId: string, signal?: AbortSignal): Promise<HostTabRow> {
    if (principal.access !== 'control') throw refusal('policy_denied', 'Watching does not take control')
    const state = this.ownerFor(principal)
    return this.serial(state, async () => {
      const tab = this.liveTab(state, principal, tabId)
      if (!state.independentTabs && [...state.tabs.values()].some((other) => other !== tab && other.holder !== undefined)) {
        throw refusal('browser_busy', 'This browser holds control for all its tabs at once; another tab is in use')
      }
      const result = await this.call(state, 'control.take', { sessionId: state.sessionId, owner: 'human', tabId: tab.workerTabId }, signal) as { controlLeaseId?: unknown }
      if (typeof result?.controlLeaseId !== 'string') throw refusal('worker_disconnected', 'The browser did not hand over control')
      tab.holder = { kind: 'person', clientKey: principal.clientKey, leaseId: result.controlLeaseId }
      this.bump(state)
      return this.row(state, tab)
    })
  }

  /** The person lets go of a tab they hold (by its lease); a run may use it again. */
  async releaseControl(principal: Extract<HostTabPrincipal, { kind: 'client' }>, tabId: string, signal?: AbortSignal): Promise<HostTabRow> {
    const state = this.ownerFor(principal)
    return this.serial(state, async () => {
      const tab = this.liveTab(state, principal, tabId)
      const holder = tab.holder
      if (holder?.kind !== 'person') return this.row(state, tab)
      await this.call(state, 'control.release', { sessionId: state.sessionId, controlLeaseId: holder.leaseId, tabId: tab.workerTabId }, signal)
      tab.holder = undefined
      this.bump(state)
      return this.row(state, tab)
    })
  }

  /** A person's input on a tab they hold. */
  async personInput(principal: Extract<HostTabPrincipal, { kind: 'client' }>, tabId: string, params: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
    const state = this.ownerFor(principal)
    const tab = this.liveTab(state, principal, tabId)
    if (tab.holder?.kind !== 'person' || tab.holder.clientKey !== principal.clientKey) throw refusal('human_controlled', 'Take control of this tab first')
    return this.call(state, 'human.input', { ...params, sessionId: state.sessionId, tabId: tab.workerTabId, controlLeaseId: tab.holder.leaseId }, signal)
  }

  /**
   * Opens an interrupted tab again on its last address (an explicit action; nothing is replayed): a new page under the same
   * logical id with the next generation.
   */
  async reopenTab(principal: HostTabPrincipal, tabId: string, signal?: AbortSignal): Promise<HostTabRow> {
    const state = this.ownerFor(principal)
    return this.serial(state, async () => {
      const tab = this.requireAllowed(state, principal, tabId)
      if (tab.status === 'live') return this.row(state, tab)
      const url = tab.url && tab.url !== 'about:blank' ? tab.url : undefined
      const opened = await this.ensureBrowser(state, url, signal) ?? await this.newWorkerTab(state, url, signal)
      Object.assign(tab, { workerTabId: opened.id, generation: tab.generation + 1, status: 'live' as const, title: opened.title, holder: undefined })
      this.bump(state)
      return this.row(state, tab)
    })
  }

  /** Each client keeps its own selection; it never moves the agent or another client. */
  select(principal: Extract<HostTabPrincipal, { kind: 'client' }>, tabId: string): void {
    const state = this.ownerFor(principal)
    if (!state.tabs.has(tabId)) throw refusal('session_closed', 'That tab is closed')
    state.selections.set(principal.clientKey, tabId)
  }

  selection(principal: Extract<HostTabPrincipal, { kind: 'client' }>): string | undefined {
    const state = this.ownerFor(principal)
    const selected = state.selections.get(principal.clientKey)
    return selected && state.tabs.has(selected) ? selected : undefined
  }

  /** The owner's tab list. A run sees the tabs of its grant; a client sees all of the owner's. */
  inventory(principal: HostTabPrincipal): HostTabInventory {
    const state = this.ownerFor(principal)
    const grant = principal.kind === 'run' ? this.requireGrant(principal.runId) : undefined
    return {
      ownerId: state.owner.ownerId,
      revision: state.revision,
      independentTabs: state.independentTabs,
      running: state.sessionId !== undefined,
      tabs: [...state.tabs.values()].filter((tab) => !grant || grant.tabs.has(tab.id)).map((tab) => this.row(state, tab))
    }
  }

  /** Re-reads the worker's tabs: ones the worker no longer has become interrupted (closed elsewhere or recreated). */
  async reconcile(ownerId: string, signal?: AbortSignal): Promise<HostTabInventory> {
    const state = this.requireOwner(ownerId)
    await this.serial(state, async () => {
      if (!state.sessionId) return
      const listed = await this.call(state, 'tabs.list', { sessionId: state.sessionId }, signal).catch(() => undefined) as { tabs?: Array<{ id: string; title?: string; url?: string }> } | undefined
      if (!listed) return
      const live = new Map((listed.tabs ?? []).map((tab) => [tab.id, tab]))
      for (const tab of state.tabs.values()) {
        const seen = tab.workerTabId ? live.get(tab.workerTabId) : undefined
        if (seen) { tab.title = seen.title ?? tab.title; tab.url = seen.url ?? tab.url }
        else if (tab.status === 'live') { tab.status = 'interrupted'; tab.workerTabId = undefined; tab.holder = undefined }
      }
      this.bump(state)
    })
    return this.inventory({ kind: 'client', ownerId, clientKey: 'host', access: 'read' })
  }

  /** Stops every pilot browser (service shutdown). Logical tabs become interrupted. */
  async dispose(): Promise<void> {
    this.disposed = true
    await Promise.all([...this.owners.values()].map(async (state) => {
      const sessionId = state.sessionId
      this.interrupt(state)
      if (sessionId) await this.call(state, 'session.close', { sessionId }, AbortSignal.timeout(5_000)).catch(() => undefined)
    }))
  }

  private ownerState(owner: HostBrowserOwner): Owner {
    this.requireId(owner.ownerId, 'ownerId')
    this.requireId(owner.threadId, 'threadId')
    if (this.disposed) throw refusal('session_closed', 'Profile browser services are stopped')
    if (!this.options.isPilotOwner(owner.ownerId)) throw refusal('unsupported', 'This browser is not in the host browser pilot')
    const existing = this.owners.get(owner.ownerId)
    if (existing) {
      if (existing.owner.threadId !== owner.threadId) throw refusal('profile_mismatch', 'This browser belongs to another home thread')
      return existing
    }
    const state: Owner = { owner: { ...owner }, independentTabs: false, revision: 0, tabs: new Map(), closed: [], selections: new Map(), queue: Promise.resolve() }
    this.owners.set(owner.ownerId, state)
    return state
  }

  private ownerFor(principal: HostTabPrincipal): Owner {
    if (principal.kind === 'run') return this.requireOwner(this.requireGrant(principal.runId).ownerId)
    this.requireId(principal.clientKey, 'clientKey')
    return this.requireOwner(principal.ownerId)
  }

  private requireOwner(ownerId: string): Owner {
    const state = this.owners.get(ownerId)
    if (!state || !this.options.isPilotOwner(ownerId)) throw refusal('session_closed', 'This browser is not open')
    if (this.disposed) throw refusal('session_closed', 'Profile browser services are stopped')
    return state
  }

  private requireGrant(runId: string): Grant {
    const grant = this.grants.get(runId)
    if (!grant) throw refusal('policy_denied', 'This run has no access to the browser')
    return grant
  }

  private requireAllowed(state: Owner, principal: HostTabPrincipal, tabId: string): Tab {
    const tab = state.tabs.get(tabId)
    if (!tab) throw refusal('session_closed', 'That tab is closed')
    if (principal.kind === 'run' && !this.requireGrant(principal.runId).tabs.has(tabId)) throw refusal('policy_denied', 'This run has no access to that tab')
    return tab
  }

  private liveTab(state: Owner, principal: HostTabPrincipal, tabId: string, generation?: number): Tab & { workerTabId: string } {
    const tab = this.requireAllowed(state, principal, tabId)
    if (generation !== undefined && generation !== tab.generation) throw refusal('stale_tab', 'That page was replaced; look at the tab again')
    if (tab.status !== 'live' || !tab.workerTabId || !state.sessionId) throw refusal('session_closed', 'That tab was interrupted; reopen it to use it')
    return tab as Tab & { workerTabId: string }
  }

  private async openTabLocked(state: Owner, url: string | undefined, openerId: string | undefined, signal?: AbortSignal): Promise<Tab> {
    const opened = await this.ensureBrowser(state, url, signal) ?? await this.newWorkerTab(state, url, signal)
    const tab: Tab = { id: `htab_${randomUUID()}`, workerTabId: opened.id, generation: 1, status: 'live', title: opened.title, url: url ?? opened.url, ...(openerId ? { openerId } : {}) }
    state.tabs.set(tab.id, tab)
    this.bump(state)
    return tab
  }

  /** Starts the owner's browser when it is not running; answers its first (blank) worker tab, not yet in the list. */
  private async ensureBrowser(state: Owner, url: string | undefined, signal?: AbortSignal): Promise<{ id: string; title: string; url: string } | undefined> {
    if (state.sessionId) return undefined
    const result = await this.call(state, 'session.open', {
      backend: 'managed-chromium', threadId: state.owner.threadId, persistent: false, independentTabs: true, ...(url ? { url } : {})
    }, signal) as { session?: { id?: unknown }; independentTabs?: unknown }
    if (typeof result?.session?.id !== 'string') throw refusal('worker_disconnected', 'The browser did not start')
    state.sessionId = result.session.id
    state.independentTabs = result.independentTabs === true
    const listed = await this.call(state, 'tabs.list', { sessionId: state.sessionId }, signal) as { tabs?: Array<{ id: string; title?: string; url?: string }> }
    const first = listed?.tabs?.[0]
    if (!first) throw refusal('worker_disconnected', 'The browser started without a page')
    return { id: first.id, title: first.title ?? '', url: first.url ?? '' }
  }

  private async newWorkerTab(state: Owner, url: string | undefined, signal?: AbortSignal): Promise<{ id: string; title: string; url: string }> {
    const result = await this.call(state, 'tabs.new', { sessionId: state.sessionId, ...(url ? { url } : {}) }, signal) as { id?: unknown; title?: unknown; url?: unknown }
    if (typeof result?.id !== 'string') throw refusal('worker_disconnected', 'The new tab did not open')
    return { id: result.id, title: typeof result.title === 'string' ? result.title : '', url: typeof result.url === 'string' ? result.url : (url ?? '') }
  }

  /** The browser stops after its last page closes and no run still holds a grant on it. */
  private async stopIfIdle(state: Owner): Promise<void> {
    if (!state.sessionId || [...state.tabs.values()].some((tab) => tab.status === 'live')) return
    if ([...this.grants.values()].some((grant) => grant.ownerId === state.owner.ownerId)) return
    const sessionId = state.sessionId
    state.sessionId = undefined
    await this.call(state, 'session.close', { sessionId }).catch(() => undefined)
    this.bump(state)
  }

  private forgetTab(state: Owner, tabId: string): void {
    state.tabs.delete(tabId)
    state.closed.push(tabId)
    if (state.closed.length > MAX_CLOSED) state.closed.shift()
    for (const grant of this.grants.values()) {
      grant.tabs.delete(tabId)
      if (grant.defaultTab === tabId) grant.defaultTab = undefined
    }
    for (const [client, selected] of state.selections) if (selected === tabId) state.selections.delete(client)
    this.bump(state)
  }

  /** The worker lost the browser: every live tab becomes interrupted (kept in the list, never replayed). */
  private interrupt(state: Owner): void {
    state.sessionId = undefined
    state.independentTabs = false
    for (const tab of state.tabs.values()) { tab.status = 'interrupted'; tab.workerTabId = undefined; tab.holder = undefined }
    this.bump(state)
  }

  private async call(state: Owner, method: string, params: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
    const request = { version: 1, id: `host_${randomUUID()}`, profileId: this.options.profileId, method, params } as BrowserWorkerRequest
    let response: BrowserWorkerResponse
    try { response = await this.options.broker.call(request, signal ? { signal } : {}) }
    catch (error) {
      if (method !== 'session.close' && !signal?.aborted && state.sessionId === params.sessionId && params.sessionId) this.interrupt(state)
      throw refusal('worker_disconnected', error instanceof Error ? error.message : String(error))
    }
    if (response.ok) return response.result
    const error = response.error ?? { code: 'worker_disconnected', message: 'Browser worker request failed' }
    // The worker no longer has this browser (restart or crash): its pages are interrupted, under a new browser next time.
    const lost = (error.code === 'worker_disconnected' || (error.code === 'session_closed' && method !== 'tabs.close'))
    if (lost && method !== 'session.close' && params.sessionId && state.sessionId === params.sessionId) this.interrupt(state)
    throw new BrowserAutomationError(error)
  }

  private serial<T>(state: Owner, work: () => Promise<T>): Promise<T> {
    const run = state.queue.then(work, work)
    state.queue = run.catch(() => undefined)
    return run
  }

  private bump(state: Owner): void {
    state.revision += 1
    this.options.onChanged?.(state.owner.ownerId, state.revision)
  }

  private row(state: Owner, tab: Tab): HostTabRow {
    const defaultFor = [...this.grants.values()].find((grant) => grant.ownerId === state.owner.ownerId && grant.defaultTab === tab.id)?.runId
    return {
      id: tab.id, title: tab.title, url: tab.url, status: tab.status, generation: tab.generation,
      ...(tab.openerId ? { openerId: tab.openerId } : {}),
      ...(defaultFor ? { defaultFor } : {}),
      ...(tab.holder ? { holder: tab.holder.kind === 'run' ? { kind: 'run' as const, runId: tab.holder.runId } : { kind: 'person' as const, clientKey: tab.holder.clientKey } } : {})
    }
  }

  private requireId(value: string, label: string): void {
    if (typeof value !== 'string' || !ID.test(value)) throw refusal('invalid_action', `Invalid ${label}`)
  }
}

function refusal(code: string, message: string): BrowserAutomationError {
  return new BrowserAutomationError({ code, message })
}
