import type { BrowserHostFocus, BrowserHostViewport } from './browserHostTransport'
import { isWebUrl } from './nativeBrowser'

/**
 * Watching and using a browser of another computer: what its state, a hold, numbered input and tab operations look like
 * on the wire, and the checks of what a device sends (`BrowserViews` answers it).
 */

/** The most inputs in one `bots.browser.send`. */
export const MAX_SENT = 64

export const isWatchId = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(value)
export const isHoldId = (value: unknown): value is string => typeof value === 'string' && /^hold_[A-Za-z0-9-]{1,64}$/.test(value)
export const isRequestId = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9:_-]{1,160}$/.test(value)
const isTabId = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9:_-]{1,160}$/.test(value)
export const isCount = (value: unknown, min: number, max: number): value is number => typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max
const isSeq = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 1
export const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)
export const only = (value: Record<string, unknown>, keys: readonly string[]): boolean => Object.keys(value).every((key) => keys.includes(key))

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

/** What one view is told of the bot's browser (`WatchedBrowserView` of a bot). */
export interface BrowserViewState {
  open: boolean
  control: 'bot' | 'owner'
  holder: ViewHolder
  tab?: { url: string; title: string; pageKey: string }
  tabId?: string
  tabs: ViewTab[]
  tabOperations: ViewTabOp[]
  loading: boolean
  windowed: false
  activations: string[]
  viewport?: BrowserHostViewport
  hold?: ViewHold
  focus?: BrowserHostFocus
  ask?: ViewAskRef
  hostAsks?: ViewHostAsk[]
}

export type ViewHoldRequest = { op: 'take'; force?: boolean } | { op: 'renew'; holdId: string } | { op: 'release'; holdId: string }
export type ViewTabOp = 'show' | 'new' | 'close'
export type ViewTabRequest =
  | { op: 'show'; tabId: string }
  | { op: 'new'; url?: string }
  | { op: 'close'; tabId: string; answer?: { promptId: string; leave: boolean } }
export type ViewInput = { kind: string } & Record<string, unknown>
export type SentInput = { seq: number; picture?: number; focus?: number; input: ViewInput } | { seq: number; skip: true }

export interface InputAck {
  seq: number
  status: 'applied' | 'duplicate' | 'refused'
  reason?: InputRefusal
  text?: string
  focus?: BrowserHostFocus
}

/** A hold's request as the viewer sends it (`take` may name its platform, which the native browser does not need). */
export function viewHoldRequest(value: unknown): ViewHoldRequest {
  if (!isRecord(value)) throw new Error('request must take, renew or release a hold')
  if (value.op === 'take') {
    if (!only(value, ['op', 'force', 'platform'])) throw new Error('Unknown key')
    if (value.force !== undefined && typeof value.force !== 'boolean') throw new Error('force must be true or false')
    if (value.platform !== undefined && value.platform !== 'mac' && value.platform !== 'other') throw new Error('platform must be mac or other')
    return { op: 'take', ...(value.force ? { force: true } : {}) }
  }
  if (value.op === 'renew' || value.op === 'release') {
    if (!only(value, ['op', 'holdId']) || !isHoldId(value.holdId)) throw new Error('A hold id is required')
    return { op: value.op, holdId: value.holdId }
  }
  throw new Error('request must take, renew or release a hold')
}

/**
 * A view's tab operation: show a tab, open a new one (at a web address, or blank), or close one (with the answer to a
 * page's leave question the phone may add). Which of them a browser offers is its own (`BrowserScope.tabOps`).
 */
export function viewTabRequest(value: unknown): ViewTabRequest {
  if (!isRecord(value)) throw new Error('A tab operation shows, opens or closes a tab')
  if (value.op === 'show' && only(value, ['op', 'tabId']) && isTabId(value.tabId)) return { op: 'show', tabId: value.tabId }
  if (value.op === 'new' && only(value, ['op', 'url', 'platform'])) {
    if (value.platform !== undefined && value.platform !== 'mac' && value.platform !== 'other') throw new Error('platform must be mac or other')
    if (value.url === undefined) return { op: 'new' }
    if (typeof value.url !== 'string' || value.url.length > 8192 || !isWebUrl(value.url)) throw new Error('Only web addresses (http or https) open here')
    return { op: 'new', url: value.url }
  }
  if (value.op === 'close' && only(value, ['op', 'tabId', 'answer']) && isTabId(value.tabId)) {
    if (value.answer === undefined) return { op: 'close', tabId: value.tabId }
    const answer = value.answer
    if (!isRecord(answer) || !only(answer, ['promptId', 'leave']) || typeof answer.promptId !== 'string' || answer.promptId.length > 128 || typeof answer.leave !== 'boolean')
      throw new Error('An answer names its question and whether to leave')
    return { op: 'close', tabId: value.tabId, answer: { promptId: answer.promptId, leave: answer.leave } }
  }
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
