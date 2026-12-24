import { randomBytes } from 'node:crypto'
import type { NodeId } from '../../../shared/net'
import { BROWSER_HOST_MAX_FRAME_BYTES } from '../../../shared/browserHostTransport'
import {
  BROWSER_WATCH, isRecord, isTabId,
  type BrowserMethod, type BrowserTarget, type BrowserViewState, type RemoteBrowserAction, type RemoteBrowserNews, type RemoteBrowserPicture,
  type ViewTab
} from '../../../shared/browserView'
import { DomainRpcError } from '../../protocol/domainRegistry'
import { Channel, type EngineStream } from '../../netEngine/session/transport'
import type { EngineMessage } from '../../netEngine/session/frame'
import { HOLD_LEASE_MS, VIEW_MAX_FPS, VIEW_PART_BYTES } from '../remote/browserViews'

/**
 * This computer's windows watching and using browsers of other computers, a thread's or a bot's: one live view each,
 * answered there by `BrowserViews`.
 *
 * - A window asks for news and is answered once there is some (`view`), so a picture shows as soon as it arrives.
 * - The stream is open while a window asks; it ends once none did for `idleMs`. A hold is renewed while it lasts and is
 *   the view's until it runs out there, so a window that comes back in time still has it.
 * - Who has control is what the other computer last said (`holder`), never this side's own guess.
 * - Each input has its own number and goes once. Typed text names the focus it was meant for, and an input at a point
 *   the picture it was made on, so the other computer refuses it once the field or the page moved on.
 */

const WATCH_RENEW_MS = 5_000
const HOLD_RENEW_MS = 20_000
const IDLE_MS = 20_000
/** How long a question for news waits for some. */
const NEWS_WAIT_MS = 2_000
/** The width a window asks pictures at. It names no page size, so the page keeps the layout it has there. */
const PICTURE_WIDTH = 1280

export interface RemoteBrowsersOptions {
  /** Opens a live view's stream to `node`, for a thread's browser or a bot's (`PeerDirectory.openBrowserView`). */
  open(node: NodeId, whose: 'thread' | 'bot'): EngineStream
  /** Makes one call to a browser of `node`, at most once (`RoutedClient.callBrowser`). */
  call(node: NodeId, method: BrowserMethod, params: Record<string, unknown>, signal?: AbortSignal): Promise<unknown>
  idleMs?: number
}

interface Stream {
  channel: Channel
  timers: Array<ReturnType<typeof setInterval>>
  /** The picture whose parts are arriving. */
  picture?: { n: number; frame: Record<string, unknown>; left: number; parts: Uint8Array[] }
}

interface View {
  node: NodeId
  on: BrowserTarget
  id: string
  stream?: Stream
  /** Why the last stream ended, until a new one opens. */
  why?: DomainRpcError
  idle?: ReturnType<typeof setTimeout>
  /** When the browser, and its picture, last changed (`RemoteBrowserNews.at`). */
  at: number
  browser?: BrowserViewState
  chosen?: string
  picture?: RemoteBrowserPicture & { at: number }
  /** The hold it was given last, and the number its last input had. */
  hold?: { id: string; seq: number }
  focus?: number
  waiters: Set<() => void>
}

const id = (): string => randomBytes(9).toString('base64url')
const offline = (message = 'The other computer is not connected.'): DomainRpcError => new DomainRpcError('computer_offline', message)

/** The browser as the other computer told it, its tabs the ones a window can name. */
function browserState(told: Record<string, unknown>): BrowserViewState {
  const tabs = (Array.isArray(told.tabs) ? told.tabs : []).filter((tab): tab is ViewTab =>
    isRecord(tab) && isTabId(tab.id) && typeof tab.url === 'string' && typeof tab.title === 'string')
  return { ...told, tabs, hostAsks: Array.isArray(told.hostAsks) ? told.hostAsks : [] } as unknown as BrowserViewState
}

export class RemoteBrowsers {
  private readonly views = new Map<string, View>()
  /** Numbers news across every view and restart of this service, so an old `since` never hides something new. */
  private at = Date.now()

  constructor(private readonly options: RemoteBrowsersOptions) {}

  /** The browser as it is now, once something changed after `since` or a moment passed; its picture only if it is newer. */
  async view(node: NodeId, on: BrowserTarget, since: number, signal?: AbortSignal): Promise<RemoteBrowserNews> {
    const view = this.watched(node, on)
    await this.changed(view, since, signal)
    if (view.why) throw view.why
    const { at, browser, chosen } = view
    if (!browser) return { at: since }
    const { at: taken, ...picture } = view.picture ?? { at: 0 }
    return { at, browser, ...(chosen ? { chosen } : {}), ...(taken > since ? { picture: picture as RemoteBrowserPicture } : {}) }
  }

  /** Take, hand back, a tab, Resume, or one input. What came of it is told by the view. */
  async control(node: NodeId, on: BrowserTarget, action: RemoteBrowserAction, signal?: AbortSignal): Promise<void> {
    const view = this.watched(node, on)
    const call = async (method: BrowserMethod, params: Record<string, unknown>): Promise<Record<string, unknown>> => {
      const answer = await this.options.call(node, method, { ...on, viewId: view.id, ...params }, signal)
      if (!isRecord(answer)) throw new DomainRpcError('bad_reply', 'The other computer sent an unreadable browser reply.')
      if (isRecord(answer.browser)) this.told(view, answer.browser)
      return answer
    }
    const held = view.browser?.holder === 'this-view' ? view.hold : undefined
    switch (action.op) {
      case 'take':
        await call('browser.hold', { request: { op: 'take' } })
        return
      case 'release':
        if (held) await call('browser.hold', { request: { op: 'release', holdId: held.id } })
        return
      case 'show':
      case 'close':
        await call('browser.tab', { request: action })
        if (action.op === 'show') this.choose(view, action.tabId)
        return
      case 'resume': {
        if (held) {
          await call('browser.resume', { holdId: held.id, requestId: action.requestId })
          return
        }
        // Without control: held just long enough to answer, never taken from someone else.
        const { hold } = await call('browser.hold', { request: { op: 'take' } })
        const holdId = isRecord(hold) ? hold.id : undefined
        try {
          await call('browser.resume', { holdId, requestId: action.requestId })
        } finally {
          await call('browser.hold', { request: { op: 'release', holdId } }).catch(() => undefined)
        }
        return
      }
      case 'input': {
        if (!held) throw new DomainRpcError('conflict', 'Take control first.')
        const { input, picture } = action
        // Its number is used now, whatever becomes of it: an input is never sent twice.
        const seq = ++held.seq
        const aimed = input.kind === 'type' ? (view.focus === undefined ? {} : { focus: view.focus }) : { picture }
        const { acks, lastSeq } = await call('browser.send', { holdId: held.id, inputs: [{ seq, ...aimed, input }] })
        const ack = Array.isArray(acks) && isRecord(acks[0]) ? acks[0] : {}
        // One lost on its way left a gap: the next goes on from the number the other computer last took.
        if (typeof lastSeq === 'number' && (ack.reason === 'gap' || ack.reason === 'busy' || lastSeq > held.seq)) held.seq = lastSeq
        if (ack.status !== 'applied' && ack.status !== 'duplicate')
          throw new DomainRpcError('refused', typeof ack.text === 'string' ? ack.text : 'The page didn’t take that.', { reason: ack.reason })
      }
    }
  }

  /** Ends every view (the profile stops). */
  close(): void {
    for (const [key, view] of this.views) {
      this.views.delete(key)
      clearTimeout(view.idle)
      this.end(view, offline('The view ended.'))
    }
  }

  // ---------------------------------------------------------------- the live view

  private watched(node: NodeId, on: BrowserTarget): View {
    const key = JSON.stringify([node, on.botId ?? null, on.threadId ?? null])
    let view = this.views.get(key)
    if (!view) {
      view = { node, on, id: id(), at: ++this.at, waiters: new Set() }
      this.views.set(key, view)
    }
    const current = view
    clearTimeout(view.idle)
    view.idle = setTimeout(() => {
      const held = current.browser?.holder === 'this-view'
      this.end(current, offline('The view ended.'))
      const drop = (): void => void (this.views.get(key) === current && this.views.delete(key))
      // A hold it has runs out there on its own; until then the view is kept for it.
      if (!held) drop()
      else (current.idle = setTimeout(drop, HOLD_LEASE_MS)).unref?.()
    }, this.options.idleMs ?? IDLE_MS)
    view.idle.unref?.()
    if (!view.stream) this.open(view)
    return view
  }

  private open(view: View): void {
    const { node, on } = view
    let channel: Channel
    try {
      channel = new Channel(this.options.open(node, on.botId === undefined ? 'thread' : 'bot'))
    } catch {
      throw offline()
    }
    const watchId = id()
    const stream: Stream = { channel, timers: [] }
    view.stream = stream
    view.why = undefined
    channel.onMessage((message) => {
      if (view.stream === stream) this.heard(view, stream, message)
    })
    channel.onEnd((reason) => {
      if (view.stream === stream) this.end(view, reason === 'forbidden' ? new DomainRpcError(reason, 'This device may not watch this browser.') : offline())
    })
    const watch = (): void => {
      try {
        channel.send({ t: BROWSER_WATCH, ...on, watchId, width: PICTURE_WIDTH, fps: VIEW_MAX_FPS, viewId: view.id, acks: 1 })
      } catch {
        this.end(view, offline())
      }
    }
    const renew = (): void => {
      if (view.browser?.holder === 'this-view' && view.hold)
        void this.options.call(node, 'browser.hold', { ...on, viewId: view.id, request: { op: 'renew', holdId: view.hold.id } }).catch(() => undefined)
    }
    stream.timers.push(setInterval(watch, WATCH_RENEW_MS), setInterval(renew, HOLD_RENEW_MS))
    for (const timer of stream.timers) timer.unref?.()
    watch()
  }

  private heard(view: View, stream: Stream, { header, parts }: EngineMessage): void {
    const part = parts[0] ?? new Uint8Array()
    if (header.t === 'part') {
      if (stream.picture) this.received(view, stream, part)
      return
    }
    stream.picture = undefined
    if (header.t === 'view' && isRecord(header.browser)) return this.told(view, header.browser)
    if (header.t === 'error') {
      const error = isRecord(header.error) ? header.error : {}
      return this.end(view, new DomainRpcError(typeof error.code === 'string' ? error.code : 'refused', typeof error.message === 'string' ? error.message : 'The other computer refused the view.'))
    }
    if (header.t === 'end') return this.end(view, new DomainRpcError(typeof header.reason === 'string' ? header.reason : 'computer_offline', 'The view ended.'))
    if (header.t !== 'update' || !isRecord(header.event)) return
    const { frame, watchId: _watchId, holdEnded: _holdEnded, live: _live, stalled: _stalled, ...event } = header.event
    // Where the keyboard is belongs to one tab: another one's is told afresh.
    if (Object.keys(event).length) this.told(view, { ...view.browser, ...(event.tabId === undefined ? {} : { focus: undefined }), ...event })
    if (!isRecord(frame) || typeof header.n !== 'number' || typeof header.pieces !== 'number' || header.pieces < 1 || header.pieces > Math.ceil(BROWSER_HOST_MAX_FRAME_BYTES / VIEW_PART_BYTES)) return
    stream.picture = { n: header.n, frame, left: header.pieces, parts: [] }
    this.received(view, stream, part)
  }

  /** One part of a picture; whole, it is the view's newest. */
  private received(view: View, stream: Stream, part: Uint8Array): void {
    const whole = stream.picture!
    whole.parts.push(part)
    if (--whole.left > 0) return
    stream.picture = undefined
    const { n, frame: { mimeType, width, height } } = whole
    try {
      stream.channel.send({ t: 'ack', n })
    } catch {
      // Gone already.
    }
    const tabId = view.browser?.tabId
    if (typeof width !== 'number' || typeof height !== 'number' || !tabId) return
    view.at = ++this.at
    view.picture = { at: view.at, n, tabId, mimeType: mimeType === 'image/png' ? mimeType : 'image/jpeg', width, height, data: Buffer.concat(whole.parts).toString('base64') }
    this.wake(view)
  }

  /** The browser's whole state, as an answer gives it or as an update leaves it. */
  private told(view: View, told: Record<string, unknown>): void {
    const browser = browserState(told)
    view.browser = browser
    const { hold, focus } = browser
    // The same hold told again never sets its numbers back: an input may be on its way.
    if (hold) view.hold = { id: hold.id, seq: view.hold?.id === hold.id ? Math.max(view.hold.seq, hold.lastSeq) : hold.lastSeq }
    view.focus = focus?.generation
    this.choose(view, view.chosen)
  }

  /** The chosen tab, while there is one: once it closed the view follows the agent again, as it does there. */
  private choose(view: View, tabId: string | undefined): void {
    view.chosen = view.browser?.tabs.some((tab) => tab.id === tabId) ? tabId : undefined
    view.at = ++this.at
    this.wake(view)
  }

  private wake(view: View): void {
    for (const wake of [...view.waiters]) wake()
  }

  private changed(view: View, since: number, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      const check = (): void => {
        if (view.why || (view.browser && view.at > since)) done()
      }
      const done = (): void => {
        clearTimeout(timer)
        view.waiters.delete(check)
        signal?.removeEventListener('abort', done)
        resolve()
      }
      const timer = setTimeout(done, NEWS_WAIT_MS)
      view.waiters.add(check)
      signal?.addEventListener('abort', done, { once: true })
      check()
    })
  }

  /** The stream ended: what a window waits for fails with `why`, and its next question opens a new one. */
  private end(view: View, why: DomainRpcError): void {
    const stream = view.stream
    if (!stream) return
    view.stream = undefined
    view.why = why
    view.browser = undefined
    view.picture = undefined
    for (const timer of stream.timers) clearInterval(timer)
    try {
      stream.channel.end()
    } catch {
      // Gone already.
    }
    this.wake(view)
  }
}
