import { NetError, isNetErrorCode, type NodeId } from '../../../shared/net'
import { BOT_BROWSER_FRAME_EVENT, type BotBrowserFrameEvent, type BotBrowserView } from '../../../shared/bots/personal/browser'
import { DomainRpcError } from '../../protocol/domainRegistry'
import { Channel, fromWireError, type EngineStream } from '../../netEngine/session/transport'
import { engineLimits } from '../../netEngine/limits'
import type { EngineMessage } from '../../netEngine/session/frame'
import { REMOTE_VIEW_PART_BYTES, type BotViewMessage, type BotViewWatch } from '../remote/RemoteBotBrowsers'
import { FrameAssembler, type AssembledFrame } from '../../netEngine/session/viewFrames'
import { MMS_PROTOCOL_MAX_FRAME_EVENT_BYTES } from '../../protocol/types'
import { qualifyBotResult } from './botIds'
import { computerConnecting, computerOffline, statusRefusal, type ComputerRef } from './computerErrors'
import type { ComputerStatus } from '../../../shared/netEngine/computerStatus'

/**
 * This computer's windows watching the browser of a bot on another computer (`docs/plans/remote-bots.md`, live view).
 *
 * Each view a window shows has one `mousse.botview` stream to the bot's computer, opened by its first watch and kept
 * while the window renews it; unwatched, the window gone or the computer lost, it closes. Pictures come in parts and go
 * on to the window as `bots.browser.frame`, the same event as a bot of this computer's, under the bot's qualified id.
 * Nothing is opened at app start or by a thread: only a view on screen opens one, and it uses the bot places of the
 * connection, so it never takes a thread's (the engine counts it as bulk, behind bot chat and calls).
 */

/** How long a watch waits for the bot's computer's answer. */
const ANSWER_MS = 10_000
/** How many times in a row a view opens again on the current path before it says it stopped. */
const MAX_RESUMES = 2
/** Ends that are the bot's computer's refusal: the view is not opened again. */
const REFUSALS: ReadonlySet<string> = new Set(['forbidden', 'stream_unknown', 'not_supported', 'bad_request', 'incompatible_peer'])

/** The window a view shows in: its connection to this daemon. */
export interface BotViewWindow {
  id: string
  emit(type: string, data: unknown): unknown
  lifetime?: AbortSignal
}

type UpdateEvent = Extract<BotViewMessage, { t: 'update' }>['event']

/**
 * The most a picture may take while it is put back together: no more than a window's frame event carries (in base64
 * that is a third more, so nothing a window could show is cut), in parts of the bot's computer's size.
 */
const ASSEMBLY_LIMITS = { maxBytes: MMS_PROTOCOL_MAX_FRAME_EVENT_BYTES, maxParts: Math.ceil(MMS_PROTOCOL_MAX_FRAME_EVENT_BYTES / REMOTE_VIEW_PART_BYTES) }

interface View {
  key: string
  node: NodeId
  /** The bot's id on its own computer. */
  botId: string
  watchId: string
  window: BotViewWindow
  channel: Channel
  answers: Array<{ resolve(view: { browser: BotBrowserView }): void; reject(error: unknown): void; timer: ReturnType<typeof setTimeout> }>
  /** The picture coming in parts; a view that opens again starts with none. */
  assembling: FrameAssembler<UpdateEvent>
  ended: boolean
  /** Ended by this side (unwatched, the window gone): the window is not told it stalled. */
  closing: boolean
  /** Why the bot's computer ended the view, when it said (`end`). */
  endReason?: string
  /** The last watch sent: sent again when the view opens again on another path. */
  lastWatch?: BotViewWatch
  /** Times it opened again since the bot's computer last answered. */
  resumes: number
  frames: number
  bytes: number
  startedAt: number
  release?: () => void
}

export interface RemoteBotViewsOptions {
  /** Opens a `mousse.botview` stream to `node`; throws when it is not connected. */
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

export class RemoteBotViews {
  private readonly views = new Map<string, View>()

  constructor(private readonly options: RemoteBotViewsOptions) {}

  private static keyOf(windowId: string, node: string, botId: string, watchId: string): string {
    return `${windowId}\u0000${node}\u0000${botId}\u0000${watchId}`
  }

  /** A window's watch of a bot's browser there, first or renewed: answers the browser's state as the bot's computer says. */
  watch(window: BotViewWindow, node: NodeId, botId: string, input: { watchId: string; width: number; fps: number; viewId?: string }): Promise<{ browser: BotBrowserView }> {
    const key = RemoteBotViews.keyOf(window.id, node, botId, input.watchId)
    let view = this.views.get(key)
    if (!view || view.ended) {
      const status = this.options.status(node)
      const refused = status && (statusRefusal(status, this.options.computer(node)) ?? (status.kind === 'connecting' ? computerConnecting(this.options.computer(node)) : undefined))
      if (refused) return Promise.reject(refused)
      // A window shows one view of a bot at a time: a new watch of it replaces the old one.
      for (const other of [...this.views.values()]) if (other.window.id === window.id && other.node === node && other.botId === botId) this.close(other)
      let stream: EngineStream
      try {
        stream = this.options.open(node)
      } catch (error) {
        // An older pairing that has no view streams says to update; anything else reads as the computer offline.
        const code = (error as { code?: unknown } | null)?.code
        return Promise.reject(refusalOf(code === 'incompatible_peer' ? 'not_supported' : undefined, this.options.computer(node)))
      }
      view = this.start(key, window, node, botId, input.watchId, stream)
    }
    const watch: BotViewWatch = { t: 'watch', botId, watchId: input.watchId, width: input.width, fps: input.fps, ...(input.viewId ? { viewId: input.viewId } : {}) }
    const current = view
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const at = current.answers.findIndex((answer) => answer.timer === timer)
        if (at >= 0) current.answers.splice(at, 1)
        reject(computerOffline(this.options.computer(node)))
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
  unwatch(windowId: string, node: NodeId, botId: string, watchId: string): void {
    const view = this.views.get(RemoteBotViews.keyOf(windowId, node, botId, watchId))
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

  close(view?: View): void {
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

  private start(key: string, window: BotViewWindow, node: NodeId, botId: string, watchId: string, stream: EngineStream): View {
    const view: View = { key, node, botId, watchId, window, channel: new Channel(stream), answers: [], assembling: new FrameAssembler(ASSEMBLY_LIMITS), ended: false, closing: false, resumes: 0, frames: 0, bytes: 0, startedAt: Date.now() }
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

  private heard(view: View, message: EngineMessage): void {
    if (view.ended) return
    const header = message.header as BotViewMessage
    // A picture's parts come right after its head: any other message means the one in progress is not whole.
    if (header.t !== 'part') view.assembling.reset()
    switch (header.t) {
      case 'view': {
        view.resumes = 0
        const answer = view.answers.shift()
        if (answer) {
          clearTimeout(answer.timer)
          answer.resolve(qualifyBotResult(view.node, { browser: header.browser }) as { browser: BotBrowserView })
        }
        return
      }
      case 'error': {
        // A refused watch ends its view: it is not opened again.
        view.endReason ??= header.error?.code ?? 'refused'
        const answer = view.answers.shift()
        if (answer) {
          clearTimeout(answer.timer)
          answer.reject(fromWireError(header.error))
        }
        return
      }
      case 'update': {
        const parts = typeof header.pieces === 'number' ? header.pieces : 0
        if (!parts || !header.event.frame) {
          const { frame: _frame, ...event } = header.event
          this.deliver(view, event)
          return
        }
        this.assembled(view, view.assembling.start(header.event, parts, message.parts[0]))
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

  private assembled(view: View, frame: AssembledFrame<UpdateEvent> | undefined): void {
    if (!frame) return
    view.frames += 1
    view.bytes += frame.bytes.length
    this.deliver(view, { ...frame.meta, frame: { ...frame.meta.frame!, data: frame.bytes.toString('base64') } })
  }

  private deliver(view: View, event: Omit<BotBrowserFrameEvent, 'botId'>): void {
    const out: BotBrowserFrameEvent = { ...event, botId: `${view.node}:${view.botId}` } as BotBrowserFrameEvent
    try {
      void Promise.resolve(view.window.emit(BOT_BROWSER_FRAME_EVENT, out)).catch(() => undefined)
    } catch {
      // The window went: its connection's end closes the view.
    }
  }

  private end(view: View, reason?: string): void {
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
    const error = refusalOf(reason, this.options.computer(view.node))
    for (const answer of view.answers.splice(0)) {
      clearTimeout(answer.timer)
      answer.reject(error)
    }
    // Pictures stopped without the window asking: it says it is not updating (`offline` only when that computer is),
    // and its next renewal opens a new stream.
    if (!view.closing) this.deliver(view, { watchId: view.watchId, stalled: refused ? reason! : online ? 'interrupted' : 'offline' })
  }

  /** Opens an ended view again on the current path and sends its last watch; false when it can't. */
  private resume(view: View): boolean {
    if (!view.lastWatch || view.resumes >= MAX_RESUMES) return false
    let stream: EngineStream
    try {
      stream = this.options.open(view.node)
    } catch {
      return false
    }
    const next = this.start(view.key, view.window, view.node, view.botId, view.watchId, stream)
    next.resumes = view.resumes + 1
    next.lastWatch = view.lastWatch
    // A watch waiting for its answer gets the one to the watch sent again; with none, the answer is only read.
    next.answers = view.answers.splice(0)
    if (!next.answers.length) {
      const timer = setTimeout(() => {
        const at = next.answers.findIndex((answer) => answer.timer === timer)
        if (at >= 0) next.answers.splice(at, 1)
      }, this.options.answerMs ?? ANSWER_MS)
      timer.unref?.()
      next.answers.push({ resolve: () => undefined, reject: () => undefined, timer })
    }
    try {
      next.channel.send({ ...view.lastWatch })
    } catch {
      this.end(next, 'peer_offline')
    }
    return true
  }
}

/** What a watch whose stream ended answers: the bot's computer's refusal, or that computer offline. */
function refusalOf(reason: string | undefined, computer: ComputerRef): Error {
  if (reason === 'not_supported') return new DomainRpcError('incompatible_peer', `Update Mousse on ${computer.name} to watch its bots' browsers.`)
  if (reason && isNetErrorCode(reason) && reason !== 'peer_offline') return new NetError(reason)
  return computerOffline(computer)
}
