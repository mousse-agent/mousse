import { randomBytes } from 'node:crypto'
import type { NodeId } from '../../../shared/net'
import {
  MAX_REMOTE_BROWSER_FRAME_BYTES,
  MAX_REMOTE_BROWSER_TABS,
  MAX_REMOTE_BROWSER_TITLE_LENGTH,
  isRemoteBrowserTabId,
  type RemoteBotBrowserAsk,
  type RemoteBotBrowserControl,
  type RemoteBotBrowserControlAction,
  type RemoteBotBrowserFrame,
  type RemoteBotBrowserViewResult
} from '../../../shared/bots/personal/remoteBrowser'
import { DomainRpcError } from '../../protocol/domainRegistry'
import { Channel, type EngineStream } from '../../netEngine/session/transport'
import type { EngineMessage } from '../../netEngine/session/frame'
import { THREAD_VIEW_WATCH } from '../remote/legacyBotBrowser'

/**
 * A window here watching and using the browser of a thread on another computer (issue #2726), shown as a bot's remote
 * browser is (`BotRemoteBrowser`): one picture per call (`threads.remote.browserView`), and take, hand back and input
 * (`threads.remote.browserControl`). Underneath it speaks the thread's own wire, which every computer since #2706
 * answers, a native browser's (`LegacyThreadBrowsers`) or one before it: a view stream on the thread's lane whose first
 * message is a `browser.watch`, and the routed rows `browser.view.hold`, `send` and `tab`.
 *
 * - One stream per thread while a window asks for pictures; it ends once none was asked for in `idleMs`.
 * - A hold is taken and given back only when the person says so; it is renewed while its stream lasts. When the stream
 *   ends the hold is left to run out there, never handed back on the person's behalf.
 * - Each input carries its own number and goes once: a lost reply is never sent again (the routed row is not durable),
 *   and the next input goes on from the number the other computer last took. Typed text carries the focus generation
 *   it was meant for, and a tap or scroll the picture it was made on, so the other computer refuses it once the field
 *   or the page moved on (`focus-changed`, `page-changed`).
 */

const WATCH_RENEW_MS = 5_000
const HOLD_RENEW_MS = 20_000
const IDLE_MS = 20_000
const FIRST_PICTURE_MS = 10_000
const NEXT_PICTURE_MS = 2_000
/** Pictures a second a window asks for, as a released phone is sent at most (`LEGACY_VIEW_MAX_FPS`). */
const VIEW_FPS = 10
/** The page size a window asks for: the other computer lays a browser out at it where it can. */
const PAGE = { width: 1280, height: 800 }

type Call = (node: NodeId, method: string, params: Record<string, unknown>, signal?: AbortSignal) => Promise<unknown>

export interface RemoteThreadBrowserOptions {
  /** Opens a view stream to `node` (`PeerDirectory.openThreadView`). */
  open(node: NodeId): EngineStream
  /** Runs one routed row on `node` (`RoutedClient.call`). */
  call: Call
  idleMs?: number
}

interface Picture {
  n: number
  tabId: string
  pageKey: string
  mimeType: RemoteBotBrowserFrame['mimeType']
  width: number
  height: number
  data: string
}

interface View {
  node: NodeId
  threadId: string
  viewId: string
  watchId: string
  channel: Channel
  browser: Record<string, unknown>
  picture?: Picture
  /** The tab the window chose (`show`), while it follows one rather than the agent. */
  chosen?: string
  /** The picture each caller was last given, so the next call waits for a newer one. */
  given?: number
  /** Changes whenever control changes hands: a control call made for an older epoch is refused. */
  epoch: number
  /** Who held it when the epoch was last read (`rekey`). */
  held?: string
  hold?: { id: string }
  seq: number
  focus?: number
  /** The page's documents by key, each a whole number as a frame names it. */
  versions: Map<string, number>
  documents: number
  ended?: DomainRpcError
  waiters: Set<() => void>
  timers: Array<ReturnType<typeof setInterval>>
  idle?: ReturnType<typeof setTimeout>
  assembling?: { header: EngineMessage['header']; left: number; parts: Uint8Array[] }
}

const key = (node: string, threadId: string): string => `${node}\n${threadId}`
const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)

export class RemoteThreadBrowsers {
  private readonly views = new Map<string, View>()

  constructor(private readonly options: RemoteThreadBrowserOptions) {}

  /** One picture of the thread's browser, a newer one than this view was given before when one comes soon. */
  async view(node: NodeId, threadId: string, tabId: string | undefined, signal?: AbortSignal): Promise<RemoteBotBrowserViewResult> {
    let view = this.watched(node, threadId)
    // Following the agent again after choosing a tab: the choice is the view's there, so a fresh view drops it. A view
    // that holds the tab keeps it (its hold is that view's).
    if (tabId === undefined && view.chosen && !view.hold) {
      this.end(view, new DomainRpcError('computer_offline', 'The view ended.'))
      view = this.watched(node, threadId)
    }
    if (tabId !== undefined && tabId !== view.browser.tabId) {
      const answer = await this.options.call(node, 'browser.view.tab', { threadId, viewId: view.viewId, request: { op: 'show', tabId } }, signal)
      this.told(view, answer)
      view.chosen = tabId
    }
    const wanted = view.picture === undefined ? FIRST_PICTURE_MS : view.picture.n === view.given ? NEXT_PICTURE_MS : 0
    if (wanted && view.browser.open !== false) await this.until(view, () => !!view.picture && view.picture.n !== view.given, wanted, signal)
    if (view.ended) throw view.ended
    const tabs = Array.isArray(view.browser.tabs) ? view.browser.tabs.filter(isRecord).filter((tab) => isRemoteBrowserTabId(tab.id)) : []
    const result: RemoteBotBrowserViewResult = {
      tabs: tabs.slice(0, MAX_REMOTE_BROWSER_TABS).map((tab) => ({ id: tab.id as string, title: Array.from(String(tab.title ?? '')).slice(0, MAX_REMOTE_BROWSER_TITLE_LENGTH).join('') }))
    }
    const picture = view.picture
    if (!picture || !isRemoteBrowserTabId(picture.tabId)) return result
    view.given = picture.n
    const ask = this.askOf(view, picture.tabId)
    return { ...result, frame: { tabId: picture.tabId, mimeType: picture.mimeType, width: picture.width, height: picture.height, documentVersion: this.version(view, picture.pageKey), data: picture.data, control: this.controlOf(view), ...(ask ? { ask } : {}) } }
  }

  private askOf(view: View, tabId: string): RemoteBotBrowserAsk | undefined {
    const ask = isRecord(view.browser.ask) ? view.browser.ask : undefined
    if (!ask || ask.tabId !== tabId || typeof ask.requestId !== 'string') return undefined
    const hostAsks = Array.isArray(view.browser.hostAsks) ? view.browser.hostAsks.filter(isRecord) : []
    const match = hostAsks.find((entry) => entry.requestId === ask.requestId && entry.tabId === tabId)
    const reason = typeof match?.reason === 'string' && match.reason.trim() ? match.reason.trim().slice(0, 500) : 'Waiting for you in this tab'
    return { requestId: ask.requestId, reason }
  }

  /** Take, hand back, or one input, on the picture of `documentVersion` and only for control as of `epoch`. */
  async control(node: NodeId, threadId: string, params: { tabId: string; epoch: number; documentVersion: number } & RemoteBotBrowserControlAction, signal?: AbortSignal): Promise<RemoteBotBrowserControl> {
    const view = this.views.get(key(node, threadId))
    if (!view || view.ended) throw new DomainRpcError('conflict', 'Look at the page again.')
    if (params.epoch !== view.epoch) throw new DomainRpcError('conflict', 'Who controls the page changed. Look again.')
    if (params.op === 'take') {
      const answer = await this.options.call(node, 'browser.view.hold', { threadId, viewId: view.viewId, request: { op: 'take' } }, signal)
      const hold = isRecord(answer) && isRecord(answer.hold) ? answer.hold : undefined
      if (!hold || typeof hold.id !== 'string') throw new DomainRpcError('bad_reply', 'The other computer sent an unreadable browser control reply.')
      view.hold = { id: hold.id }
      view.seq = typeof hold.lastSeq === 'number' ? hold.lastSeq : 0
      this.told(view, answer)
      return this.controlOf(view)
    }
    if (params.op === 'close') {
      const answer = await this.options.call(node, 'browser.view.tab', { threadId, viewId: view.viewId, request: { op: 'close', tabId: params.tabId } }, signal)
      this.told(view, answer)
      return this.controlOf(view)
    }
    if (params.op === 'resume') {
      // If this viewer already holds the tab, Resume keeps the hold (master semantics). Otherwise take a short hold,
      // resume that ask, and hand it straight back to the waiting run; never steal another device's hold.
      if (view.hold) {
        const answer = await this.options.call(node, 'browser.view.resume', { threadId, viewId: view.viewId, holdId: view.hold.id, requestId: params.requestId }, signal)
        this.told(view, answer)
        return this.controlOf(view)
      }
      const taken = await this.options.call(node, 'browser.view.hold', { threadId, viewId: view.viewId, request: { op: 'take' } }, signal)
      const tempHold = isRecord(taken) && isRecord(taken.hold) ? taken.hold : undefined
      if (!tempHold || typeof tempHold.id !== 'string') throw new DomainRpcError('bad_reply', 'The other computer sent an unreadable browser control reply.')
      try {
        const answer = await this.options.call(node, 'browser.view.resume', { threadId, viewId: view.viewId, holdId: tempHold.id, requestId: params.requestId }, signal)
        this.told(view, answer)
      } finally {
        const released = await this.options.call(node, 'browser.view.hold', { threadId, viewId: view.viewId, request: { op: 'release', holdId: tempHold.id } }, signal).catch(() => undefined)
        if (released) {
          this.told(view, released)
        } else {
          view.browser = { ...view.browser, control: 'bot', holder: 'bot' }
          this.rekey(view)
        }
      }
      return this.controlOf(view)
    }
    const hold = view.hold
    if (!hold) throw new DomainRpcError('conflict', 'Take control first.')
    if (params.op === 'release') {
      view.hold = undefined
      await this.options.call(node, 'browser.view.hold', { threadId, viewId: view.viewId, request: { op: 'release', holdId: hold.id } }, signal)
      return this.controlOf(view)
    }
    if (params.op !== 'input') throw new DomainRpcError('invalid_params', 'Invalid browser control action.')
    const picture = view.picture
    if (!picture || picture.tabId !== params.tabId || this.version(view, picture.pageKey) !== params.documentVersion)
      throw new DomainRpcError('stale_document', 'The page changed. Look again.')
    const input = this.legacyInput(view, params.input)
    // Its number is used now, whatever becomes of it: an input is never sent twice.
    const seq = ++view.seq
    const sent = { seq, ...(input.kind === 'type' ? (view.focus !== undefined ? { focus: view.focus } : {}) : { picture: picture.n }), input }
    const answer = await this.options.call(node, 'browser.view.send', { threadId, viewId: view.viewId, holdId: hold.id, inputs: [sent] }, signal)
    const ack = isRecord(answer) && Array.isArray(answer.acks) && isRecord(answer.acks[0]) ? answer.acks[0] : undefined
    if (isRecord(answer) && typeof answer.lastSeq === 'number' && answer.lastSeq > view.seq) view.seq = answer.lastSeq
    if (ack?.status === 'applied' || ack?.status === 'duplicate') return this.controlOf(view)
    const reason = typeof ack?.reason === 'string' ? ack.reason : 'failed'
    const text = typeof ack?.text === 'string' ? ack.text : 'The page didn’t take that.'
    // A number the other computer never took goes on from the one it last took.
    if (reason === 'gap' && isRecord(answer) && typeof answer.lastSeq === 'number') view.seq = answer.lastSeq
    if (reason === 'not-held') {
      view.hold = undefined
      this.rekey(view)
    }
    throw new DomainRpcError(reason === 'page-changed' ? 'stale_document' : reason === 'focus-changed' ? 'focus_changed' : reason === 'busy' ? 'rate_limited' : 'refused', text, { reason })
  }

  /** Ends every view (the profile stops). */
  close(): void {
    for (const view of [...this.views.values()]) this.end(view, new DomainRpcError('computer_offline', 'The view ended.'))
  }

  private controlOf(view: View): RemoteBotBrowserControl {
    this.rekey(view)
    return { epoch: view.epoch, held: !!view.hold && view.browser.holder === 'this-view' }
  }

  /** The epoch moves on each time who controls the page changes, here or there, and only then. */
  private rekey(view: View): void {
    const held = `${view.hold?.id ?? ''}|${String(view.browser.holder ?? '')}`
    if (held === view.held) return
    if (view.held !== undefined) view.epoch += 1
    view.held = held
  }

  private version(view: View, pageKey: string): number {
    let version = view.versions.get(pageKey)
    if (version === undefined) {
      version = ++view.documents
      // Only the pages of a while are remembered: an input names the page of the newest picture.
      if (view.versions.size >= 256) view.versions.clear()
      view.versions.set(pageKey, version)
    }
    return version
  }

  /** The thread's wire for an input of the bot viewer's: a point at the page's CSS pixels, text, a key, a scroll. */
  private legacyInput(view: View, input: Extract<RemoteBotBrowserControlAction, { op: 'input' }>['input']): Record<string, unknown> {
    const size = isRecord(view.browser.viewport) && typeof view.browser.viewport.width === 'number' && typeof view.browser.viewport.height === 'number'
      ? { width: view.browser.viewport.width, height: view.browser.viewport.height }
      : PAGE
    const at = (x: number, y: number) => ({ x: Math.round(x * size.width), y: Math.round(y * size.height) })
    switch (input.kind) {
      case 'click':
        return { kind: 'click', ...at(input.x, input.y) }
      case 'wheel':
        return { kind: 'scroll', ...at(input.x, input.y), deltaX: input.deltaX, deltaY: input.deltaY }
      case 'text':
        return { kind: 'type', text: input.text }
      case 'key':
        return { kind: 'key', key: input.key }
      default:
        throw new DomainRpcError('invalid_params', 'That can’t be sent to the page.')
    }
  }

  /** The thread's view, its stream opened (and its watch sent) on first use; it ends once nobody asks for a while. */
  private watched(node: NodeId, threadId: string): View {
    let view = this.views.get(key(node, threadId))
    if (view?.ended) view = undefined
    if (!view) view = this.watch(node, threadId)
    clearTimeout(view.idle)
    const current = view
    current.idle = setTimeout(() => this.end(current, new DomainRpcError('computer_offline', 'The view ended.')), this.options.idleMs ?? IDLE_MS)
    current.idle.unref?.()
    return view
  }

  private watch(node: NodeId, threadId: string): View {
    let stream: EngineStream
    try {
      stream = this.options.open(node)
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code
      throw new DomainRpcError(code === 'incompatible_peer' ? 'computer_outdated' : 'computer_offline', code === 'incompatible_peer' ? 'Update Mousse on the other computer to watch its threads’ browsers here.' : 'The other computer is not connected.')
    }
    const id = () => randomBytes(9).toString('base64url')
    const view: View = { node, threadId, viewId: id(), watchId: id(), channel: new Channel(stream), browser: {}, epoch: 1, seq: 0, versions: new Map(), documents: 0, waiters: new Set(), timers: [] }
    this.views.set(key(node, threadId), view)
    const send = (): void => {
      if (view.ended) return
      try {
        // Omit `page` so a laptop viewer never forces mobile/emulated layout on the host tab.
        view.channel.send({ t: THREAD_VIEW_WATCH, threadId, watchId: view.watchId, width: PAGE.width, fps: VIEW_FPS, viewId: view.viewId, acks: 1 })
      } catch {
        this.end(view, new DomainRpcError('computer_offline', 'The other computer is not connected.'))
      }
    }
    view.channel.onMessage((message) => this.heard(view, message))
    view.channel.onEnd((reason) => this.end(view, reason === 'forbidden'
      ? new DomainRpcError('forbidden', 'This device may not view this thread’s browser.')
      : reason === 'stream_unknown' ? new DomainRpcError('stream_unknown', 'This thread is gone.') : new DomainRpcError('computer_offline', 'The other computer is not connected.')))
    send()
    view.timers.push(setInterval(send, WATCH_RENEW_MS))
    // The hold is kept while the view lasts: it runs out there only once nobody here watches.
    view.timers.push(setInterval(() => {
      const hold = view.hold
      if (!hold) return
      void this.options.call(node, 'browser.view.hold', { threadId, viewId: view.viewId, request: { op: 'renew', holdId: hold.id } }).catch(() => {
        if (view.hold !== hold) return
        view.hold = undefined
        this.rekey(view)
      })
    }, HOLD_RENEW_MS))
    for (const timer of view.timers) timer.unref?.()
    return view
  }

  private heard(view: View, message: EngineMessage): void {
    const header = message.header
    if (header.t === 'part') {
      const whole = view.assembling
      if (!whole) return
      whole.parts.push(message.parts[0] ?? new Uint8Array())
      if (--whole.left === 0) this.pictured(view, whole)
      return
    }
    view.assembling = undefined
    if (header.t === 'view') return this.told(view, header)
    if (header.t === 'error') {
      const error = isRecord(header.error) ? header.error : {}
      return this.end(view, new DomainRpcError(typeof error.code === 'string' ? error.code : 'refused', typeof error.message === 'string' ? error.message : 'The other computer refused the view.'))
    }
    if (header.t === 'end') return this.end(view, new DomainRpcError(typeof header.reason === 'string' ? header.reason : 'computer_offline', 'The view ended.'))
    if (header.t !== 'update' || !isRecord(header.event)) return
    this.updated(view, header.event)
    if (typeof header.pieces === 'number' && header.pieces >= 1 && typeof header.n === 'number') {
      view.assembling = { header, left: header.pieces, parts: [message.parts[0] ?? new Uint8Array()] }
      if (--view.assembling.left === 0) this.pictured(view, view.assembling)
    }
  }

  /** A view's whole state (a watch's or a call's answer). */
  private told(view: View, answer: unknown): void {
    if (!isRecord(answer) || !isRecord(answer.browser)) return
    view.browser = { ...answer.browser }
    this.rekey(view)
    this.focus(view, view.browser.focus)
    this.wake(view)
  }

  private updated(view: View, event: Record<string, unknown>): void {
    const { frame: _frame, watchId: _watchId, holdEnded, live: _live, ...rest } = event
    view.browser = { ...view.browser, ...rest }
    if (holdEnded !== undefined) view.hold = undefined
    this.rekey(view)
    this.focus(view, event.focus)
    this.wake(view)
  }

  private focus(view: View, focus: unknown): void {
    if (isRecord(focus) && typeof focus.generation === 'number') view.focus = focus.generation
  }

  private pictured(view: View, whole: NonNullable<View['assembling']>): void {
    view.assembling = undefined
    const header = whole.header
    const frame = isRecord(header.event) && isRecord(header.event.frame) ? header.event.frame : {}
    const bytes = Buffer.concat(whole.parts)
    try {
      view.channel.send({ t: 'ack', n: header.n })
    } catch {
      // Gone already.
    }
    const mimeType = frame.mimeType === 'image/png' ? 'image/png' : 'image/jpeg'
    const tabId = typeof view.browser.tabId === 'string' ? view.browser.tabId : ''
    if (bytes.length > MAX_REMOTE_BROWSER_FRAME_BYTES || typeof frame.width !== 'number' || typeof frame.height !== 'number') return
    view.picture = {
      n: header.n as number,
      tabId,
      // A picture that names no page is of the tab's page as it is: its picture number fences input there.
      pageKey: typeof frame.pageKey === 'string' ? frame.pageKey : tabId,
      mimeType,
      width: frame.width,
      height: frame.height,
      data: bytes.toString('base64')
    }
    this.wake(view)
  }

  private wake(view: View): void {
    for (const wake of [...view.waiters]) wake()
  }

  private until(view: View, ready: () => boolean, ms: number, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      const done = (): void => {
        clearTimeout(timer)
        view.waiters.delete(check)
        signal?.removeEventListener('abort', done)
        resolve()
      }
      const check = (): void => {
        if (view.ended || ready()) done()
      }
      const timer = setTimeout(done, ms)
      view.waiters.add(check)
      signal?.addEventListener('abort', done, { once: true })
      check()
    })
  }

  private end(view: View, why: DomainRpcError): void {
    if (view.ended) return
    view.ended = why
    clearTimeout(view.idle)
    for (const timer of view.timers) clearInterval(timer)
    if (this.views.get(key(view.node, view.threadId)) === view) this.views.delete(key(view.node, view.threadId))
    try {
      view.channel.end()
    } catch {
      // Gone already.
    }
    this.wake(view)
  }
}
