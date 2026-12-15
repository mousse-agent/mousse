import {
  MAX_WATCHED_BROWSER_FILES,
  MAX_WATCHED_BROWSER_SENT,
  validateWatchedBrowserInput,
  watchedBrowserPageSize,
  type WatchedBrowserHoldRequest,
  type WatchedBrowserPageSize,
  type WatchedBrowserSent,
  type ThreadBrowserTabRequest,
  type WatchedBrowserTabRequest,
  type WatchedBrowserView
} from '../../../shared/browser/watched'
import { browserNavigationUrl } from '../../../shared/browser/validation'
import { BrowserAutomationError } from '../automation/BrowserSessionManager'
import type { HandlerContext } from '../../protocol/handlers'
import { DomainRpcError, domainObject } from '../../protocol/domainRegistry'

/**
 * The checks every view of a browser without a window shares at the protocol: ids, a hold's request,
 * numbered inputs, chosen files, and who may call (the desktop app on this computer alone).
 */

export const isWatchId = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(value)
export const isHoldId = (value: unknown): value is string => typeof value === 'string' && /^hold_[A-Za-z0-9-]{1,64}$/.test(value)
export const isCount = (value: unknown, min: number, max: number): value is number => typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max
const isSeq = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 1

/**
 * The page size a large view asks for while it shows the browser (`watch`'s `page`): its own size in CSS
 * pixels and the screen's pixel ratio, kept within `WATCHED_BROWSER_PAGE`. Absent: it asks for none.
 */
export function pageSize(value: unknown): WatchedBrowserPageSize | undefined {
  if (value === undefined) return undefined
  const r = domainObject(value, ['width', 'height', 'scale'])
  if (!isCount(r.width, 1, 100_000) || !isCount(r.height, 1, 100_000)) throw new DomainRpcError('invalid_params', 'page must give a width and a height in pixels')
  if (r.scale !== undefined && !isCount(r.scale, 0.1, 16)) throw new DomainRpcError('invalid_params', 'page scale must be the screen pixel ratio')
  return watchedBrowserPageSize(r)
}

export function viewPlatform(value: unknown): 'mac' | 'other' | undefined {
  if (value === undefined) return undefined
  if (value !== 'mac' && value !== 'other') throw new DomainRpcError('invalid_params', 'platform must be mac or other')
  return value
}

export function holdRequest(value: unknown): WatchedBrowserHoldRequest {
  const op = (value as { op?: unknown } | null)?.op
  if (op === 'take') {
    const r = domainObject(value, ['op', 'force', 'platform'])
    if (r.force !== undefined && typeof r.force !== 'boolean') throw new DomainRpcError('invalid_params', 'force must be true or false')
    const os = viewPlatform(r.platform)
    return { op, ...(r.force ? { force: true } : {}), ...(os ? { platform: os } : {}) }
  }
  if (op === 'renew' || op === 'release') {
    const r = domainObject(value, ['op', 'holdId'])
    if (!isHoldId(r.holdId)) throw new DomainRpcError('invalid_params', 'A hold id is required')
    return { op, holdId: r.holdId }
  }
  throw new DomainRpcError('invalid_params', 'request must take, renew or release a hold')
}

/** An agent's ask's id as the host names it (`ask_…`). */
export const isRequestId = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9:_-]{1,160}$/.test(value)

/**
 * The host's Resume of an agent's ask, where it has one (a host that offers tab operations); a host without it refuses.
 */
export type ResumeAsk = (owner: string, viewId: string, holdId: string, requestId: string, connectionId: string) => Promise<{ browser: WatchedBrowserView }>
export function resumeAskOf(views: object | undefined): ResumeAsk | undefined {
  const resume = (views as { resumeAsk?: ResumeAsk } | undefined)?.resumeAsk
  return typeof resume === 'function' ? resume.bind(views) : undefined
}

/**
 * Throws unless `view` is this view's hold `holdId` of the page with ask `requestId` now: a Resume never reaches another
 * page's ask, an answered or withdrawn one, or a page the view does not hold.
 */
export function requireResumable(view: Pick<WatchedBrowserView, 'ask' | 'hold'>, holdId: string, requestId: string): void {
  if (view.hold?.id !== holdId) throw new DomainRpcError('hold_ended', 'You don\'t hold this page now.')
  if (view.ask?.requestId !== requestId) throw new DomainRpcError('stale_ask', 'The agent no longer asks on this page.')
}

/** A tab's id as the browser names it (`tab_…`). */
export const isTabId = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9:_-]{1,160}$/.test(value)

/** The person's tab operation (`tab`): show or close a tab by its id, or open a new one, on an address when given. */
export function tabRequest(value: unknown): WatchedBrowserTabRequest {
  const op = (value as { op?: unknown } | null)?.op
  if (op === 'show' || op === 'close') {
    const r = domainObject(value, ['op', 'tabId'])
    if (!isTabId(r.tabId)) throw new DomainRpcError('invalid_params', 'A tab id is required')
    return { op, tabId: r.tabId }
  }
  if (op === 'new') {
    const r = domainObject(value, ['op', 'url', 'platform'])
    let url: string | undefined
    try {
      url = r.url === undefined ? undefined : browserNavigationUrl(r.url)
    } catch (error) {
      throw new DomainRpcError('invalid_params', error instanceof Error ? error.message : String(error))
    }
    const os = viewPlatform(r.platform)
    return { op, ...(url ? { url } : {}), ...(os ? { platform: os } : {}) }
  }
  throw new DomainRpcError('invalid_params', 'request must show, open or close a tab')
}

/**
 * A thread browser's tab operation (`browser.view.tab`): as `tabRequest`, and a close may answer the page's leave question
 * (`answer`). A bot's route (`bots.browser.tab`) keeps `tabRequest`.
 */
export function threadTabRequest(value: unknown): ThreadBrowserTabRequest {
  const answer = (value as { answer?: unknown } | null)?.answer
  if (answer === undefined) return tabRequest(value)
  const r = domainObject(value, ['op', 'tabId', 'answer'])
  if (r.op !== 'close') throw new DomainRpcError('invalid_params', 'Only a close answers a page')
  if (!isTabId(r.tabId)) throw new DomainRpcError('invalid_params', 'A tab id is required')
  const a = domainObject(answer, ['promptId', 'leave'])
  if (typeof a.promptId !== 'string' || !/^[A-Za-z0-9:_-]{1,160}$/.test(a.promptId)) throw new DomainRpcError('invalid_params', 'A prompt id is required')
  if (typeof a.leave !== 'boolean') throw new DomainRpcError('invalid_params', 'leave must be true or false')
  return { op: 'close', tabId: r.tabId, answer: { promptId: a.promptId, leave: a.leave } }
}

/**
 * Throws unless a close's answer names the question this view was asked now, for that tab: a stale or foreign answer is
 * refused, and never becomes an ordinary close.
 */
export function requireCloseAnswer(view: Pick<WatchedBrowserView, 'closePrompt'>, request: ThreadBrowserTabRequest): void {
  if (!('answer' in request)) return
  const prompt = view.closePrompt
  if (prompt?.reason !== 'beforeunload' || prompt.promptId !== request.answer.promptId || prompt.tabId !== request.tabId)
    throw new DomainRpcError('stale_prompt', 'That page no longer asks. Close it again.')
}

export function sentInputs(value: unknown): WatchedBrowserSent[] {
  if (!Array.isArray(value) || !value.length || value.length > MAX_WATCHED_BROWSER_SENT) throw new DomainRpcError('invalid_params', `inputs must hold 1 to ${MAX_WATCHED_BROWSER_SENT} inputs`)
  return value.map((entry): WatchedBrowserSent => {
    // A number the view gives up on comes as a skip, so the count never waits on a hole.
    if (entry && typeof entry === 'object' && 'skip' in entry) {
      const skip = domainObject(entry, ['seq', 'skip'])
      if (!isSeq(skip.seq) || skip.skip !== true) throw new DomainRpcError('invalid_params', 'A skip names its seq')
      return { seq: skip.seq, skip: true }
    }
    const sent = domainObject(entry, ['seq', 'picture', 'focus', 'input'])
    if (!isSeq(sent.seq)) throw new DomainRpcError('invalid_params', 'seq must be a whole number from 1')
    if (sent.picture !== undefined && !(typeof sent.picture === 'number' && Number.isSafeInteger(sent.picture) && sent.picture >= 0)) throw new DomainRpcError('invalid_params', 'picture must be a picture number')
    if (sent.focus !== undefined && !(typeof sent.focus === 'number' && Number.isSafeInteger(sent.focus) && sent.focus >= 0)) throw new DomainRpcError('invalid_params', 'focus must be a focus generation')
    return {
      seq: sent.seq,
      ...(sent.picture !== undefined ? { picture: sent.picture as number } : {}),
      ...(sent.focus !== undefined ? { focus: sent.focus as number } : {}),
      input: validateWatchedBrowserInput(sent.input)
    }
  })
}

/** The files this computer's own file dialog answered: absolute paths, at most `MAX_WATCHED_BROWSER_FILES`. */
export function chosenPaths(value: unknown): string[] {
  if (!Array.isArray(value) || !value.length || value.length > MAX_WATCHED_BROWSER_FILES) throw new DomainRpcError('invalid_params', `paths must hold 1 to ${MAX_WATCHED_BROWSER_FILES} files`)
  return value.map((path) => {
    if (typeof path !== 'string' || !path || path.length > 4096 || path.includes('\0')) throw new DomainRpcError('invalid_params', 'Each path must be a file on this computer')
    return path
  })
}

/**
 * The calling connection, when it is the desktop app's own on this computer: pictures go, and input
 * comes, through it alone. An agent, a bot, the command line, a group chat, a workflow and another
 * computer (a routed call) are refused with `refusal`.
 */
export function appWindowConnection(context: HandlerContext, refusal: string): NonNullable<HandlerContext['connection']> & { emitConnectionEvent: NonNullable<NonNullable<HandlerContext['connection']>['emitConnectionEvent']> } {
  const connection = context.connection
  if (!connection?.emitConnectionEvent || connection.clientType !== 'gui' || connection.bridgeCaller)
    throw new DomainRpcError('unsupported', refusal)
  return connection as never
}

/**
 * Throws unless the host carries out `op` for this view now (`WatchedBrowserView.tabOperations`): a tab operation the
 * view was not offered is refused before anything changes. A host that names none refuses them all.
 */
export function requireTabOperation(view: Pick<WatchedBrowserView, 'tabOperations'>, op: WatchedBrowserTabRequest['op']): void {
  if (!view.tabOperations?.includes(op)) throw new DomainRpcError('unsupported', 'This browser does not offer that tab operation here.')
}

/** The browser's own refusals keep their code and plain message, and a failed page its class and Chromium's code. */
export function asDomainError(error: unknown): unknown {
  if (error instanceof BrowserAutomationError) return new DomainRpcError(error.code, error.message, error.details?.problem ? { problem: error.details.problem } : undefined)
  return error
}
