import { randomUUID } from 'node:crypto'
import { browserBackendCapabilities } from '../../../shared/browser/capabilities'
import type { BrowserToolContext, BrowserToolOutput } from '../../../shared/browser/automation'
import type { BrowserAction, BrowserActionResult, BrowserHumanInput, BrowserHumanInputResult, BrowserObservation, BrowserSessionRecord, BrowserTab, BrowserViewerFrame, BrowserViewerUpdate, BrowserWaitCondition } from '../../../shared/browser/types'
import { BrowserAutomationError, type BrowserSessionManager } from '../automation/BrowserSessionManager'
import type { HostBrowserOwner, HostBrowserTabs, HostTabClient } from './HostBrowserTabs'

/**
 * Adapters that put the host browser tabs pilot (`HostBrowserTabs`) behind the interfaces the existing agent tools
 * (`BrowserToolDispatcher`) and person's view (`WatchedBrowser`) already use, so their argument checks, holds, leases,
 * input channel and frame pipeline run unchanged. Tab ids on both sides are the pilot's logical ids; worker ids never
 * leave here.
 */

/** The one session id an agent of a pilot browser sees: its calls name it, and the run's grant decides the rest. */
export const HOST_BROWSER_SESSION_ID = 'host-browser'

function refusal(code: string, message: string): BrowserAutomationError {
  return new BrowserAutomationError({ code, message })
}

/**
 * What `BrowserToolDispatcher` calls on its sessions, for runs of pilot owners. A run is admitted on its first call
 * (`beginRun`): the host already checked the run's browser access (`MmsBrowserService.requestAccess`) and each call
 * passes the turn's own policy (`authorizeBrowserCall`). Screenshots, uploads, saved passwords and asking for a person
 * are not offered in the pilot yet.
 */
export class HostAgentSessions {
  constructor(private readonly tabs: HostBrowserTabs, private readonly ownerOf: (threadId: string) => HostBrowserOwner | undefined) {}

  /** Admits the call's run to its thread's pilot browser (idempotent). */
  admit(context: BrowserToolContext): void {
    const { runId, threadId } = context.execution
    const owner = this.ownerOf(threadId)
    if (!owner || !runId) throw refusal('unsupported', 'This thread does not use the host browser')
    this.tabs.beginRun(owner, { runId, threadId })
  }

  async open(context: BrowserToolContext, input: { url?: string; persistent?: boolean; workspaceId?: string }): Promise<BrowserToolOutput> {
    if (input.persistent !== undefined || input.workspaceId !== undefined) throw refusal('invalid_action', 'This browser keeps its own storage')
    this.admit(context)
    const tab = await this.tabs.agentTab(context, input.url === undefined ? {} : { url: input.url })
    const observation = await this.observation(context, tab.id, { includeScreenshot: false })
    return { capabilities: this.capabilities(), session: this.record(context), observation }
  }

  async tabs_(context: BrowserToolContext, sessionId: string, input: { operation?: 'list' | 'new' | 'switch' | 'close'; tabId?: string; url?: string }): Promise<BrowserToolOutput> {
    this.requireSession(sessionId)
    this.admit(context)
    const operation = input.operation ?? 'list'
    if (operation === 'new') {
      const tab = await this.tabs.agentOpenTab(context, input.url === undefined ? {} : { url: input.url })
      return { tabs: this.list(context), tab: { id: tab.id, title: tab.title, url: tab.url } }
    }
    if (operation === 'close') {
      if (!input.tabId) throw refusal('invalid_action', 'Name the tab to close')
      await this.tabs.agentCloseTab(context, input.tabId)
      return { tabs: this.list(context) }
    }
    if (operation === 'switch') {
      if (!input.tabId || !this.list(context).some((tab) => tab.id === input.tabId)) throw refusal('policy_denied', 'This run has no access to that tab')
      // Nothing moves: the agent names the tab on its next call, and no person's view follows it.
    }
    return { tabs: this.list(context) }
  }

  async observe(context: BrowserToolContext, input: { sessionId: string; tabId?: string; ref?: string; includeScreenshot?: boolean; maxElements?: number; continuation?: string; visibleOnly?: boolean }, tool: 'browser_observe' | 'browser_screenshot' = 'browser_observe'): Promise<BrowserToolOutput> {
    this.requireSession(input.sessionId)
    if (tool === 'browser_screenshot' || input.includeScreenshot) throw refusal('unsupported', 'Screenshots are not available in this browser yet; use browser_observe or browser_find.')
    this.admit(context)
    const tabId = input.tabId ?? (await this.tabs.agentTab(context)).id
    const { sessionId: _sessionId, tabId: _tabId, ...rest } = input
    return { session: this.record(context), observation: await this.observation(context, tabId, { ...rest, includeScreenshot: false }) }
  }

  async find(context: BrowserToolContext, input: { sessionId: string; tabId: string; query?: string; role?: string; ref?: string }): Promise<BrowserToolOutput> {
    this.requireSession(input.sessionId)
    this.admit(context)
    const result = await this.tabs.agentCall(context, input.tabId, 'find', { ...(input.query ? { text: input.query } : {}), ...(input.role ? { role: input.role } : {}), ...(input.ref ? { ref: input.ref } : {}) }) as { observationId?: string; elements?: unknown[]; truncated?: boolean; generation?: number; controlLeaseId?: string }
    return {
      observationId: result.observationId, matches: result.elements ?? [],
      ...(typeof result.truncated === 'boolean' ? { truncated: result.truncated } : {}),
      ...(typeof result.generation === 'number' ? { generation: result.generation } : {}),
      ...(typeof result.controlLeaseId === 'string' ? { controlLeaseId: result.controlLeaseId } : {})
    }
  }

  async act(context: BrowserToolContext, input: { sessionId: string; tabId: string; generation: number; observationId: string; controlLeaseId: string; action: BrowserAction; timeoutMs?: number; expected?: BrowserWaitCondition }): Promise<BrowserToolOutput> {
    this.requireSession(input.sessionId)
    if (input.action.type === 'upload') throw refusal('artifact_denied', 'Uploads are not available in this browser yet.')
    if (input.action.type === 'fill' && 'secret' in input.action) throw refusal('unsupported', 'A saved password is typed only in a bot\'s own browser.')
    this.admit(context)
    const result = await this.tabs.agentCall(context, input.tabId, 'act', {
      requestId: `${context.execution.runId ?? context.execution.threadId}_${randomUUID()}`, generation: input.generation, observationId: input.observationId,
      controlLeaseId: input.controlLeaseId, action: input.action, timeoutMs: input.timeoutMs ?? 30_000, ...(input.expected ? { expected: input.expected } : {})
    }) as BrowserActionResult
    return { action: result.observation ? { ...result, observation: this.translate(context, result.observation) } : result }
  }

  async wait(context: BrowserToolContext, input: { sessionId: string; tabId: string; condition: BrowserWaitCondition; timeoutMs?: number }): Promise<BrowserToolOutput> {
    this.requireSession(input.sessionId)
    this.admit(context)
    const result = await this.tabs.agentCall(context, input.tabId, 'wait', { condition: input.condition, timeoutMs: input.timeoutMs ?? 30_000 }) as BrowserObservation
    return { observation: this.translate(context, result) }
  }

  async extract(context: BrowserToolContext, input: { sessionId: string; tabId: string; ref?: string }): Promise<BrowserToolOutput> {
    this.requireSession(input.sessionId)
    this.admit(context)
    return { extraction: await this.tabs.agentCall(context, input.tabId, 'extract', input.ref ? { ref: input.ref } : {}) }
  }

  assertHumanHandoffOwned(): void {
    throw refusal('unsupported', 'Asking for a person is not available in this browser yet; ask in your reply.')
  }

  /** The dispatcher, typed as the session manager it calls (only the methods above are reached). */
  asSessions(): BrowserSessionManager {
    return { open: this.open.bind(this), tabs: this.tabs_.bind(this), observe: this.observe.bind(this), find: this.find.bind(this), act: this.act.bind(this),
      wait: this.wait.bind(this), extract: this.extract.bind(this), assertHumanHandoffOwned: this.assertHumanHandoffOwned.bind(this) } as unknown as BrowserSessionManager
  }

  private async observation(context: BrowserToolContext, tabId: string, params: Record<string, unknown>): Promise<BrowserObservation> {
    return this.translate(context, await this.tabs.agentCall(context, tabId, 'observe', params) as BrowserObservation)
  }

  /** The worker's observation in the run's terms: the pilot session, logical tab ids, and only the tabs it may use. */
  private translate(context: BrowserToolContext, observation: BrowserObservation): BrowserObservation {
    const ownerId = this.ownerOf(context.execution.threadId)!.ownerId
    const visible = new Set(this.list(context).map((tab) => tab.id))
    return {
      ...observation,
      sessionId: HOST_BROWSER_SESSION_ID,
      tabId: this.tabs.logicalTab(ownerId, observation.tabId) ?? observation.tabId,
      tabs: (observation.tabs ?? []).flatMap((tab) => {
        const id = this.tabs.logicalTab(ownerId, tab.id)
        return id && visible.has(id) ? [{ ...tab, id }] : []
      })
    }
  }

  private list(context: BrowserToolContext): BrowserTab[] {
    return this.tabs.agentInventory(context).tabs.map((tab) => ({ id: tab.id, title: tab.title, url: tab.url }))
  }

  private requireSession(sessionId: string): void {
    if (sessionId !== HOST_BROWSER_SESSION_ID) throw refusal('session_closed', 'Browser session is unavailable; use the session browser_open answered')
  }

  private capabilities() {
    return browserBackendCapabilities('managed-chromium', false)
  }

  private record(context: BrowserToolContext): BrowserSessionRecord {
    const now = new Date().toISOString()
    return {
      id: HOST_BROWSER_SESSION_ID, profileId: context.execution.profileId, threadId: context.execution.threadId,
      ...(context.execution.runId ? { runId: context.execution.runId } : {}),
      backend: 'managed-chromium', persistent: false, browserVersion: 'host', generation: 1, lifecycle: 'ready', createdAt: now, updatedAt: now,
      capabilities: this.capabilities()
    } as BrowserSessionRecord
  }
}

/**
 * What `WatchedBrowser` calls on its sessions, for a thread whose browser is a pilot owner's. The route admitted the view
 * (read to watch, control to hold, type and close); `WatchedBrowser` keeps one hold per browser across its views, and
 * here that hold is a per-tab hold of the pilot. Nothing here resizes a page.
 */
export class HostViewSessions {
  private readonly reader: HostTabClient
  private readonly controller: HostTabClient

  constructor(private readonly tabs: HostBrowserTabs, private readonly owner: HostBrowserOwner, private readonly profileId: string) {
    this.reader = { owner, clientKey: 'views', access: 'read' }
    this.controller = { owner, clientKey: 'views', access: 'control' }
  }

  /** The worker session the views follow now; undefined while the owner's browser is not running. */
  sessionId(): string | undefined {
    return this.tabs.browserOf(this.owner.ownerId)?.sessionId
  }

  trustedSessionScope(input: { sessionId: string }): { threadId: string; record: BrowserSessionRecord } {
    const browser = this.tabs.browserOf(this.owner.ownerId)
    if (!browser?.sessionId || browser.sessionId !== input.sessionId) throw refusal('session_closed', 'Browser session is unavailable')
    const now = new Date().toISOString()
    return {
      threadId: this.owner.threadId,
      record: {
        id: browser.sessionId, profileId: this.profileId, threadId: this.owner.threadId, backend: 'managed-chromium', persistent: false, browserVersion: 'host',
        generation: browser.revision + 1, lifecycle: browser.personHolds ? 'human-controlled' : 'ready', createdAt: now, updatedAt: now
      } as BrowserSessionRecord
    }
  }

  async viewerTabs(): Promise<BrowserTab[]> {
    return this.tabs.inventory(this.reader).tabs.filter((tab) => tab.status === 'live').map((tab) => ({ id: tab.id, title: tab.title, url: tab.url }))
  }

  async frame(_context: BrowserToolContext, input: { tabId?: string; maxWidth?: number }): Promise<BrowserViewerFrame> {
    const tabId = input.tabId ?? this.firstTab()
    const frame = await this.tabs.viewCall(this.reader, tabId, 'frame', input.maxWidth ? { maxWidth: input.maxWidth } : {}) as BrowserViewerFrame
    return { ...frame, tabId }
  }

  async viewerNext(_context: BrowserToolContext, input: { tabId?: string; watchKey: string; maxWidth: number; maxFps: number; afterFrame: number; afterState: number; waitMs: number }): Promise<BrowserViewerUpdate> {
    const tabId = input.tabId ?? this.firstTab()
    const { tabId: _tabId, ...params } = input
    const update = await this.tabs.viewCall(this.reader, tabId, 'frame.next', params) as BrowserViewerUpdate
    const opened = update.opened ? await this.logical(update.opened) : undefined
    const openedBy = update.openedBy ? await this.logical(update.openedBy) : undefined
    const { opened: _opened, openedBy: _openedBy, ...rest } = update
    return { ...rest, tabId, ...(opened ? { opened } : {}), ...(openedBy ? { openedBy } : {}) }
  }

  async viewerStop(_context: BrowserToolContext, input: { watchKey: string }): Promise<void> {
    await this.tabs.viewStop(this.reader, { watchKey: input.watchKey })
  }

  /** The person takes the tab they see (`human`), or gives back every tab the views hold (`agent`). */
  async control(_context: BrowserToolContext, _sessionId: string, owner: 'agent' | 'human', options: { tabId?: string } = {}): Promise<BrowserToolOutput> {
    if (owner === 'human') {
      await this.tabs.takeControl(this.controller, options.tabId ?? this.firstTab())
      return {}
    }
    for (const tab of this.tabs.inventory(this.reader).tabs) {
      const holdToken = this.tabs.holdOf(this.controller, tab.id)
      if (holdToken) await this.tabs.releaseControl(this.controller, tab.id, holdToken)
    }
    return {}
  }

  async humanInput(_context: BrowserToolContext, input: { tabId?: string; input: BrowserHumanInput }): Promise<{ navigation?: unknown }> {
    const result = await this.personInput(input.tabId, { input: input.input }) as { navigation?: unknown } | undefined
    return result?.navigation ? { navigation: result.navigation } : {}
  }

  async humanInputs(_context: BrowserToolContext, input: { tabId: string; inputs: unknown[] }): Promise<BrowserHumanInputResult[]> {
    const result = await this.personInput(input.tabId, { inputs: input.inputs }) as { results?: BrowserHumanInputResult[] } | undefined
    if (!Array.isArray(result?.results) || result.results.length !== input.inputs.length) throw refusal('worker_disconnected', 'The browser did not answer each input')
    return result.results
  }

  async ownerCloseTab(_context: BrowserToolContext, _sessionId: string, tabId: string): Promise<BrowserToolOutput> {
    await this.tabs.closeTab(this.controller, tabId)
    return { tabs: await this.viewerTabs() }
  }

  async resizePage(): Promise<never> {
    throw refusal('unsupported', 'Watching never resizes this browser')
  }

  /** The person's own new tab (the view's New): it starts the browser when it is not running. */
  async openTab(url?: string): Promise<string> {
    return (await this.tabs.openTab(this.controller, url === undefined ? {} : { url })).id
  }

  /** Whether the views may close a page (only a browser that confirms closes per tab). */
  closes(): boolean {
    return this.tabs.browserOf(this.owner.ownerId)?.independentTabs === true
  }

  asSessions(): BrowserSessionManager {
    return this as unknown as BrowserSessionManager
  }

  private async personInput(tabId: string | undefined, params: Record<string, unknown>): Promise<unknown> {
    const tab = tabId ?? this.heldTab()
    const holdToken = tab ? this.tabs.holdOf(this.controller, tab) : undefined
    if (!tab || !holdToken) throw refusal('human_controlled', 'Take control of the browser first')
    const generation = this.tabs.inventory(this.reader).tabs.find((row) => row.id === tab)?.generation ?? 0
    return this.tabs.personInput(this.controller, tab, { holdToken, generation, params })
  }

  private heldTab(): string | undefined {
    return this.tabs.inventory(this.reader).tabs.find((tab) => this.tabs.holdOf(this.controller, tab.id))?.id
  }

  private firstTab(): string {
    const first = this.tabs.inventory(this.reader).tabs.find((tab) => tab.status === 'live')
    if (!first) throw refusal('session_closed', 'No page is open in this browser')
    return first.id
  }

  /** A worker tab the page opened by itself: the list learns it first, so the view names it by its logical id. */
  private async logical(workerTabId: string): Promise<string | undefined> {
    const known = this.tabs.logicalTab(this.owner.ownerId, workerTabId)
    if (known) return known
    await this.tabs.reconcile(this.owner.ownerId).catch(() => undefined)
    return this.tabs.logicalTab(this.owner.ownerId, workerTabId)
  }
}
