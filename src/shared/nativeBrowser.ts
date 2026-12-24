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
  /** Set on a page another tab opened (a sign-in window, a link to a new tab): it closes back to its opener. */
  openerId?: string
  /** Its opener's page still talks to it (a sign-in window): it closes with that tab. */
  tied?: true
  /** The site's icon as an image `data:` address; only the panel's window is given it. */
  icon?: string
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

/** What main tells the window besides the tabs themselves. */
export type NativeBrowserEvent =
  /** The person pressed or typed on a page someone else controls: nothing reached it. */
  | { kind: 'blocked'; threadId: string; tabId: string }
  /** Something of a page the person picked for the chat: words, and a picture (PNG) of it. */
  | { kind: 'chat'; threadId: string; text: string; picture?: { name: string; data: Uint8Array } }
  /** Something a page did or could not do that shows nowhere else. */
  | { kind: 'notice'; threadId: string; tone: 'neutral' | 'error'; message: string }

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
  /** Opens a new tab, blank or on the web address `url`, and selects it. */
  open(threadId: string, url?: string): Promise<NativeBrowserState>
  select(threadId: string, tabId: string): Promise<NativeBrowserState>
  close(threadId: string, tabId: string): Promise<NativeBrowserState>
  navigate(threadId: string, tabId: string, url: string): Promise<void>
  history(threadId: string, tabId: string, action: NativeBrowserHistoryAction): Promise<void>
  /**
   * Takes a tab over from the agent or another device (`take`) or hands it back (`release`), at the `epoch` of the
   * control this window shows. Refused when the tab's control changed meanwhile.
   */
  control(threadId: string, tabId: string, op: NativeTabControlOp, epoch: number): Promise<NativeBrowserState>
  /** Lets the person pick an element of the page for the chat (`true`), or ends that (`false`). Settles when it is over. */
  pick(threadId: string, tabId: string, on: boolean): Promise<void>
  /** Shows a live tab over `bounds`; null hides any mount, `{ clear }` hides only that mount kind. */
  place(placement: NativeBrowserPlaceRequest): Promise<void>
  onState(listener: (state: NativeBrowserState) => void): () => void
  onEvent(listener: (event: NativeBrowserEvent) => void): () => void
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

/** A tab's full name: its title, else its host, else "New tab". */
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

/** What sites put between a page's name and their own ("Page | Site", "Page · Section · Site"). */
const TITLE_SEPARATOR = /\s+[|\-\u2013\u2014\u00b7\u2022\u00bb:]+\s+/

/**
 * A tab's short name for the strip, where its icon already names the site: the page's own part of the title, without the
 * site's name or an unread count. The tooltip keeps the full one (`nativeTabLabel`).
 */
export function nativeTabName(tab: Pick<NativeBrowserTab, 'title' | 'url'>): string {
  const label = nativeTabLabel(tab)
  const parts = label.replace(/^\(\d+\+?\)\s*/, '').split(TITLE_SEPARATOR).map((part) => part.trim()).filter(Boolean)
  if (parts.length < 2) return parts[0] ?? label
  let site = ''
  try {
    site = new URL(tab.url).hostname.replace(/^www\./, '').split('.').slice(0, -1).join('').replace(/[^a-z0-9]/gi, '').toLowerCase()
  } catch { /* a page without an address keeps its first part */ }
  const plain = (part: string) => part.replace(/[^a-z0-9]/gi, '').toLowerCase()
  // "Site - Page" names the page second.
  return parts.find((part) => !site || plain(part) !== site) ?? parts[0]!
}

/** An element of a page as the person picked it: where it is, and how a person and a script would name it. */
export interface PickedElement {
  tag: string
  selector: string
  /** Its accessible name or a hint, when it has one. */
  label?: string
  /** Its visible text; never what is typed in a field. */
  text?: string
}

/** Control characters (line breaks among them), and marks that turn the reading direction around. */
const UNSEEN = /[\p{Cc}\u2028\u2029\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu

/** What a page said, as one plain line: it can neither start a line of its own nor close a code span around it. */
const oneLine = (value: string, max: number): string => {
  const text = value.replace(UNSEEN, ' ').replaceAll('`', '').replace(/\s+/g, ' ').trim()
  return text.length > max ? `${text.slice(0, max - 1)}\u2026` : text
}

/** Text of a page as a quote for the chat: every line of it is marked, so none reads as the person's own words. */
export function quotePageText(text: string): string {
  return text.split(/\r\n|[\n\r\v\f\u0085\u2028\u2029]/).map((line) => `> ${line}`).join('\n')
}

/** The words that go to the chat with a picture of `element` of the page at `url`; the page's own words are quoted. */
export function pickedElementText(element: PickedElement, url: string): string {
  const name = oneLine(element.label || element.text || '', 160)
  return `The \`${oneLine(element.tag, 40)}\` element on ${oneLine(url, 600)} (selector \`${oneLine(element.selector, 300)}\`), shown in the attached picture.${name ? ` Its text on the page:\n${quotePageText(name)}` : ''}`
}
