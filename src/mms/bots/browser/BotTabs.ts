import { rm } from 'node:fs/promises'
import type { BotBrowserAck, BotBrowserFrameEvent, BotBrowserHold, BotBrowserSent, BotBrowserView } from '../../../shared/bots/personal/browser'
import type { BotLane } from '../../../shared/bots/personal/definition'
import type { BotBrowserTabSummary } from '../../../shared/bots/personal/chat'
import { botTabPage } from '../../../shared/browser/host'
import { BOT_TURN_WINDOW_MS } from '../../../shared/bots/personal/definition'
import { BOT_BROWSER_TOOLS } from '../../../shared/bots/personal/manifest'
import type { BrowserAutomationTool, BrowserToolContext, BrowserToolOutput, BrowserToolResult } from '../../../shared/browser/automation'
import type { BrowserRuntimePort } from '../../../shared/browser/runtime'
import type { BrowserSetupStatus } from '../../../shared/browser/setup'
import { REMOTE_VIEW_CONNECTION_PREFIX, browserAskOf } from '../../../shared/browser/threadView'
import type { WatchedBrowserHoldRequest, WatchedBrowserPageSize, WatchedBrowserTabRequest, WatchedBrowserView } from '../../../shared/browser/watched'
import type { ExecutionContext, ExecutionPolicySnapshot } from '../../../shared/execution/types'
import { BrowserAutomationError } from '../../browser/automation/BrowserSessionManager'
import { actsOrLoads } from '../../browser/viewer/WatchedBrowser'
import type { BotTabState, MmsBrowserService } from '../../browser/MmsBrowserService'
import { ExecutionPolicyService } from '../../execution/ExecutionPolicyService'
import { snapshotBrowserExecutionBinding } from '../../orchestrator/browser/binding'
import { browserToolCapability } from '../../orchestrator/browser/tools'
import type { BotBrowserHost, BotTurnBrowser } from '../activation/dispatcher'
import { keepToolImages } from '../chat/toolImages'

/**
 * Each personal bot's browser ("use the browser", docs/bots.md), on the same in-app browser as every thread:
 *
 * - While a Mousse window of the profile is on screen (`MmsBrowserService.windowPresent`), a bot's run works in the
 *   bot's own in-app tabs: tabs of its home thread in its own partition (`botBrowserPartition`), where the sign-ins its
 *   owner made for it live. Main and the service keep those tabs to that thread, and that thread to those tabs. The
 *   owner and the bot share that one tab list: a run uses the tab in front of it, else an open page no other run has,
 *   else a blank tab, and only then asks the window for a new one (`tabFor`). A second run at the same time (its chat
 *   and its work) gets a tab of its own, so neither drives the other's. A tab the owner took back is left alone. When
 *   a run ends its sessions close and every tab stays open, for the owner to look at or close; a bot never closes a
 *   tab its owner opened.
 * - With no window (the app quit, closed to the tray, or a computer with no screen), and only then, a run falls back to a
 *   browser without a window on its home thread (`ThreadBrowsers`): a fresh one each time, signed out, kept nowhere. It
 *   is told so, and its owner's view says so; signing in for it waits for the desktop app. While a window is alive,
 *   shown or hidden, a run whose in-app tab does not get ready is told so (`BOT_TAB_NOT_READY`) instead.
 * - The owner's views (`bots.browser.*`, from this computer's app or from a phone or another computer) are the thread
 *   browsers' views of the bot's home thread (`ThreadBrowsers`): the in-app tab a view elsewhere watches and uses, or
 *   the browser without a window. The desktop app here shows the in-app tabs themselves, in its Browser panel.
 *   A view elsewhere sees the bot's open tabs whether or not a run of the bot is using one: with no run's session open,
 *   a session of the owner's own goes on the bot's tab for its views to follow (`followTab`), and a run of the bot that
 *   picks that tab later takes it over, unless a person holds it then (one starting while that session opens waits for
 *   it). It goes on the tab the bot used last, opens on no other tab while a run has one, and closes when the last view
 *   elsewhere stops watching, a while after views stop asking, or when the bot goes.
 */

/** What a run, and its owner's view, are told of the browser without a window. */
export const BOT_HEADLESS_NOTE = 'Background browser: not signed in; sign-ins live in the desktop app and aren\'t kept here.'
/**
 * What a bot hears when it uses a browser session of an earlier turn: sessions end with their turn, its tabs stay open,
 * and `browser_open` with no url picks its tab up again (the one in front, `tabFor`).
 */
export const BOT_SESSION_GONE = 'That browser session ended with your earlier turn: each turn starts with no browser session. Your tabs are still open: call browser_open with no url to pick your tab up again.'
/**
 * What a run hears when the window is alive (shown or hidden) yet its in-app tab did not get ready: it never goes on in
 * the signed-out browser without a window then, which would quietly drop its owner's sign-ins.
 */
export const BOT_TAB_NOT_READY = 'The Mousse window is open, but its in-app tab for this bot did not get ready in time. Nothing was opened; try browser_open again.'
/** What a bot hears when its close went through but the tab or browser is still open afterwards. */
export const BOT_CLOSE_UNCONFIRMED = 'The close was sent, but the window has not closed the tab: it may still be open. Your tab list no longer shows it, so it is no proof either way. Tell your owner it may still be open, and that they can close it.'
/** What a bot hears when the browser of a thread it started is still open after its close. */
export const BOT_BROWSER_CLOSE_UNCONFIRMED = 'The close was sent, but that thread\'s browser is still open. Tell your owner, who can close it from the thread\'s Browser panel.'
/** What a bot hears when a person holds the browser of a thread it started: it never closes it from under them. */
export const BOT_BROWSER_HELD = 'Your owner is using that thread\'s browser now; leave it open. Ask them to close it, or try again once they hand it back.'
/** What a bot hears when it asks its owner for a session that is not its run's own. */
export const BOT_ASK_OWN_ONLY = 'browser_request_human hands over only your own browser: pass the sessionId from this turn\'s browser_open.'
/** What a bot hears once its owner has its page (`browser_request_human`). */
export const BOT_ASK_SENT = 'Your owner has this page now. They may not be watching your browser: say in your reply what you need them to do there, then end this turn. The page stays theirs until they hand it back or close it; your next browser action takes it back.'
/** How many more tabs a run tries when the one it picked is refused or goes away before its session opens. */
const BOT_TAB_RETRIES = 2
/** The answer to signing in for a bot while no window is open. */
export const BOT_SIGN_IN_NEEDS_APP = 'Open Mousse on this computer to sign in for this bot: its sign-ins live in the desktop app\'s browser.'

/** The browser surface `BotTabs` uses. */
export type BotTabsBrowser = Pick<MmsBrowserService, 'dispatch' | 'sessions' | 'artifacts' | 'views' | 'windowPresent' | 'botTabs' | 'botTabStates' | 'waitForBotTab' | 'queueBotPurge' | 'workspaceDataDir'>
  & Partial<Pick<MmsBrowserService, 'onBotTabsChanged' | 'hostOwnerOf' | 'hostListed' | 'runEnded'>>

export interface BotTabsOptions {
  profileId: string
  /** The profile's browser composition (created on first use); undefined while it stops. */
  browser(): BotTabsBrowser | undefined
  /**
   * Calls `use` once the profile's browser composition exists, without creating it (the profile's construction sets the
   * notice, before the app configures the browser). Without it, `browser` is used at once.
   */
  whenBrowser?(use: (browser: BotTabsBrowser) => void): void
  /** The bot's home thread; undefined for an unknown or deleted bot. */
  homeThread(botId: string): string | undefined
  /** The bot's home thread even once it is deleted, for erasing its browser data (default `homeThread`). */
  formerHomeThread?(botId: string): string | undefined
  /** The bot whose home thread this is (not a deleted one), for a change to its in-app tabs (`setChanged`). */
  botOfHomeThread?(threadId: string): string | undefined
  /** How long the bots list waits after a change to a bot's tab before it is told (default `BOT_TAB_LISTED_SETTLE_MS`). */
  listedSettleMs?: number
  /** The bot that started a thread of this computer (`Thread.startedByBot`), if a bot did. */
  startedBy?(threadId: string): string | undefined
  /** How long a bot's tab close waits for the window to confirm the tab is gone (default five seconds). */
  closeCheckMs?: number
  /** How long the owner's session on a bot tab stays with no view elsewhere asking and none watching (default a minute). */
  viewerIdleMs?: number
}

/** The managed browser's setup (`BrowserSetupService`), for the browser without a window. */
export interface BotBrowserSetup {
  status(): Promise<BrowserSetupStatus>
  install(): Promise<unknown>
}

/** One view that watches a bot's browser, on one connection. */
export interface BotBrowserViewer {
  emit(event: BotBrowserFrameEvent): Promise<void>
  lifetime?: AbortSignal
}

/** One activation's browser: the in-app tab chosen for it, and the sessions it opened. */
interface RunBrowser {
  runId: string
  /** Its activation: a Stop of it finds the run while it waits for its owner too (`waiting`). */
  activationId: string
  /** The bot tab this run drives (`tabFor`). */
  uiTabId?: string
  /** Tabs main refused this run (another run drives them): it asks for another. */
  refused: Set<string>
  /** Its sessions, and the first tab of each. */
  sessions: Map<string, { headless: boolean; tabId?: string }>
  ended: boolean
  /**
   * The page each session of its browser without a window shows, in which tab, as its last call that showed it said;
   * the session noted last comes last.
   */
  headlessPages?: Map<string, { tabId?: string; page: BotBrowserTabSummary }>
  /** Its sessions it handed to its owner (`browser_request_human`): the ask is open while the session waits for them. */
  asked?: Set<string>
}

interface BotState {
  botId: string
  homeThreadId: string
  runs: Map<string, RunBrowser>
  /**
   * Runs that ended (or went on in a new run) while their ask of the owner was open: their browser stays, for the owner
   * to act in, until the ask ends (they hand it back, or the session or tab closes) or the bot's next run acts on its
   * browser. Then it closes as at a run's end.
   */
  waiting: Set<RunBrowser>
  /** Activations that used the browser, oldest first (bounded). */
  used: string[]
  /** The tabs the window opened for the bot's runs (the rest its owner opened): only these may the owner's Close let go. */
  opened: Set<string>
  /**
   * The owner's own session on one of the bot's in-app tabs (`followTab`), for their views on another computer or a
   * phone to follow while no run of the bot has one open: a run's session closes with its turn, its tab stays open.
   */
  viewer?: { sessionId: string; uiTabId: string }
  /** The owner's session being opened now: views asking at once share it, and a run picking its tab waits for it. */
  following?: Promise<void>
  /** Views elsewhere watching the bot's browser now (`connection|watchId`): the owner's session stays while there are any. */
  remoteWatches: Set<string>
  /** Lets the owner's session go once views elsewhere stop asking (a window that only reads, or one gone without a word). */
  idle?: ReturnType<typeof setTimeout>
  /** The tab a run of the bot used last: the one the owner's views follow once that run ends. */
  lastTab?: string
  /** The owner's session closing now: a run taking its tab waits for it to be let go. */
  closing?: Promise<void>
}

/** How long the bots list waits after a change to a bot's tab before it hears it: a page sets its title several times as it loads. */
export const BOT_TAB_LISTED_SETTLE_MS = 250

/** Why the bot's browser could not open for its owner (`BrowserAutomationError` details `reason`), for words elsewhere. */
export type BotBrowserRefusalReason = 'no_window' | 'tab_not_ready' | 'tab_in_use' | 'tab_held'
const VIEWER_IDLE_MS = 60_000

const MAX_USED = 50
/** The managed browser profile bots had before they used the in-app browser (`botbrowser_<botId>`). */
const LEGACY_WORKSPACE_PREFIX = 'botbrowser_'
/**
 * Which of the bot's free tabs a run uses (`BotTabs.tabFor`): the one in front of its list, else an open page, else a
 * blank tab, oldest first; undefined when none is free.
 */
export function pickBotTab(free: readonly Pick<BotTabState, 'uiTabId' | 'front' | 'blank'>[]): string | undefined {
  return (free.find((tab) => tab.front) ?? free.find((tab) => !tab.blank) ?? free[0])?.uiTabId
}

/** The line in the bot's chat when the view that held its browser went away. */
export const HOLD_EXPIRED_NOTICE = 'I have my browser back: the window you took it over in went away.'

/** A view of the bot's browser elsewhere: another computer or a phone, never this computer's window (it shows the tabs). */
function elsewhere(connectionId: string | undefined): boolean {
  return connectionId?.startsWith(REMOTE_VIEW_CONNECTION_PREFIX) === true && !connectionId.startsWith(`${REMOTE_VIEW_CONNECTION_PREFIX}app:`)
}

/** Sessions a view can follow (`ThreadBrowsers`). */
/**
 * The owner's Open it refused by the window's browser, with why (`BotBrowserRefusalReason`) for a view elsewhere to say:
 * main names a tab another run drives and one a person took control of by the same code, so its words tell them apart.
 */
function refusalWithReason(error: unknown): unknown {
  if (!(error instanceof BrowserAutomationError) || error.details?.reason) return error
  const reason: BotBrowserRefusalReason | undefined = error.code === 'setup_required' ? 'tab_not_ready'
    : error.code === 'human_controlled' ? (/another agent execution/.test(error.message) ? 'tab_in_use' : 'tab_held')
      : undefined
  return reason ? new BrowserAutomationError({ code: error.code, message: error.message, details: { ...error.details, reason } }) : error
}

const LIVE_SESSION = new Set(['ready', 'agent-controlled', 'human-controlled', 'waiting-approval'])

/** A connection of the desktop app on this computer, as the thread views name it: it follows the in-app tab too. */
function viewConnection(connectionId: string | undefined): string | undefined {
  if (connectionId === undefined || connectionId.startsWith(REMOTE_VIEW_CONNECTION_PREFIX)) return connectionId
  return `${REMOTE_VIEW_CONNECTION_PREFIX}app:${connectionId}`
}

function unwrap(result: BrowserToolResult): BrowserToolOutput {
  if (!result.ok) throw new BrowserAutomationError(result.error)
  return result.value
}

/** A session that is gone (ended with an earlier turn, or never known): the bot is told how to pick its tab up again. */
function sessionGone(error: unknown): unknown {
  if (!(error instanceof BrowserAutomationError)) return error
  const unknown = error.code === 'session_closed' || (error.code === 'invalid_action' && /session identity/i.test(error.message))
  return unknown ? new BrowserAutomationError({ code: 'session_closed', message: BOT_SESSION_GONE }) : error
}

export class BotTabs implements BotBrowserHost {
  private readonly bots = new Map<string, BotState>()
  private readonly policies = new ExecutionPolicyService()
  private setup: BotBrowserSetup | undefined
  private changed: ((botId: string) => void) | undefined
  /** The bots whose tab changed, waiting to be told to the bots list. */
  private readonly listedPending = new Map<string, ReturnType<typeof setTimeout>>()

  constructor(private readonly options: BotTabsOptions) {}

  /** The installation's browser setup: the browser without a window is installed on first use. */
  setSetup(setup: BotBrowserSetup | undefined): void {
    this.setup = setup
  }

  /**
   * Where the bot's chat lines go: a view's hold of the bot's browser that ran out (its window went away) says so there,
   * once; a Give back says nothing.
   */
  setNotice(notice: ((botId: string, text: string) => void) | undefined): void {
    const attach = (browser: BotTabsBrowser) => browser.views.onHoldExpired((threadId) => {
      // The browser is the bot's again: its list entry shows its ask again, and a run that waited for it may let go.
      for (const state of this.bots.values()) if (state.homeThreadId === threadId) this.listedChanged(state.botId)
      if (!notice) return
      for (const state of this.bots.values()) if (state.homeThreadId === threadId) notice(state.botId, HOLD_EXPIRED_NOTICE)
    })
    if (this.options.whenBrowser) this.options.whenBrowser(attach)
    else {
      const browser = this.options.browser()
      if (browser) attach(browser)
    }
  }

  /**
   * Who hears that a bot's open tab changed (it opened, closed, came in front, or shows another page or title), for its
   * entry in the bots list (`listed`): once that tab settles, and only when what `listed` says changed.
   */
  setChanged(changed: ((botId: string) => void) | undefined): void {
    this.changed = changed
    const attach = (browser: BotTabsBrowser) => browser.onBotTabsChanged?.((homeThreadId) => {
      const known = [...this.bots.values()].find((state) => state.homeThreadId === homeThreadId)?.botId
      const botId = known ?? this.options.botOfHomeThread?.(homeThreadId)
      if (botId) this.listedChanged(botId)
    })
    if (this.options.whenBrowser) this.options.whenBrowser(attach)
    else {
      const browser = this.options.browser()
      if (browser) attach(browser)
    }
  }

  /**
   * The bot's open tab as its entry in the bots list names it: the page its run's browser without a window shows while
   * that session is open, else its in-app tab in front (or the newest), with the title and host its window said. Host
   * alone, never the address; absent while it has no tab open. Synchronous: it opens nothing.
   */
  listed(botId: string): BotBrowserTabSummary | undefined {
    const browser = this.options.browser()
    const homeThreadId = this.bots.get(botId)?.homeThreadId ?? this.options.homeThread(botId)
    if (!browser || !homeThreadId) return undefined
    const state = this.bots.get(botId)
    // The bot's open ask of its owner names the page it asked about, wherever it is.
    const ask = state ? this.openAsk(state) : undefined
    const asks = ask ? { asks: ask.asks } : {}
    // A bot home in the host browser pilot: its open pages as the host lists them, run or no run, until the last closes.
    if (browser.hostOwnerOf?.(homeThreadId)) {
      const page = browser.hostListed?.(homeThreadId)
      return page ? { ...page, ...asks } : ask ? { title: '', site: '', ...asks } : undefined
    }
    if (ask?.headless) {
      return { ...(ask.run.headlessPages?.get(ask.sessionId)?.page ?? { title: '', site: '' }), ...asks }
    }
    if (state && !ask) {
      const pages = this.runsOf(state).flatMap((run) => [...(run.headlessPages ?? [])])
      if (pages.length) {
        const live = new Set(browser.sessions.listThreadSessions({ profileId: this.options.profileId, threadId: homeThreadId })
          .filter((record) => LIVE_SESSION.has(record.lifecycle)).map((record) => record.id))
        const open = pages.filter(([sessionId]) => live.has(sessionId)).pop()
        if (open) return { ...open[1].page }
      }
    }
    // A tab its owner took back is theirs, not the bot's: its views no longer follow it, and neither does its list entry.
    const tabs = browser.botTabStates(homeThreadId).filter((candidate) => !candidate.kept)
    const tab = (ask ? tabs.find((candidate) => candidate.uiTabId === ask.run.uiTabId) : undefined) ?? tabs.find((candidate) => candidate.front) ?? tabs[tabs.length - 1]
    if (!tab) return ask ? { title: '', site: '', ...asks } : undefined
    return { title: tab.page?.title ?? '', site: tab.page?.site ?? '', ...asks }
  }

  /** The bot's runs that may have a browser: those under way, then those that wait for their owner to act. */
  private runsOf(state: BotState): RunBrowser[] {
    return [...state.runs.values(), ...state.waiting]
  }

  /**
   * The bot's open ask of its owner (`browser_request_human`): the newest session of its runs that waits for them, the
   * run, and the reason as a thread's view tells it (`browserAskOf`: the session's own record, cut to
   * `MAX_BROWSER_VIEW_ASK_CHARS`). None while a view holds the bot's browser (its owner took control), and none once the
   * session or tab closed, or the browser is the bot's again.
   */
  private openAsk(state: BotState): { run: RunBrowser; sessionId: string; asks: string; headless: boolean } | undefined {
    return this.openAsks(state)[0]
  }

  /** Every open ask of the bot's runs, newest first (`openAsk`). */
  private openAsks(state: BotState): Array<{ run: RunBrowser; sessionId: string; asks: string; headless: boolean }> {
    const runs = this.runsOf(state).filter((run) => run.asked?.size)
    const browser = this.options.browser()
    if (!runs.length || !browser) return []
    const held = browser.views.held?.(state.homeThreadId) === true
    const records = new Map(browser.sessions.listThreadSessions({ profileId: this.options.profileId, threadId: state.homeThreadId }).map((record) => [record.id, record]))
    const open: Array<{ run: RunBrowser; sessionId: string; asks: string; headless: boolean }> = []
    for (const run of runs.reverse()) {
      for (const sessionId of [...run.asked!].reverse()) {
        const record = records.get(sessionId)
        const asks = record && LIVE_SESSION.has(record.lifecycle) ? browserAskOf(record, held) : undefined
        if (asks !== undefined) open.push({ run, sessionId, asks, headless: run.sessions.get(sessionId)?.headless === true })
      }
    }
    return open
  }

  /** Whether the run's ask of its owner is still theirs to answer (open, or a view holds the browser meanwhile). */
  private stillAsking(state: BotState, run: RunBrowser): boolean {
    if (!run.asked?.size) return false
    const browser = this.options.browser()
    if (!browser) return false
    const records = browser.sessions.listThreadSessions({ profileId: this.options.profileId, threadId: state.homeThreadId })
    return records.some((record) => run.asked!.has(record.id) && LIVE_SESSION.has(record.lifecycle) && browserAskOf(record, false) !== undefined)
  }

  /** Runs that waited for their owner and no longer do: their browser closes, as at a run's end. */
  private sweepWaiting(state: BotState): void {
    for (const run of [...state.waiting]) {
      if (this.stillAsking(state, run)) continue
      void this.endWaiting(state, run)
    }
  }

  /** A run that waited for its owner lets go of its browser: its sessions close (and the ask with them); its tabs stay. */
  private endWaiting(state: BotState, run: RunBrowser): Promise<void> {
    state.waiting.delete(run)
    run.ended = true
    this.hostRunEnded(run)
    return this.closeRun(state, run).then(() => this.afterRun(state, run.uiTabId)).catch(() => undefined)
      .finally(() => this.listedChanged(state.botId))
  }

  /**
   * The bots list hears the bot's tab changed, at most once per settle time however often it changes. Its sources say
   * only real changes (the window's report and `noteHeadlessPage` drop an unchanged page), and the lists drop an unchanged
   * row, so the list is never told less than what consumers last saw.
   */
  private listedChanged(botId: string): void {
    if (this.listedPending.has(botId)) return
    const timer = setTimeout(() => {
      this.listedPending.delete(botId)
      // A run that waited for its owner to act lets go of its browser once they did (handed it back, closed it).
      const state = this.bots.get(botId)
      if (state?.waiting.size) this.sweepWaiting(state)
      try {
        this.changed?.(botId)
      } catch {
        // The list reads it again at its next change.
      }
    }, this.options.listedSettleMs ?? BOT_TAB_LISTED_SETTLE_MS)
    timer.unref?.()
    this.listedPending.set(botId, timer)
  }

  /**
   * Notes the page a call of the run's browser without a window showed, for the bots list: what it observed (an action's
   * observation too), the tab `browser_tabs` opened, switched to or left in front, and none once the noted tab closed.
   */
  private noteHeadlessPage(state: BotState, run: RunBrowser, sessionId: string | undefined, output: BrowserToolOutput, name: BrowserAutomationTool, params: Record<string, unknown>): void {
    if (!sessionId || run.sessions.get(sessionId)?.headless !== true) return
    const pageOf = (tab: { tabId?: string; url?: unknown; title?: unknown }) => ({ ...(tab.tabId ? { tabId: tab.tabId } : {}),
      page: botTabPage(typeof tab.url === 'string' ? tab.url : undefined, typeof tab.title === 'string' ? tab.title : undefined) })
    const observation = output.observation ?? output.action?.observation
    const pages = (run.headlessPages ??= new Map())
    const noted = pages.get(sessionId)
    let next: { tabId?: string; page: BotBrowserTabSummary } | null | undefined
    if (observation) next = pageOf(observation)
    else if (output.tab) next = pageOf({ tabId: output.tab.id, url: output.tab.url, title: output.tab.title })
    else if (output.tabs) {
      const shown = output.tabs.find((tab) => tab.active) ?? output.tabs.find((tab) => tab.id === noted?.tabId) ?? output.tabs[output.tabs.length - 1]
      next = shown ? pageOf({ tabId: shown.id, url: shown.url, title: shown.title }) : null
    } else if (name === 'browser_tabs' && params.operation === 'close' && (params.tabId === undefined || params.tabId === noted?.tabId)) next = null
    if (next === undefined) return
    // The session noted now becomes the last one, the one the list names while no ask is open.
    const wasLast = [...pages.keys()].pop() === sessionId
    pages.delete(sessionId)
    if (next) pages.set(sessionId, next)
    if (JSON.stringify(next?.page ?? null) !== JSON.stringify(noted?.page ?? null) || !wasLast) this.listedChanged(state.botId)
  }

  // -- the bot's runs

  turn(input: { botId: string; activationId: string; lane: BotLane; homeThreadId: string; runId: string; signal: AbortSignal; filesFolder?: string }): BotTurnBrowser | undefined {
    if (!this.options.browser()) return undefined
    const state = this.state(input.botId, input.homeThreadId)
    const known = state.runs.get(input.activationId)
    // The same activation on a new run: the old run's sessions and its own tab go first.
    if (known && !known.ended && known.runId !== input.runId) {
      // Its ask of the owner still open: the page stays theirs until they act, or this run acts on the browser.
      if (this.stillAsking(state, known)) state.waiting.add(known)
      else {
        known.ended = true
        void this.closeRun(state, known).catch(() => undefined)
      }
    }
    const run: RunBrowser = known && !known.ended && known.runId === input.runId ? known : { runId: input.runId, activationId: input.activationId, refused: new Set(), sessions: new Map(), ended: false }
    state.runs.set(input.activationId, run)
    const policy = this.policy()
    const execution: ExecutionContext = {
      profileId: this.options.profileId,
      threadId: input.homeThreadId,
      // Each run its own sessions and tabs: two runs of the bot at once never drive one tab.
      runId: input.runId,
      turnId: input.runId,
      actor: { kind: 'agent', definitionId: `bot:${input.botId}` },
      policySnapshotId: policy.id,
      source: 'schedule',
      cancellationId: input.runId
    }
    const binding = snapshotBrowserExecutionBinding({ execution, policy, mode: 'structured', vision: false })
    const runtime: BrowserRuntimePort = {
      // The tab is chosen when the run opens its browser (`dispatch`).
      resolveTarget: () => ({ backend: 'managed-chromium' }),
      requestAccess: async () => 'already-allowed',
      readScreenshot: (context, sessionId, artifactId) => this.readScreenshot(state, run, context, sessionId, artifactId, { activationId: input.activationId, filesFolder: input.filesFolder }),
      screenshotPath: (_context, sessionId, artifactId) => run.sessions.has(sessionId)
        ? this.service().artifacts.savedPath({ profileId: this.options.profileId, threadId: state.homeThreadId, runId: run.runId, sessionId }, artifactId)
        : undefined,
      dispatch: (context, name, args) => this.dispatch(state, input.activationId, run, input.signal, context, name, args)
    }
    return { binding, runtime }
  }

  /** The activation ended (or waits for its owner): its sessions close; its tabs stay open. */
  activationEnded(input: { botId: string; activationId: string; waitingForOwner?: boolean; stopped?: boolean }): void {
    const state = this.bots.get(input.botId)
    if (!state) return
    // A Stop of work whose browser waits for its owner (it ended, or went on in a new run, with its ask open) ends the ask.
    if (input.stopped) {
      for (const waiting of [...state.waiting]) if (waiting.activationId === input.activationId) void this.endWaiting(state, waiting)
    }
    const run = state.runs.get(input.activationId)
    if (!run || run.ended) return
    // Work that waits for its owner keeps its page for them to check or take over.
    if (input.waitingForOwner) return
    // It asked its owner to act in its browser and they have not yet: the page stays theirs (`waiting`). A stop ends it.
    if (!input.stopped && this.stillAsking(state, run)) {
      state.runs.delete(input.activationId)
      state.waiting.add(run)
      this.listedChanged(state.botId)
      return
    }
    run.ended = true
    // A Stop ends what the run asked of its owner; work that just finished leaves its asks open.
    this.hostRunEnded(run, input.stopped === true)
    state.runs.delete(input.activationId)
    void this.closeRun(state, run).then(() => this.afterRun(state, run.uiTabId)).catch(() => undefined)
      .finally(() => { if (run.headlessPages?.size || run.asked?.size) this.listedChanged(state.botId) })
  }

  /**
   * The thread a session belongs to, when it is a thread this bot started (never the bot's home thread); undefined for
   * any other. Beyond its own tabs, only such a thread's browser does the bot close.
   */
  private startedThreadOf(state: BotState, sessionId: string): string | undefined {
    if (this.runsOf(state).some((run) => run.sessions.has(sessionId))) return undefined
    const threadId = this.options.browser()?.sessions.threadOf(sessionId)
    if (!threadId || threadId === state.homeThreadId) return undefined
    return this.options.startedBy?.(threadId) === state.botId ? threadId : undefined
  }

  /** Closes the browser session a thread the bot started left open, as its owner's Close would. */
  private async closeStartedThreadBrowser(threadId: string, sessionId: string, signal: AbortSignal): Promise<BrowserToolOutput> {
    const browser = this.service()
    const listed = () => browser.sessions.listThreadSessions({ profileId: this.options.profileId, threadId }).find((record) => record.id === sessionId)
    // A browser a person holds now (they took it over) stays open: closing it would lose their work in it.
    const held = listed()
    if (held && (held.lifecycle === 'human-controlled' || held.humanHandoff?.state === 'waiting-human'))
      throw new BrowserAutomationError({ code: 'human_controlled', message: BOT_BROWSER_HELD })
    await browser.views.close(threadId, { sessionId, signal })
    // A guard: a close that went through leaves the session out of the thread's open sessions. Should it still be
    // listed, the bot never says it closed.
    if (listed()) throw new BrowserAutomationError({ code: 'invalid_action', message: BOT_BROWSER_CLOSE_UNCONFIRMED })
    return {}
  }

  /**
   * After the bot's `browser_tabs` close of one of its in-app tabs: waits until the window really closed a tab of the
   * bot's (one listed before is gone), so the bot never says it closed a tab that is still open. Another of its tabs
   * closing in the same moment (its owner closed one) also counts: the window does not say which tab it closed.
   */
  private async confirmTabClosed(state: BotState, before: ReadonlySet<string>, signal: AbortSignal): Promise<void> {
    const browser = this.service()
    const deadline = Date.now() + (this.options.closeCheckMs ?? 5_000)
    for (;;) {
      const now = new Set(browser.botTabs(state.homeThreadId))
      // A tab gone with the window (its connection dropped) is no proof the window closed it.
      if ([...before].some((uiTabId) => !now.has(uiTabId))) {
        if (browser.windowPresent()) return
        throw new BrowserAutomationError({ code: 'invalid_action', message: BOT_CLOSE_UNCONFIRMED })
      }
      // The turn stopped: the close was sent, and nobody is left to tell.
      if (signal.aborted) return
      if (Date.now() >= deadline) throw new BrowserAutomationError({ code: 'invalid_action', message: BOT_CLOSE_UNCONFIRMED })
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
  }

  /**
   * The run lets go of its browser: its sessions close, and its tabs stay open across turns (the next run finds them),
   * for its owner to close. `closeOpened` (the owner's Close): the tabs the window opened for the bot's runs close too;
   * a tab the owner opened never does.
   */
  private async closeRun(state: BotState, run: RunBrowser, closeOpened = false): Promise<void> {
    const browser = this.options.browser()
    if (!browser) return
    const context = this.runContext(state, run)
    for (const [sessionId, session] of run.sessions) {
      const closeTab = closeOpened && !session.headless && run.uiTabId !== undefined && state.opened.has(run.uiTabId)
      await browser.sessions.close(context, sessionId, { closeTab }).catch(() => undefined)
    }
    run.sessions.clear()
  }

  async removeBot(botId: string, purge: boolean): Promise<void> {
    const state = this.bots.get(botId)
    const homeThreadId = state?.homeThreadId ?? (this.options.formerHomeThread ?? this.options.homeThread)(botId)
    if (state) {
      for (const run of this.runsOf(state)) {
        run.ended = true
        this.hostRunEnded(run)
        await this.closeRun(state, run).catch(() => undefined)
      }
      state.waiting.clear()
      if (state.idle) clearTimeout(state.idle)
      state.remoteWatches.clear()
      await state.following?.catch(() => undefined)
      const viewer = state.viewer
      state.viewer = undefined
      if (viewer) await this.closeViewer(state, viewer)
      this.bots.delete(botId)
    }
    // Its sign-ins and site data go: the window's main process erases its partition now, or when it next opens.
    if (!purge) return
    // With no browser (the profile stops) nothing is erased: the purge fails, and the engine tries it again later.
    const browser = this.options.browser()
    if (!browser) throw new BrowserAutomationError({ code: 'session_closed', message: 'The bot\'s browser data could not be erased now: the browser is not available.' })
    if (homeThreadId) browser.queueBotPurge(homeThreadId)
    // Sign-ins from before bots used the in-app browser: its own profile of the managed browser goes too.
    await rm(browser.workspaceDataDir(`${LEGACY_WORKSPACE_PREFIX}${botId}`), { recursive: true, force: true })
  }

  /**
   * `browser_request_human`: the bot hands a session of this run's own to its owner (its in-app tab, or its browser
   * without a window), never another's. It answers at once, as a thread's call does: the bot is told to say what it needs
   * in its reply and end its turn, and its browser stays the owner's past its run (`waiting`) until they act.
   */
  private async requestHuman(state: BotState, run: RunBrowser, context: BrowserToolContext, params: Record<string, unknown>): Promise<BrowserToolOutput> {
    const sessionId = params.sessionId
    if (typeof sessionId !== 'string' || !run.sessions.has(sessionId)) throw new BrowserAutomationError({ code: 'invalid_action', message: BOT_ASK_OWN_ONLY })
    let output: BrowserToolOutput
    try {
      output = unwrap(await this.service().dispatch(context, 'browser_request_human', params))
    } catch (error) {
      throw sessionGone(error)
    }
    ;(run.asked ??= new Set()).add(sessionId)
    this.listedChanged(state.botId)
    return output.handoff ? { ...output, handoff: { ...output.handoff, message: BOT_ASK_SENT } } : output
  }

  /**
   * The bot acts on its browser: its open asks of its owner end, as a thread agent's do when it acts again (unless a view
   * holds the browser, whose person keeps it). An earlier run's that waited lets go of its browser; this run's own, on
   * the session it acts in (every one for `browser_open`), gives the browser back to the bot.
   */
  private async endAsks(state: BotState, run: RunBrowser, sessionId: unknown): Promise<void> {
    if (!state.waiting.size && !run.asked?.size) return
    const browser = this.service()
    if (browser.views.held?.(state.homeThreadId)) return
    for (const other of [...state.waiting]) if (other !== run) await this.endWaiting(state, other)
    if (!run.asked?.size) return
    const asked = run.asked
    const records = browser.sessions.listThreadSessions({ profileId: this.options.profileId, threadId: state.homeThreadId })
    for (const id of typeof sessionId === 'string' ? [sessionId] : [...asked]) {
      if (!asked.delete(id)) continue
      const record = records.find((candidate) => candidate.id === id)
      // A hand-back that failed leaves the session the owner's: its ask stays, and the next action tries again.
      if (record && LIVE_SESSION.has(record.lifecycle) && browserAskOf(record, false) !== undefined)
        await browser.sessions.control(this.runContext(state, run), id, 'agent').catch(() => asked.add(id))
      this.listedChanged(state.botId)
    }
  }

  private async dispatch(state: BotState, activationId: string, run: RunBrowser, turnSignal: AbortSignal, original: BrowserToolContext, name: BrowserAutomationTool, args: unknown): Promise<BrowserToolOutput> {
    if (run.ended || turnSignal.aborted) throw new BrowserAutomationError({ code: 'cancelled', message: 'This run of the bot has ended.' })
    if (original.execution.threadId !== state.homeThreadId || original.execution.profileId !== this.options.profileId)
      throw new BrowserAutomationError({ code: 'profile_mismatch', message: 'This browser belongs to another bot.' })
    if (!args || typeof args !== 'object' || Array.isArray(args)) throw new BrowserAutomationError({ code: 'invalid_action', message: 'Browser arguments must be an object' })
    const params = { ...(args as Record<string, unknown>) }
    if (name === 'browser_open' && Object.keys(params).some((key) => key !== 'url')) throw new BrowserAutomationError({ code: 'invalid_action', message: 'browser_open takes only a url' })
    const browser = this.service()
    const signal = original.signal ? AbortSignal.any([original.signal, turnSignal]) : turnSignal
    this.markUsed(state, activationId)
    // A bot home in the host browser pilot: every call goes to the host's tabs (its asks for a person included), window or not.
    if (this.pilot(state)) return unwrap(await browser.dispatch({ ...original, signal, target: { backend: 'managed-chromium' } }, name, params))
    // Acting on its browser ends its asks of the owner: an earlier run's (its browser closes), and this run's own on the
    // session it acts in (the browser is the bot's again), unless its owner holds it now.
    if (actsOrLoads(name, params)) await this.endAsks(state, run, name === 'browser_open' ? undefined : params.sessionId)
    if (name === 'browser_request_human') return this.requestHuman(state, run, { ...original, signal, target: { backend: 'managed-chromium' } }, params)
    if (name !== 'browser_open') {
      const context: BrowserToolContext = { ...original, signal, target: { backend: 'managed-chromium' } }
      // A browser a thread the bot started left open: the bot closes it when its owner asks, from any later turn.
      const started = name === 'browser_tabs' && params.operation === 'close' && typeof params.sessionId === 'string'
        ? this.startedThreadOf(state, params.sessionId)
        : undefined
      if (started) return this.closeStartedThreadBrowser(started, params.sessionId as string, signal)
      const closing = name === 'browser_tabs' && params.operation === 'close' && typeof params.sessionId === 'string' && run.sessions.get(params.sessionId)?.headless === false
      const before = closing ? new Set(browser.botTabs(state.homeThreadId)) : undefined
      let output: BrowserToolOutput
      try {
        output = unwrap(await browser.dispatch(context, name, params))
      } catch (error) {
        throw sessionGone(error)
      }
      this.noteHeadlessPage(state, run, typeof params.sessionId === 'string' ? params.sessionId : output.observation?.sessionId, output, name, params)
      // The window closes the tab a moment after the session lets it go: checked before the bot hears it closed.
      if (before?.size) await this.confirmTabClosed(state, before, signal)
      return output
    }
    // Opening: in a bot tab of the window when one is on screen, else in a browser without a window.
    let inApp = browser.windowPresent() || this.liveRunTab(state, run) !== undefined
    while (inApp) {
      for (let attempt = 0; ; attempt++) {
        let uiTabId: string
        try {
          uiTabId = await this.tabFor(state, run, signal)
        } catch (error) {
          // The window never opened the tab: the run goes on without a window only once the window is gone (it closed
          // meanwhile); while it is alive, the run is told, and nothing opens in the signed-out browser.
          if (!(error instanceof BrowserAutomationError && error.code === 'setup_required')) throw error
          if (browser.windowPresent()) throw new BrowserAutomationError({ code: 'setup_required', message: BOT_TAB_NOT_READY })
          inApp = false
          break
        }
        // The owner's views elsewhere followed this tab while no run had it: the run takes it, unless a person holds it.
        await this.yieldViewer(state, uiTabId)
        const context: BrowserToolContext = { ...original, signal, target: { backend: 'electron-attached', uiTabId } }
        const result = await browser.dispatch(context, name, params)
        // Another run of the bot drives this tab already (its other lane): this run gets a tab of its own.
        if (!result.ok && result.error.code === 'human_controlled' && /another agent execution/.test(result.error.message) && attempt < BOT_TAB_RETRIES) {
          run.refused.add(uiTabId)
          run.uiTabId = undefined
          continue
        }
        // The tab went away before its session opened (its owner closed it): nothing was done in it. While the window is
        // alive the run tries another tab, a few times; the run goes on without a window only once the window is gone.
        if (!result.ok && result.error.code === 'setup_required') {
          run.uiTabId = undefined
          if (browser.windowPresent()) {
            if (attempt < BOT_TAB_RETRIES) {
              run.refused.add(uiTabId)
              continue
            }
            throw new BrowserAutomationError({ code: 'setup_required', message: BOT_TAB_NOT_READY })
          }
          inApp = false
          break
        }
        const output = unwrap(result)
        if (output.session) run.sessions.set(output.session.id, { headless: false, ...(output.observation?.tabId ? { tabId: output.observation.tabId } : {}) })
        return output
      }
    }
    await this.ensureInstalled(signal)
    const context: BrowserToolContext = { ...original, signal, target: { backend: 'managed-chromium' } }
    const output = unwrap(await browser.dispatch(context, name, params))
    if (output.session) run.sessions.set(output.session.id, { headless: true })
    this.noteHeadlessPage(state, run, output.session?.id ?? output.observation?.sessionId, output, name, params)
    return output.observation ? { ...output, observation: { ...output.observation, warnings: [...(output.observation.warnings ?? []), BOT_HEADLESS_NOTE] } } : output
  }

  /** The run's bot tab while it is still registered and its owner has not taken it back. */
  private liveRunTab(state: BotState, run: RunBrowser): string | undefined {
    const tabs = this.options.browser()?.botTabStates(state.homeThreadId) ?? []
    return run.uiTabId && tabs.some((tab) => tab.uiTabId === run.uiTabId && !tab.kept) ? run.uiTabId : undefined
  }

  /**
   * The bot tab a run opens its browser in, from the one tab list the bot shares with its owner: the one it had; else the
   * tab in front of the list (the one its owner looks at); else an open page; else a blank tab; only then a new one the
   * window opens for it. Never a tab another live run of the bot drives, one main refused it, or one its owner took back.
   */
  private async tabFor(state: BotState, run: RunBrowser, signal: AbortSignal): Promise<string> {
    const had = this.liveRunTab(state, run)
    if (had) return had
    const browser = this.service()
    const taken = () => new Set(this.runsOf(state).filter((other) => other !== run && !other.ended && other.uiTabId).map((other) => other.uiTabId!))
    const free = () => {
      const held = taken()
      return pickBotTab(browser.botTabStates(state.homeThreadId).filter((tab) => !tab.kept && !held.has(tab.uiTabId) && !run.refused.has(tab.uiTabId)))
    }
    const existing = free()
    if (existing) {
      run.uiTabId = existing
      return existing
    }
    const before = new Set(browser.botTabs(state.homeThreadId))
    // A tab gone from the window is no longer the bot's to remember.
    for (const uiTabId of state.opened) if (!before.has(uiTabId)) state.opened.delete(uiTabId)
    // Claimed the moment it is picked: another run waiting at the same time never takes it too.
    const uiTabId = await browser.waitForBotTab(state.homeThreadId, run.runId, () => {
      const found = free()
      if (found) run.uiTabId = found
      return found
    }, signal)
    run.uiTabId = uiTabId
    if (!before.has(uiTabId)) state.opened.add(uiTabId)
    return uiTabId
  }

  /** A screenshot the bot took, saved in its files folder (`keepToolImages`); its owner sees it when the bot shows it in a message. */
  private async readScreenshot(state: BotState, run: RunBrowser, context: BrowserToolContext, sessionId: string, artifactId: string, owner: { activationId: string; filesFolder?: string }): Promise<{ data: string; mimeType: 'image/png'; note?: string }> {
    if (!context.vision) throw new BrowserAutomationError({ code: 'policy_denied', message: 'Screenshots need a model that can see images' })
    if (!run.sessions.has(sessionId)) throw new BrowserAutomationError({ code: 'profile_mismatch', message: 'That screenshot is not from your browser' })
    // Saved under the run that took it (the session manager files it by the call's run), so read back under that run.
    const artifact = await this.service().artifacts.read({ profileId: this.options.profileId, threadId: state.homeThreadId, runId: run.runId, sessionId }, artifactId, Math.min(context.policy.maxArtifactBytes, 16 * 1024 * 1024))
    if (artifact.ref.mediaType !== 'image/png') throw new BrowserAutomationError({ code: 'invalid_action', message: 'Browser screenshot must be PNG' })
    const data = Buffer.from(artifact.bytes).toString('base64')
    const kept = owner.filesFolder ? keepToolImages({ activationId: owner.activationId, filesFolder: owner.filesFolder, source: 'browser-screenshot', images: [{ data }], share: false }) : undefined
    return { data, mimeType: 'image/png', ...(kept ? { note: kept } : {}) }
  }

  /** The browser without a window, installed on first use (once for every bot and profile). */
  private async ensureInstalled(signal: AbortSignal): Promise<void> {
    const setup = this.setup
    if (!setup) return
    let status = await setup.status()
    if (status.availability === 'ready') return
    if (status.availability === 'unsupported' || status.availability === 'blocked' || (status.availability === 'setup-required' && !status.canInstall))
      throw new BrowserAutomationError({ code: 'setup_required', message: `The browser can't run on this computer: ${status.message}` })
    if (status.availability === 'setup-required') status = (await setup.install() as { status?: BrowserSetupStatus }).status ?? status
    for (;;) {
      if (status.availability === 'ready') return
      const operation = status.operation
      if (operation && (operation.state === 'failed' || operation.state === 'cancelled'))
        throw new BrowserAutomationError({ code: 'setup_required', message: `Setting up the browser did not finish: ${operation.error?.message ?? operation.state}. Try again later.` })
      if (signal.aborted) throw new BrowserAutomationError({ code: 'cancelled', message: 'Setting up the browser goes on; this call ended before it finished.' })
      await new Promise((resolve) => setTimeout(resolve, 1_000))
      status = await setup.status()
    }
  }

  // -- the owner's views: the thread views of the bot's home thread

  async view(botId: string, options: { frame?: boolean; last?: boolean; viewId?: string; connectionId?: string } = {}): Promise<BotBrowserView> {
    const state = this.stateFor(botId)
    if (elsewhere(options.connectionId)) await this.followTab(state, { touch: true })
    const connectionId = viewConnection(options.connectionId)
    return this.botView(state, await this.service().views.view(state.homeThreadId, { ...(options.viewId ? { viewId: options.viewId } : {}), ...(connectionId ? { connectionId } : {}) }))
  }

  async watch(botId: string, watchId: string, input: { width: number; fps: number; connectionId: string; viewId?: string; page?: WatchedBrowserPageSize } & BotBrowserViewer): Promise<BotBrowserView> {
    const state = this.stateFor(botId)
    if (elsewhere(input.connectionId)) {
      // Kept while it watches: its end (or its connection's) lets the owner's session go once no other view watches.
      const key = `${input.connectionId}|${watchId}`
      if (!state.remoteWatches.has(key)) {
        state.remoteWatches.add(key)
        input.lifetime?.addEventListener('abort', () => this.watchEnded(state, key), { once: true })
      }
      await this.followTab(state, { touch: true })
    }
    const emit = input.emit
    const view = await this.service().views.watch(state.homeThreadId, watchId, {
      width: input.width,
      fps: input.fps,
      connectionId: viewConnection(input.connectionId)!,
      ...(input.viewId ? { viewId: input.viewId } : {}),
      ...(input.page ? { page: input.page } : {}),
      ...(input.lifetime ? { lifetime: input.lifetime } : {}),
      emit: ({ threadId: _threadId, ...update }) => emit({ botId, ...update })
    })
    return this.botView(state, view)
  }

  unwatch(botId: string, watchId: string, connectionId: string): void {
    const state = this.bots.get(botId) ?? this.maybeState(botId)
    if (!state) return
    this.options.browser()?.views.unwatch(state.homeThreadId, watchId, viewConnection(connectionId)!)
    if (elsewhere(connectionId)) this.watchEnded(state, `${connectionId}|${watchId}`)
  }

  private watchEnded(state: BotState, key: string): void {
    if (!state.remoteWatches.delete(key) || state.remoteWatches.size) return
    void this.releaseViewer(state)
  }

  async hold(botId: string, viewId: string, request: WatchedBrowserHoldRequest, connectionId = 'local'): Promise<{ browser: BotBrowserView; hold?: BotBrowserHold }> {
    const state = this.stateFor(botId)
    if (request.op === 'take' && elsewhere(connectionId)) await this.followTab(state, { touch: true })
    const { browser, hold } = await this.service().views.hold(state.homeThreadId, viewId, request, viewConnection(connectionId)!)
    // Its owner took control (its ask is theirs now, not shown) or gave it back (the ask ended): its list entry follows.
    this.listedChanged(botId)
    return { browser: this.botView(state, browser), ...(hold ? { hold } : {}) }
  }

  async endHoldsOf(botId: string, connectionId: string): Promise<void> {
    const state = this.maybeState(botId)
    if (state) await this.options.browser()?.views.endHoldsOf(viewConnection(connectionId)!, [state.homeThreadId])
  }

  async send(botId: string, viewId: string, holdId: string, inputs: BotBrowserSent[], connectionId = 'local'): Promise<{ acks: BotBrowserAck[]; lastSeq: number }> {
    const state = this.stateFor(botId)
    return this.service().views.send(state.homeThreadId, viewId, holdId, inputs, viewConnection(connectionId)!)
  }

  async chooseFiles(botId: string, viewId: string, holdId: string, paths: string[], connectionId = 'local', release?: () => unknown, options: { chooser?: number } = {}): Promise<{ token: string; count: number }> {
    const state = this.stateFor(botId)
    return this.service().views.chooseFiles(state.homeThreadId, viewId, holdId, paths, viewConnection(connectionId)!, release, options)
  }

  /** An older app's Take over and input: it is asked to update. */
  async control(_botId: string, _control: 'owner' | 'bot', _connectionId = 'local'): Promise<BotBrowserView> {
    throw new BrowserAutomationError({ code: 'unsupported', message: 'Update Mousse to take over the bot\'s browser.' })
  }

  async input(_botId: string, _input: unknown, _connectionId = 'local'): Promise<BotBrowserView> {
    throw new BrowserAutomationError({ code: 'unsupported', message: 'Update Mousse to use the bot\'s browser.' })
  }

  /**
   * The owner opens the bot's browser to sign in for it: the window opens a bot tab (in its own partition, where the
   * sign-in is kept), and a view elsewhere takes it. With no window on screen there is nowhere a sign-in is kept: refused.
   */
  async open(botId: string, url?: string, view: { viewId?: string; platform?: 'mac' | 'other'; connectionId?: string } = {}): Promise<{ browser: BotBrowserView; hold?: BotBrowserHold }> {
    const state = this.stateFor(botId)
    const browser = this.service()
    if (!browser.windowPresent()) throw new BrowserAutomationError({ code: 'setup_required', message: BOT_SIGN_IN_NEEDS_APP, details: { reason: 'no_window' satisfies BotBrowserRefusalReason } })
    // The sign-in page loads once the owner has the tab: a view elsewhere navigates from its hold.
    void url
    // The tab a run of the bot or the owner's views already follow, else one free tab of the bot's, else a new one the
    // window opens: never a tab another run drives, which would refuse the owner's session.
    try {
      await this.followTab(state, { create: true })
    } catch (error) {
      throw refusalWithReason(error)
    }
    if (!view.viewId) return { browser: await this.view(botId, { ...(view.connectionId ? { connectionId: view.connectionId } : {}) }) }
    // Always the bot's in-app tab, never a background browser still open: a sign-in there would not be kept.
    const { browser: held, hold } = await browser.views.hold(state.homeThreadId, view.viewId, { op: 'take', ...(view.platform ? { platform: view.platform } : {}) }, viewConnection(view.connectionId ?? 'local')!, { inApp: true })
    return { browser: this.botView(state, held), ...(hold ? { hold } : {}) }
  }

  /**
   * The owner's views elsewhere follow the bot's in-app tabs whether or not a run of the bot has one open: a run's session
   * closes with its turn and its tabs stay open, so with none open a session of the owner's own goes on one of its tabs
   * (the one in front, else a page, else a blank one; never one its owner took back, which refuses it). Nothing opens
   * while no window is alive, or with no bot tab unless `create` (the owner's Open it: the window opens one).
   */
  private async followTab(state: BotState, options: { create?: boolean; touch?: boolean } = {}): Promise<void> {
    if (options.touch || options.create) this.touch(state)
    const pending = state.following
    if (pending) {
      await pending.catch(() => undefined)
      if (!options.create) return
    }
    const work = this.openViewer(state, options.create === true)
    state.following = work
    try {
      await (options.create ? work : work.catch(() => undefined))
    } finally {
      if (state.following === work) state.following = undefined
    }
  }

  private async openViewer(state: BotState, create: boolean): Promise<void> {
    const browser = this.service()
    // The host browser pilot's views follow its tabs themselves: no in-app tab is opened for them.
    if (!browser.windowPresent() || this.pilot(state)) return
    const live = browser.sessions.listThreadSessions({ profileId: this.options.profileId, threadId: state.homeThreadId })
      .filter((record) => record.backend === 'electron-attached' && LIVE_SESSION.has(record.lifecycle))
    if (state.viewer && !live.some((record) => record.id === state.viewer!.sessionId)) state.viewer = undefined
    // A run's session, or the owner's, is open on a tab of the bot's: the views follow it already.
    if (live.length) return
    // A run of the bot has a tab (its session opening now): the views follow that one, and no other tab gets a session.
    if (this.runsOf(state).some((run) => !run.ended && (this.liveRunTab(state, run) !== undefined || [...run.sessions.values()].some((session) => !session.headless)))) return
    const free = () => browser.botTabStates(state.homeThreadId).filter((tab) => !tab.kept)
    // The tab the bot used last, while it is open and free; else the one in front, a page, a blank one.
    const pick = () => {
      const tabs = free()
      return tabs.find((tab) => tab.uiTabId === state.lastTab)?.uiTabId ?? pickBotTab(tabs)
    }
    let uiTabId = pick()
    if (!uiTabId) {
      if (!create) return
      uiTabId = await browser.waitForBotTab(state.homeThreadId, `owner-${state.botId}`, pick)
    }
    const opened = unwrap(await browser.dispatch({ ...this.ownerContext(state), target: { backend: 'electron-attached', uiTabId } }, 'browser_open', {}))
    if (opened.session) state.viewer = { sessionId: opened.session.id, uiTabId }
  }

  /**
   * The owner's session on `uiTabId` closes for a run of the bot to take the tab, unless a person holds it now. One being
   * opened now is waited for first: the run never finds the tab taken by it.
   */
  private async yieldViewer(state: BotState, uiTabId: string): Promise<void> {
    if (state.following) await state.following.catch(() => undefined)
    // One closing now (its views stopped, or it moves to another tab): the tab is free once it is let go.
    if (state.closing) await state.closing
    const viewer = state.viewer
    if (!viewer || viewer.uiTabId !== uiTabId) return
    const browser = this.service()
    if (browser.views.inAppHeld(state.homeThreadId)) return
    state.viewer = undefined
    await this.closeViewer(state, viewer)
  }

  /** Views elsewhere asked: the owner's session stays a while longer. */
  private touch(state: BotState): void {
    if (state.idle) clearTimeout(state.idle)
    state.idle = setTimeout(() => {
      state.idle = undefined
      if (!state.remoteWatches.size) void this.releaseViewer(state)
    }, this.options.viewerIdleMs ?? VIEWER_IDLE_MS)
    state.idle.unref?.()
  }

  /** No view elsewhere needs the owner's session now: it closes, unless a person holds the tab. */
  private async releaseViewer(state: BotState): Promise<void> {
    if (state.following) await state.following.catch(() => undefined)
    const viewer = state.viewer
    if (!viewer || state.remoteWatches.size) return
    // A person holds the tab: asked again a while later, once they may have given it back.
    if (this.options.browser()?.views.inAppHeld(state.homeThreadId)) {
      this.touch(state)
      return
    }
    state.viewer = undefined
    await this.closeViewer(state, viewer)
  }

  /** Closes the owner's session; until it is closed, `closing` says so (a run waits for it before taking the tab). */
  private closeViewer(state: BotState, viewer: { sessionId: string }): Promise<void> {
    const before = state.closing
    const work: Promise<void> = (async () => {
      await before
      await this.options.browser()?.sessions.close({ ...this.ownerContext(state), signal: AbortSignal.timeout(10_000) }, viewer.sessionId).catch(() => undefined)
    })().finally(() => {
      if (state.closing === work) state.closing = undefined
    })
    state.closing = work
    return work
  }

  /**
   * A run ended on its tab: views elsewhere follow that tab, as the bot left it. The owner's session on another tab
   * moves there, unless a person holds it.
   */
  private async afterRun(state: BotState, uiTabId: string | undefined): Promise<void> {
    if (uiTabId) state.lastTab = uiTabId
    const viewer = state.viewer
    if (viewer && uiTabId && viewer.uiTabId !== uiTabId && !this.service().views.inAppHeld(state.homeThreadId)) {
      state.viewer = undefined
      await this.closeViewer(state, viewer)
    }
    if (state.remoteWatches.size) await this.followTab(state)
  }

  /** The owner's own scope on the bot's browser: its sessions are theirs, never a run's. */
  private ownerContext(state: BotState): BrowserToolContext {
    const policy = this.policy()
    const ownerRun = `owner-${state.botId}`
    return {
      execution: { profileId: this.options.profileId, threadId: state.homeThreadId, runId: ownerRun, turnId: ownerRun, actor: { kind: 'main' }, policySnapshotId: policy.id, source: 'schedule', cancellationId: ownerRun },
      policy
    }
  }

  /** The owner's tabs in a view elsewhere: show one, or close one (a new tab opens from the desktop app). */
  async tab(botId: string, viewId: string, request: WatchedBrowserTabRequest, connectionId = 'local'): Promise<{ browser: BotBrowserView; hold?: BotBrowserHold }> {
    const state = this.stateFor(botId)
    if (elsewhere(connectionId)) await this.followTab(state, { touch: true })
    const answer = await this.service().views.tab(state.homeThreadId, viewId, request, viewConnection(connectionId)!)
    if (request.op === 'close') this.listedChanged(botId)
    return { browser: this.botView(state, answer.browser), ...(answer.hold ? { hold: answer.hold } : {}) }
  }

  /**
   * The owner lets the bot go on from its ask on the page their view holds (`bots.browser.resume`): the bot's home thread's
   * Resume, as that view (`viewConnection`), under the same checks as a thread's.
   */
  async resumeAsk(botId: string, viewId: string, holdId: string, requestId: string, connectionId = 'local'): Promise<{ browser: BotBrowserView }> {
    const state = this.stateFor(botId)
    const answer = await this.service().views.resumeAsk(state.homeThreadId, viewId, holdId, requestId, viewConnection(connectionId)!)
    return { browser: this.botView(state, answer.browser) }
  }

  /** The owner closes the bot's browser: its runs let go of it, and the tabs opened for them close (never the owner's). */
  async close(botId: string): Promise<BotBrowserView> {
    const state = this.stateFor(botId)
    for (const run of state.runs.values()) await this.closeRun(state, run, true).catch(() => undefined)
    // The owner's Close ends what the bot asked of them too.
    for (const run of [...state.waiting]) {
      state.waiting.delete(run)
      run.ended = true
      this.hostRunEnded(run)
      await this.closeRun(state, run, true).catch(() => undefined)
    }
    const viewer = state.viewer
    state.viewer = undefined
    if (viewer) await this.closeViewer(state, viewer)
    this.listedChanged(botId)
    return this.view(botId)
  }

  async dispose(): Promise<void> {
    for (const state of this.bots.values()) if (state.idle) clearTimeout(state.idle)
    this.bots.clear()
    for (const timer of this.listedPending.values()) clearTimeout(timer)
    this.listedPending.clear()
    this.changed = undefined
  }

  // -- scopes and records

  /** The bot's home is in the host browser pilot (the profile admits it): its browser is the host's tabs. */
  private pilot(state: BotState): boolean {
    return this.options.browser()?.hostOwnerOf?.(state.homeThreadId) !== undefined
  }

  /** A run's end, as the bot's lifecycle says it: its access to the host browser pilot's tabs ends (its pages stay). */
  private hostRunEnded(run: RunBrowser, stopped = false): void {
    void this.options.browser()?.runEnded?.(run.runId, undefined, { stopped }).catch(() => undefined)
  }

  private botView(state: BotState, view: WatchedBrowserView): BotBrowserView {
    const headless = view.open && this.runsOf(state).some((run) => [...run.sessions.values()].some((session) => session.headless))
    const activationId = [...state.runs.keys()].pop() ?? state.used[state.used.length - 1]
    // What the bot asks of its owner: its own request alone (never a page's problem or dialog), and only over the page it
    // asked about: the view's own session asks it (`shownAsk`, that session's record), and that ask is one of the bot's.
    const { asks: shownAsk, ...shown } = view as WatchedBrowserView & { asks?: string }
    // (A host browser pilot home: the view's own page's ask, as the host keeps it.)
    const asks = shownAsk !== undefined && (this.pilot(state) || this.openAsks(state).some((open) => open.asks === shownAsk)) ? shownAsk : undefined
    return {
      ...shown,
      activations: [...state.used],
      ...(activationId ? { activationId } : {}),
      ...(headless ? { background: BOT_HEADLESS_NOTE } : {}),
      ...(asks !== undefined ? { asks } : {})
    }
  }

  private runContext(state: BotState, run: RunBrowser): BrowserToolContext {
    const policy = this.policy()
    return {
      execution: {
        profileId: this.options.profileId,
        threadId: state.homeThreadId,
        runId: run.runId,
        turnId: run.runId,
        actor: { kind: 'agent', definitionId: `bot:${state.botId}` },
        policySnapshotId: policy.id,
        source: 'schedule',
        cancellationId: run.runId
      },
      policy,
      signal: AbortSignal.timeout(10_000)
    }
  }

  private policy(): ExecutionPolicySnapshot {
    return this.policies.snapshot(this.options.profileId, {
      allowedTools: [...BOT_BROWSER_TOOLS],
      allowedCapabilities: [...new Set(BOT_BROWSER_TOOLS.map(browserToolCapability))],
      allowedEffects: ['read', 'external'],
      maxToolCalls: 500,
      maxElapsedMs: BOT_TURN_WINDOW_MS,
      maxArtifactBytes: 16 * 1024 * 1024
    })
  }

  private markUsed(state: BotState, activationId: string): void {
    if (state.used.includes(activationId)) return
    state.used.push(activationId)
    if (state.used.length > MAX_USED) state.used.splice(0, state.used.length - MAX_USED)
  }

  private state(botId: string, homeThreadId: string): BotState {
    const known = this.bots.get(botId)
    if (known && known.homeThreadId === homeThreadId) return known
    const state: BotState = { botId, homeThreadId, runs: new Map(), waiting: new Set(), used: [], opened: new Set(), remoteWatches: new Set() }
    this.bots.set(botId, state)
    return state
  }

  private maybeState(botId: string): BotState | undefined {
    const home = this.options.homeThread(botId)
    return home ? this.state(botId, home) : undefined
  }

  private stateFor(botId: string): BotState {
    const state = this.maybeState(botId)
    if (!state) throw new BrowserAutomationError({ code: 'session_closed', message: 'This bot has no browser.' })
    return state
  }

  private service(): BotTabsBrowser {
    const browser = this.options.browser()
    if (!browser) throw new BrowserAutomationError({ code: 'session_closed', message: 'The browser is not available while Mousse stops.' })
    return browser
  }
}
