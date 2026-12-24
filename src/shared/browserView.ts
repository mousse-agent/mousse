import type { BrowserHostFocus, BrowserHostViewport } from './browserHostTransport'
import { isWebUrl } from './nativeBrowser'

/**
 * Watching and using a browser of another computer, a thread's or a bot's: five calls, and one live view (a stream
 * whose first message is a `browser.watch`). Each names whose browser it is by `threadId` or `botId`, exactly one. What
 * its state, a hold, numbered input and tab operations look like, and the checks of what a device sends;
 * `BrowserViews` answers it.
 */
export type BrowserTarget = { threadId: string; botId?: undefined } | { botId: string; threadId?: undefined }

export const BROWSER_METHODS = ['browser.get', 'browser.hold', 'browser.send', 'browser.tab', 'browser.resume'] as const
export type BrowserMethod = (typeof BROWSER_METHODS)[number]
/** The first message of a live view's stream, sent again to renew it. */
export const BROWSER_WATCH = 'browser.watch'
/** The version of these calls and of the live view, as `net.info` says it (`browser`). */
export const BROWSER_VERSION = 1

/** The most inputs in one `browser.send`. */
export const MAX_SENT = 64

export const isWatchId = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(value)
export const isHoldId = (value: unknown): value is string => typeof value === 'string' && /^hold_[A-Za-z0-9-]{1,64}$/.test(value)
export const isRequestId = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9:_-]{1,160}$/.test(value)
export const isTabId = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9:_-]{1,160}$/.test(value)
export const isCount = (value: unknown, min: number, max: number): value is number => typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max
const isSeq = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 1
export const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)
export const only = (value: Record<string, unknown>, keys: readonly string[]): boolean => Object.keys(value).every((key) => keys.includes(key))

const isTargetId = (value: unknown): value is string => typeof value === 'string' && /^[a-zA-Z0-9:_-]{1,160}$/.test(value)
/** Whose browser `value` names; throws when it names none, or both a thread's and a bot's. */
export function browserTarget(value: Record<string, unknown>): BrowserTarget {
  if (value.botId === undefined && isTargetId(value.threadId)) return { threadId: value.threadId }
  if (value.threadId === undefined && isTargetId(value.botId)) return { botId: value.botId }
  throw new Error('A browser is a thread’s or a bot’s: name one of them')
}

export type ViewHolder = 'bot' | 'this-view' | 'another-view'
export type HoldEnd = 'expired' | 'taken' | 'closed' | 'tab-closed'
export type InputRefusal = 'page-changed' | 'tab-closed' | 'not-held' | 'gap' | 'too-large' | 'busy' | 'failed' | 'skipped' | 'invalid' | 'focus-changed'

export interface ViewTab { id: string; url: string; title: string }

/** An agent's open ask on the page this view shows (`ask`): what Resume names. */
export interface ViewAskRef { tabId: string; requestId: string }

/** An agent's open ask on any tab of this browser (`hostAsks`). */
export interface ViewHostAsk { requestId: string; tabId: string; reason: string }

/** A hold as the viewer is told it. */
export interface ViewHold { id: string; lastSeq: number; computer: string }

/** What one view is told of the browser. */
export interface BrowserViewState {
  open: boolean
  holder: ViewHolder
  /** Whether this device may take control of it, or only watch. */
  canUse: boolean
  tab?: { url: string; title: string; pageKey: string }
  tabId?: string
  tabs: ViewTab[]
  tabOperations: ViewTabOp[]
  loading: boolean
  viewport?: BrowserHostViewport
  hold?: ViewHold
  focus?: BrowserHostFocus
  ask?: ViewAskRef
  hostAsks?: ViewHostAsk[]
}

export type ViewHoldRequest = { op: 'take'; force?: boolean } | { op: 'renew'; holdId: string } | { op: 'release'; holdId: string }
export type ViewTabOp = 'show' | 'new' | 'close'
export type ViewTabRequest =
  | { op: 'show'; tabId?: string }
  | { op: 'new'; url?: string }
  | { op: 'close'; tabId: string }
export type ViewInput = { kind: string } & Record<string, unknown>
export type SentInput = { seq: number; picture?: number; focus?: number; input: ViewInput } | { seq: number; skip: true }

export interface InputAck {
  seq: number
  status: 'applied' | 'duplicate' | 'refused'
  reason?: InputRefusal
  text?: string
  focus?: BrowserHostFocus
}

/** A hold's request as the viewer sends it. */
export function viewHoldRequest(value: unknown): ViewHoldRequest {
  if (!isRecord(value)) throw new Error('request must take, renew or release a hold')
  if (value.op === 'take') {
    if (!only(value, ['op', 'force'])) throw new Error('Unknown key')
    if (value.force !== undefined && typeof value.force !== 'boolean') throw new Error('force must be true or false')
    return { op: 'take', ...(value.force ? { force: true } : {}) }
  }
  if (value.op === 'renew' || value.op === 'release') {
    if (!only(value, ['op', 'holdId']) || !isHoldId(value.holdId)) throw new Error('A hold id is required')
    return { op: value.op, holdId: value.holdId }
  }
  throw new Error('request must take, renew or release a hold')
}

/**
 * A view's tab operation: show a tab (none named: whichever the agent uses again), open a new one (at a web address, or
 * blank), or close one. Which of them a browser offers is its own (`tabOperations`).
 */
export function viewTabRequest(value: unknown): ViewTabRequest {
  if (!isRecord(value)) throw new Error('A tab operation shows, opens or closes a tab')
  if (value.op === 'show' && only(value, ['op', 'tabId']) && (value.tabId === undefined || isTabId(value.tabId))) return { op: 'show', ...(value.tabId ? { tabId: value.tabId } : {}) }
  if (value.op === 'new' && only(value, ['op', 'url'])) {
    if (value.url === undefined) return { op: 'new' }
    if (typeof value.url !== 'string' || value.url.length > 8192 || !isWebUrl(value.url)) throw new Error('Only web addresses (http or https) open here')
    return { op: 'new', url: value.url }
  }
  if (value.op === 'close' && only(value, ['op', 'tabId']) && isTabId(value.tabId)) return { op: 'close', tabId: value.tabId }
  throw new Error('A tab operation shows, opens or closes a tab')
}

/** A hold's numbered inputs. Each input is an object with a kind; what the native browser can do with it is decided as it lands. */
export function sentInputs(value: unknown): SentInput[] {
  if (!Array.isArray(value) || !value.length || value.length > MAX_SENT) throw new Error(`inputs must hold 1 to ${MAX_SENT} inputs`)
  return value.map((entry): SentInput => {
    if (!isRecord(entry)) throw new Error('An input is an object')
    if ('skip' in entry) {
      if (!only(entry, ['seq', 'skip']) || !isSeq(entry.seq) || entry.skip !== true) throw new Error('A skip names its seq')
      return { seq: entry.seq, skip: true }
    }
    if (!only(entry, ['seq', 'picture', 'focus', 'input']) || !isSeq(entry.seq)) throw new Error('seq must be a whole number from 1')
    const whole = (n: unknown): boolean => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0
    if (entry.picture !== undefined && !whole(entry.picture)) throw new Error('picture must be a picture number')
    if (entry.focus !== undefined && !whole(entry.focus)) throw new Error('focus must be a focus generation')
    const input = entry.input
    if (!isRecord(input) || typeof input.kind !== 'string' || !/^[a-z]{1,16}$/.test(input.kind)) throw new Error('An input names its kind')
    // Files come from this computer's own file dialog alone.
    if (input.kind === 'files') throw new Error('Files are chosen on the computer')
    return {
      seq: entry.seq,
      ...(entry.picture !== undefined ? { picture: entry.picture as number } : {}),
      ...(entry.focus !== undefined ? { focus: entry.focus as number } : {}),
      input: input as ViewInput
    }
  })
}

// ---------------------------------------------------------------- a window here on a browser of another computer

/**
 * What a window asks this computer's service of a browser of another computer, named by the thread's or bot's qualified
 * id (`BrowserTarget`): its view, answered as soon as there is news after `since`, and one thing to do there.
 */
export const REMOTE_BROWSER_METHODS = ['browser.remote.view', 'browser.remote.control'] as const

export interface RemoteBrowserPicture {
  /** The picture's number: an input at a point of it names it. */
  n: number
  tabId: string
  mimeType: 'image/jpeg' | 'image/png'
  width: number
  height: number
  /** Base64. */
  data: string
}

export interface RemoteBrowserNews {
  /** Names this answer: the next question's `since`. */
  at: number
  /** The browser as it is now; absent until that computer first told it. */
  browser?: BrowserViewState
  /** The tab this window's view chose, while it follows one rather than the agent. */
  chosen?: string
  /** Its newest picture, when that is newer than `since`. */
  picture?: RemoteBrowserPicture
}

export type RemoteBrowserAction =
  | { op: 'take' | 'release' }
  | { op: 'show'; tabId?: string }
  | { op: 'close'; tabId: string }
  | { op: 'resume'; requestId: string }
  | { op: 'input'; picture: number; input: ViewInput }

/** An action as the window sends it. */
export function remoteBrowserAction(value: Record<string, unknown>): RemoteBrowserAction {
  const { op } = value
  if (op === 'take' || op === 'release') {
    if (only(value, ['op'])) return { op }
  } else if (op === 'show' || op === 'close') return viewTabRequest(value) as RemoteBrowserAction
  else if (op === 'resume') {
    if (only(value, ['op', 'requestId']) && isRequestId(value.requestId)) return { op, requestId: value.requestId }
  } else if (op === 'input' && only(value, ['op', 'picture', 'input'])) {
    const [sent] = sentInputs([{ seq: 1, picture: value.picture, input: value.input }])
    if (sent && 'input' in sent && sent.picture !== undefined) return { op, picture: sent.picture, input: sent.input }
  }
  throw new Error('Invalid browser action')
}
