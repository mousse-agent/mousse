import { MAX_BROWSER_VIEW_ASK_CHARS } from '../../../shared/browser/threadView'
import { randomUUID } from 'node:crypto'
import type { BrowserAutomationTool, BrowserToolContext } from '../../../shared/browser/automation'
import type { BrowserWorkerRequest, BrowserWorkerResponse } from '../../../shared/browser/types'
import { browserNavigationUrl } from '../../../shared/browser/validation'
import { authorizeBrowserCall, BrowserAutomationError, type BrowserAutomationPolicy } from '../automation/BrowserSessionManager'
import type { BrowserBackendPort } from '../BrowserBackendRouter'

/**
 * Host browser tabs (pilot, #3182): one lazily started managed browser per browser owner, with a tab list the host keeps.
 *
 * - An owner is named by trusted host code (`HostBrowserOwner`): this module never guesses membership from a thread's
 *   display flags or creator. Only owners the pilot admits (`isPilotOwner`) get one; nothing else changes.
 * - Each tab has a stable logical id. It maps to the worker's current tab and a generation that moves when the page is
 *   recreated, so a reference or input from before cannot reach the new page.
 * - The tab list has a revision that moves on every change, and only then (`onChanged`).
 * - A run gets a grant (`beginRun`) with its own default tab, opened on first use. Ending the run (`endRun`) drops the
 *   grant and lets go of what it held; its pages stay open. A default tab a person or the page closed is not reopened
 *   for the run: it is told (`onRunTabClosed`) and opens another itself.
 * - Agent calls pass the same checks as every browser call (`authorizeBrowserCall`). Clients (windows and phones) are
 *   authorized by the caller for one owner, with read or control access; control access is needed for anything but pictures.
 * - Control is per tab: a person who takes a tab holds it with a hold token; input and release need that token, so a
 *   stale view (or the same view's earlier hold) cannot act. Selection is not kept here: each client keeps its own.
 * - Work on one tab (actions, input, control, close) is ordered per tab, so a long action never blocks another tab.
 * - Pilot browsers are disposable: never persistent, so no sign-in is kept (real sign-in persistence is not verified yet).
 *
 * Worker contract (optional): `session.open` with `independentTabs: true`; a worker that supports it answers
 * `independentTabs: true` in its result and then holds control per tab (`control.take` with `tabId`, `control.release` by
 * lease). A worker that does not keeps one control for the whole browser: a person may then take a tab only while no
 * other tab is held, and a run's action is refused while a person holds any tab.
 */

export interface HostBrowserOwner {
  /** Trusted owner key (one thread's own browser, or a personal bot's home and work threads together). */
  ownerId: string
  /** The thread the worker records the browser under (the owner's home thread). */
  threadId: string
}

/** A desktop window or phone the trusted caller already authorized for this owner, with its access. */
export interface HostTabClient { owner: HostBrowserOwner; clientKey: string; access: 'read' | 'control' }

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
  /** Open asks for a person on this page, oldest first. */
  asks?: Array<{ requestId: string; reason: string; display: string; runId: string; seq: number }>
  /** The page answered the last close with its leave-page check (`beforeunload`), or the close stalled or was cancelled: it is still open, for Stay or Leave. */
  closePrompt?: HostClosePrompt
}

/**
 * A page still open after a close asked for it. `clientKey`: the view that closed it, the only one that may answer it.
 * `promptId`: only while the page's own leave check (`beforeunload`) waits for that answer; a stalled or cancelled
 * close has none (nothing to answer).
 */
export interface HostClosePrompt { reason: HostCloseRefusal; promptId?: string; clientKey?: string }

/** Why a page is still open after a close asked for it (the worker's `tabs.close` answer). */
export type HostCloseRefusal = 'beforeunload' | 'cancelled' | 'stalled'
const CLOSE_REFUSALS: ReadonlySet<string> = new Set(['beforeunload', 'cancelled', 'stalled'])

/** A close's answer: closed only once the worker confirmed the page is gone; otherwise why it is still open. */
export type HostCloseAnswer = { closed: true; revision: number } | { closed: false; reason: HostCloseRefusal; promptId?: string; revision: number }

export interface HostTabInventory {
  ownerId: string
  revision: number
  /** The browser holds control per tab (worker answered `independentTabs`); false when not known or not running. */
  independentTabs: boolean
  /** The browser closes a page only through its leave-page check and confirms each close (worker answered `safeTabClose`). */
  safeTabClose: boolean
  running: boolean
  tabs: HostTabRow[]
}

type Holder = { kind: 'run'; runId: string } | { kind: 'person'; clientKey: string; leaseId: string; holdToken: string }

interface Tab {
  id: string
  workerTabId?: string
  generation: number
  status: 'live' | 'interrupted'
  title: string
  url: string
  openerId?: string
  closePrompt?: HostClosePrompt
  /**
   * The title a person watching sees (the browser's viewer list and pictures), kept apart from `title`, which is what an
   * agent's own list says (`Session` keeps the two apart on purpose).
   */
  viewerTitle?: string
  /** Open asks for a person on this page, oldest first: each its own, even with the same reason. */
  asks?: HostAsk[]
  /** Moves each time a picture told this tab's address: a list read before then is older news for this tab. */
  addressSeq?: number
  /** The run that opened it (only it may close it, and no other run uses it); none: a person's or a shared page. */
  runOwner?: string
  holder?: Holder
  queue: Promise<unknown>
}

interface Grant {
  runId: string; threadId: string; ownerId: string; defaultTab?: string; defaultClosed?: boolean; tabs: Set<string>
  /** The page this run used last: the one its ask for a person is about. */
  lastTab?: string
}

/** A run's ask for a person on one page (`browser_request_human`), open until Resume, a Stop of that run or the page's close. */
export interface HostAsk {
  requestId: string; runId: string
  /** The whole reason, as the run gave it (up to `MAX_ASK_REASON`). */
  reason: string
  /** The reason as views and lists show it (`askDisplay`): short enough that every open ask fits one message. */
  display: string
  at: number
  /** Its place among the owner's asks (later: greater). */
  seq: number
}

/** Most asks open on one page (a new one past it is refused; none is dropped), and the longest reason kept. */
const MAX_ASKS_PER_TAB = 16
/** Most asks open at once across an owner's pages: as many as a view is told of (`hostAsks`), so none is ever left out. */
const MAX_ASKS_PER_OWNER = 64
const MAX_ASK_REASON = 4_096

interface Owner {
  owner: HostBrowserOwner
  sessionId?: string
  independentTabs: boolean
  safeTabClose: boolean
  revision: number
  tabs: Map<string, Tab>
  closed: string[]
  /** Moves each time a tab joins or leaves the list (a read made meanwhile cannot say which tabs are open). */
  structure: number
  /** Numbers the owner's asks for a person in the order they were made. */
  askSeq: number
  /** Moves when a client's access is revoked: its calls still under way then get nothing. */
  clientEpochs: Map<string, number>
  queue: Promise<unknown>
}

const MAX_CLOSED = 256
const ID = /^[a-zA-Z0-9:_-]{1,160}$/

/** The tool, capability and effect each agent method is checked as (as `BrowserSessionManager` checks it). */
const AGENT_METHODS = {
  observe: { tool: 'browser_observe', capability: 'browser.observe', effect: 'read' },
  find: { tool: 'browser_find', capability: 'browser.observe', effect: 'read' },
  extract: { tool: 'browser_extract', capability: 'browser.extract', effect: 'read' },
  wait: { tool: 'browser_wait', capability: 'browser.observe', effect: 'read' },
  act: { tool: 'browser_act', capability: 'browser.action', effect: 'external' },
  frame: { tool: undefined, capability: 'browser.observe', effect: 'read' }
} as const satisfies Record<string, { tool: BrowserAutomationTool | undefined; capability: string; effect: 'read' | 'external' }>
export type HostAgentMethod = keyof typeof AGENT_METHODS
export type HostViewMethod = 'frame' | 'frame.next' | 'frame.stop'
const VIEW_METHODS = new Set<string>(['frame', 'frame.next', 'frame.stop'])

export interface HostBrowserTabsOptions {
  profileId: string
  /** The managed backend (the service's router), so sessions are routed and drained like every other. */
  broker: Pick<BrowserBackendPort, 'call'>
  /** Owners admitted to the pilot. Default: none. */
  isPilotOwner: (ownerId: string) => boolean
  /** The host's own browser policy, as `BrowserSessionManager` takes it. */
  policy?: BrowserAutomationPolicy
  /** Told after every change to an owner's tab list (revision moved), and only then. */
  onChanged?: (ownerId: string, revision: number) => void
  /** Told when a person's hold on a tab was taken over by another view (`clientKey`: the view that lost it). */
  onHoldTaken?: (ownerId: string, tabId: string, clientKey: string) => void
  /** Told when a tab a run could use was closed by a person, another run or the page itself. */
  onRunTabClosed?: (runId: string, tabId: string) => void
}

export class HostBrowserTabs {
  private readonly owners = new Map<string, Owner>()
  private readonly grants = new Map<string, Grant>()
  /** Reads of the browser's tab list under way, by owner: callers asking at once share one. */
  private readonly listings = new WeakMap<Owner, Promise<void>>()
  /** Runs that ended (bounded): a late call of theirs never admits them again. */
  private readonly ended = new Set<string>()
  private disposed = false

  constructor(private readonly options: HostBrowserTabsOptions) {}

  /** Admits a run to an owner's browser. The browser itself starts only when a tab is first needed. */
  beginRun(owner: HostBrowserOwner, run: { runId: string; threadId: string }): void {
    this.requireId(run.runId, 'runId')
    this.requireId(run.threadId, 'threadId')
    if (this.ended.has(run.runId)) throw refusal('policy_denied', 'This run has ended')
    const state = this.ownerState(owner)
    const existing = this.grants.get(run.runId)
    if (existing && (existing.ownerId !== state.owner.ownerId || existing.threadId !== run.threadId)) throw refusal('profile_mismatch', 'This run already uses another browser')
    if (!existing) this.grants.set(run.runId, { runId: run.runId, threadId: run.threadId, ownerId: state.owner.ownerId, tabs: new Set() })
  }

  /** Ends a run's access: its grant goes and what it held is let go of. Its pages stay open. Queued opens of it are refused. */
  async endRun(runId: string): Promise<void> {
    this.ended.add(runId)
    if (this.ended.size > 4096) this.ended.delete(this.ended.values().next().value!)
    const grant = this.grants.get(runId)
    if (!grant) return
    this.grants.delete(runId)
    const state = this.owners.get(grant.ownerId)
    if (!state) return
    let changed = grant.defaultTab !== undefined
    for (const tab of state.tabs.values()) {
      if (tab.holder?.kind === 'run' && tab.holder.runId === runId) { tab.holder = undefined; changed = true }
      // Its pages stay open, shared: a person's or a later run's to use (a later run never closes them).
      if (tab.runOwner === runId) { tab.runOwner = undefined; changed = true }
    }
    if (changed) this.bump(state)
    await this.serial(state, () => this.stopIfIdle(state))
  }

  /** Lets go of everything a client held (its access was revoked or it disconnected). */
  async revokeClient(ownerId: string, clientKey: string): Promise<void> {
    const state = this.owners.get(ownerId)
    if (!state) return
    state.clientEpochs.set(clientKey, (state.clientEpochs.get(clientKey) ?? 0) + 1)
    await Promise.all([...state.tabs.values()].map((tab) => tab.holder?.kind === 'person' && tab.holder.clientKey === clientKey
      ? this.onTab(tab, () => this.dropHold(state, tab, clientKey)) : undefined))
  }

  // ---- Agent adapter: every call names the run's turn (`context`), checked as any browser call is. ----

  /**
   * The run's own default tab, opened (and the browser started) on first use. Two runs never share one. Once a person or
   * the page closed it, it is refused (`tab_closed`): the run opens another with `openTab`.
   */
  async agentTab(context: BrowserToolContext, input: { url?: string } = {}): Promise<HostTabRow> {
    this.authorize(context, 'browser_open', 'browser.session', 'external', input)
    const url = input.url === undefined ? undefined : browserNavigationUrl(input.url)
    const grant = this.grantOf(context)
    const state = this.requireOwner(grant.ownerId)
    const signal = this.signal(context)
    return this.serial(state, async () => {
      this.assertGrant(grant)
      const current = grant.defaultTab ? state.tabs.get(grant.defaultTab) : undefined
      if (current) return this.row(state, current)
      if (grant.defaultClosed) throw refusal('tab_closed', 'Your tab was closed; open a new one with browser_tabs')
      const tab = await this.openLocked(state, url, undefined, signal, () => this.assertGrant(grant), (opened) => {
        grant.defaultTab = opened.id
        grant.tabs.add(opened.id)
        opened.runOwner = grant.runId
      })
      return this.row(state, tab)
    })
  }

  /** A new tab for the run (it joins its grant). `openerId` names one of its tabs it came from. */
  async agentOpenTab(context: BrowserToolContext, input: { url?: string; openerId?: string } = {}): Promise<HostTabRow> {
    this.authorize(context, 'browser_tabs', 'browser.session', 'external', input)
    const url = input.url === undefined ? undefined : browserNavigationUrl(input.url)
    const grant = this.grantOf(context)
    const state = this.requireOwner(grant.ownerId)
    if (input.openerId !== undefined && !this.mayUse(grant, state.tabs.get(input.openerId))) throw refusal('policy_denied', 'This run has no access to that tab')
    return this.serial(state, async () => {
      this.assertGrant(grant)
      const tab = await this.openLocked(state, url, input.openerId, this.signal(context), () => this.assertGrant(grant), (opened) => { grant.tabs.add(opened.id); opened.runOwner = grant.runId; grant.lastTab = opened.id })
      return this.row(state, tab)
    })
  }

  /**
   * A run asks a person to act on the page it used last (`browser_request_human`): a new open ask on that page, its own
   * even with the same reason as another. A run with no page of its own to ask about is refused (nothing is opened for it).
   * Only that page pauses for agents; the ask stays through the run's end, until a person resumes it on that page, a Stop
   * of the run, or the page's confirmed close.
   */
  requestHuman(context: BrowserToolContext, input: { reason: string }): { requestId: string; state: 'waiting-human'; tabId: string } {
    this.authorize(context, 'browser_request_human', 'browser.task', 'external', input)
    const grant = this.grantOf(context)
    const state = this.requireOwner(grant.ownerId)
    // The page it used last (a page it opened or switched to counts); a page that closed is never swapped for another.
    const tabId = grant.lastTab ?? grant.defaultTab
    const tab = tabId ? state.tabs.get(tabId) : undefined
    if (!tab || !this.mayUse(grant, tab) || tab.status !== 'live') throw refusal('invalid_action', 'Open a page first: there is no page to ask a person about.')
    // Every ask accepted stays until it is answered: a full page or browser refuses a new one instead of dropping one.
    if ((tab.asks?.length ?? 0) >= MAX_ASKS_PER_TAB) throw refusal('too_many_asks', `This page already has ${MAX_ASKS_PER_TAB} open asks for a person; wait for one to be answered.`)
    const open = [...state.tabs.values()].reduce((count, other) => count + (other.asks?.length ?? 0), 0)
    if (open >= MAX_ASKS_PER_OWNER) throw refusal('too_many_asks', `This browser already has ${MAX_ASKS_PER_OWNER} open asks for a person; wait for one to be answered.`)
    const reason = String(input.reason).slice(0, MAX_ASK_REASON)
    state.askSeq += 1
    const ask: HostAsk = { requestId: `ask_${randomUUID()}`, runId: grant.runId, reason, display: askDisplay(reason), at: Date.now(), seq: state.askSeq }
    tab.asks = [...(tab.asks ?? []), ask]
    this.bump(state)
    return { requestId: ask.requestId, state: 'waiting-human', tabId: tab.id }
  }

  /**
   * A person resumes one ask, deliberately: from a view that holds that page now (its hold token), naming that ask. Any
   * other (another page, a stale or unknown request, no hold) is refused and nothing is answered.
   */
  resumeAsk(client: HostTabClient, tabId: string, requestId: string, holdToken: string): { resumed: true; revision: number } {
    const state = this.clientOwner(client, 'control')
    const tab = this.tabOf(state, tabId)
    this.requireHold(tab, client, holdToken)
    const index = tab.asks?.findIndex((ask) => ask.requestId === requestId) ?? -1
    if (index < 0) throw refusal('stale_request', 'This page is not asking that now')
    tab.asks = tab.asks!.filter((_ask, at) => at !== index)
    this.bump(state)
    return { resumed: true, revision: state.revision }
  }

  /** A run makes one of its pages the one it uses (`browser_tabs` switch): its next ask is about that page. Nothing else moves. */
  agentSelect(context: BrowserToolContext, tabId: string): void {
    this.authorize(context, 'browser_tabs', 'browser.session', 'read', { tabId })
    const grant = this.grantOf(context)
    const state = this.requireOwner(grant.ownerId)
    const tab = state.tabs.get(tabId)
    if (!tab || !this.mayUse(grant, tab) || tab.status !== 'live') throw refusal('policy_denied', 'This run has no access to that tab')
    grant.lastTab = tab.id
  }

  /** A run was stopped (its work cancelled): its open asks end, wherever they are. A run that just finished keeps them. */
  cancelAsks(runId: string): void {
    for (const state of this.owners.values()) {
      let changed = false
      for (const tab of state.tabs.values()) {
        if (!tab.asks?.some((ask) => ask.runId === runId)) continue
        tab.asks = tab.asks.filter((ask) => ask.runId !== runId)
        changed = true
      }
      if (changed) this.bump(state)
    }
  }

  /** The run's tabs (its grant), with the owner's revision. */
  agentInventory(context: BrowserToolContext): HostTabInventory {
    this.authorize(context, 'browser_tabs', 'browser.session', 'read')
    const grant = this.grantOf(context)
    return this.inventoryOf(this.requireOwner(grant.ownerId), (tab) => this.mayUse(grant, tab))
  }

  /** The run closes one of its tabs (the actual page, everywhere). */
  async agentCloseTab(context: BrowserToolContext, tabId: string): Promise<HostCloseAnswer> {
    this.authorize(context, 'browser_tabs', 'browser.session', 'external', { tabId })
    const grant = this.grantOf(context)
    const state = this.requireOwner(grant.ownerId)
    // A run closes only pages it opened: never a person's page, a shared one or another run's.
    if (!grant.tabs.has(tabId) && !state.closed.includes(tabId)) throw refusal('policy_denied', state.tabs.has(tabId) ? 'Only the person closes this tab' : 'This run has no access to that tab')
    return this.close(state, tabId, this.signal(context), grant.runId, () => {
      this.assertGrant(grant)
      // A page a person holds is theirs while they hold it: the run does not close it under them.
      if (state.tabs.get(tabId)?.holder?.kind === 'person') throw refusal('human_controlled', 'A person is using this tab')
    })
  }

  /**
   * A run's call on one of its tabs. A tab a person holds refuses the run until they let go. `generation`, when given,
   * must be the tab's current one. Actions on one tab are ordered; reads and other tabs never wait on them.
   */
  async agentCall(context: BrowserToolContext, tabId: string, method: HostAgentMethod, params: Record<string, unknown> = {}, input: { generation?: number } = {}): Promise<unknown> {
    const check = AGENT_METHODS[method]
    if (!check) throw refusal('unsupported', 'Not a tab method')
    this.authorize(context, check.tool, check.capability, check.effect, { tabId, ...params })
    const grant = this.grantOf(context)
    const state = this.requireOwner(grant.ownerId)
    const tab = this.tabOf(state, tabId)
    if (!this.mayUse(grant, tab)) throw refusal('policy_denied', 'This tab belongs to another run')
    const signal = this.signal(context)
    const send = (): Promise<unknown> => {
      this.assertGrant(grant)
      const live = this.live(state, tab, input.generation)
      if (tab.holder?.kind === 'person') throw refusal('human_controlled', 'A person is using this tab')
      // A page waiting for a person: no action of an agent there until a person resumes (reads go on).
      if (method === 'act' && tab.asks?.length) throw refusal('human_controlled', 'This page waits for a person to act and resume; carry on elsewhere or wait.')
      if (method === 'act' && !state.independentTabs && [...state.tabs.values()].some((other) => other.holder?.kind === 'person')) {
        throw refusal('human_controlled', 'A person is using this browser')
      }
      if (method === 'act' && !(tab.holder?.kind === 'run' && tab.holder.runId === grant.runId)) {
        tab.holder = { kind: 'run', runId: grant.runId }
        this.bump(state)
      }
      return this.call(state, method, { ...params, sessionId: live.sessionId, tabId: live.workerTabId }, signal).then((result) => {
        // The page this run used last, once the use went through: what its ask for a person is about.
        grant.lastTab = tab.id
        return result
      })
    }
    return method === 'act' ? this.onTab(tab, send) : send()
  }

  // ---- Viewer adapter: a client the caller authorized for this owner. ----

  /** The owner's whole tab list. */
  inventory(client: HostTabClient): HostTabInventory {
    return this.inventoryOf(this.clientOwner(client, 'read'), () => true, true)
  }

  /** A new tab opened from a window or phone with control access; the browser starts if it is not running. No run needed. */
  async openTab(client: HostTabClient, input: { url?: string; openerId?: string; signal?: AbortSignal } = {}): Promise<HostTabRow> {
    const state = this.clientOwner(client, 'control')
    const url = input.url === undefined ? undefined : browserNavigationUrl(input.url)
    if (input.openerId !== undefined) this.tabOf(state, input.openerId)
    const still = this.clientStill(state, client)
    return this.serial(state, async () => this.row(state, await this.openLocked(state, url, input.openerId, input.signal, still)))
  }

  /**
   * Asks the page to close, as a person closing it would (its leave-page check runs). Answers closed only once the worker
   * confirmed the page is gone; a page that asks to stay (or a close that stalled or was cancelled) stays in the list with
   * `closePrompt`, for Stay or Leave (`answerClosePrompt`). A retry of a close that already happened answers the same.
   */
  async closeTab(client: HostTabClient, tabId: string, signal?: AbortSignal): Promise<HostCloseAnswer> {
    const state = this.clientOwner(client, 'control')
    return this.close(state, tabId, signal, undefined, this.clientStill(state, client), client.clientKey)
  }

  /**
   * The view that closed a page answers its leave-page check: Leave (`leave`) or Stay, naming the prompt it was told
   * (`promptId`). Anything else (another view, an older prompt, a stalled or cancelled close, a prompt the page no longer
   * shows) is refused as `stale_prompt`, never taken as an ordinary close and never forced. It needs no hold: the host
   * takes the page for that one answer and gives it back. Leave closes the page once the worker confirms it.
   */
  async answerClosePrompt(client: HostTabClient, tabId: string, promptId: string, leave: boolean, signal?: AbortSignal): Promise<HostCloseAnswer> {
    const state = this.clientOwner(client, 'control')
    const still = this.clientStill(state, client)
    const tab = this.tabOf(state, tabId)
    await this.onTab(tab, async () => {
      still()
      const live = this.live(state, tab)
      const prompt = tab.closePrompt
      if (!prompt?.promptId || prompt.promptId !== promptId || prompt.clientKey !== client.clientKey) throw refusal('stale_prompt', 'This page is no longer asking this view whether to leave')
      const held = tab.holder?.kind === 'person' ? tab.holder : undefined
      const lease = held?.leaseId ?? (await this.call(state, 'control.take', { sessionId: live.sessionId, owner: 'human', tabId: live.workerTabId }, signal) as { controlLeaseId?: unknown }).controlLeaseId
      if (typeof lease !== 'string') throw refusal('worker_disconnected', 'The browser did not hand over the page')
      try {
        await this.call(state, 'human.input', { sessionId: live.sessionId, tabId: live.workerTabId, controlLeaseId: lease, input: { kind: 'dialog', accept: leave } }, signal)
      } catch (error) {
        // The page no longer shows the question (answered in the page, or gone): the prompt is stale.
        if (state.tabs.has(tab.id) && tab.closePrompt === prompt) { tab.closePrompt = undefined; this.bump(state) }
        if (error instanceof BrowserAutomationError && error.code !== 'worker_disconnected') throw refusal('stale_prompt', 'This page is no longer asking whether to leave')
        throw error
      } finally {
        if (!held && state.tabs.has(tab.id)) await this.call(state, 'control.release', { sessionId: live.sessionId, controlLeaseId: lease, tabId: live.workerTabId }).catch(() => undefined)
      }
      if (!leave) { tab.closePrompt = undefined; this.bump(state) }
    })
    if (!leave) return { closed: false, reason: 'beforeunload', revision: state.revision }
    if (state.tabs.get(tabId)?.closePrompt?.promptId === promptId) tab.closePrompt = undefined
    // Leave: the page goes once Chromium destroyed it; the list learns it from the worker.
    await this.reconcile(state.owner.ownerId, signal)
    return state.tabs.has(tabId) ? { closed: false, reason: 'stalled', revision: state.revision } : { closed: true, revision: state.revision }
  }

  /** Watching a tab: pictures only, never layout or control. */
  async viewCall(client: HostTabClient, tabId: string, method: HostViewMethod, params: Record<string, unknown> = {}, signal?: AbortSignal): Promise<unknown> {
    if (!VIEW_METHODS.has(method)) throw refusal('unsupported', 'Not a view method')
    const state = this.clientOwner(client, 'read')
    const tab = this.tabOf(state, tabId)
    const live = this.live(state, tab)
    const result = await this.call(state, method, { ...params, sessionId: live.sessionId, tabId: live.workerTabId }, signal)
    // A picture's answer says the tab's address and title as its page committed them: the list follows, for this tab only.
    const said = result as { tabId?: unknown; url?: unknown; title?: unknown } | undefined
    if (said && said.tabId === live.workerTabId && tab.workerTabId === live.workerTabId && state.tabs.get(tab.id) === tab) this.noteAddress(state, tab, said.url, said.title)
    return result
  }

  /**
   * The owner's tab list with each page's address and title as the browser has them now: one read of the browser's list
   * (shared by callers asking at once), for a view that lists tabs (on a tab change, never per picture).
   */
  async freshInventory(client: HostTabClient): Promise<HostTabInventory> {
    const state = this.clientOwner(client, 'read')
    let reading = this.listings.get(state)
    if (!reading) {
      reading = this.readForViews(state).catch(() => undefined).finally(() => this.listings.delete(state))
      this.listings.set(state, reading)
    }
    await reading
    return this.inventory(client)
  }

  /**
   * One read of the browser's viewer list (each page's address and the title a person sees), outside the owner's order so
   * a page asking whether to leave never holds up opening or closing, given up after a short wait. Tabs open or close by
   * it only when nothing opened or closed while it was read (the read could not have seen that).
   */
  private async readForViews(state: Owner): Promise<void> {
    const sessionId = state.sessionId
    if (!sessionId) return
    const changes = state.structure
    const marks = this.addressMarks(state)
    const listed = await this.call(state, 'tabs.list', { sessionId, viewer: true }, AbortSignal.timeout(2_000)).catch(() => undefined) as Listed | undefined
    if (!listed || state.sessionId !== sessionId) return
    // Applied in the owner's order: an open or close under way when it was read has finished, and is seen to have moved.
    await this.serial(state, async () => {
      if (state.sessionId !== sessionId) return
      const whole = state.structure === changes
      this.applyListing(state, listed, true, whole, marks)
      if (whole) await this.stopIfIdle(state)
    })
  }

  /** Each tab's picture-told address count as a list read starts (`applyListing` compares it when the read answers). */
  private addressMarks(state: Owner): Map<Tab, number | undefined> {
    return new Map([...state.tabs.values()].map((tab) => [tab, tab.addressSeq]))
  }

  /** A tab's committed address and title changed: the list says so (a new revision, only when something changed). */
  private noteAddress(state: Owner, tab: Tab, url: unknown, title: unknown): void {
    // Only a page that moved to another address is news here: a picture's title alone can lag the page's (the list read
    // says the newer one), so it never changes the list by itself, and nothing is read again for it.
    if (typeof url !== 'string' || !url || url === tab.url) return
    tab.url = url
    tab.addressSeq = (tab.addressSeq ?? 0) + 1
    if (typeof title === 'string') tab.viewerTitle = title
    this.bump(state)
  }

  /**
   * A person takes one tab. The latest intentional taker wins (a run there is refused until they let go). Answers a new
   * hold token: input and release need it, and taking again (even from the same view) replaces it.
   */
  /**
   * `chooser`: the page's file picker is answered through the person's view while they hold it (the worker intercepts it
   * for this tab); without it the page's picker stays the page's own, as for a hold that takes no files.
   */
  async takeControl(client: HostTabClient, tabId: string, signal?: AbortSignal, options: { chooser?: boolean } = {}): Promise<{ tab: HostTabRow; holdToken: string }> {
    const state = this.clientOwner(client, 'control')
    const tab = this.tabOf(state, tabId)
    const still = this.clientStill(state, client)
    return this.onTab(tab, async () => {
      still()
      const live = this.live(state, tab)
      if (!state.independentTabs && [...state.tabs.values()].some((other) => other !== tab && other.holder?.kind === 'person' && other.holder.clientKey !== client.clientKey)) {
        throw refusal('browser_busy', 'This browser holds control for all its tabs at once; a person uses another tab')
      }
      const result = await this.call(state, 'control.take', { sessionId: live.sessionId, owner: 'human', tabId: live.workerTabId, ...(options.chooser ? { chooser: true } : {}) }, signal) as { controlLeaseId?: unknown }
      if (typeof result?.controlLeaseId !== 'string') throw refusal('worker_disconnected', 'The browser did not hand over control')
      // Revoked while the browser handed over: the hold is given straight back.
      try { still() } catch (error) {
        await this.call(state, 'control.release', { sessionId: live.sessionId, controlLeaseId: result.controlLeaseId, tabId: live.workerTabId }).catch(() => undefined)
        throw error
      }
      const holdToken = `hold_${randomUUID()}`
      const before = tab.holder
      tab.holder = { kind: 'person', clientKey: client.clientKey, leaseId: result.controlLeaseId, holdToken }
      // One control for the whole browser: the worker's new lease replaced this view's hold on any other tab.
      if (!state.independentTabs) for (const other of state.tabs.values()) if (other !== tab && other.holder?.kind === 'person' && other.holder.clientKey === client.clientKey) other.holder = undefined
      // Another view held this page: it is told at once that its hold is gone (the latest intentional taker wins).
      if (before?.kind === 'person' && before.clientKey !== client.clientKey) this.options.onHoldTaken?.(state.owner.ownerId, tab.id, before.clientKey)
      this.bump(state)
      return { tab: this.row(state, tab), holdToken }
    })
  }

  /** The person lets go of the tab they hold, by their current hold token. */
  async releaseControl(client: HostTabClient, tabId: string, holdToken: string, signal?: AbortSignal): Promise<HostTabRow> {
    const state = this.clientOwner(client, 'control')
    const tab = this.tabOf(state, tabId)
    return this.onTab(tab, async () => {
      const holder = this.requireHold(tab, client, holdToken)
      if (tab.status === 'live' && state.sessionId) {
        await this.call(state, 'control.release', { sessionId: state.sessionId, controlLeaseId: holder.leaseId, tabId: tab.workerTabId }, signal)
      }
      tab.holder = undefined
      this.bump(state)
      return this.row(state, tab)
    })
  }

  /** A person's input on the tab they hold, by their current hold token and the generation of the page they saw. */
  async personInput(client: HostTabClient, tabId: string, input: { holdToken: string; generation: number; params: Record<string, unknown> }, signal?: AbortSignal): Promise<unknown> {
    const state = this.clientOwner(client, 'control')
    const tab = this.tabOf(state, tabId)
    return this.onTab(tab, () => {
      const holder = this.requireHold(tab, client, input.holdToken)
      const live = this.live(state, tab, input.generation)
      return this.call(state, 'human.input', { ...input.params, sessionId: live.sessionId, tabId: live.workerTabId, controlLeaseId: holder.leaseId }, signal)
    })
  }

  /**
   * Opens an interrupted tab again on its last address (an explicit action; nothing is replayed): a new page under the same
   * logical id with the next generation.
   */
  async reopenTab(client: HostTabClient, tabId: string, signal?: AbortSignal): Promise<HostTabRow> {
    const state = this.clientOwner(client, 'control')
    const still = this.clientStill(state, client)
    return this.serial(state, async () => {
      const tab = this.tabOf(state, tabId)
      if (tab.status === 'live') return this.row(state, tab)
      const url = tab.url && tab.url !== 'about:blank' ? tab.url : undefined
      const opened = await this.launchOrNew(state, url, signal, still)
      if (!state.tabs.has(tab.id)) { await this.dropWorkerTab(state, opened.id); throw refusal('session_closed', 'That tab is closed') }
      Object.assign(tab, { workerTabId: opened.id, generation: tab.generation + 1, status: 'live' as const, title: opened.title, viewerTitle: opened.title, holder: undefined })
      this.bump(state)
      return this.row(state, tab)
    })
  }

  /**
   * Re-reads the worker's tabs: a page closed on its own leaves the list (its runs are told), and a page a page opened by
   * itself (a pop-up, a link to a new window) joins it as a shared page. The browser stops once its last page closed
   * on its own and no run holds a grant. No change, no revision.
   */
  async reconcile(ownerId: string, signal?: AbortSignal): Promise<void> {
    const state = this.requireOwner(ownerId)
    await this.serial(state, async () => {
      const sessionId = state.sessionId
      if (!sessionId) return
      const marks = this.addressMarks(state)
      const listed = await this.call(state, 'tabs.list', { sessionId }, signal).catch(() => undefined) as Listed | undefined
      if (!listed || state.sessionId !== sessionId) return
      this.applyListing(state, listed, false, true, marks)
      await this.stopIfIdle(state)
    })
  }

  /**
   * What the browser listed, applied: each tab's address (and, from the viewer's list, `titled`, the title a person
   * sees); with `structure`, tabs it no longer has leave and ones it has that are not listed here join.
   */
  private applyListing(state: Owner, listed: Listed, titled: boolean, structure: boolean, marks: Map<Tab, number | undefined>): void {
    const live = new Map((listed.tabs ?? []).map((tab) => [tab.id, tab]))
    let changed = false
    for (const tab of [...state.tabs.values()]) {
      if (tab.status !== 'live' || !tab.workerTabId) continue
      const seen = live.get(tab.workerTabId)
      if (!seen) { if (structure) this.forgetTab(state, tab.id); continue }
      // A picture told this tab's address after the list was read: the list is older news for it (A, then B, then A
      // again included), so it keeps what the picture said.
      if (marks.get(tab) !== tab.addressSeq) continue
      const url = seen.url ?? tab.url
      if (url !== tab.url) { tab.url = url; changed = true }
      if (titled && typeof seen.title === 'string' && seen.title !== tab.viewerTitle) { tab.viewerTitle = seen.title; changed = true }
    }
    if (structure) {
      const known = new Set([...state.tabs.values()].map((tab) => tab.workerTabId))
      for (const [workerTabId, seen] of live) {
        if (known.has(workerTabId)) continue
        const id = `htab_${randomUUID()}`
        // A page found by a view's list: its title is a person's, never told to an agent as the agent list's.
        state.tabs.set(id, { id, workerTabId, generation: 1, status: 'live', title: titled ? '' : seen.title ?? '', ...(titled && seen.title !== undefined ? { viewerTitle: seen.title } : {}), url: seen.url ?? '', queue: Promise.resolve() })
        state.structure += 1
        changed = true
      }
    }
    if (changed) this.bump(state)
  }

  /** The owner's browser now, for adapters: its worker session (while running) and whether a person holds a tab. */
  browserOf(ownerId: string): { sessionId?: string; independentTabs: boolean; safeTabClose: boolean; revision: number; personHolds: boolean } | undefined {
    const state = this.owners.get(ownerId)
    if (!state || this.disposed) return undefined
    return {
      ...(state.sessionId ? { sessionId: state.sessionId } : {}),
      independentTabs: state.independentTabs,
      safeTabClose: state.safeTabClose,
      revision: state.revision,
      personHolds: [...state.tabs.values()].some((tab) => tab.holder?.kind === 'person')
    }
  }

  /**
   * Whether a page is listed (`live`: and open now), read straight from the list: constant time, and never throwing (false
   * once the service stopped). For checks on each answer; no access check of its own (the adapter is the owner's).
   */
  hasPage(ownerId: string, tabId: string, live = false): boolean {
    const tab = this.disposed ? undefined : this.owners.get(ownerId)?.tabs.get(tabId)
    return !!tab && (!live || tab.status === 'live')
  }

  /** The logical tab a worker tab id is now; undefined for one the list does not know (yet). */
  logicalTab(ownerId: string, workerTabId: string): string | undefined {
    for (const tab of this.owners.get(ownerId)?.tabs.values() ?? []) if (tab.workerTabId === workerTabId && tab.status === 'live') return tab.id
    return undefined
  }

  /** A watcher stops (`frame.stop`): its waiting update is answered; the browser-wide call names no tab. */
  async viewStop(client: HostTabClient, params: { watchKey: string }): Promise<void> {
    const state = this.clientOwner(client, 'read')
    if (!state.sessionId) return
    await this.call(state, 'frame.stop', { sessionId: state.sessionId, watchKey: params.watchKey }).catch(() => undefined)
  }

  /**
   * What a view's capture checks on each picture, read straight from the list (no rows built, nothing asked of the
   * browser): whether any page is listed (an interrupted one included), the first open one, the page this client holds,
   * and a page's generation.
   */
  pages(client: HostTabClient): { any: boolean; firstLive?: string; held?: string } {
    const state = this.clientOwner(client, 'read')
    let firstLive: string | undefined
    let held: string | undefined
    for (const tab of state.tabs.values()) {
      if (firstLive === undefined && tab.status === 'live') firstLive = tab.id
      if (held === undefined && tab.holder?.kind === 'person' && tab.holder.clientKey === client.clientKey) held = tab.id
    }
    return { any: state.tabs.size > 0, ...(firstLive ? { firstLive } : {}), ...(held ? { held } : {}) }
  }

  /** A page's generation now (0 when it is not listed). */
  generationOf(client: HostTabClient, tabId: string): number {
    return this.clientOwner(client, 'read').tabs.get(tabId)?.generation ?? 0
  }

  /** Whether `holdToken` is the client's current hold of a tab (for adapters keeping one hold per view). */
  holdOf(client: HostTabClient, tabId: string): string | undefined {
    const holder = this.owners.get(client.owner.ownerId)?.tabs.get(tabId)?.holder
    return holder?.kind === 'person' && holder.clientKey === client.clientKey ? holder.holdToken : undefined
  }

  /** Stops every pilot browser (service shutdown). Queued and late launches are closed. */
  async dispose(): Promise<void> {
    this.disposed = true
    await Promise.all([...this.owners.values()].map(async (state) => {
      const sessionId = state.sessionId
      if (sessionId) {
        this.interrupt(state)
        await this.call(state, 'session.close', { sessionId }, AbortSignal.timeout(5_000)).catch(() => undefined)
      }
      await state.queue
    }))
  }

  // ---- internals ----

  private authorize(context: BrowserToolContext, tool: BrowserAutomationTool | undefined, capability: string, effect: 'read' | 'write' | 'external', request?: unknown): void {
    authorizeBrowserCall({ profileId: this.options.profileId, policy: this.options.policy }, context, tool, capability, effect, request)
  }

  private signal(context: BrowserToolContext): AbortSignal {
    const deadline = AbortSignal.timeout(Math.min(2_147_483_647, Math.max(1, context.policy.maxElapsedMs)))
    return context.signal ? AbortSignal.any([context.signal, deadline]) : deadline
  }

  private grantOf(context: BrowserToolContext): Grant {
    const runId = hostGrantKey(context.execution)
    const grant = runId ? this.grants.get(runId) : undefined
    if (!grant || grant.threadId !== context.execution.threadId) throw refusal('policy_denied', 'This run has no access to the browser')
    return grant
  }

  /** A run uses its own pages and shared ones (a person's, or an ended run's); never another run's. */
  private mayUse(grant: Grant, tab: Tab | undefined): tab is Tab {
    return !!tab && (tab.runOwner === undefined || tab.runOwner === grant.runId)
  }

  /** The grant is still the run's (not ended) and the service still runs. */
  private assertGrant(grant: Grant): void {
    if (this.disposed) throw refusal('session_closed', 'Profile browser services are stopped')
    if (this.grants.get(grant.runId) !== grant) throw refusal('policy_denied', 'This run has ended')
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
    const state: Owner = { owner: { ...owner }, independentTabs: false, safeTabClose: false, revision: 0, tabs: new Map(), closed: [], structure: 0, askSeq: 0, clientEpochs: new Map(), queue: Promise.resolve() }
    this.owners.set(owner.ownerId, state)
    return state
  }

  /** A check that the client's access was not revoked since now (`revokeClient`). */
  private clientStill(state: Owner, client: HostTabClient): () => void {
    const epoch = state.clientEpochs.get(client.clientKey) ?? 0
    return () => {
      if (this.disposed) throw refusal('session_closed', 'Profile browser services are stopped')
      if ((state.clientEpochs.get(client.clientKey) ?? 0) !== epoch) throw refusal('policy_denied', 'This view no longer has access to the browser')
    }
  }

  private clientOwner(client: HostTabClient, need: 'read' | 'control'): Owner {
    this.requireId(client.clientKey, 'clientKey')
    if (need === 'control' && client.access !== 'control') throw refusal('policy_denied', 'Watching gives no control of this browser')
    return this.ownerState(client.owner)
  }

  private requireOwner(ownerId: string): Owner {
    const state = this.owners.get(ownerId)
    if (!state || !this.options.isPilotOwner(ownerId)) throw refusal('session_closed', 'This browser is not open')
    if (this.disposed) throw refusal('session_closed', 'Profile browser services are stopped')
    return state
  }

  private tabOf(state: Owner, tabId: string): Tab {
    const tab = state.tabs.get(tabId)
    if (!tab) throw refusal('session_closed', 'That tab is closed')
    return tab
  }

  private live(state: Owner, tab: Tab, generation?: number): { sessionId: string; workerTabId: string } {
    if (!state.tabs.has(tab.id)) throw refusal('session_closed', 'That tab is closed')
    if (generation !== undefined && generation !== tab.generation) throw refusal('stale_tab', 'That page was replaced; look at the tab again')
    if (tab.status !== 'live' || !tab.workerTabId || !state.sessionId) throw refusal('session_closed', 'That tab was interrupted; reopen it to use it')
    return { sessionId: state.sessionId, workerTabId: tab.workerTabId }
  }

  private requireHold(tab: Tab, client: HostTabClient, holdToken: string): Extract<Holder, { kind: 'person' }> {
    const holder = tab.holder
    if (holder?.kind !== 'person' || holder.clientKey !== client.clientKey || holder.holdToken !== holdToken) throw refusal('human_controlled', 'You no longer hold this tab; take control again')
    return holder
  }

  private async dropHold(state: Owner, tab: Tab, clientKey: string): Promise<void> {
    const holder = tab.holder
    if (holder?.kind !== 'person' || holder.clientKey !== clientKey) return
    if (tab.status === 'live' && state.sessionId) {
      await this.call(state, 'control.release', { sessionId: state.sessionId, controlLeaseId: holder.leaseId, tabId: tab.workerTabId }).catch(() => undefined)
    }
    tab.holder = undefined
    this.bump(state)
  }

  /**
   * Opens one page in the owner's queue. `stillWanted` is checked before the launch and after it: a run that ended, a
   * client that lost access or a shutdown meanwhile gets nothing, and the late page (or browser) is closed again.
   */
  private async openLocked(state: Owner, url: string | undefined, openerId: string | undefined, signal: AbortSignal | undefined, stillWanted: () => void, adopt?: (tab: Tab) => void): Promise<Tab> {
    const opened = await this.launchOrNew(state, url, signal, stillWanted)
    if (openerId !== undefined && !state.tabs.has(openerId)) openerId = undefined
    const tab: Tab = { id: `htab_${randomUUID()}`, workerTabId: opened.id, generation: 1, status: 'live', title: opened.title, viewerTitle: opened.title, url: url ?? opened.url, ...(openerId ? { openerId } : {}), queue: Promise.resolve() }
    state.structure += 1
    state.tabs.set(tab.id, tab)
    adopt?.(tab)
    this.bump(state)
    return tab
  }

  private async launchOrNew(state: Owner, url: string | undefined, signal: AbortSignal | undefined, stillWanted: () => void): Promise<{ id: string; title: string; url: string }> {
    stillWanted()
    const launched = !state.sessionId
    const opened = launched ? await this.launch(state, url, signal) : await this.newWorkerTab(state, url, signal)
    try { stillWanted() }
    catch (error) {
      if (launched || this.disposed) await this.stopIfIdle(state, true)
      else await this.dropWorkerTab(state, opened.id)
      throw error
    }
    return opened
  }

  /** Starts the owner's browser; answers its first (blank or `url`) worker tab. */
  private async launch(state: Owner, url: string | undefined, signal?: AbortSignal): Promise<{ id: string; title: string; url: string }> {
    const result = await this.call(state, 'session.open', {
      backend: 'managed-chromium', threadId: state.owner.threadId, persistent: false, independentTabs: true, ...(url ? { url } : {})
    }, signal) as { session?: { id?: unknown; profileId?: unknown; threadId?: unknown; runId?: unknown; backend?: unknown; persistent?: unknown }; independentTabs?: unknown; safeTabClose?: unknown }
    const session = result?.session
    if (typeof session?.id !== 'string' || !ID.test(session.id)) throw refusal('worker_disconnected', 'The browser did not start')
    if (session.profileId !== this.options.profileId || session.threadId !== state.owner.threadId || session.runId !== undefined
      || session.backend !== 'managed-chromium' || session.persistent !== false) {
      await this.call(state, 'session.close', { sessionId: session.id }).catch(() => undefined)
      throw refusal('worker_disconnected', 'Worker returned an invalid session identity')
    }
    state.sessionId = session.id
    state.independentTabs = result.independentTabs === true
    // Both, at the top of the answer: per-tab control, and closes that run the page's leave check and are confirmed.
    state.safeTabClose = state.independentTabs && result.safeTabClose === true
    const listed = await this.call(state, 'tabs.list', { sessionId: state.sessionId }, signal) as { tabs?: Array<{ id: string; title?: string; url?: string }> }
    const first = listed?.tabs?.[0]
    if (!first) { await this.stopIfIdle(state, true); throw refusal('worker_disconnected', 'The browser started without a page') }
    return { id: first.id, title: first.title ?? '', url: first.url ?? '' }
  }

  private async newWorkerTab(state: Owner, url: string | undefined, signal?: AbortSignal): Promise<{ id: string; title: string; url: string }> {
    const result = await this.call(state, 'tabs.new', { sessionId: state.sessionId, ...(url ? { url } : {}) }, signal) as { id?: unknown; title?: unknown; url?: unknown }
    if (typeof result?.id !== 'string') throw refusal('worker_disconnected', 'The new tab did not open')
    return { id: result.id, title: typeof result.title === 'string' ? result.title : '', url: typeof result.url === 'string' ? result.url : (url ?? '') }
  }

  private async dropWorkerTab(state: Owner, workerTabId: string): Promise<void> {
    if (state.sessionId) await this.call(state, 'tabs.close', { sessionId: state.sessionId, tabId: workerTabId }).catch(() => undefined)
  }

  /** Close in the tab's own order; only a confirmed close (or a page already gone) removes it. */
  /**
   * Every pilot close, a person's or a run's: in the tab's own order, only on a browser that runs the page's leave check
   * and confirms each close (`safeTabClose`), and only a positive `closed: true` (or a page already gone) removes it.
   * An interrupted page (no page left in the worker) is removed at once.
   */
  private async close(state: Owner, tabId: string, signal: AbortSignal | undefined, byRun: string | undefined, stillAllowed: () => void, byClient?: string): Promise<HostCloseAnswer> {
    if (state.closed.includes(tabId)) return { closed: true, revision: state.revision }
    const tab = this.tabOf(state, tabId)
    let refused: HostClosePrompt | undefined
    await this.onTab(tab, async () => {
      if (!state.tabs.has(tab.id)) return
      // A close that waited its turn behind an action is refused once its run ended or its view lost access.
      stillAllowed()
      if (tab.status === 'live' && tab.workerTabId && state.sessionId) {
        if (!state.safeTabClose) throw refusal('unsupported', 'This browser cannot close a page safely from here yet; close it in the page.')
        let answer: unknown
        try { answer = await this.call(state, 'tabs.close', { sessionId: state.sessionId, tabId: tab.workerTabId }, signal) }
        catch (error) { if (state.tabs.has(tab.id)) throw error; return }
        const reply = answer as { closed?: unknown; reason?: unknown } | undefined
        if (reply?.closed !== true) {
          if (!state.tabs.has(tab.id)) return
          const reason = typeof reply?.reason === 'string' && CLOSE_REFUSALS.has(reply.reason) ? reply.reason as HostCloseRefusal : undefined
          if (reply?.closed !== false || !reason) throw refusal('worker_disconnected', 'The browser did not confirm the page closed; it is still open')
          // The page is still open and asks (or the close stalled or was cancelled): it stays, for Stay or Leave.
          refused = { reason, ...(byClient ? { clientKey: byClient } : {}), ...(reason === 'beforeunload' ? { promptId: `prompt_${randomUUID()}` } : {}) }
          tab.closePrompt = refused
          this.bump(state)
          return
        }
      }
      if (state.tabs.has(tab.id)) this.forgetTab(state, tab.id, byRun)
    })
    if (refused) return { closed: false, reason: refused.reason, ...(refused.promptId ? { promptId: refused.promptId } : {}), revision: state.revision }
    await this.serial(state, () => this.stopIfIdle(state))
    return { closed: true, revision: state.revision }
  }

  /** The browser stops after its last page closes and no run still holds a grant on it (or at once, `force`). */
  private async stopIfIdle(state: Owner, force = false): Promise<void> {
    if (!state.sessionId) return
    if (!force && ([...state.tabs.values()].some((tab) => tab.status === 'live') || [...this.grants.values()].some((grant) => grant.ownerId === state.owner.ownerId))) return
    const sessionId = state.sessionId
    if (force) this.interrupt(state)
    else { state.sessionId = undefined; state.independentTabs = false; state.safeTabClose = false; this.bump(state) }
    await this.call(state, 'session.close', { sessionId }).catch(() => undefined)
  }

  /** The page is gone: it leaves the list, and every other run that could use it is told (its default is not reopened). */
  private forgetTab(state: Owner, tabId: string, byRun?: string): void {
    state.structure += 1
    state.tabs.delete(tabId)
    state.closed.push(tabId)
    if (state.closed.length > MAX_CLOSED) state.closed.shift()
    for (const grant of this.grants.values()) {
      if (!grant.tabs.delete(tabId)) continue
      if (grant.defaultTab === tabId) { grant.defaultTab = undefined; grant.defaultClosed = true }
      if (grant.runId !== byRun) this.options.onRunTabClosed?.(grant.runId, tabId)
    }
    this.bump(state)
  }

  /** The worker lost the browser: every live tab becomes interrupted (kept in the list, never replayed). */
  private interrupt(state: Owner): void {
    state.sessionId = undefined
    state.independentTabs = false; state.safeTabClose = false
    for (const tab of state.tabs.values()) { tab.status = 'interrupted'; tab.workerTabId = undefined; tab.holder = undefined }
    this.bump(state)
  }

  private async call(state: Owner, method: string, params: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
    const request = { version: 1, id: `host_${randomUUID()}`, profileId: this.options.profileId, method, params } as BrowserWorkerRequest
    const sessionId = params.sessionId
    let response: BrowserWorkerResponse
    try { response = await this.options.broker.call(request, signal ? { signal } : {}) }
    catch (error) {
      if (method !== 'session.close' && !signal?.aborted && sessionId && state.sessionId === sessionId) this.interrupt(state)
      throw refusal('worker_disconnected', error instanceof Error ? error.message : String(error))
    }
    if (response.ok) return response.result
    const error = response.error ?? { code: 'worker_disconnected', message: 'Browser worker request failed' }
    if (method !== 'session.close' && sessionId && state.sessionId === sessionId) {
      // The worker no longer has this browser (restart or crash): its pages are interrupted, under a new browser next time.
      if (error.code === 'worker_disconnected' || error.code === 'session_closed') this.interrupt(state)
      // The page closed on its own (`Unknown tab`): it leaves the list.
      else if (error.code === 'stale_ref' && error.message === 'Unknown tab' && typeof params.tabId === 'string') {
        const gone = [...state.tabs.values()].find((tab) => tab.workerTabId === params.tabId)
        if (gone) {
          this.forgetTab(state, gone.id)
          void this.serial(state, () => this.stopIfIdle(state)).catch(() => undefined)
        }
      }
    }
    throw new BrowserAutomationError(error)
  }

  private serial<T>(state: Owner, work: () => Promise<T>): Promise<T> {
    const run = state.queue.then(work, work)
    state.queue = run.catch(() => undefined)
    return run
  }

  private onTab<T>(tab: Tab, work: () => T | Promise<T>): Promise<T> {
    const run = tab.queue.then(work, work)
    tab.queue = run.catch(() => undefined)
    return run
  }

  private bump(state: Owner): void {
    state.revision += 1
    this.options.onChanged?.(state.owner.ownerId, state.revision)
  }

  /** `viewer`: titles as a person sees them (a view's list); otherwise as an agent's list says them. */
  private inventoryOf(state: Owner, include: (tab: Tab) => boolean, viewer = false): HostTabInventory {
    return {
      ownerId: state.owner.ownerId,
      revision: state.revision,
      independentTabs: state.independentTabs,
      safeTabClose: state.safeTabClose,
      running: state.sessionId !== undefined,
      tabs: [...state.tabs.values()].filter(include).map((tab) => this.row(state, tab, viewer))
    }
  }

  private row(state: Owner, tab: Tab, viewer = false): HostTabRow {
    const defaultFor = [...this.grants.values()].find((grant) => grant.ownerId === state.owner.ownerId && grant.defaultTab === tab.id)?.runId
    return {
      id: tab.id, title: viewer ? tab.viewerTitle ?? tab.title : tab.title, url: tab.url, status: tab.status, generation: tab.generation,
      ...(tab.openerId ? { openerId: tab.openerId } : {}),
      ...(tab.closePrompt ? { closePrompt: { ...tab.closePrompt } } : {}),
      ...(tab.asks?.length ? { asks: tab.asks.map((ask) => ({ requestId: ask.requestId, reason: ask.reason, display: ask.display, runId: ask.runId, seq: ask.seq })) } : {}),
      ...(defaultFor ? { defaultFor } : {}),
      ...(tab.holder ? { holder: tab.holder.kind === 'run' ? { kind: 'run' as const, runId: tab.holder.runId } : { kind: 'person' as const, clientKey: tab.holder.clientKey } } : {})
    }
  }

  private requireId(value: string, label: string): void {
    if (typeof value !== 'string' || !ID.test(value)) throw refusal('invalid_action', `Invalid ${label}`)
  }
}

/**
 * The key of a call's pilot grant: its run (`runId`), or for a thread's main agent, whose calls carry no run id so its
 * managed sessions last across turns, its turn (`turn_<turnId>`). `MmsBrowserService.runEnded` ends both kinds.
 */
export function hostGrantKey(execution: { runId?: string; turnId?: string }): string | undefined {
  if (execution.runId) return execution.runId
  return execution.turnId && /^[a-zA-Z0-9:_-]{1,150}$/.test(execution.turnId) ? `turn_${execution.turnId}` : undefined
}

type Listed = { tabs?: Array<{ id: string; title?: string; url?: string }> }

/** A shown reason's most UTF-16 units (as a thread's ask is cut), and most bytes it takes in a message as JSON text. */
const ASK_DISPLAY_UNITS = MAX_BROWSER_VIEW_ASK_CHARS
const ASK_DISPLAY_JSON_BYTES = 384

/**
 * A reason as views show it: whole when short enough, else cut at a character's boundary (never inside a surrogate pair)
 * with an ellipsis, within `ASK_DISPLAY_UNITS` units and `ASK_DISPLAY_JSON_BYTES` bytes of JSON (escapes counted), so 64
 * open asks with their ids fit one message whatever they are written in. Made once, when the ask is.
 */
export function askDisplay(text: string): string {
  if (text.length <= ASK_DISPLAY_UNITS && Buffer.byteLength(JSON.stringify(text)) <= ASK_DISPLAY_JSON_BYTES) return text
  const ellipsis = '…'
  // Room for the text: the quotes and the ellipsis come off the byte budget, the ellipsis off the units.
  let bytes = 2 + Buffer.byteLength(ellipsis)
  let units = 0
  for (const char of text) {
    const size = Buffer.byteLength(JSON.stringify(char)) - 2
    if (units + char.length > ASK_DISPLAY_UNITS - 1 || bytes + size > ASK_DISPLAY_JSON_BYTES) break
    units += char.length
    bytes += size
  }
  return text.slice(0, units) + ellipsis
}

function refusal(code: string, message: string): BrowserAutomationError {
  return new BrowserAutomationError({ code, message })
}
