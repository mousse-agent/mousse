/**
 * The desktop panel's view of a thread's native browser tabs. Electron main owns each tab (`NativeTabs`); a window
 * only mirrors what main pushes on `browser:changed` and asks main to act on a tab of the thread it shows.
 */

/** One live tab as a window shows it. `url` is empty for a blank page. */
export interface NativeBrowserTab {
  id: string
  url: string
  title: string
  loading: boolean
  canGoBack: boolean
  canGoForward: boolean
  /** Set on a page another tab opened (a sign-in window): it closes back to its opener. */
  openerId?: string
}

/** A thread's tabs in this window, and the one this window shows. */
export interface NativeBrowserState {
  profileId: string
  threadId: string
  tabs: NativeBrowserTab[]
  selectedId: string | null
  agentTarget?: NativeBrowserAgentTarget
  /** The tabs someone controls, by tab id; a tab missing here is free to use from this window. */
  controls?: Record<string, NativeTabControl>
}

/**
 * Who controls a tab, as this window sees it: an agent's run, the agent waiting for a person to act (`asked`, with
 * `asks`), a person on another device, nobody since a person who interrupted a run left (`paused`), or this window
 * (`you`). While it is not `you` or `asked`, this window's mouse and keys do not reach the page; take it over first.
 * `epoch` is what a take over or hand back names.
 */
export interface NativeTabControl {
  holder: 'agent' | 'asked' | 'person' | 'paused' | 'you'
  epoch: number
  /** What the agent asked a person to do in this tab when `holder === 'asked'`. */
  asks?: string
}

export type NativeTabControlOp = 'take' | 'release'

/** Where the panel's viewport is, in the window's CSS pixels. */
export interface NativeBrowserBounds {
  x: number
  y: number
  width: number
  height: number
}

export type BrowserSession = { kind: 'thread' } | { kind: 'bot'; botId: string }

export type NativeBrowserHistoryAction = 'back' | 'forward' | 'reload'

export type NativeBrowserMountKind = 'panel' | 'pip'

export interface NativeBrowserPlacement {
  threadId: string
  bounds: NativeBrowserBounds
  /** 'panel' by default; 'pip' mounts the floating preview without changing panel selection. */
  kind?: NativeBrowserMountKind
  /** Specific live tab to mount for PiP (e.g. the agent target); omitted uses the panel's selected tab. */
  tabId?: string
}

export type NativeBrowserPlaceRequest = NativeBrowserPlacement | { clear: NativeBrowserMountKind } | null

/** A live tab an agent is currently driving for a profile's thread. */
export interface NativeBrowserAgentTarget {
  profileId: string
  threadId: string
  tabId: string
}

export interface NativeBrowserApi {
  state(threadId: string): Promise<NativeBrowserState>
  open(threadId: string): Promise<NativeBrowserState>
  select(threadId: string, tabId: string): Promise<NativeBrowserState>
  close(threadId: string, tabId: string): Promise<NativeBrowserState>
  navigate(threadId: string, tabId: string, url: string): Promise<void>
  history(threadId: string, tabId: string, action: NativeBrowserHistoryAction): Promise<void>
  /**
   * Takes a tab over from the agent or another device (`take`) or hands it back (`release`), at the `epoch` of the
   * control this window shows. Refused when the tab's control changed meanwhile.
   */
  control(threadId: string, tabId: string, op: NativeTabControlOp, epoch: number): Promise<NativeBrowserState>
  /** Shows a live tab over `bounds`; null hides any mount, `{ clear }` hides only that mount kind. */
  place(placement: NativeBrowserPlaceRequest): Promise<void>
  onState(listener: (state: NativeBrowserState) => void): () => void
}

/** Only web pages load as a tab's top-level document. */
export function isWebUrl(value: string): boolean {
  if (!/^https?:\/\//i.test(value)) return false
  try {
    const url = new URL(value)
    return (url.protocol === 'http:' || url.protocol === 'https:') && url.hostname.length > 0
  } catch {
    return false
  }
}

/**
 * What a person typed in the address bar as a web address: as typed with http(s), a local host with http, any other
 * host with https. Null for anything else (a search, another scheme).
 */
export function webAddress(input: string): string | null {
  const text = input.trim()
  if (!text || /\s/.test(text)) return null
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) return isWebUrl(text) ? text : null
  if (/^[a-z][a-z0-9+.-]*:/i.test(text) && !/^[^:/]+:\d+(?:[/?#]|$)/.test(text)) return null
  const local = /^(localhost|127(?:\.\d{1,3}){3}|\[::1\])(?::\d+)?(?:[/?#]|$)/i.test(text)
  const candidate = `${local ? 'http' : 'https'}://${text}`
  if (!isWebUrl(candidate)) return null
  const host = new URL(candidate).hostname
  return local || host.includes('.') ? candidate : null
}

/**
 * The facts of a thread that decide whether it may have a browser here, and in whose session. `ownerBot` is not a field
 * of the thread: the service adds it to a local `threads.get` answer for a personal bot's own thread (its home, run and
 * context threads, `bot_threads`), from the bot's record, never from the window.
 */
export interface BrowserThreadFacts {
  id: string
  node?: string
  runsOn?: unknown
  botOwned?: true
  localOnly?: true
  archivedAt?: string
  ownerBot?: { botId: string; homeThreadId?: string }
}

/**
 * Why a thread has no browser on this computer, or null when it may. Another computer's thread browses there; a bot's
 * own thread browses only while its bot is on this computer. A thread a bot started for the person (`startedByBot`,
 * listed like any thread) is independent and has a browser of its own.
 */
export function browserThreadRefusal(thread: BrowserThreadFacts): string | null {
  if (thread.node || thread.runsOn || thread.id.includes(':')) return 'A thread of another computer has no browser here'
  if (thread.archivedAt) return 'An archived thread has no browser'
  if (thread.botOwned && !thread.ownerBot) return 'This bot is not on this computer'
  return null
}

/**
 * Whose session a thread's tabs use: its bot's when it is a bot's own thread (`ownerBot`), else the thread's own. Only
 * the session is shared: a tab still belongs to the one thread that opened it.
 */
export function browserSessionOf(thread: BrowserThreadFacts): BrowserSession {
  return thread.ownerBot ? { kind: 'bot', botId: thread.ownerBot.botId } : { kind: 'thread' }
}

/** A tab's name in the panel's strip: its title, else its host, else "New tab". */
export function nativeTabLabel(tab: Pick<NativeBrowserTab, 'title' | 'url'>): string {
  const title = tab.title.trim()
  if (title && title !== tab.url && title !== 'about:blank') return title
  if (!tab.url) return 'New tab'
  try {
    return new URL(tab.url).hostname.replace(/^www\./, '') || 'New tab'
  } catch {
    return 'New tab'
  }
}
