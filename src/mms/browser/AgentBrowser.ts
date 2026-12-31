import { setTimeout as delay } from 'node:timers/promises'
import {
  AGENT_TABS_MAX,
  BROWSER_HOST_INPUT_KEYS,
  BROWSER_HOST_MAX_INPUT_TEXT_LENGTH,
  BROWSER_HOST_MAX_WHEEL_DELTA,
  BROWSER_TAB_ASK_MAX_LENGTH,
  BrowserHostTransportError,
  type BrowserHostDownloads,
  type BrowserHostFrameMimeType,
  type BrowserHostImageStatus,
  type BrowserHostInput,
  type BrowserHostInputKey,
  type BrowserHostLiveTab
} from '../../shared/browserHostTransport'
import type { BrowserHostTransport } from './BrowserHostTransport'
import type { TabControl } from './TabControl'

/** Who calls: the thread and run the daemon minted the call's credential for. Never read from tool arguments. */
export interface AgentBrowserCaller {
  threadId: string
  runId: string
}

/** Who holds a tab, as its agent reads it. */
export type AgentTabHolder = 'you' | 'asked' | 'free' | 'person' | 'paused' | 'another_run'

export interface AgentBrowserTab {
  id: string
  title: string
  url: string
  /** Requested http(s) URL while a main-frame navigation is pending and differs from `url`. */
  pendingUrl?: string
  loading: boolean
  canGoBack: boolean
  canGoForward: boolean
  holder: AgentTabHolder
  /** Set while the agent asked a person to act in this tab. */
  asks?: string
  /** The tab this thread's agent works in (`AgentBrowser.target`). */
  target: boolean
}

export interface AgentObservation {
  tab: AgentBrowserTab
  image?: { mimeType: BrowserHostFrameMimeType; data: string; width: number; height: number }
  /** Bounded visible page text read in an isolated world (no input/password values). */
  text?: string
  /** True when `text` was truncated at the page-text limit. */
  textTruncated?: boolean
  /** Status of the image capture for this observation. */
  imageStatus: BrowserHostImageStatus
  /** The run may act on this picture with `act` until the page or its holder changes. */
  actionable: boolean
  note?: string
}

/** One bounded action, in the pixels of the run's last picture of the tab. */
export type AgentBrowserAction =
  | { kind: 'click'; x: number; y: number }
  | { kind: 'scroll'; deltaY: number; deltaX?: number; x?: number; y?: number }
  | { kind: 'type'; text: string }
  /** A saved sign-in password by its name, typed into the focused password field of its own site only. */
  | { kind: 'type'; secret: string }
  | { kind: 'key'; key: BrowserHostInputKey }

export type AgentBrowserErrorCode =
  | 'unavailable'
  | 'not_found'
  | 'observe_first'
  | 'person'
  | 'busy'
  | 'full'
  | 'invalid'
  | 'refused'
  | 'cancelled'
  | 'failed'

/** A refusal the browser tools hand the model in plain words. */
export class AgentBrowserError extends Error {
  constructor(readonly code: AgentBrowserErrorCode, message: string) {
    super(message)
    this.name = 'AgentBrowserError'
  }
}

/** A thread's saved sign-in password, resolved for typing: its value, the one site it is for, and its use recorded. */
export interface AgentSignInSecrets {
  /** Throws an `AgentBrowserError` (naming the secret, never its value) when the thread may not type it. */
  resolve(input: { name: string; threadId: string }): { value: string; origin: string; used(): void }
}

export interface AgentBrowserParkedAsk {
  /** Caller's activation thread (used to look up the bot work activation). */
  threadId: string
  /** Actual owning thread of the tab (differs from `threadId` when canonical bot tabs live on home, #3619). */
  tabThreadId: string
  runId: string
  tabId: string
  askId: string
  reason: string
  title: string
  url: string
}

export interface AgentBrowserOptions {
  host: BrowserHostTransport
  /** Saved sign-in passwords (`secret_request` with `for: {signIn}`); absent: none are typed. */
  signInSecrets?: AgentSignInSecrets
  /** Whether a thread is a live bot's own: a saved password is typed only in a bot's own browser. */
  botThread?(threadId: string): boolean
  /** Called immediately when a person closes a tab a run is at work in. */
  onPersonClosed?(event: { threadId: string; tabId: string; runId: string }): void
  /**
   * Optional hook for runs that can park on human assistance without holding the MCP call open across provider timeouts.
   * Returns the id the ask is known by from now on, when the caller accepted the handoff and will end it with
   * `endParkedAsk`; undefined leaves the call waiting.
   */
  parkHumanAsk?(ask: AgentBrowserParkedAsk): string | undefined
  /** Fired once when a parked ask ends outside `endParkedAsk` (tab closed, host disconnect, handed back at the tab). */
  onParkedAskEnded?(event: { tabId: string; askId: string; outcome: 'resumed' | 'closed' | 'cancelled' }): void
}

interface Seen {
  documentVersion: number
  epoch: number
  width: number
  height: number
}

interface RunState {
  readonly id: string
  readonly threadId: string
  /** Tabs this run claimed: each is released when the run ends. */
  readonly claimed: Set<string>
  /** Tabs this run loaded a page in or acted in, the latest last. */
  readonly used: Set<string>
  /** The tab it last looked at; absent while it has not browsed. */
  at?: string
  /** The run's last actionable picture of each tab. */
  readonly seen: Map<string, Seen>
  /** Runs that browsed at the same time: neither closes what the other left. */
  readonly alongside: Set<RunState>
  /** The run's calls, one after another (`inTurn`). */
  queue: Promise<unknown>
}

export interface AgentOpenOptions {
  /** Keep the current page and bring this one up beside it. */
  newTab?: boolean
  /** With `newTab`: past `TABS_PER_RUN` too, because the caller goes back to each page by its tab. */
  keepAll?: boolean
  maySeeImages?: boolean
  signal: AbortSignal
}

/** Why a page stays: no agent loads over it, and it is not closed for them. */
const KEPT = {
  person_opened: 'a person opened it',
  person_used: 'a person used that page',
  asked: 'it waits for a person',
  sign_in: 'it is a sign-in window of another tab',
  typed: 'what is typed there may not be sent yet'
} as const

/** The most pages of its own one run works with at once: past it, the one it left longest ago makes room. */
const TABS_PER_RUN = 4
/** How long an open waits for its page to come up before it answers without it. */
const OPEN_WAIT_MS = 8_000
const OPEN_LOOK_MS = 100
const ENDED_RUNS_KEPT = 512
const KEYS: ReadonlySet<string> = new Set(BROWSER_HOST_INPUT_KEYS)

/**
 * The agent side of the native browser, one per profile, over the profile's local browser host.
 *
 * Every call acts as its run, in the tabs of its own thread. A run claims a free tab
 * when it opens or observes it, and the claim ends with the run. A person who takes a tab over (`TabControl.takeOver`)
 * cancels the run's pending input there; the run may act again only after the person hands it back and the run has
 * observed the tab again. Navigation and closing fence what the run saw the same way. Opening works without any window:
 * Electron main holds the tab hidden.
 *
 * One rule (`kept`) says which pages agents may do away with: those an agent opened, that no person used and where
 * nothing waits. A run loads its next page over its own (`open`), and closes what earlier runs left (`tidy`).
 */
export class AgentBrowser {
  private readonly host: BrowserHostTransport
  private readonly signInSecrets: AgentSignInSecrets | undefined
  private readonly botThread: ((threadId: string) => boolean) | undefined
  private readonly onPersonClosed: AgentBrowserOptions['onPersonClosed']
  private readonly parkHumanAsk: AgentBrowserOptions['parkHumanAsk']
  private readonly onParkedAskEnded: AgentBrowserOptions['onParkedAskEnded']
  private readonly runs = new Map<string, RunState>()
  /** By tab: `askId` is the tab's own (`TabControl`), `id` the one `parkHumanAsk` gave. */
  private readonly parkedAsks = new Map<string, { runId: string; threadId: string; askId: string; id: string }>()
  private readonly ended = new Set<string>()
  private readonly targets = new Map<string, string>()
  /** How many downloads of each tab its agents were told of. */
  private readonly downloadsTold = new Map<string, number>()
  private readonly listeners = new Set<(threadId: string, tabId: string | null) => void>()

  constructor(options: AgentBrowserOptions) {
    this.host = options.host
    this.signInSecrets = options.signInSecrets
    this.botThread = options.botThread
    this.onPersonClosed = options.onPersonClosed
    this.parkHumanAsk = options.parkHumanAsk
    this.onParkedAskEnded = options.onParkedAskEnded
    this.host.onPersonClosedTab?.((event) => this.personClosedTab(event))
    this.host.onPersonTookTab?.((tabId) => this.personTookTab(tabId))
  }

  private personClosedTab(event: { threadId: string; tabId: string; runId: string | null }): void {
    const { threadId, tabId, runId } = event
    this.downloadsTold.delete(tabId)
    const targeted = [...this.targets].filter(([, target]) => target === tabId).map(([thread]) => thread)
    for (const thread of targeted) this.setTarget(thread, null)
    // The runs at work in it hear of it, even when a shared bot tab was owned by the bot's home thread. With none at
    // work there is nobody to tell: a person closing what an agent left, or their own tab, starts no turn.
    const notified = new Map<string, string>()
    for (const [id, run] of this.runs) {
      const using = run.claimed.delete(tabId) || run.seen.delete(tabId)
      if (using || id === runId || targeted.includes(run.threadId)) notified.set(run.threadId, id)
    }
    if (notified.size === 0 && runId !== null) notified.set(threadId, runId)
    // A thread's agent that waits on a person there is told by the end of its request.
    const parked = this.parkedAsks.get(tabId)
    if (parked && !this.botThread?.(parked.threadId)) notified.delete(parked.threadId)
    for (const [notifyThread, notifyRun] of notified) {
      try {
        this.onPersonClosed?.({ threadId: notifyThread, tabId, runId: notifyRun })
      } catch {
        // Never break host notification handling.
      }
    }
  }

  /** The tab a person used last is where the thread's agent starts from, unless it is at work already. */
  private personTookTab(tabId: string): void {
    const threadId = this.host.cachedTabs().find((tab) => tab.id === tabId)?.threadId
    if (threadId && ![...this.runs.values()].some((run) => run.threadId === threadId)) this.setTarget(threadId, tabId)
  }

  /** A person wrote to the agent of these threads: the tabs they used there on their own are free for it again. */
  personWrote(owns: (threadId: string) => boolean): void {
    for (const tab of this.host.cachedTabs()) if (owns(tab.threadId)) this.host.controls.get(tab.id)?.handBackOwn()
  }

  /** Whether a local browser host is connected now. */
  get available(): boolean {
    return this.host.attached
  }

  /** The tab `threadId`'s agent works in: the one it last opened, selected or observed. For the phone and PiP to follow. */
  target(threadId: string): string | null {
    return this.targets.get(threadId) ?? null
  }

  /** Only consider tabs the viewer has already been authorized to see. */
  latestTarget(tabs: readonly BrowserHostLiveTab[]): string | undefined {
    const live = new Set(tabs.map(tab => tab.id))
    return [...this.targets.values()].reverse().find(id => live.has(id))
  }

  /** Calls `listener` whenever a thread's agent target changes (null: its tab is gone). */
  onTargetChanged(listener: (threadId: string, tabId: string | null) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  /**
   * Brings `url` up for the caller (none: a blank tab) and reads the page. It loads over the current page when that is
   * the run's own to replace, else in a new tab; past `TABS_PER_RUN` such pages, over the one the run left longest ago.
   */
  open(caller: AgentBrowserCaller, url: string | undefined, options: AgentOpenOptions): Promise<AgentObservation> {
    const { signal } = options
    return this.inTurn(caller, signal, async (run) => {
      const tabs = await this.visible(caller, signal)
      this.live(caller, run, signal)
      const order = [...run.used]
      const own = tabs.filter((tab) => this.replaceable(run, tab)).sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id))
      const current = tabs.find((tab) => tab.id === this.current(caller, tabs))
      const beside = options.newTab || !url
      let tab = beside ? undefined : own.find((entry) => entry.id === current?.id)
      let left = tab || beside ? undefined : current
      tab ??= url && !options.keepAll && own.length >= TABS_PER_RUN ? own[0] : undefined
      const again = tab?.url === url
      if (tab && url && !(await this.leave(caller, run, tab, url, signal))) {
        left = tab
        tab = undefined
      }
      tab ??= await this.openNew(caller, run, tabs, url, signal)
      this.use(run, tab.id)
      const kept = left && this.kept(left)
      const seen = await this.arrived(caller, run, tab.id, again, options)
      const note = [
        kept && `Opened in another tab: ${KEPT[kept]}, so tab ${left!.id} stays as it is.`,
        options.newTab && own.includes(tab) && `This took the place of your oldest page: you can have ${TABS_PER_RUN} at once.`,
        seen.note
      ].filter(Boolean).join(' ')
      return { ...seen, ...(note ? { note } : {}) }
    })
  }

  /** Sends the run's own page to `url`; false when the page objects to being left, which then keeps it. */
  private async leave(caller: AgentBrowserCaller, run: RunState, tab: BrowserHostLiveTab, url: string, signal: AbortSignal): Promise<boolean> {
    run.seen.delete(tab.id)
    const left = await hostCall(() => this.host.navigate(tab.threadId, tab.id, tab.documentVersion, { url }, { signal, callerThreadId: caller.threadId }))
    this.live(caller, run, signal)
    const control = this.host.controls.get(tab.id)
    if (!left && control) control.page.typed = true
    return left
  }

  private async openNew(caller: AgentBrowserCaller, run: RunState, tabs: BrowserHostLiveTab[], url: string | undefined, signal: AbortSignal): Promise<BrowserHostLiveTab> {
    const agents = (list: BrowserHostLiveTab[]) => list.filter((tab) => tab.openedBy === 'agent')
    if (agents(tabs).length >= AGENT_TABS_MAX) {
      await this.tidy(run)
      const open = agents(await this.visible(caller, signal))
      if (open.length >= AGENT_TABS_MAX) {
        const why = (tab: BrowserHostLiveTab) => {
          const kept = this.kept(tab)
          return kept ? KEPT[kept] : this.holder(caller, tab.id) === 'another_run' ? 'another run is using it' : 'in use'
        }
        throw new AgentBrowserError('full', `${open.length} tabs are open, which is the most. Close one of yours with browser_tabs (close), or ask the person to close some. ` +
          open.map((tab) => `${tab.id} (${tab.title || tab.url || 'blank'}): ${why(tab)}`).join('; '))
      }
    }
    const tab = await hostCall(() => this.host.openTab(caller.threadId, { openedBy: 'agent', signal, ...(url ? { url } : {}) }))
    try {
      this.live(caller, run, signal)
    } catch (error) {
      // The run ended (or the call was cancelled) while the tab opened: nobody will use it, so it closes again.
      void this.host.closeTab(tab.threadId, tab.id).catch(() => undefined)
      throw error
    }
    const control = this.host.controls.observe(tab.id, tab.documentVersion)
    this.claim(caller, run, tab.id, control)
    // The blank page it starts with is the run's own already.
    control.pageShown()
    return tab
  }

  /** Reads the page an open brought up, once it is there: never the one it replaced. */
  private async arrived(caller: AgentBrowserCaller, run: RunState, tabId: string, again: boolean, options: AgentOpenOptions): Promise<AgentObservation> {
    const until = Date.now() + OPEN_WAIT_MS
    for (;;) {
      const seen = await this.look(caller, run, tabId, { mayAct: true, ...options })
      const late = Date.now() >= until
      // The page may have come up while it was looked at: then what was seen is of neither page, and nothing to act on.
      const moved = options.maySeeImages === false ? seen.text === undefined
        : seen.imageStatus === 'changed' || (seen.imageStatus === 'ok' && !seen.actionable && seen.tab.holder === 'you')
      if (!seen.tab.pendingUrl && !(again && seen.tab.loading) && (late || !moved)) return seen
      if (late) {
        run.seen.delete(tabId)
        const tab = this.describe(caller, await this.resolve(caller, tabId, options.signal))
        return { tab, imageStatus: 'unavailable', actionable: false, note: `The page has not come up yet. ${loadingNote(tab.pendingUrl, true)} Observe the tab in a moment.` }
      }
      await delay(OPEN_LOOK_MS, undefined, { signal: options.signal }).catch(() => undefined)
      this.live(caller, run, options.signal)
    }
  }

  /** Why this page stays for a person, or for what is typed there; undefined when agents may do away with it. */
  private kept(tab: BrowserHostLiveTab): keyof typeof KEPT | undefined {
    const control = this.host.controls.get(tab.id)
    if (tab.openedBy !== 'agent') return 'person_opened'
    if (!control || control.page.touched) return 'person_used'
    if (this.asked(tab.id)) return 'asked'
    if (tab.tied) return 'sign_in'
    return control.page.typed ? 'typed' : undefined
  }

  /** Whether a person is asked for a step in this tab, or in a sign-in window that would close with it. */
  private asked(tabId: string): boolean {
    return !!this.host.controls.get(tabId)?.openAsk || this.host.cachedTabs().some((tab) => tab.tied && tab.openerId === tabId && this.asked(tab.id))
  }

  /** Whether the run may load another page over this one: it brought the page up, and nothing keeps it. */
  private replaceable(run: RunState, tab: BrowserHostLiveTab): boolean {
    const control = this.host.controls.get(tab.id)
    const state = control?.current
    return !this.kept(tab) && control?.page.loadedByRun === run.id && (state?.kind === 'idle' || (state?.kind === 'agent' && state.runId === run.id))
  }

  /**
   * Closes the pages earlier runs left in the run's browser, when it ends or needs their room. A page that is kept stays,
   * as does one on screen, watched from a device, in use, or of this run and the ones beside it. What agents typed alone
   * is kept only until a later run leaves such a page of its own.
   */
  private async tidy(run: RunState): Promise<void> {
    const tabs = await this.host.visibleTabs(run.threadId)
    const of = (runs: RunState[], tab: BrowserHostLiveTab) => runs.some((entry) =>
      entry.used.has(tab.id) || entry.at === tab.id || this.host.controls.get(tab.id)?.page.loadedByRun === entry.id)
    const typed = tabs.some((tab) => of([run], tab) && this.kept(tab) === 'typed')
    for (const tab of tabs) {
      const kept = this.kept(tab)
      if (of([run, ...run.alongside], tab) || (kept && !(kept === 'typed' && typed))) continue
      if (tab.onScreen || this.host.watched(tab.id) || this.host.controls.get(tab.id)?.current.kind !== 'idle') continue
      await this.host.closeTab(tab.threadId, tab.id).catch(() => undefined)
    }
  }

  /** The tabs the caller's agent may use, oldest first. */
  async tabs(caller: AgentBrowserCaller, signal: AbortSignal): Promise<AgentBrowserTab[]> {
    this.run(caller)
    const tabs = await this.visible(caller, signal)
    const current = this.current(caller, tabs)
    return tabs.map((tab) => this.describe(caller, tab, current))
  }

  /** Makes one of the caller's tabs its target. */
  select(caller: AgentBrowserCaller, tabId: string, signal: AbortSignal): Promise<void> {
    return this.inTurn(caller, signal, async (run) => {
      const tab = (await this.visible(caller, signal)).find((entry) => entry.id === tabId)
      this.live(caller, run, signal)
      if (!tab) throw new AgentBrowserError('not_found', 'No such tab in this thread. List them with browser_tabs.')
      this.setTarget(caller.threadId, tab.id)
    })
  }

  /** Closes a tab agents opened that no person used or is asked about, with what an agent typed there. */
  close(caller: AgentBrowserCaller, tabId: string, signal: AbortSignal): Promise<void> {
    return this.inTurn(caller, signal, async (run) => {
      const tab = await this.resolve(caller, tabId, signal)
      this.live(caller, run, signal)
      const kept = this.kept(tab)
      if (kept && kept !== 'typed' && kept !== 'sign_in') throw new AgentBrowserError('refused', `This tab stays open: ${KEPT[kept]}.`)
      const holder = this.holder(caller, tab.id)
      if (holder !== 'you' && holder !== 'free') throw this.changed(caller, tab.id)
      await hostCall(() => this.host.closeTab(tab.threadId, tab.id, { signal, callerThreadId: caller.threadId }))
    })
  }

  /**
   * One fresh observation of `tabId` (default: the target): bounded visible page text, plus a picture when
   * `maySeeImages` is not false. When `mayAct` and `maySeeImages` hold and the picture captures cleanly on the
   * same document, a free tab is claimed first and the picture is what the run's next actions are measured against.
   * When images are unavailable or capture fails, `actionable` is false so blind pixel clicks are refused.
   */
  observe(caller: AgentBrowserCaller, tabId: string | undefined, options: { mayAct: boolean; maySeeImages?: boolean; signal: AbortSignal }): Promise<AgentObservation> {
    return this.inTurn(caller, options.signal, (run) => this.look(caller, run, tabId, options))
  }

  private async look(caller: AgentBrowserCaller, run: RunState, tabId: string | undefined, options: { mayAct: boolean; maySeeImages?: boolean; signal: AbortSignal }): Promise<AgentObservation> {
    const { signal } = options
    const maySeeImages = options.maySeeImages !== false
    let tab = await this.resolve(caller, tabId, signal)
    // Its page is a new document once it is back: what is seen and claimed below is of that one.
    if (await this.load(tab, { callerThreadId: caller.threadId, signal })) tab = await this.resolve(caller, tab.id, signal)
    this.live(caller, run, signal)
    run.at = tab.id
    run.seen.delete(tab.id)
    const control = this.host.controls.observe(tab.id, tab.documentVersion)
    if (options.mayAct && maySeeImages) {
      try {
        this.claim(caller, run, tab.id, control)
      } catch {
        // Someone else holds it: the run still sees it, but may not act.
      }
    }
    const epoch = control.current.epoch
    if (!maySeeImages) {
      let page: Awaited<ReturnType<BrowserHostTransport['readPage']>> | undefined
      let readNote: string | undefined
      try {
        page = await this.host.readPage(tab.threadId, tab.id, { signal, callerThreadId: caller.threadId })
      } catch (error) {
        if (error instanceof BrowserHostTransportError && error.code === 'stale_document') {
          readNote = 'The page changed while it was read. Observe it again.'
        } else if (error instanceof BrowserHostTransportError && (error.code === 'timeout' || error.code === 'empty_frame' || error.code === 'host_error')) {
          readNote = 'Visible page text could not be read right now. Observe it again.'
        } else {
          await hostCall(() => Promise.reject(error))
        }
      }
      this.live(caller, run, signal)
      return this.finishObservation(caller, tab, {
        ...(page ? { tabPatch: { url: page.url, title: page.title, loading: page.loading, pendingUrl: page.pendingUrl }, text: page.text, textTruncated: page.textTruncated, downloads: page.downloads } : {}),
        imageStatus: 'unavailable',
        actionable: false,
        notes: ['This model cannot read images in tool results, so pixel clicks and acting on this page are disabled.', readNote]
      })
    }

    let frame: Awaited<ReturnType<BrowserHostTransport['captureFrame']>>
    try {
      frame = await this.host.captureFrame(tab.threadId, tab.id, { signal, observe: true, callerThreadId: caller.threadId })
    } catch (error) {
      const imageStatus = error instanceof BrowserHostTransportError ? captureStatusOf(error.code) : undefined
      if (!imageStatus) await hostCall(() => Promise.reject(error))
      let page: Awaited<ReturnType<BrowserHostTransport['readPage']>> | undefined
      try {
        page = await this.host.readPage(tab.threadId, tab.id, { signal, callerThreadId: caller.threadId })
      } catch (readError) {
        if (readError instanceof BrowserHostTransportError && readError.code === 'unauthorized_thread') {
          await hostCall(() => Promise.reject(readError))
        }
      }
      this.live(caller, run, signal)
      return this.finishObservation(caller, tab, {
        ...(page ? { tabPatch: { url: page.url, title: page.title, loading: page.loading, pendingUrl: page.pendingUrl }, text: page.text, textTruncated: page.textTruncated, downloads: page.downloads } : {}),
        imageStatus: imageStatus!,
        actionable: false,
        notes: [captureFailureNote(imageStatus!)]
      })
    }
    this.live(caller, run, signal)
    const state = control.current
    const actionable = options.mayAct && state.kind === 'agent' && state.runId === caller.runId && state.epoch === epoch &&
      this.host.controls.matching(tab.id, frame.documentVersion) === control && this.runs.get(caller.runId) === run
    if (actionable) run.seen.set(tab.id, { documentVersion: frame.documentVersion, epoch, width: frame.width, height: frame.height })
    const held = actionable ? undefined
      : !options.mayAct ? 'This turn only reads pages.'
      : this.holderNote(caller, tab.id) ?? 'The page changed while it was captured. Observe it again.'
    const tabPatch = frame.loading !== undefined || frame.url !== undefined || frame.title !== undefined
      ? {
          ...(frame.url !== undefined ? { url: frame.url } : {}),
          ...(frame.title !== undefined ? { title: frame.title } : {}),
          ...(frame.loading !== undefined ? { loading: frame.loading, pendingUrl: frame.pendingUrl } : {})
        }
      : undefined
    return this.finishObservation(caller, tab, {
      ...(tabPatch ? { tabPatch } : {}),
      image: { mimeType: frame.mimeType, data: frame.data, width: frame.width, height: frame.height },
      text: frame.text,
      textTruncated: frame.textTruncated,
      downloads: frame.downloads,
      imageStatus: 'ok',
      actionable,
      notes: [held]
    })
  }

  private finishObservation(
    caller: AgentBrowserCaller,
    tab: BrowserHostLiveTab,
    input: {
      tabPatch?: Partial<Pick<BrowserHostLiveTab, 'url' | 'title' | 'loading' | 'pendingUrl'>>
      image?: AgentObservation['image']
      text?: string
      textTruncated?: boolean
      downloads?: BrowserHostDownloads
      imageStatus: BrowserHostImageStatus
      actionable: boolean
      notes: Array<string | undefined>
    }
  ): AgentObservation {
    this.setTarget(caller.threadId, tab.id)
    const described = this.describe(caller, input.tabPatch ? { ...tab, ...input.tabPatch } : tab)
    const note = [...input.notes, loadingNote(described.pendingUrl, described.loading), this.takeDownloadNote(tab.id, input.downloads)].filter(Boolean).join(' ') || undefined
    return {
      tab: described,
      ...(input.image ? { image: input.image } : {}),
      ...(input.text !== undefined ? { text: input.text } : {}),
      ...(input.textTruncated ? { textTruncated: true } : {}),
      imageStatus: input.imageStatus,
      actionable: input.actionable,
      ...(note ? { note } : {})
    }
  }

  /** One action on `tabId` (default: the target), measured against the run's last picture of it. Never retried. */
  act(caller: AgentBrowserCaller, tabId: string | undefined, action: AgentBrowserAction, signal: AbortSignal): Promise<{ tabId: string; note?: string }> {
    return this.inTurn(caller, signal, (run) => this.press(caller, run, tabId, action, signal))
  }

  private async press(caller: AgentBrowserCaller, run: RunState, tabId: string | undefined, action: AgentBrowserAction, signal: AbortSignal): Promise<{ tabId: string; note?: string }> {
    const id = tabId ?? this.targets.get(caller.threadId)
    if (!id) throw new AgentBrowserError('observe_first', 'No tab yet. Open one with browser_open, then observe it.')
    const seen = run.seen.get(id)
    if (!seen) throw new AgentBrowserError('observe_first', 'Observe the tab with browser_observe before acting on it.')
    // A saved password: only in a bot's own browser, only one this thread may use, and only for its own site. Its value
    // goes to the browser alone, which types it only into that site's focused password field; it is never answered back.
    let signIn: ReturnType<AgentSignInSecrets['resolve']> | undefined
    if (action.kind === 'type' && 'secret' in action) {
      if (!this.signInSecrets || !this.botThread?.(caller.threadId))
        throw new AgentBrowserError('refused', 'A saved password is typed only in a bot\'s own browser.')
      signIn = this.signInSecrets.resolve({ name: action.secret, threadId: caller.threadId })
      if (signIn.value.length > BROWSER_HOST_MAX_INPUT_TEXT_LENGTH) throw new AgentBrowserError('invalid', 'This saved password is too long to type.')
    }
    const input: BrowserHostInput = signIn ? { kind: 'text', text: signIn.value } : hostInput(action, seen)
    // A fresh list notices a navigation or a closed tab, which changes the tab's control.
    const tab = (await this.visible(caller, signal)).find((entry) => entry.id === id)
    this.live(caller, run, signal)
    if (!tab) {
      run.seen.delete(id)
      throw new AgentBrowserError('not_found', 'The tab was closed.')
    }
    const control = this.host.controls.matching(tab.id, tab.documentVersion)
    let held: { signal: AbortSignal; done(): void }
    try {
      if (!control || tab.documentVersion !== seen.documentVersion) throw new Error('changed')
      held = whileRunHolds(control, caller.runId, seen.epoch)
    } catch {
      run.seen.delete(id)
      throw this.changed(caller, id)
    }
    const ownership = held.signal
    this.use(run, id)
    // Before it is sent: typing may itself bring the next page up, where nothing is typed.
    if (action.kind === 'type') control.page.typed = true
    let inputResult
    try {
      inputResult = await hostCall(() => this.host.sendInput(tab.threadId, tab.id, seen.documentVersion, input,
        { signal: AbortSignal.any([signal, ownership]), callerThreadId: caller.threadId, ...(signIn ? { signIn: signIn.origin } : {}) }))
    } catch (error) {
      if (ownership.aborted) {
        run.seen.delete(id)
        throw this.changed(caller, id)
      }
      if (error instanceof AgentBrowserError && error.code === 'refused') run.seen.delete(id)
      throw error
    } finally {
      held.done()
    }
    if (ownership.aborted) {
      run.seen.delete(id)
      throw this.changed(caller, id)
    }
    signIn?.used()
    const note = this.takeDownloadNote(id, inputResult.downloads)
    return { tabId: id, ...(note ? { note } : {}) }
  }

  /**
   * Marks `tabId` (default: the target) as waiting for a person to act (captcha, checkbox, 2FA) and waits until a
   * person hands it back/resumes, the tab closes, the run ends, or `signal` aborts.
   */
  async requestHuman(
    caller: AgentBrowserCaller,
    tabId: string | undefined,
    rawReason: string,
    signal: AbortSignal
  ): Promise<{ tabId: string; status: 'resumed' } | { tabId: string; askId: string; status: 'waiting_for_human'; note: string }> {
    const reason = typeof rawReason === 'string' ? rawReason.trim() : ''
    if (!reason) throw new AgentBrowserError('invalid', 'Tell the person briefly what you need them to do in the tab.')
    if (reason.length > BROWSER_TAB_ASK_MAX_LENGTH) throw new AgentBrowserError('invalid', `Keep the request under ${BROWSER_TAB_ASK_MAX_LENGTH} characters.`)
    // Only the asking takes the run's turn: its other calls go on while a person takes their time.
    const { run, tab, control } = await this.inTurn(caller, signal, async (run) => {
      const tab = await this.resolve(caller, tabId, signal)
      this.live(caller, run, signal)
      const control = this.host.controls.observe(tab.id, tab.documentVersion)
      try {
        this.claim(caller, run, tab.id, control)
        control.ask(caller.runId, reason)
      } catch {
        throw this.changed(caller, tab.id)
      }
      // Invalidate any stale screenshot seen before the person interacts with the page.
      run.seen.delete(tab.id)
      run.at = tab.id
      this.setTarget(caller.threadId, tab.id)
      return { run, tab, control }
    })

    const askId = control.openAsk?.askId
    const id = askId && this.parkHumanAsk?.({ threadId: caller.threadId, tabThreadId: tab.threadId, runId: caller.runId, tabId: tab.id, askId, reason, title: tab.title, url: tab.url })
    if (askId && id) {
      this.parkedAsks.set(tab.id, { runId: caller.runId, threadId: caller.threadId, askId, id })
      this.watchParkedAsk(tab.id, askId)
      return {
        tabId: tab.id,
        askId: id,
        status: 'waiting_for_human',
        note: 'The person was asked to help in this tab. End your turn now; this work resumes after they say it is done. Do not poll or repeat this call.'
      }
    }

    for (;;) {
      const state = control.current
      if (state.kind === 'agent' && state.runId === caller.runId) {
        this.live(caller, run, signal)
        return { tabId: tab.id, status: 'resumed' }
      }
      if (state.kind === 'closed') {
        throw new AgentBrowserError('not_found', 'A person closed this tab while waiting.')
      }
      const waitingOnThisRun =
        (state.kind === 'asked' && state.runId === caller.runId) ||
        (state.kind === 'human' && state.interrupted === caller.runId) ||
        (state.kind === 'paused' && state.interrupted === caller.runId)
      if (!waitingOnThisRun) {
        throw this.changed(caller, tab.id)
      }
      if (signal.aborted || this.runs.get(caller.runId) !== run) {
        control.endRun(caller.runId)
        throw new AgentBrowserError('cancelled', 'The call was cancelled.')
      }
      await new Promise<void>((resolve) => {
        const changed = control.changeSignal
        const done = () => {
          changed.removeEventListener('abort', done)
          signal.removeEventListener('abort', done)
          resolve()
        }
        if (changed.aborted || signal.aborted) { done(); return }
        changed.addEventListener('abort', done, { once: true })
        signal.addEventListener('abort', done, { once: true })
      })
    }
  }

  /**
   * Ends the parked ask `id` of a tab once; false when it is over already. `done`: the person says it is finished, so
   * the tab is free for the agent even while they still hold it. Otherwise (a Stop, a withdrawal) it stays with whoever
   * holds it. Either way the next run must observe the tab before acting.
   */
  endParkedAsk(tabId: string, id: string, done: boolean): boolean {
    const parked = this.parkedAsks.get(tabId)
    if (parked?.id !== id) return false
    this.parkedAsks.delete(tabId)
    const control = this.host.controls.get(tabId)
    control?.endRun(parked.runId)
    if (done) control?.handBackOwn()
    return true
  }

  private watchParkedAsk(tabId: string, askId: string): void {
    const control = this.host.controls.get(tabId)
    if (!control) return
    const check = () => {
      const parked = this.parkedAsks.get(tabId)
      if (!parked || parked.askId !== askId) return
      const state = control.current
      if (
        (state.kind === 'asked' && state.askId === askId) ||
        (state.kind === 'human' && state.interrupted === parked.runId && (!state.ask || state.ask.askId === askId))
      ) {
        control.changeSignal.addEventListener('abort', check, { once: true })
        return
      }
      this.parkedAsks.delete(tabId)
      const { id } = parked
      if (state.kind === 'closed') {
        this.onParkedAskEnded?.({ tabId, askId: id, outcome: 'closed' })
      } else if ((state.kind === 'agent' && state.runId === parked.runId) || (state.kind === 'paused' && state.interrupted === parked.runId)) {
        control.endRun(parked.runId)
        this.onParkedAskEnded?.({ tabId, askId: id, outcome: 'resumed' })
      } else {
        this.onParkedAskEnded?.({ tabId, askId: id, outcome: 'cancelled' })
      }
    }
    control.changeSignal.addEventListener('abort', check, { once: true })
  }

  /**
   * A run of `threadId` began: the page it would start from loads again if it was unloaded, so it is there by the time the
   * agent looks. Its other pages wait until they are looked at.
   */
  async runStarted(threadId: string): Promise<void> {
    if (!this.targets.size || !this.host.attached) return
    const tabs = await this.host.visibleTabs(threadId)
    const tab = tabs.find((entry) => entry.id === this.current({ threadId }, tabs))
    if (tab) await this.load(tab, { callerThreadId: threadId })
  }

  /** Loads the tab's page again if it was unloaded; whether it did. A page that cannot be read shows why when looked at. */
  private async load(tab: BrowserHostLiveTab, options: { callerThreadId: string; signal?: AbortSignal }): Promise<boolean> {
    if (!tab.unloaded) return false
    await this.host.readPage(tab.threadId, tab.id, options).catch(() => undefined)
    return true
  }

  /**
   * The run is over: it gives back every tab it claimed, except tabs parked on an open human ask, and closes what the runs
   * before it left once it browsed itself.
   */
  runEnded(runId: string): void {
    this.ended.add(runId)
    if (this.ended.size > ENDED_RUNS_KEPT) this.ended.delete(this.ended.values().next().value as string)
    const run = this.runs.get(runId)
    if (!run) return
    this.runs.delete(runId)
    for (const id of run.claimed) {
      const parked = this.parkedAsks.get(id)
      const control = this.host.controls.get(id)
      const state = control?.current
      const keepsAsk = parked?.runId === runId && state && (
        (state.kind === 'asked' && state.askId === parked.askId) ||
        (state.kind === 'human' && state.interrupted === runId && (!state.ask || state.ask.askId === parked.askId))
      )
      if (!keepsAsk) control?.endRun(runId)
    }
    void (run.at === undefined ? Promise.resolve() : this.tidy(run)).catch(() => undefined).finally(() => run.alongside.clear())
  }

  /** The thread was archived or deleted: its target is dropped. */
  threadGone(threadId: string): void {
    if (this.targets.has(threadId)) this.setTarget(threadId, null)
  }

  private run(caller: AgentBrowserCaller): RunState {
    if (this.ended.has(caller.runId)) throw new AgentBrowserError('cancelled', 'This run has ended.')
    let run = this.runs.get(caller.runId)
    if (!run) {
      run = { id: caller.runId, threadId: caller.threadId, claimed: new Set(), used: new Set(), seen: new Map(), alongside: new Set(this.runs.values()), queue: Promise.resolve() }
      for (const other of run.alongside) other.alongside.add(run)
      this.runs.set(caller.runId, run)
    }
    if (run.threadId !== caller.threadId) throw new AgentBrowserError('refused', 'This run belongs to another thread.')
    return run
  }

  /** One call of a run at a time: calls sent together would each load over what the one before brought up. */
  private async inTurn<T>(caller: AgentBrowserCaller, signal: AbortSignal, work: (run: RunState) => Promise<T>): Promise<T> {
    const run = this.run(caller)
    const turn = run.queue.then(() => {
      this.live(caller, run, signal)
      return work(run)
    })
    run.queue = turn.catch(() => undefined)
    return turn
  }

  private use(run: RunState, tabId: string): void {
    run.used.delete(tabId)
    run.used.add(tabId)
  }

  /** Throws when the run ended or the call was cancelled while it waited. */
  private live(caller: AgentBrowserCaller, run: RunState, signal: AbortSignal): void {
    if (signal.aborted || this.runs.get(caller.runId) !== run) throw new AgentBrowserError('cancelled', 'The call was cancelled.')
  }

  private claim(caller: AgentBrowserCaller, run: RunState, tabId: string, control: TabControl): void {
    control.claim(caller.runId)
    run.claimed.add(tabId)
  }

  private takeDownloadNote(tabId: string, downloads: BrowserHostDownloads | undefined): string | undefined {
    if (!downloads) return undefined
    const told = this.downloadsTold.get(tabId) ?? 0
    if (downloads.count <= told) return undefined
    this.downloadsTold.set(tabId, downloads.count)
    const fresh = downloads.count - told
    const entries = downloads.recent?.length
      ? downloads.recent.slice(-Math.min(fresh, downloads.recent.length))
      : [{ name: downloads.last, status: downloads.status ?? 'cancelled', ...(downloads.path !== undefined ? { path: downloads.path } : {}), ...(downloads.size !== undefined ? { size: downloads.size } : {}), ...(downloads.error !== undefined ? { error: downloads.error } : {}) }]
    const parts = entries.map((entry) => {
      if (entry.status === 'saved' && entry.path) {
        const sizeText = entry.size !== undefined ? ` (${entry.size} bytes)` : ''
        return `Downloaded ${entry.name} to ${entry.path}${sizeText}.`
      }
      const reason = entry.error ?? (entry.status === 'failed' ? 'Download failed.' : 'This browser did not save it.')
      return `The page started a download (${entry.name}) that was ${entry.status === 'failed' ? 'not saved' : 'cancelled'}: ${reason}`
    })
    return parts.join(' ') || undefined
  }

  private async visible(caller: AgentBrowserCaller, signal: AbortSignal): Promise<BrowserHostLiveTab[]> {
    const mine = await hostCall(() => this.host.visibleTabs(caller.threadId, { signal }))
    const target = this.targets.get(caller.threadId)
    if (target && !mine.some((tab) => tab.id === target)) this.setTarget(caller.threadId, null)
    return mine
  }

  private async resolve(caller: AgentBrowserCaller, tabId: string | undefined, signal: AbortSignal): Promise<BrowserHostLiveTab> {
    const tabs = await this.visible(caller, signal)
    const id = tabId ?? this.current(caller, tabs)
    if (!id) {
      if (tabs.length === 0) throw new AgentBrowserError('not_found', 'This thread has no tab. Open one with browser_open.')
      throw new AgentBrowserError('not_found', 'Pick a tab with browser_tabs (select) first.')
    }
    const tab = tabs.find((entry) => entry.id === id)
    if (!tab) throw new AgentBrowserError('not_found', 'The tab was closed. List the tabs with browser_tabs.')
    return tab
  }

  /** The caller's current tab: its target, or in a bot's shared browser the one last worked in or used there. */
  private current(caller: Pick<AgentBrowserCaller, 'threadId'>, tabs: readonly BrowserHostLiveTab[]): string | undefined {
    return this.targets.get(caller.threadId) ?? this.latestTarget(tabs)
  }

  private holder(caller: AgentBrowserCaller, tabId: string): AgentTabHolder {
    const state = this.host.controls.get(tabId)?.current
    if (!state || state.kind === 'idle' || state.kind === 'closed') return 'free'
    if (state.kind === 'agent') return state.runId === caller.runId ? 'you' : 'another_run'
    if (state.kind === 'asked') return 'asked'
    return state.kind === 'human' ? 'person' : 'paused'
  }

  /** Why the caller may not act in the tab. A thread whose own request waits there is told how to take it back. */
  private holderNote(caller: AgentBrowserCaller, tabId: string): string | undefined {
    const parked = this.parkedAsks.get(tabId)
    const own = parked?.threadId === caller.threadId && !this.botThread?.(caller.threadId)
      ? ` If they told you in a message that it is done, or it is no longer needed, take the request back (questionId ${parked.id}).` : ''
    const holder = this.holder(caller, tabId)
    if (holder === 'asked') return `This tab is waiting for a person to finish a request. Wait until they hand it back, then observe it again.${own}`
    if (holder === 'person') return `A person has taken over this tab. Wait until they hand it back, then observe it again.${own}`
    if (holder === 'paused') return 'A person took over this tab and left. It stays paused until they hand it back.'
    if (holder === 'another_run') return 'Another run is using this tab.'
    return undefined
  }

  private changed(caller: AgentBrowserCaller, tabId: string): AgentBrowserError {
    const note = this.holderNote(caller, tabId)
    return note ? new AgentBrowserError('person', note) : new AgentBrowserError('observe_first', 'The page or its control changed. Observe it again before acting.')
  }

  private describe(caller: AgentBrowserCaller, tab: BrowserHostLiveTab, current = this.targets.get(caller.threadId)): AgentBrowserTab {
    const state = this.host.controls.get(tab.id)?.current
    return {
      id: tab.id,
      title: tab.title,
      url: tab.url,
      ...(tab.pendingUrl ? { pendingUrl: tab.pendingUrl } : {}),
      loading: tab.loading,
      canGoBack: tab.canGoBack,
      canGoForward: tab.canGoForward,
      holder: this.holder(caller, tab.id),
      ...(state?.kind === 'asked' ? { asks: state.reason } : {}),
      target: current === tab.id
    }
  }

  private setTarget(threadId: string, tabId: string | null): void {
    if (this.targets.get(threadId) === tabId && [...this.targets.keys()].at(-1) === threadId) return
    this.targets.delete(threadId)
    if (tabId) this.targets.set(threadId, tabId)
    for (const listener of this.listeners) {
      try {
        listener(threadId, tabId)
      } catch {
        // A listener's failure never fails the agent's call.
      }
    }
  }
}

function loadingNote(pendingUrl: string | undefined, loading: boolean): string | undefined {
  if (pendingUrl) return `Navigation to ${pendingUrl} is still pending.`
  if (loading) return 'The page is still loading.'
  return undefined
}

function captureStatusOf(code: BrowserHostTransportError['code']): Exclude<BrowserHostImageStatus, 'ok' | 'unavailable'> | undefined {
  if (code === 'timeout') return 'timeout'
  if (code === 'empty_frame') return 'empty'
  if (code === 'stale_document') return 'changed'
  if (code === 'host_error') return 'failed'
  return undefined
}

function captureFailureNote(status: Exclude<BrowserHostImageStatus, 'ok' | 'unavailable'>): string {
  if (status === 'timeout') return 'Timed out waiting for a picture of the page. Observe again to retry.'
  if (status === 'empty') return 'The page returned an empty picture. It may still be loading or blank; observe again.'
  if (status === 'changed') return 'The page changed while it was captured. Observe it again.'
  return 'Could not capture a picture of this page. Observe again.'
}

function finite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

function unit(value: number, size: number, name: string): number {
  if (!finite(value) || value < 0 || value > size) throw new AgentBrowserError('invalid', `${name} must be within the picture (0 to ${size}).`)
  return Math.min(1, value / size)
}

/** The host's typed input for `action`, its points in the run's last picture of the tab. */
function hostInput(action: AgentBrowserAction, seen: Seen): BrowserHostInput {
  switch (action.kind) {
    case 'click':
      return { kind: 'click', x: unit(action.x, seen.width, 'x'), y: unit(action.y, seen.height, 'y') }
    case 'scroll': {
      const deltaX = action.deltaX ?? 0
      for (const delta of [action.deltaY, deltaX])
        if (!Number.isSafeInteger(delta) || Math.abs(delta) > BROWSER_HOST_MAX_WHEEL_DELTA)
          throw new AgentBrowserError('invalid', `Scroll by whole pixels, at most ${BROWSER_HOST_MAX_WHEEL_DELTA} each way.`)
      return {
        kind: 'wheel',
        x: action.x === undefined ? 0.5 : unit(action.x, seen.width, 'x'),
        y: action.y === undefined ? 0.5 : unit(action.y, seen.height, 'y'),
        deltaX,
        deltaY: action.deltaY
      }
    }
    case 'type':
      if (!('text' in action)) throw new AgentBrowserError('invalid', 'type needs text or a saved password.')
      if (typeof action.text !== 'string' || action.text.length === 0 || action.text.length > BROWSER_HOST_MAX_INPUT_TEXT_LENGTH)
        throw new AgentBrowserError('invalid', `Type 1 to ${BROWSER_HOST_MAX_INPUT_TEXT_LENGTH} characters at a time.`)
      return { kind: 'text', text: action.text }
    case 'key':
      if (!KEYS.has(action.key)) throw new AgentBrowserError('invalid', `key must be one of ${BROWSER_HOST_INPUT_KEYS.join(', ')}.`)
      return { kind: 'key', key: action.key }
    default:
      throw new AgentBrowserError('invalid', 'Unknown action.')
  }
}

/** Runs one host request, its failure in the agent's words. */
async function hostCall<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work()
  } catch (error) {
    if (!(error instanceof BrowserHostTransportError)) throw error
    switch (error.code) {
      case 'no_host':
      case 'host_disconnected':
        throw new AgentBrowserError('unavailable', 'The browser is not available: the Mousse desktop app is not running on this computer.')
      case 'unauthorized_thread':
        throw new AgentBrowserError('refused', error.message)
      case 'stale_document':
        throw new AgentBrowserError('refused', 'The page changed. Observe it again before acting.')
      case 'sign_in_refused':
      case 'focus_changed':
        throw new AgentBrowserError('refused', error.message)
      case 'busy':
        throw new AgentBrowserError('busy', 'The tab is busy with another request. Try again shortly.')
      case 'cancelled':
        throw new AgentBrowserError('cancelled', 'The call was cancelled.')
      case 'invalid_request':
        throw new AgentBrowserError('invalid', error.message)
      default:
        throw new AgentBrowserError('failed', error.message)
    }
  }
}

/**
 * Aborts when the run loses the tab (a person takes it, the run ends, the tab closes). A new page under the same run (the
 * control's epoch moves on, which a list read during the input notices: Enter on a form, a link) does not: the input
 * already on its way landed, and answers for itself.
 */
function whileRunHolds(control: TabControl, runId: string, epoch: number): { signal: AbortSignal; done(): void } {
  const lost = new AbortController()
  let watched = control.agentInput(runId, epoch)
  const watch = (): void => {
    watched.removeEventListener('abort', watch)
    try {
      watched = control.agentInput(runId, control.current.epoch)
    } catch {
      lost.abort()
      return
    }
    watched.addEventListener('abort', watch, { once: true })
  }
  watched.addEventListener('abort', watch, { once: true })
  return { signal: lost.signal, done: () => watched.removeEventListener('abort', watch) }
}
