import { NetError, isNetErrorCode, type NodeId } from '../../../shared/net'
import { Channel, fromWireError, type EngineStream } from '../../netEngine/session/transport'
import { engineLimits } from '../../netEngine/limits'
import type { EngineMessage } from '../../netEngine/session/frame'
import { FrameAssembler, type AssembledFrame } from '../../netEngine/session/viewFrames'
import { MMS_PROTOCOL_MAX_FRAME_EVENT_BYTES } from '../../protocol/types'
import { REMOTE_VIEW_PART_BYTES } from '../remote/RemoteBotBrowsers'
import type { WatchedBrowserUpdate } from '../../../shared/browser/watched'
import { computerConnecting, computerOffline, statusRefusal, type ComputerRef } from './computerErrors'
import type { ComputerStatus } from '../../../shared/netEngine/computerStatus'

/**
 * This computer's windows watching a browser that runs on another computer: a bot's (`RemoteBotViews`) or a thread
 * agent's (`RemoteThreadViews`). Both speak the same view stream; only what they watch and what a window is sent differ.
 *
 * Each view a window shows has one stream to that computer, opened by its first watch and kept while the window renews
 * it; unwatched, the window gone or the computer lost, it closes. Pictures come in parts and go on to the window as the
 * same event a browser of this computer's sends, under the qualified id. Each whole picture is acked (`{ t: 'ack', n }`)
 * when its head carries a number (only a computer that reads acks numbers them; an older one sends none), so it can keep
 * a few pictures on their way on a fast link and one on a slow one. A picture sent before the watch's answer is acked
 * too.
 * Nothing is opened at app start: only a view on screen opens one.
 */

/** How long a watch waits for the other computer's answer. */
const ANSWER_MS = 10_000
/** How many times in a row a view opens again on the current path before it says it stopped. */
const MAX_RESUMES = 2
/** Ends that are the other computer's refusal: the view is not opened again. */
const REFUSALS: ReadonlySet<string> = new Set(['forbidden', 'stream_unknown', 'not_supported', 'bad_request', 'incompatible_peer'])

/** The window a view shows in: its connection to this daemon. */
export interface RemoteViewWindow {
  id: string
  emit(type: string, data: unknown): unknown
  lifetime?: AbortSignal
}

/** What a window asks of a view: its size and rate, and its own id for holds. */
export interface RemoteViewInput {
  watchId: string
  width: number
  fps: number
  viewId?: string
}

/** The update messages of a view's stream, as both kinds send them. */
type UpdateEvent = Omit<WatchedBrowserUpdate, 'frame'> & { frame?: Omit<NonNullable<WatchedBrowserUpdate['frame']>, 'data'> }
type ViewMessage =
  | { t: 'view'; browser: unknown; acks?: true }
  | { t: 'error'; error: unknown }
  | { t: 'update'; event: UpdateEvent; pieces?: number; n?: number }
  | { t: 'part' }
  | { t: 'end'; reason?: unknown }

/** What one kind of view says on the stream and to its window. */
export interface RemoteViewKind<Input extends RemoteViewInput, Browser> {
  /** The watch message (first and each renewal) for `target`, which says this side acks pictures (`acks: 1`). */
  watch(target: string, input: Input): EngineMessage['header']
  /** The answer as a window sees it, its ids qualified with `node`. */
  answer(node: NodeId, browser: unknown): { browser: Browser }
  /** The connection event a window is sent, and the field that names what it watches (`node:target`). */
  event: string
  field: string
  /** Why an older computer, which has no such views, refuses one. */
  outdated(computer: ComputerRef): Error
}

/**
 * The largest picture taken in: once in base64 (a third larger) with its metadata (64 KiB left for it), its event to the
 * window must fit `MMS_PROTOCOL_MAX_FRAME_EVENT_BYTES`. The worker's own cap keeps real pictures well under it.
 */
const MAX_PICTURE_BYTES = Math.floor((MMS_PROTOCOL_MAX_FRAME_EVENT_BYTES - 64 * 1024) * 3 / 4)
const ASSEMBLY_LIMITS = { maxBytes: MAX_PICTURE_BYTES, maxParts: Math.ceil(MAX_PICTURE_BYTES / REMOTE_VIEW_PART_BYTES) }

interface View<Browser> {
  key: string
  node: NodeId
  /** What it watches, by its id on its own computer. */
  target: string
  watchId: string
  window: RemoteViewWindow
  channel: Channel
  answers: Array<{ resolve(view: { browser: Browser }): void; reject(error: unknown): void; timer: ReturnType<typeof setTimeout> }>
  /** The picture coming in parts, with its number; a view that opens again starts with none. */
  assembling: FrameAssembler<{ event: UpdateEvent; n?: number }>
  ended: boolean
  /** Ended by this side (unwatched, the window gone): the window is not told it stalled. */
  closing: boolean
  /** Why the other computer ended the view, when it said (`end`). */
  endReason?: string
  /** The last watch sent: sent again when the view opens again on another path. */
  lastWatch?: EngineMessage['header']
  /** Times it opened again since the other computer last answered. */
  resumes: number
  frames: number
  bytes: number
  startedAt: number
  release?: () => void
}

export interface RemoteViewsOptions {
  /** Opens a view's stream to `node`; throws when it is not connected. */
  open(node: NodeId): EngineStream
  /**
   * The computer's one status (`shared/netEngine/computerStatus.ts`), the gate of a new view: one that is offline, cut
   * off for its version, no longer letting this one in or still connecting is refused with that kind, and no stream is
   * opened. Undefined for a computer without one, whose stream is tried as it is.
   */
  status(node: NodeId): ComputerStatus | undefined
  /** Whether `node` is reached now: a view whose stream alone ended opens again only then. */
  online(node: NodeId): boolean
  computer(node: NodeId): ComputerRef
  answerMs?: number
  /** How long a closed view waits for the other side to end its half before resetting the stream. */
  lingerMs?: number
  /** Each view's count when it ends (the real check's numbers). */
  counted?(count: { node: NodeId; frames: number; bytes: number; ms: number }): void
}

export class RemoteViews<Input extends RemoteViewInput, Browser> {
  private readonly views = new Map<string, View<Browser>>()

  constructor(
    private readonly options: RemoteViewsOptions,
    private readonly kind: RemoteViewKind<Input, Browser>
  ) {}

  private static keyOf(windowId: string, node: string, target: string, watchId: string): string {
    return `${windowId}\u0000${node}\u0000${target}\u0000${watchId}`
  }

  /** A window's watch of a browser there, first or renewed: answers the browser's state as that computer says. */
  watch(window: RemoteViewWindow, node: NodeId, target: string, input: Input): Promise<{ browser: Browser }> {
    const key = RemoteViews.keyOf(window.id, node, target, input.watchId)
    let view = this.views.get(key)
    if (!view || view.ended) {
      if (window.lifetime?.aborted) return Promise.reject(new NetError('cancelled'))
      const status = this.options.status(node)
      const refused = status && (statusRefusal(status, this.options.computer(node)) ?? (status.kind === 'connecting' ? computerConnecting(this.options.computer(node)) : undefined))
      if (refused) return Promise.reject(refused)
      // A window shows one view of a browser at a time: a new watch of it replaces the old one.
      for (const other of [...this.views.values()]) if (other.window.id === window.id && other.node === node && other.target === target) this.close(other)
      let stream: EngineStream
      try {
        stream = this.options.open(node)
      } catch (error) {
        // An older pairing that has no view streams says to update; anything else reads as the computer offline.
        const code = (error as { code?: unknown } | null)?.code
        return Promise.reject(this.refusalOf(code === 'incompatible_peer' ? 'not_supported' : undefined, node))
      }
      view = this.start(key, window, node, target, input.watchId, stream)
      if (view.ended) return Promise.reject(new NetError('cancelled'))
    }
    const watch = this.kind.watch(target, input)
    const current = view
    return new Promise((resolve, reject) => {
      // No answer in time: the stream is given up, and every watch waiting on it fails. Its answer may still come, and
      // answers come in order: on this stream it would answer the next watch. The next renewal opens a new stream.
      const timer = setTimeout(() => {
        current.endReason ??= 'peer_offline'
        current.channel.reset('cancelled')
        this.end(current, 'peer_offline')
      }, this.options.answerMs ?? ANSWER_MS)
      current.answers.push({ resolve, reject, timer })
      current.lastWatch = watch
      try {
        current.channel.send({ ...watch })
      } catch {
        this.end(current, 'peer_offline')
      }
    })
  }

  /** The window stopped watching: its stream closes. */
  unwatch(windowId: string, node: NodeId, target: string, watchId: string): void {
    const view = this.views.get(RemoteViews.keyOf(windowId, node, target, watchId))
    if (view) this.close(view)
  }

  /** A window's connection closed: each view it had closes. */
  endWindow(windowId: string): void {
    for (const view of [...this.views.values()]) if (view.window.id === windowId) this.close(view)
  }

  /** The views open now (tests and the real check). */
  get viewCount(): number {
    return this.views.size
  }

  close(view?: View<Browser>): void {
    if (!view) {
      for (const each of [...this.views.values()]) this.close(each)
      return
    }
    view.closing = true
    if (!view.ended) this.linger(view.channel)
    this.end(view)
  }

  /**
   * Ends this side of a view's stream, and resets it if the other side never ends its own (an older Mousse there): a
   * stream keeps its place in both helpers until both sides ended it.
   */
  private linger(channel: Channel): void {
    let peerEnded = false
    const timer = setTimeout(() => {
      if (!peerEnded) channel.reset('cancelled')
    }, this.options.lingerMs ?? engineLimits().tunnelCloseLingerMs)
    timer.unref?.()
    channel.onEnd(() => {
      peerEnded = true
      clearTimeout(timer)
    })
    try {
      channel.end()
    } catch {
      clearTimeout(timer)
      channel.reset('cancelled')
    }
  }

  private start(key: string, window: RemoteViewWindow, node: NodeId, target: string, watchId: string, stream: EngineStream): View<Browser> {
    const view: View<Browser> = { key, node, target, watchId, window, channel: new Channel(stream), answers: [], assembling: new FrameAssembler(ASSEMBLY_LIMITS), ended: false, closing: false, resumes: 0, frames: 0, bytes: 0, startedAt: Date.now() }
    this.views.set(key, view)
    view.channel.onMessage((message) => this.heard(view, message))
    view.channel.onEnd((reason) => this.end(view, reason ?? view.endReason ?? 'peer_offline'))
    if (window.lifetime) {
      const lifetime = window.lifetime
      const end = () => this.close(view)
      lifetime.addEventListener('abort', end, { once: true })
      view.release = () => lifetime.removeEventListener('abort', end)
      if (lifetime.aborted) end()
    }
    return view
  }

  private heard(view: View<Browser>, message: EngineMessage): void {
    if (view.ended) return
    const header = message.header as ViewMessage
    // A picture's parts come right after its head: any other message means the one in progress is not whole.
    if (header.t !== 'part') view.assembling.reset()
    switch (header.t) {
      case 'view': {
        view.resumes = 0
        const answer = view.answers.shift()
        if (answer) {
          clearTimeout(answer.timer)
          answer.resolve(this.kind.answer(view.node, header.browser))
        }
        return
      }
      case 'error': {
        // A refused watch ends its view: it is not opened again.
        view.endReason ??= (header.error as { code?: string } | undefined)?.code ?? 'refused'
        const answer = view.answers.shift()
        if (answer) {
          clearTimeout(answer.timer)
          answer.reject(fromWireError(header.error))
        }
        return
      }
      case 'update': {
        const parts = typeof header.pieces === 'number' ? header.pieces : 0
        if (!parts || !header.event?.frame) {
          const { frame: _frame, ...event } = header.event ?? {}
          this.deliver(view, event as UpdateEvent)
          return
        }
        this.assembled(view, view.assembling.start({ event: header.event, ...(typeof header.n === 'number' ? { n: header.n } : {}) }, parts, message.parts[0]))
        return
      }
      case 'end':
        view.endReason = typeof header.reason === 'string' ? header.reason : undefined
        return
      case 'part':
        this.assembled(view, view.assembling.push(message.parts[0]))
        return
      default:
        return
    }
  }

  private assembled(view: View<Browser>, frame: AssembledFrame<{ event: UpdateEvent; n?: number }> | undefined): void {
    if (!frame) return
    view.frames += 1
    view.bytes += frame.bytes.length
    // Received whole: the other computer may send the next.
    if (frame.meta.n !== undefined) {
      try {
        view.channel.send({ t: 'ack', n: frame.meta.n })
      } catch {
        // The stream ended: its end says so.
      }
    }
    const { event } = frame.meta
    this.deliver(view, { ...event, frame: { ...event.frame!, data: frame.bytes.toString('base64') } } as WatchedBrowserUpdate)
  }

  private deliver(view: View<Browser>, event: Omit<WatchedBrowserUpdate, 'watchId'> & { watchId?: string } | UpdateEvent): void {
    const out = { ...event, [this.kind.field]: `${view.node}:${view.target}` }
    try {
      void Promise.resolve(view.window.emit(this.kind.event, out)).catch(() => undefined)
    } catch {
      // The window went: its connection's end closes the view.
    }
  }

  private end(view: View<Browser>, reason?: string): void {
    if (view.ended) return
    view.ended = true
    // A picture still in parts is dropped: only a whole one is ever shown.
    view.assembling.reset()
    if (this.views.get(view.key) === view) this.views.delete(view.key)
    view.release?.()
    // The other side ended the view: this side's half ends too, so neither helper keeps the stream's place.
    if (!view.closing) {
      try {
        view.channel.end()
      } catch {
        view.channel.reset('cancelled')
      }
    }
    this.options.counted?.({ node: view.node, frames: view.frames, bytes: view.bytes, ms: Date.now() - view.startedAt })
    const refused = reason !== undefined && REFUSALS.has(reason)
    const online = this.options.online(view.node)
    // Its stream alone ended with the computer still there (its path switched, the stream was reset): the view opens
    // again on the path in use, with nothing said to the window, and a hold the window has there goes on.
    if (!view.closing && !refused && view.endReason === undefined && online && this.resume(view)) return
    const error = this.refusalOf(reason, view.node)
    for (const answer of view.answers.splice(0)) {
      clearTimeout(answer.timer)
      answer.reject(error)
    }
    // Pictures stopped without the window asking: it says it is not updating (`offline` only when that computer is),
    // and its next renewal opens a new stream.
    if (!view.closing) this.deliver(view, { watchId: view.watchId, stalled: refused ? reason! : online ? 'interrupted' : 'offline' })
  }

  /** Opens an ended view again on the current path and sends its last watch; false when it can't. */
  private resume(view: View<Browser>): boolean {
    if (!view.lastWatch || view.resumes >= MAX_RESUMES) return false
    let stream: EngineStream
    try {
      stream = this.options.open(view.node)
    } catch {
      return false
    }
    const next = this.start(view.key, view.window, view.node, view.target, view.watchId, stream)
    next.resumes = view.resumes + 1
    next.lastWatch = view.lastWatch
    // Only the last watch is sent again, so it has one answer: every watch still waiting (earlier renewals of the same
    // view, which it replaces) gets that one. With none waiting, the answer is only read.
    const waiting = view.answers.splice(0)
    for (const answer of waiting) clearTimeout(answer.timer)
    const timer = setTimeout(() => {
      if (next.answers[0]?.timer !== timer) return
      if (!waiting.length) {
        next.answers.shift()
        return
      }
      next.endReason ??= 'peer_offline'
      next.channel.reset('cancelled')
      this.end(next, 'peer_offline')
    }, this.options.answerMs ?? ANSWER_MS)
    timer.unref?.()
    next.answers = [{
      resolve: (answer) => { for (const each of waiting) each.resolve(answer) },
      reject: (error) => { for (const each of waiting) each.reject(error) },
      timer
    }]
    try {
      next.channel.send({ ...view.lastWatch })
    } catch {
      this.end(next, 'peer_offline')
    }
    return true
  }

  /** What a watch whose stream ended answers: the other computer's refusal, or that computer offline. */
  private refusalOf(reason: string | undefined, node: NodeId): Error {
    const computer = this.options.computer(node)
    if (reason === 'not_supported') return this.kind.outdated(computer)
    if (reason && isNetErrorCode(reason) && reason !== 'peer_offline') return new NetError(reason)
    return computerOffline(computer)
  }
}
