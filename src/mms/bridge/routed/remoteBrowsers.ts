import { randomBytes } from 'node:crypto'
import { NetError, type NodeId } from '../../../shared/net'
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
import { Channel, fromWireError, type EngineStream } from '../../netEngine/session/transport'
import type { EngineMessage } from '../../netEngine/session/frame'
import { LEGACY_HOLD_LEASE_MS, THREAD_VIEW_WATCH } from '../remote/legacyBotBrowser'
import { isOwnersNo, translateNetError, type ComputerRef } from './computerErrors'

/**
 * A window here watching and using a browser of another computer, a thread's (issue #2726) or a bot's: one picture per
 * call (`threads.remote.browserView`, `bots.remote.browserView`), and take, hand back and input
 * (`threads.remote.browserControl`, `bots.remote.browserControl`). Underneath it is the live view the phones watch
 * (`LegacyBrowsers`): a view stream whose first message is a watch, and the rows `hold`, `send`, `tab` and `resume`.
 *
 * - One stream per browser while a window asks for pictures; it ends once none was asked for in `idleMs`. When a better
 *   connection takes over from its own, the same view, with its hold, goes on over a new stream there.
 * - A hold is taken and given back only when the person says so; it is renewed while its stream lasts. When the stream
 *   ends the hold is left to run out there, never handed back on the person's behalf.
 * - A hold given back is given back again until the other computer answers: lost on its way, it would keep the tab, and
 *   the agent waiting for it, until its lease ran out there.
 * - Each input carries its own number and goes once: a lost reply is never sent again (the row is not durable), and the
 *   next input goes on from the number the other computer last took. Typed text carries the focus generation it was
 *   meant for, and a tap or scroll the picture it was made on, so the other computer refuses it once the field or the
 *   page moved on (`focus-changed`, `page-changed`).
 */

const WATCH_RENEW_MS = 5_000
const HOLD_RENEW_MS = 20_000
const IDLE_MS = 20_000
const FIRST_PICTURE_MS = 10_000
const NEXT_PICTURE_MS = 2_000
/** How long one try of giving a hold back waits for its answer, and the pause before the next. */
const RELEASE_TRY_MS = 5_000
const RELEASE_AGAIN_MS = 1_000
/** Pictures a second a window asks for, as a released phone is sent at most (`LEGACY_VIEW_MAX_FPS`). */
const VIEW_FPS = 10
/** The page size a window asks for: the other computer lays a browser out at it where it can. */
const PAGE = { width: 1280, height: 800 }

type Call = (node: NodeId, method: string, params: Record<string, unknown>, signal?: AbortSignal) => Promise<unknown>

/** Whose browsers: the watch that opens a view of one, the key that names it, and the start of its rows' names. */
interface Wire {
  whose: 'thread' | 'bot'
  watch: string
  key: 'threadId' | 'botId'
  rows: 'browser.view' | 'bots.browser'
  /** Take control also takes the page from another device or window. */
  force?: true
}
const WIRES: Record<Wire['whose'], Wire> = {
  thread: { whose: 'thread', watch: THREAD_VIEW_WATCH, key: 'threadId', rows: 'browser.view' },
  bot: { whose: 'bot', watch: 'watch', key: 'botId', rows: 'bots.browser', force: true }
}

export interface RemoteBrowsersOptions {
  whose: Wire['whose']
  computer(node: NodeId): ComputerRef
  /** Opens a view stream to `node` (`PeerDirectory.openBrowserView`). */
  open(node: NodeId): EngineStream
  /** Runs one row on `node`, sent at most once (`RoutedClient.call`, `callBot`). */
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
  /** The thread or bot whose browser it is. */
  id: string
  viewId: string
  watchId: string
  channel: Channel
  browser: Record<string, unknown>
  picture?: Picture
  /** The tab the window chose (`show`), while it follows one rather than the agent. */
  chosen?: string
  /** Counts what the other computer said, and how far the last caller was told, so the next call waits for more. */
  news: number
  given: number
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

const key = (node: string, id: string): string => `${node}\n${id}`
const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)

/** A tab's name as a window lists it: its title, else its site. */
function tabTitle(tab: Record<string, unknown>): string {
  const url = typeof tab.url === 'string' ? tab.url : ''
  const title = typeof tab.title === 'string' && tab.title !== url ? tab.title : ''
  const name = title || (URL.canParse(url) ? new URL(url).hostname : '') || 'New tab'
  return Array.from(name).slice(0, MAX_REMOTE_BROWSER_TITLE_LENGTH).join('')
}

export class RemoteBrowsers {
  private readonly wire: Wire
  private readonly views = new Map<string, View>()
  /** Control epochs, always going up across views and restarts of this service: a window tells an old one by it. */
  private epochs = Date.now()
  /** The hold of each browser being given back, until the other computer answered. */
  private readonly leaving = new Map<string, { attempt: Promise<void> }>()

  constructor(private readonly options: RemoteBrowsersOptions) {
    this.wire = WIRES[options.whose]
  }

  /** One picture of the browser, once something is new since this view was given one, or after a moment. */
  async view(node: NodeId, id: string, tabId: string | undefined, signal?: AbortSignal): Promise<RemoteBotBrowserViewResult> {
    let view = this.watched(node, id)
    // Following the agent again after choosing a tab: the choice is the view's there, so a fresh view drops it. A view
    // that holds the tab keeps it (its hold is that view's).
    if (tabId === undefined && view.chosen && !view.hold) {
      this.end(view, new DomainRpcError('computer_offline', 'The view ended.'))
      view = this.watched(node, id)
    }
    if (tabId !== undefined && tabId !== view.browser.tabId) await this.show(view, tabId, signal)
    await this.until(view, () => view.browser.open === false || (!!view.picture && view.news !== view.given), view.picture ? NEXT_PICTURE_MS : FIRST_PICTURE_MS, signal)
    if (view.ended) throw view.ended
    view.given = view.news
    const tabs = Array.isArray(view.browser.tabs) ? view.browser.tabs.filter(isRecord).filter((tab) => isRemoteBrowserTabId(tab.id)) : []
    const result: RemoteBotBrowserViewResult = {
      tabs: tabs.slice(0, MAX_REMOTE_BROWSER_TABS).map((tab) => ({ id: tab.id as string, title: tabTitle(tab) }))
    }
    const picture = view.picture
    if (view.browser.open === false || !picture || !isRemoteBrowserTabId(picture.tabId)) return result
    const ask = this.askOf(view, picture.tabId)
    return { ...result, frame: { tabId: picture.tabId, mimeType: picture.mimeType, width: picture.width, height: picture.height, documentVersion: this.version(view, picture.pageKey), data: picture.data, control: this.controlOf(view), ...(ask ? { ask } : {}) } }
  }

  private call(view: View, row: 'hold' | 'send' | 'tab' | 'resume', params: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
    return this.options.call(view.node, `${this.wire.rows}.${row}`, { [this.wire.key]: view.id, viewId: view.viewId, ...params }, signal)
  }

  /** The tab the view follows there from now on; its hold, if it has one, goes with it. */
  private async show(view: View, tabId: string, signal?: AbortSignal): Promise<void> {
    this.told(view, await this.call(view, 'tab', { request: { op: 'show', tabId } }, signal))
    view.chosen = tabId
  }

  /** Takes the tab the person sees, never another one the agent went to meanwhile: the hold's id. */
  private async take(view: View, tabId: string, force: boolean, signal?: AbortSignal): Promise<string> {
    // A hold on its way back may be handed out again under the same id: its release settles first.
    const at = key(view.node, view.id)
    const leaving = this.leaving.get(at)
    this.leaving.delete(at)
    await leaving?.attempt.catch(() => undefined)
    if (view.browser.tabId !== tabId) await this.show(view, tabId, signal)
    const answer = await this.call(view, 'hold', { request: { op: 'take', ...(force ? { force: true } : {}) } }, signal)
    const hold = isRecord(answer) && isRecord(answer.hold) ? answer.hold : undefined
    if (!hold || typeof hold.id !== 'string') throw new DomainRpcError('bad_reply', 'The other computer sent an unreadable browser control reply.')
    view.hold = { id: hold.id }
    view.seq = typeof hold.lastSeq === 'number' ? hold.lastSeq : 0
    this.told(view, answer)
    try {
      if (view.browser.tabId !== tabId) await this.show(view, tabId, signal)
      if (view.browser.tabId !== tabId) throw new DomainRpcError('conflict', 'Look at the page again.')
    } catch (error) {
      void this.giveBack(view).catch(() => undefined)
      throw error
    }
    return view.hold.id
  }

  /** Gives this view's hold back: fails when the first try does, and goes on trying until the other computer answered. */
  private async giveBack(view: View): Promise<void> {
    const holdId = view.hold?.id
    if (!holdId) return
    view.hold = undefined
    this.rekey(view)
    this.wake(view)
    const at = key(view.node, view.id)
    const until = Date.now() + LEGACY_HOLD_LEASE_MS
    const attempt = async (): Promise<void> => {
      try {
        this.told(view, await this.call(view, 'hold', { request: { op: 'release', holdId } }, AbortSignal.timeout(RELEASE_TRY_MS)))
      } catch (error) {
        // It has no such hold, or lets this computer have none: nothing is left to give back.
        const code = error instanceof DomainRpcError ? error.code : undefined
        if (code !== 'conflict' && code !== 'hold_ended' && !isOwnersNo(code)) throw error
      }
    }
    const leaving = { attempt: attempt() }
    this.leaving.set(at, leaving)
    const settle = (): void => {
      leaving.attempt.then(
        () => { if (this.leaving.get(at) === leaving) this.leaving.delete(at) },
        () => {
          setTimeout(() => {
            if (this.leaving.get(at) !== leaving) return
            if (Date.now() > until) return void this.leaving.delete(at)
            leaving.attempt = attempt()
            settle()
          }, RELEASE_AGAIN_MS).unref?.()
        }
      )
    }
    settle()
    await leaving.attempt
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
  async control(node: NodeId, id: string, params: { tabId: string; epoch: number; documentVersion: number } & RemoteBotBrowserControlAction, signal?: AbortSignal): Promise<RemoteBotBrowserControl> {
    const view = this.views.get(key(node, id))
    if (!view || view.ended) throw new DomainRpcError('conflict', 'Look at the page again.')
    if (params.epoch !== view.epoch) throw new DomainRpcError('conflict', 'Who controls the page changed. Look again.')
    if (params.op === 'take') {
      await this.take(view, params.tabId, this.wire.force === true, signal)
      return this.controlOf(view)
    }
    if (params.op === 'close') {
      this.told(view, await this.call(view, 'tab', { request: { op: 'close', tabId: params.tabId } }, signal))
      return this.controlOf(view)
    }
    if (params.op === 'resume') {
      // If this viewer already holds the tab, Resume keeps the hold (master semantics). Otherwise take a short hold,
      // resume that ask, and hand it straight back to the waiting run; never steal another device's hold.
      const held = view.hold?.id
      const holdId = held ?? await this.take(view, params.tabId, false, signal)
      try {
        this.told(view, await this.call(view, 'resume', { holdId, requestId: params.requestId }, signal))
      } finally {
        if (held === undefined) await this.giveBack(view).catch(() => undefined)
      }
      return this.controlOf(view)
    }
    const hold = view.hold
    if (!hold) throw new DomainRpcError('conflict', 'Take control first.')
    if (params.op === 'release') {
      await this.giveBack(view)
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
    const answer = await this.call(view, 'send', { holdId: hold.id, inputs: [sent] }, signal)
    const ack = isRecord(answer) && Array.isArray(answer.acks) && isRecord(answer.acks[0]) ? answer.acks[0] : undefined
    if (isRecord(answer) && typeof answer.lastSeq === 'number' && answer.lastSeq > view.seq) view.seq = answer.lastSeq
    if (ack?.status === 'applied' || ack?.status === 'duplicate') {
      // The field it moved to: text typed right after goes there.
      if (isRecord(ack.focus) && typeof ack.focus.generation === 'number') view.focus = ack.focus.generation
      return this.controlOf(view)
    }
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
    this.leaving.clear()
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
    if (view.held !== undefined) view.epoch = ++this.epochs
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

  /** The wire's shape of an input: a point at the page's CSS pixels, text, a key, a scroll. */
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

  /** The browser's view, its stream opened (and its watch sent) on first use; it ends once nobody asks for a while. */
  private watched(node: NodeId, id: string): View {
    let view = this.views.get(key(node, id))
    if (view?.ended) view = undefined
    if (!view) view = this.watch(node, id)
    clearTimeout(view.idle)
    const current = view
    current.idle = setTimeout(() => this.end(current, new DomainRpcError('computer_offline', 'The view ended.')), this.options.idleMs ?? IDLE_MS)
    current.idle.unref?.()
    return view
  }

  /** A view stream on the connection to `node` in use now. */
  private stream(node: NodeId): Channel {
    try {
      return new Channel(this.options.open(node))
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code
      throw new DomainRpcError(code === 'incompatible_peer' ? 'computer_outdated' : 'computer_offline', code === 'incompatible_peer' ? `Update Mousse on the other computer to watch its ${this.wire.whose}s’ browsers here.` : 'The other computer is not connected.')
    }
  }

  private watch(node: NodeId, id: string): View {
    const channel = this.stream(node)
    const random = () => randomBytes(9).toString('base64url')
    const view: View = { node, id, viewId: random(), watchId: random(), channel, browser: {}, news: 0, given: 0, epoch: ++this.epochs, seq: 0, versions: new Map(), documents: 0, waiters: new Set(), timers: [] }
    this.views.set(key(node, id), view)
    const send = (): void => {
      if (view.ended) return
      try {
        // Omit `page` so a laptop viewer never forces mobile/emulated layout on the host tab.
        view.channel.send({ t: this.wire.watch, [this.wire.key]: id, watchId: view.watchId, width: PAGE.width, fps: VIEW_FPS, viewId: view.viewId, acks: 1 })
      } catch {
        this.end(view, new DomainRpcError('computer_offline', 'The other computer is not connected.'))
      }
    }
    const listen = (from: Channel): void => {
      from.onMessage((message) => this.heard(view, message))
      from.onEnd((reason) => {
        if (view.ended) return
        if (reason !== 'path_replaced') return this.end(view, this.endedBy(view, reason))
        try {
          view.channel = this.stream(node)
        } catch (error) {
          return this.end(view, error as DomainRpcError)
        }
        view.assembling = undefined
        listen(view.channel)
        send()
      })
    }
    listen(channel)
    send()
    view.timers.push(setInterval(send, WATCH_RENEW_MS))
    // The hold is kept while the view lasts: it runs out there only once nobody here watches.
    view.timers.push(setInterval(() => {
      const hold = view.hold
      if (!hold) return
      void this.call(view, 'hold', { request: { op: 'renew', holdId: hold.id } }).catch(() => {
        if (view.hold !== hold) return
        view.hold = undefined
        this.rekey(view)
      })
    }, HOLD_RENEW_MS))
    for (const timer of view.timers) timer.unref?.()
    return view
  }

  /** Why the other computer, or the link, ended a view. */
  private endedBy(view: View, reason: unknown, why?: unknown): DomainRpcError {
    if (reason === 'forbidden') return this.refused(view, new NetError(reason, undefined, { details: { reason: why } }))
    if (reason === 'stream_unknown') return new DomainRpcError(reason, `This ${this.wire.whose} is gone.`)
    return new DomainRpcError('computer_offline', 'The other computer is not connected.')
  }

  /** That computer's no, as every other call to it says one: its name, and why. */
  private refused(view: View, error: NetError): DomainRpcError {
    return translateNetError(error, this.options.computer(view.node), `${this.wire.rows}.watch`)!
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
      const error = fromWireError(header.error)
      return this.end(view, error.code === 'forbidden' ? this.refused(view, error) : new DomainRpcError(error.code, error.message))
    }
    if (header.t === 'end') return this.end(view, this.endedBy(view, header.reason, header.why))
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
    // A hold that moved to another tab with the view has a new id there, and its numbers start over.
    const { hold } = answer.browser
    if (view.hold && isRecord(hold) && typeof hold.id === 'string' && hold.id !== view.hold.id) {
      view.hold = { id: hold.id }
      view.seq = typeof hold.lastSeq === 'number' ? hold.lastSeq : 0
    }
    this.changed(view, view.browser.focus)
  }

  private updated(view: View, event: Record<string, unknown>): void {
    const { frame: _frame, watchId: _watchId, holdEnded, live: _live, ...rest } = event
    // A picture alone: it is told once it is whole.
    if (holdEnded === undefined && !Object.keys(rest).length) return
    view.browser = { ...view.browser, ...rest }
    if (holdEnded !== undefined) view.hold = undefined
    this.changed(view, event.focus)
  }

  private changed(view: View, focus: unknown): void {
    this.rekey(view)
    if (isRecord(focus) && typeof focus.generation === 'number') view.focus = focus.generation
    // Another tab followed: the picture before is not of it, so a window waits for that tab's own.
    if (view.picture && view.picture.tabId !== view.browser.tabId) view.picture = undefined
    this.wake(view)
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
    view.news += 1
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
    if (this.views.get(key(view.node, view.id)) === view) this.views.delete(key(view.node, view.id))
    try {
      view.channel.end()
    } catch {
      // Gone already.
    }
    this.wake(view)
  }
}
