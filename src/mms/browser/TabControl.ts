import type { BrowserHostLiveTab } from '../../shared/browserHostTransport'

type Control =
  | { kind: 'idle' }
  | { kind: 'agent'; runId: string }
  | { kind: 'asked'; runId: string; reason: string; askId: string }
  | { kind: 'human'; connection: AbortSignal; interrupted: string | null; ask?: OpenAsk }
  | { kind: 'paused'; interrupted: string }
  | { kind: 'closed' }

let nextEpoch = 0
let nextAsk = 0

/** What happened on the page a tab shows, and so whether an agent may load over it or close it (`AgentBrowser`). */
export interface TabPage {
  /** The run that brought the page up: it was working in the tab, or had just stopped, when the page came. */
  loadedByRun?: string
  /** A person clicked or typed in it, or took the tab. */
  touched: boolean
  /** An agent typed in it, or the page objected to being left: what is there may not be sent yet. */
  typed: boolean
}

/**
 * An agent's ask for a person that is still open (`browser_request_human`): its reason and the id a Resume names. It
 * stays open while a person holds the tab, and only a Resume answers it: giving the tab back never does.
 */
export interface OpenAsk {
  reason: string
  askId: string
}

/**
 * One per live tab in MMS. Callers resolve access first and supply the authenticated
 * connection or run. A queued action carries the epoch of the page it was based on.
 */
export class TabControl {
  private state: Control = { kind: 'idle' }
  private revision = ++nextEpoch
  private pending = new AbortController()
  /** Who had the tab last, a run or a person: the next page is theirs. */
  private last: { runId?: string } = {}
  page: TabPage = { touched: false, typed: false }

  /** `onChange` hears every change of holder or epoch, after pending work was cancelled. */
  constructor(private readonly onChange?: () => void) {}

  get current() {
    return { ...this.state, epoch: this.revision }
  }

  /** Signal aborted on the next change of holder, epoch, navigation or close. */
  get changeSignal(): AbortSignal {
    return this.pending.signal
  }

  private change(next: Control): void {
    const previous = this.pending
    if (this.state.kind === 'human') this.state.connection.removeEventListener('abort', this.disconnected)
    this.state = next
    if (next.kind === 'human') {
      next.connection.addEventListener('abort', this.disconnected, { once: true })
      this.page.touched = true
      this.last = {}
    } else if (next.kind === 'agent') this.last = { runId: next.runId }
    this.revision = ++nextEpoch
    this.pending = new AbortController()
    // Abort listeners can synchronously inspect the new owner.
    previous.abort()
    this.onChange?.()
  }

  private check(epoch: number): void {
    if (this.state.kind === 'closed') throw new Error('Tab closed')
    if (epoch !== this.revision) throw new Error('Tab changed. Observe it again.')
  }

  claim(runId: string): void {
    const state = this.state
    if (state.kind === 'agent' && state.runId === runId) return
    if (state.kind !== 'idle') throw new Error('Tab unavailable to this run')
    this.change({ kind: 'agent', runId })
  }

  /** Marks the tab as waiting on a person to act (captcha, checkbox, 2FA) for this run. */
  ask(runId: string, reason: string): void {
    const state = this.state
    if (state.kind === 'closed') throw new Error('Tab closed')
    if (state.kind !== 'agent' && state.kind !== 'asked') throw new Error('Run does not control this tab')
    if (state.runId !== runId) throw new Error('Run does not control this tab')
    this.change({ kind: 'asked', runId, reason, askId: `ask_${++nextAsk}` })
  }

  /** The ask still open on this tab, whoever holds it now; undefined when none is. */
  get openAsk(): OpenAsk | undefined {
    const state = this.state
    if (state.kind === 'asked') return { reason: state.reason, askId: state.askId }
    return state.kind === 'human' ? state.ask : undefined
  }

  /**
   * The person holding the tab says the agent may go on from its ask `askId` (a Resume from the device that holds it):
   * the ask is over, and the tab stays theirs until they give it back, which then hands it to the run.
   */
  answer(connection: AbortSignal, epoch: number, askId: string): void {
    const state = this.holder(connection, epoch)
    if (state.ask?.askId !== askId) throw new Error('The agent no longer asks on this page.')
    this.change({ ...state, ask: undefined })
  }

  /** Hands an `asked` tab back to its waiting run (no prior takeover required). */
  resume(epoch: number): void {
    this.check(epoch)
    const state = this.state
    if (state.kind !== 'asked') throw new Error('This tab is not waiting for a person')
    this.change({ kind: 'agent', runId: state.runId })
  }

  takeOver(connection: AbortSignal, epoch: number): void {
    this.check(epoch)
    connection.throwIfAborted()
    const state = this.state
    if (state.kind === 'human' && state.connection === connection) return
    const interrupted = state.kind === 'agent' || state.kind === 'asked' ? state.runId
      : state.kind === 'paused' || state.kind === 'human' ? state.interrupted : null
    // An open ask goes with the tab to the person who took it: only their Resume answers it.
    const ask = state.kind === 'asked' ? { reason: state.reason, askId: state.askId } : state.kind === 'human' ? state.ask : undefined
    this.change({ kind: 'human', connection, interrupted, ...(ask ? { ask } : {}) })
  }

  /** Gives the tab back: to its run, or still asking it when the person did not Resume its open ask. */
  handBack(connection: AbortSignal, epoch: number): void {
    const { interrupted, ask } = this.holder(connection, epoch)
    this.change(interrupted === null ? { kind: 'idle' } : ask ? { kind: 'asked', runId: interrupted, ...ask } : { kind: 'agent', runId: interrupted })
  }

  private readonly disconnected = () => {
    const state = this.state
    if (state.kind !== 'human') return
    // Gone with its ask open: the run still waits for a person.
    if (state.interrupted !== null && state.ask) return this.change({ kind: 'asked', runId: state.interrupted, ...state.ask })
    this.change(state.interrupted === null ? { kind: 'idle' } : { kind: 'paused', interrupted: state.interrupted })
  }

  /** A person's message to the agent gives back a tab they only used themselves; one taken from a run, only they do. */
  handBackOwn(): void {
    if (this.state.kind === 'human' && this.state.interrupted === null) this.change({ kind: 'idle' })
  }

  endRun(runId: string): void {
    const state = this.state
    if (state.kind === 'human' && state.interrupted === runId) this.change({ kind: 'human', connection: state.connection, interrupted: null })
    else if ((state.kind === 'agent' && state.runId === runId) || (state.kind === 'asked' && state.runId === runId) || (state.kind === 'paused' && state.interrupted === runId)) {
      this.change({ kind: 'idle' })
    }
  }

  navigated(): void {
    if (this.state.kind !== 'closed') this.change(this.state)
  }

  /** The tab shows another page: whoever had it last brought it up. */
  pageShown(): void {
    const { runId } = this.last
    this.page = { ...(runId ? { loadedByRun: runId } : {}), touched: !runId && this.page.touched, typed: false }
  }

  /** A tab this one's page opened begins as this one's next page would. */
  adopt(opener: TabControl): void {
    this.last = opener.last
    this.page = { ...(this.last.runId ? { loadedByRun: this.last.runId } : {}), touched: false, typed: false }
  }

  close(): void {
    if (this.state.kind !== 'closed') this.change({ kind: 'closed' })
  }

  agentInput(runId: string, epoch: number): AbortSignal {
    this.check(epoch)
    if (this.state.kind !== 'agent' || this.state.runId !== runId) throw new Error('Run does not control this tab')
    return this.pending.signal
  }

  private holder(connection: AbortSignal, epoch: number) {
    this.check(epoch)
    if (this.state.kind !== 'human' || this.state.connection !== connection) throw new Error('Take over this tab first')
    return this.state
  }

  humanInput(connection: AbortSignal, epoch: number): AbortSignal {
    this.holder(connection, epoch)
    return this.pending.signal
  }
}

/** Control exists only for tabs seen on the current profile's live host. */
export class TabControls {
  private readonly tabs = new Map<string, { version: number; pageCount: number; control: TabControl }>()

  /** `changed` hears each tab's control change, its close included. */
  constructor(private readonly changed?: (id: string, control: TabControl) => void) {}

  reconcile(live: readonly Pick<BrowserHostLiveTab, 'id' | 'documentVersion' | 'pageCount' | 'openerId'>[]): void {
    const listed = new Map(live.map(tab => [tab.id, tab]))
    for (const [id, entry] of this.tabs) {
      const tab = listed.get(id)
      if (!tab) {
        this.tabs.delete(id)
        entry.control.close()
        continue
      }
      if (tab.pageCount > entry.pageCount) {
        entry.pageCount = tab.pageCount
        entry.control.pageShown()
      }
      if (tab.documentVersion > entry.version) {
        entry.version = tab.documentVersion
        entry.control.navigated()
      }
    }
    for (const tab of live) {
      if (this.tabs.has(tab.id)) continue
      const opener = tab.openerId ? this.get(tab.openerId) : undefined
      const control = this.observe(tab.id, tab.documentVersion, tab.pageCount)
      if (opener) control.adopt(opener)
      // Used before this service knew it (the app reconnected): a person may have something in it.
      else control.page.touched = tab.pageCount > 1
    }
  }

  /** The control of a tab, made for one just opened. */
  observe(id: string, version: number, pageCount = 1): TabControl {
    let entry = this.tabs.get(id)
    if (!entry) {
      const control: TabControl = new TabControl(() => this.changed?.(id, control))
      entry = { version, pageCount, control }
      this.tabs.set(id, entry)
    }
    return entry.control
  }

  /** The control of a tab still on the live host, whatever its document version. */
  get(id: string): TabControl | undefined {
    return this.tabs.get(id)?.control
  }

  matching(id: string, version: number): TabControl | undefined {
    const entry = this.tabs.get(id)
    return entry?.version === version ? entry.control : undefined
  }
}
