import { randomUUID } from 'node:crypto'
import { browserBackendCapabilities } from '../../../shared/browser/capabilities'
import type { BrowserTabsOperation, BrowserToolContext, BrowserToolOutput } from '../../../shared/browser/automation'
import type { BrowserAction, BrowserActionResult, BrowserHumanInput, BrowserHumanInputResult, BrowserObservation, BrowserSessionRecord, BrowserTab, BrowserViewerFrame, BrowserViewerUpdate, BrowserWaitCondition } from '../../../shared/browser/types'
import { BrowserAutomationError, type BrowserSessionManager } from '../automation/BrowserSessionManager'
import { hostGrantKey, type HostBrowserOwner, type HostBrowserTabs, type HostCloseAnswer, type HostTabClient } from './HostBrowserTabs'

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
 * passes the turn's own policy (`authorizeBrowserCall`). Screenshots, uploads and saved passwords are not offered in the
 * pilot yet; asking for a person is (`HostBrowserTabs.requestHuman`).
 */
export class HostAgentSessions {
  constructor(private readonly tabs: HostBrowserTabs, private readonly ownerOf: (threadId: string) => HostBrowserOwner | undefined,
    /** Told of each grant admitted, with its thread (so a thread's run end can end turn-keyed grants). */
    private readonly admitted?: (grantKey: string, threadId: string) => void) {}

  /** Admits the call's run to its thread's pilot browser (idempotent). */
  admit(context: BrowserToolContext): void {
    const { threadId } = context.execution
    const runId = hostGrantKey(context.execution)
    const owner = this.ownerOf(threadId)
    if (!owner || !runId) throw refusal('unsupported', 'This thread does not use the host browser')
    this.tabs.beginRun(owner, { runId, threadId })
    this.admitted?.(runId, threadId)
  }

  async open(context: BrowserToolContext, input: { url?: string; persistent?: boolean; workspaceId?: string }): Promise<BrowserToolOutput> {
    if (input.persistent !== undefined || input.workspaceId !== undefined) throw refusal('invalid_action', 'This browser keeps its own storage')
    this.admit(context)
    const tab = await this.tabs.agentTab(context, input.url === undefined ? {} : { url: input.url })
    const observation = await this.observation(context, tab.id, { includeScreenshot: false })
    return { capabilities: this.capabilities(), session: this.record(context), observation }
  }

  async tabs_(context: BrowserToolContext, sessionId: string | undefined, input: { operation?: BrowserTabsOperation; tabId?: string; url?: string }): Promise<BrowserToolOutput> {
    if (input.operation === 'take' || input.operation === 'hand_back') throw refusal('unsupported', 'This browser does not lend a parent\'s session to a subagent')
    if (sessionId === undefined) throw refusal('invalid_action', 'Name the session')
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
      // The run's own page to use from now (its next ask is about it); no person's view follows it, no other run moves.
      this.tabs.agentSelect(context, input.tabId)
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

  /** A run's ask for a person names the pilot's session; it is the run's own (admitted, and its grant decides the page). */
  assertHumanHandoffOwned(context: BrowserToolContext, request: { sessionId: string }): void {
    this.requireSession(request.sessionId)
    this.admit(context)
  }


  /** The dispatcher, typed as the session manager it calls (only the methods above are reached). */
  asSessions(): BrowserSessionManager {
    return { open: this.open.bind(this), tabs: this.tabs_.bind(this), observe: this.observe.bind(this), find: this.find.bind(this), act: this.act.bind(this),
      wait: this.wait.bind(this), extract: this.extract.bind(this), assertHumanHandoffOwned: this.assertHumanHandoffOwned.bind(this),
      // The pilot's pages are never lent to a subagent (`tabs_` refuses take).
      assertNotLent: () => undefined } as unknown as BrowserSessionManager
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
 * What `WatchedBrowser` calls on its sessions, for one view (one connection and view id) of a thread whose browser is a
 * pilot owner's. The route admitted the view (read to watch, control to hold, type and close). The view is its own
 * client of the pilot: it follows its own tab, holds at most one tab (taking another lets go of the first), and its
 * hold token is its own, so another view's release or a late answer cannot end or use it. Nothing here resizes a page.
 */
export class HostViewSessions {
  private readonly reader: HostTabClient
  private readonly controller: HostTabClient

  constructor(private readonly tabs: HostBrowserTabs, private readonly owner: HostBrowserOwner, private readonly profileId: string, clientKey: string) {
    this.reader = { owner, clientKey, access: 'read' }
    this.controller = { owner, clientKey, access: 'control' }
  }

  /** The owner's browser now (running, per-tab control, confirmed closes). */
  browser(): ReturnType<HostBrowserTabs['browserOf']> {
    return this.tabs.browserOf(this.owner.ownerId)
  }

  /** The view lost access: what it holds is given back, and its calls still under way get nothing. */
  async revoke(): Promise<void> {
    await this.tabs.revokeClient(this.owner.ownerId, this.controller.clientKey)
  }

  /** The person closes a page from this view: closed only when the worker confirmed it; else why it is still open. */
  closeTab(tabId: string): Promise<HostCloseAnswer> {
    return this.tabs.closeTab(this.controller, tabId)
  }

  /** Stay or Leave on a page that asked this view when it closed it (`promptId` as it was told). */
  answerClosePrompt(tabId: string, promptId: string, leave: boolean): Promise<HostCloseAnswer> {
    return this.tabs.answerClosePrompt(this.controller, tabId, promptId, leave)
  }

  /** Every open ask for a person on the owner's pages, oldest first (bounded: a few per page, pages as listed). */
  asks(): Array<{ tabId: string; requestId: string; reason: string }> {
    // In the order they were asked, across pages (oldest first).
    return this.tabs.inventory(this.reader).tabs.flatMap((tab) => (tab.asks ?? []).map((ask) => ({ tabId: tab.id, requestId: ask.requestId, reason: ask.display, seq: ask.seq })))
      .sort((a, b) => a.seq - b.seq).map(({ seq: _seq, ...ask }) => ask)
  }

  /** The person resumes one ask on the page this view holds (its own hold, the ask named). */
  resumeAsk(tabId: string, requestId: string): void {
    const holdToken = this.tabs.holdOf(this.controller, tabId)
    if (!holdToken) throw refusal('human_controlled', 'Take control of that page first')
    this.tabs.resumeAsk(this.controller, tabId, requestId, holdToken)
  }

  /** Whether a page is still listed (open, or interrupted to reopen): a page closed for good is not. */
  listed(tabId: string): boolean {
    return this.tabs.hasPage(this.owner.ownerId, tabId)
  }

  /** Whether a page is open now: an answer about another (one closed since it was asked) is dropped. */
  livePage(tabId: string): boolean {
    return this.tabs.hasPage(this.owner.ownerId, tabId, true)
  }

  /** The page a view that names none shows: the first open one. */
  firstLiveTab(): string | undefined {
    return this.tabs.pages(this.reader).firstLive
  }

  /** This view's pilot client key. */
  get clientKey(): string {
    return this.controller.clientKey
  }

  /** The page this view closed that is still open, and why (`promptId` only while its leave check waits for this view). */
  closePrompt(): { tabId: string; reason: 'beforeunload' | 'stalled' | 'cancelled'; promptId?: string } | undefined {
    const tab = this.tabs.inventory(this.reader).tabs.find((row) => row.closePrompt?.clientKey === this.controller.clientKey)
    if (!tab?.closePrompt) return undefined
    return { tabId: tab.id, reason: tab.closePrompt.reason, ...(tab.closePrompt.promptId ? { promptId: tab.closePrompt.promptId } : {}) }
  }

  /** The worker session the views follow now; undefined while the owner's browser is not running. */
  sessionId(): string | undefined {
    // A browser with no page open (its last closed; a run may still open another) is no page for the views to follow.
    const sessionId = this.tabs.browserOf(this.owner.ownerId)?.sessionId
    return sessionId && this.tabs.pages(this.reader).firstLive !== undefined ? sessionId : undefined
  }

  /** Whether any page is listed at all (an interrupted one included): none once the last closed for good. */
  anyPage(): boolean {
    return this.tabs.pages(this.reader).any
  }

  trustedSessionScope(input: { sessionId: string }): { threadId: string; record: BrowserSessionRecord } {
    const browser = this.tabs.browserOf(this.owner.ownerId)
    if (!browser?.sessionId || browser.sessionId !== input.sessionId) throw refusal('session_closed', 'Browser session is unavailable')
    const now = new Date().toISOString()
    return {
      threadId: this.owner.threadId,
      record: {
        id: browser.sessionId, profileId: this.profileId, threadId: this.owner.threadId, backend: 'managed-chromium', persistent: false, browserVersion: 'host',
        generation: browser.revision + 1, lifecycle: this.heldTab() ? 'human-controlled' : 'ready', createdAt: now, updatedAt: now
      } as BrowserSessionRecord
    }
  }

  /** The open pages, with the revision of the list they are (`WatchedBrowser` tells it to the views as `tabRevision`). */
  async viewerTabs(): Promise<BrowserTab[] & { revision: number }> {
    // As the browser has them now: a page that navigated since it opened (blank, then an address) is listed at its address.
    const listed = await this.tabs.freshInventory(this.reader)
    const tabs = listed.tabs.filter((tab) => tab.status === 'live').map((tab) => ({ id: tab.id, title: tab.title, url: tab.url }))
    return Object.assign(tabs, { revision: listed.revision })
  }

  /** The revision of the owner's tab list now. */
  tabRevision(): number {
    return this.tabs.inventory(this.reader).revision
  }

  async frame(_context: BrowserToolContext, input: { tabId?: string; maxWidth?: number }): Promise<BrowserViewerFrame> {
    const tabId = input.tabId ?? this.firstTab()
    const frame = await this.tabs.viewCall(this.reader, tabId, 'frame', input.maxWidth ? { maxWidth: input.maxWidth } : {}) as BrowserViewerFrame
    return { ...frame, tabId }
  }

  async viewerNext(_context: BrowserToolContext, input: { tabId?: string; watchKey: string; maxWidth: number; maxFps: number; afterFrame: number; afterState: number; waitMs: number; afterTab?: string }): Promise<BrowserViewerUpdate> {
    const tabId = input.tabId ?? this.firstTab()
    const { tabId: _tabId, afterTab, ...asked } = input
    // A watch that names no tab sees the first open page: counters of another page (the first closed, the next is first
    // now) mean nothing here, and the page is asked from its start. Nothing is kept per watch for this.
    const params = afterTab !== undefined && afterTab !== tabId ? { ...asked, afterFrame: 0, afterState: 0 } : asked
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
  async control(_context: BrowserToolContext, _sessionId: string, owner: 'agent' | 'human', options: { tabId?: string; chooser?: boolean } = {}): Promise<BrowserToolOutput> {
    if (owner === 'human') {
      const tabId = options.tabId ?? this.firstTab()
      // One hold per view: moving it to another tab lets go of the one it had.
      const before = this.heldTab()
      // The view answers the page's file picker when it asks (`chooser`), as for any held browser.
      await this.tabs.takeControl(this.controller, tabId, undefined, options.chooser ? { chooser: true } : {})
      const token = before && before !== tabId ? this.tabs.holdOf(this.controller, before) : undefined
      if (before && token) await this.tabs.releaseControl(this.controller, before, token).catch(() => undefined)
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
    const answer = await this.tabs.closeTab(this.controller, tabId)
    // A page that asks to stay is not closed: the caller must not move on as if it were.
    if (!answer.closed) throw new BrowserAutomationError({ code: 'cancelled', message: 'The page asked to stay open.', details: { reason: answer.reason } })
    return { tabs: await this.viewerTabs() }
  }

  async resizePage(): Promise<never> {
    throw refusal('unsupported', 'Watching never resizes this browser')
  }

  /** The person's own new tab (the view's New): it starts the browser when it is not running. */
  async openTab(url?: string): Promise<string> {
    return (await this.tabs.openTab(this.controller, url === undefined ? {} : { url })).id
  }

  asSessions(): BrowserSessionManager {
    return this as unknown as BrowserSessionManager
  }

  private async personInput(tabId: string | undefined, params: Record<string, unknown>): Promise<unknown> {
    const tab = tabId ?? this.heldTab()
    const holdToken = tab ? this.tabs.holdOf(this.controller, tab) : undefined
    if (!tab || !holdToken) throw refusal('human_controlled', 'Take control of the browser first')
    const generation = this.tabs.generationOf(this.reader, tab)
    return this.tabs.personInput(this.controller, tab, { holdToken, generation, params })
  }

  private heldTab(): string | undefined {
    return this.tabs.pages(this.controller).held
  }

  private firstTab(): string {
    const first = this.tabs.pages(this.reader).firstLive
    if (!first) throw refusal('session_closed', 'No page is open in this browser')
    return first
  }

  /** A worker tab the page opened by itself: the list learns it first, so the view names it by its logical id. */
  private async logical(workerTabId: string): Promise<string | undefined> {
    const known = this.tabs.logicalTab(this.owner.ownerId, workerTabId)
    if (known) return known
    await this.tabs.reconcile(this.owner.ownerId).catch(() => undefined)
    return this.tabs.logicalTab(this.owner.ownerId, workerTabId)
  }
}
