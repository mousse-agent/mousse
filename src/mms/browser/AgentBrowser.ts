import {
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
  /** Called immediately when a person closes a tab an agent was using or targeting. */
  onPersonClosed?(event: { threadId: string; tabId: string; runId: string | null }): void
  /**
   * Optional hook for runs that can park on human assistance without holding the MCP call open across provider timeouts.
   * Return true when the caller accepted the handoff and will release/cancel it via `resumeParkedAsk` / `cancelParkedAsk`.
   */
  parkHumanAsk?(ask: AgentBrowserParkedAsk): boolean
  /** Fired once when a parked ask ends outside `resumeParkedAsk`/`cancelParkedAsk` (tab closed, host disconnect, remote resume). */
  onParkedAskEnded?(event: { tabId: string; askId: string; outcome: 'resumed' | 'closed' | 'cancelled' }): void
}

interface Seen {
  documentVersion: number
  epoch: number
  width: number
  height: number
}

interface RunState {
  readonly threadId: string
  /** Tabs this run claimed: each is released when the run ends. */
  readonly claimed: Set<string>
  /** The run's last actionable picture of each tab. */
  readonly seen: Map<string, Seen>
}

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
 */
export class AgentBrowser {
  private readonly host: BrowserHostTransport
  private readonly signInSecrets: AgentSignInSecrets | undefined
  private readonly botThread: ((threadId: string) => boolean) | undefined
  private readonly onPersonClosed: AgentBrowserOptions['onPersonClosed']
  private readonly parkHumanAsk: AgentBrowserOptions['parkHumanAsk']
  private readonly onParkedAskEnded: AgentBrowserOptions['onParkedAskEnded']
  private readonly runs = new Map<string, RunState>()
  private readonly parkedAsks = new Map<string, { runId: string; threadId: string; tabId: string; askId: string }>()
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
  }

  private personClosedTab(event: { threadId: string; tabId: string; runId: string | null }): void {
    const { threadId, tabId, runId } = event
    this.downloadsTold.delete(tabId)
    const clearedTargets: string[] = []
    for (const [targetThread, targetTab] of [...this.targets]) {
      if (targetTab !== tabId) continue
      clearedTargets.push(targetThread)
      this.setTarget(targetThread, null)
    }
    // Notify the actual consuming run(s) even when a shared bot tab was owned by the bot's home thread.
    const notified = new Map<string, string | null>()
    for (const [id, run] of this.runs) {
      const touched = run.claimed.delete(tabId) || run.seen.delete(tabId)
      if (touched || id === runId) notified.set(run.threadId, id)
    }
    if (notified.size === 0) {
      for (const targetThread of clearedTargets) notified.set(targetThread, null)
      if (notified.size === 0 && runId !== null) notified.set(threadId, runId)
    }
    for (const [notifyThread, notifyRun] of notified) {
      try {
        this.onPersonClosed?.({ threadId: notifyThread, tabId, runId: notifyRun })
      } catch {
        // Never break host notification handling.
      }
    }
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

  /** Opens a new tab for the caller's thread, at `url` when given, claims it and makes it the target. */
  async open(caller: AgentBrowserCaller, url: string | undefined, signal: AbortSignal): Promise<AgentBrowserTab> {
    const run = this.run(caller)
    const tab = await hostCall(() => this.host.openTab(caller.threadId, { signal, ...(url ? { url } : {}) }))
    try {
      this.live(caller, run, signal)
    } catch (error) {
      // The run ended (or the call was cancelled) while the tab opened: nobody will use it, so it closes again.
      void this.host.closeTab(tab.threadId, tab.id).catch(() => undefined)
      throw error
    }
    const control = this.host.controls.observe(tab.id, tab.documentVersion)
    this.claim(caller, run, tab.id, control)
    this.setTarget(caller.threadId, tab.id)
    return this.describe(caller, tab)
  }

  /** The tabs the caller's agent may use, oldest first. */
  async tabs(caller: AgentBrowserCaller, signal: AbortSignal): Promise<AgentBrowserTab[]> {
    this.run(caller)
    return (await this.visible(caller, signal)).map((tab) => this.describe(caller, tab))
  }

  /** Makes one of the caller's tabs its target. */
  async select(caller: AgentBrowserCaller, tabId: string, signal: AbortSignal): Promise<AgentBrowserTab> {
    const run = this.run(caller)
    const tab = (await this.visible(caller, signal)).find((entry) => entry.id === tabId)
    this.live(caller, run, signal)
    if (!tab) throw new AgentBrowserError('not_found', 'No such tab in this thread. List them with browser_tabs.')
    this.setTarget(caller.threadId, tab.id)
    return this.describe(caller, tab)
  }

  /**
   * One fresh observation of `tabId` (default: the target): bounded visible page text, plus a picture when
   * `maySeeImages` is not false. When `mayAct` and `maySeeImages` hold and the picture captures cleanly on the
   * same document, a free tab is claimed first and the picture is what the run's next actions are measured against.
   * When images are unavailable or capture fails, `actionable` is false so blind pixel clicks are refused.
   */
  async observe(caller: AgentBrowserCaller, tabId: string | undefined, options: { mayAct: boolean; maySeeImages?: boolean; signal: AbortSignal }): Promise<AgentObservation> {
    const { signal } = options
    const maySeeImages = options.maySeeImages !== false
    const run = this.run(caller)
    const tab = await this.resolve(caller, tabId, signal)
    this.live(caller, run, signal)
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
      : holderNote(this.holder(caller, tab.id)) ?? 'The page changed while it was captured. Observe it again.'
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
  async act(caller: AgentBrowserCaller, tabId: string | undefined, action: AgentBrowserAction, signal: AbortSignal): Promise<{ tabId: string; note?: string }> {
    const run = this.run(caller)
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
    const run = this.run(caller)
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
    this.setTarget(caller.threadId, tab.id)

    const askId = control.openAsk?.askId
    if (askId && this.parkHumanAsk?.({ threadId: caller.threadId, tabThreadId: tab.threadId, runId: caller.runId, tabId: tab.id, askId, reason, title: tab.title, url: tab.url })) {
      this.parkedAsks.set(tab.id, { runId: caller.runId, threadId: caller.threadId, tabId: tab.id, askId })
      this.watchParkedAsk(tab.id, askId)
      return {
        tabId: tab.id,
        askId,
        status: 'waiting_for_human',
        note: 'The person was asked to help in this tab. End your turn now; this work resumes after they press Resume. Do not poll or repeat this call.'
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
   * Answers a parked human-handoff ask once (no auto handback when a person currently holds the tab) and releases the
   * tab to `idle` so the resumed run must call `browser_observe` before acting.
   */
  resumeParkedAsk(tabId: string, askId: string): { ok: true } | { ok: false; reason: 'held_by_person' | 'stale' } {
    const parked = this.parkedAsks.get(tabId)
    const control = this.host.controls.get(tabId)
    if (!parked || parked.askId !== askId || !control) return { ok: false, reason: 'stale' }
    const state = control.current
    if (state.kind === 'human') return { ok: false, reason: 'held_by_person' }
    if (state.kind !== 'asked' || state.askId !== askId) return { ok: false, reason: 'stale' }
    this.parkedAsks.delete(tabId)
    control.endRun(parked.runId)
    return { ok: true }
  }

  /** Cancels a parked human-handoff ask (Stop/delete) without taking a tab away from a person who currently holds it. */
  cancelParkedAsk(tabId: string, askId: string): void {
    const parked = this.parkedAsks.get(tabId)
    if (!parked || parked.askId !== askId) return
    this.parkedAsks.delete(tabId)
    this.host.controls.get(tabId)?.endRun(parked.runId)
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
      if (state.kind === 'closed') {
        this.onParkedAskEnded?.({ tabId, askId, outcome: 'closed' })
      } else if ((state.kind === 'agent' && state.runId === parked.runId) || (state.kind === 'paused' && state.interrupted === parked.runId)) {
        control.endRun(parked.runId)
        this.onParkedAskEnded?.({ tabId, askId, outcome: 'resumed' })
      } else {
        this.onParkedAskEnded?.({ tabId, askId, outcome: 'cancelled' })
      }
    }
    control.changeSignal.addEventListener('abort', check, { once: true })
  }

  /** The run is over: it gives back every tab it claimed, except tabs parked on an open human ask. */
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
  }

  /** The thread was archived or deleted: its target is dropped. */
  threadGone(threadId: string): void {
    if (this.targets.has(threadId)) this.setTarget(threadId, null)
  }

  private run(caller: AgentBrowserCaller): RunState {
    if (this.ended.has(caller.runId)) throw new AgentBrowserError('cancelled', 'This run has ended.')
    let run = this.runs.get(caller.runId)
    if (!run) {
      run = { threadId: caller.threadId, claimed: new Set(), seen: new Map() }
      this.runs.set(caller.runId, run)
    }
    if (run.threadId !== caller.threadId) throw new AgentBrowserError('refused', 'This run belongs to another thread.')
    return run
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
    const id = tabId ?? this.targets.get(caller.threadId)
    if (!id) {
      if (tabs.length === 0) throw new AgentBrowserError('not_found', 'This thread has no tab. Open one with browser_open.')
      throw new AgentBrowserError('not_found', 'Pick a tab with browser_tabs (select) first.')
    }
    const tab = tabs.find((entry) => entry.id === id)
    if (!tab) throw new AgentBrowserError('not_found', 'The tab was closed. List the tabs with browser_tabs.')
    return tab
  }

  private holder(caller: AgentBrowserCaller, tabId: string): AgentTabHolder {
    const state = this.host.controls.get(tabId)?.current
    if (!state || state.kind === 'idle' || state.kind === 'closed') return 'free'
    if (state.kind === 'agent') return state.runId === caller.runId ? 'you' : 'another_run'
    if (state.kind === 'asked') return state.runId === caller.runId ? 'asked' : 'another_run'
    return state.kind === 'human' ? 'person' : 'paused'
  }

  private changed(caller: AgentBrowserCaller, tabId: string): AgentBrowserError {
    const note = holderNote(this.holder(caller, tabId))
    return note ? new AgentBrowserError('person', note) : new AgentBrowserError('observe_first', 'The page or its control changed. Observe it again before acting.')
  }

  private describe(caller: AgentBrowserCaller, tab: BrowserHostLiveTab): AgentBrowserTab {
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
      target: this.targets.get(caller.threadId) === tab.id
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

function holderNote(holder: AgentTabHolder): string | undefined {
  if (holder === 'asked') return 'This tab is waiting for a person to finish your request. Wait until they hand it back, then observe it again.'
  if (holder === 'person') return 'A person has taken over this tab. Wait until they hand it back, then observe it again.'
  if (holder === 'paused') return 'A person took over this tab and left. It stays paused until they hand it back.'
  if (holder === 'another_run') return 'Another run is using this tab.'
  return undefined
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
