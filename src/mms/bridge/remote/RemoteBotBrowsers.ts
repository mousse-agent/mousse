import { NetError, type NodeId } from '../../../shared/net'
import { botLevelReaches, type BotLevel } from '../../../shared/net/local'
import type { BotBrowserAck, BotBrowserFrameEvent, BotBrowserHold, BotBrowserHoldRequest, BotBrowserSent, BotBrowserTabRequest, BotBrowserView } from '../../../shared/bots/personal/browser'
import { isBotId } from '../../bots/definitions/BotDefinitionStore'
import { isCount, isWatchId } from '../../browser/viewer/watchedParams'
import type { BotTabs as BotBrowsers } from '../../bots/browser/BotTabs'
import type { BotReachPort } from '../../protocol/botReachPort'
import { Channel, toWireError, type EngineStream } from '../../netEngine/session/transport'
import { engineLimits } from '../../netEngine/limits'
import type { EngineMessage } from '../../netEngine/session/frame'
import { fitUpdate, fitViewMessage, splitPictureUpdate } from './viewWire'
import { requireResumable, resumeAskOf } from '../../browser/viewer/watchedParams'
import { DomainRpcError } from '../../protocol/domainRegistry'
import { ViewSender } from '../../netEngine/session/viewFrames'

/**
 * A bot's browser as the user's other computers see it (`docs/plans/remote-bots.md`, live view): its pictures on one
 * `mousse.botview` stream per view, and its state, takeover and input through the remote rows (`bots.browser.*`).
 *
 * - Watching needs Use, and the bot within the device's reach; taking over and input need Full. Both are read on every
 *   watch renewal and every call, and a device that loses them loses the view (the stream is reset `forbidden`) and its
 *   hold (it ends as if its lease ran out) at once (`reconcile`).
 * - Pictures go under the stream's credit: the next is written only once the last has left (`Channel.drained`), and,
 *   for a viewer that acks each picture, while the link carries them (`ViewSender`, `FramePacer`): a few at once on a
 *   fast link, one on a slow one. The browser's own latest-wins slot (`WatchedBrowser`) drops the ones in between.
 *   Nothing is stored or sent again.
 * - A remote view is as sharp as the viewer's screen asks, up to `REMOTE_VIEW_MAX_WIDTH` pixels wide and
 *   `REMOTE_VIEW_MAX_FPS` pictures a second, and it never lays the bot's page out at its own size.
 */

/** The widest picture another computer is sent: a large screen's view at its own pixels. */
export const REMOTE_VIEW_MAX_WIDTH = 2560
/** The most pictures a second another computer is sent (a view asks for 15, 30 while the person holds the browser). */
export const REMOTE_VIEW_MAX_FPS = 30
/**
 * The caps of a view whose viewer does not ack its pictures (an older app): its pictures are held back by the stream's
 * credit alone, so it keeps the small view it always had.
 */
export const UNPACED_VIEW_MAX_WIDTH = 1280
export const UNPACED_VIEW_MAX_FPS = 5
/** One part of a picture on the stream: under one engine message (64 KiB) with its header. */
export const REMOTE_VIEW_PART_BYTES = 48 * 1024

/** A watch, sent first on a view's stream and again to renew it (or change its size). */
export interface BotViewWatch {
  t: 'watch'
  botId: string
  watchId: string
  width: number
  fps: number
  viewId?: string
  /** This viewer acks each picture (`ViewAck`) once the answer says the bot's computer reads them. */
  acks?: 1
}

/** The viewer received picture `n` (sent only to a computer whose `view` answer said `acks`). */
export interface ViewAck {
  t: 'ack'
  n: number
}

/** The bot's computer's messages on a view's stream. */
export type BotViewMessage =
  /** The answer to each watch: the browser's state, and whether pictures are paced by the viewer's acks. */
  | { t: 'view'; browser: BotBrowserView; acks?: true }
  /** A watch refused; the stream ends after it. */
  | { t: 'error'; error: ReturnType<typeof toWireError> }
  /** An update; with a picture, its bytes come in `pieces` messages (this one carries the first), and its number `n`. */
  | { t: 'update'; event: Omit<BotBrowserFrameEvent, 'botId' | 'frame'> & { frame?: Omit<NonNullable<BotBrowserFrameEvent['frame']>, 'data'> }; pieces?: number; n?: number }
  /** The next part of a picture. */
  | { t: 'part' }
  /** The view ends, and why (`forbidden`, `stream_unknown`): its stream's FIN follows. */
  | { t: 'end'; reason: string }

/** What another computer's calls and views use of the bots' browsers. */
export type RemoteBrowsersPort = Pick<BotBrowsers, 'view' | 'watch' | 'unwatch' | 'hold' | 'send' | 'open' | 'tab' | 'endHoldsOf'>

/** What a view counted: pictures, their bytes, and how long it ran. */
export interface BotViewCount {
  frames: number
  bytes: number
  ms: number
}

interface View {
  node: string
  channel: Channel
  connectionId: string
  botId?: string
  watchId?: string
  ended: boolean
  /** The other side ended its half: nothing waits for it when this side ends. */
  peerEnded: boolean
  /** Resets the stream if the other side never ends its half. */
  linger?: ReturnType<typeof setTimeout>
  /** Ends the browser's watch with the stream. */
  lifetime: AbortController
  /** Its pictures, numbered and paced. */
  sender: ViewSender
  startedAt: number
  /** The tab the viewer was last told it shows: its address is never cut short (`viewWire`). */
  shownTab?: string
  frames: number
  bytes: number
}

export class RemoteBotBrowsers {
  private readonly views = new Set<View>()
  /** The devices that took a bot's browser over, by node, with the bots they took. */
  private readonly holders = new Map<string, Set<string>>()
  private serial = 0
  private readonly offReach?: () => void

  constructor(private readonly options: {
    browsers(): RemoteBrowsersPort | undefined
    /** Whether the bot is there; throws when it is not. */
    bot(botId: string): void
    reach?: Pick<BotReachPort, 'level' | 'canReach'> & Partial<Pick<BotReachPort, 'onChange'>>
    /** A device this computer blocked: Off here, whatever its bot level says. */
    blocked?(node: string): boolean
    now?(): number
    /** How long an ended view waits for the other side to end its half before resetting the stream. */
    lingerMs?: number
    /** Each view's count when it ends (the real check's numbers). */
    counted?(count: BotViewCount): void
    /** The pacing of views whose viewer acks (tests). */
    pacer?: ConstructorParameters<typeof ViewSender>[2]
  }) {
    this.offReach = options.reach?.onChange?.(() => this.reconcile())
  }

  private level(node: string): BotLevel {
    try {
      if (this.options.blocked?.(node)) return 'off'
      return this.options.reach?.level(node) ?? 'full'
    } catch {
      return 'off'
    }
  }

  private allowed(node: string, botId: string, level: 'use' | 'full'): boolean {
    if (!this.options.reach) return !this.options.blocked?.(node)
    return botLevelReaches(this.level(node), level) && this.options.reach.canReach(botId, node)
  }

  private browsers(): RemoteBrowsersPort {
    const browsers = this.options.browsers()
    if (!browsers) throw new NetError('conflict', 'Bots are unavailable on this computer.')
    return browsers
  }

  /** The connection id another device's calls are bound to here: one per device, apart from this computer's own. */
  static connectionOf(node: string): string {
    return `remote:${node}`
  }

  // ------------------------------------------------------------------ the remote rows (after `remoteBotMethods`' gate)

  view(node: string, botId: string, viewId?: string): Promise<{ browser: BotBrowserView }> {
    return this.browsers().view(botId, { connectionId: RemoteBotBrowsers.connectionOf(node), ...(viewId ? { viewId } : {}) }).then((browser) => ({ browser: withoutFrame(browser) }))
  }

  async hold(node: string, botId: string, viewId: string, request: BotBrowserHoldRequest): Promise<{ browser: BotBrowserView; hold?: BotBrowserHold }> {
    if (request.op === 'take') this.held(node, botId)
    const answer = await this.browsers().hold(botId, viewId, request, RemoteBotBrowsers.connectionOf(node))
    return { ...answer, browser: withoutFrame(answer.browser) }
  }

  send(node: string, botId: string, viewId: string, holdId: string, inputs: BotBrowserSent[]): Promise<{ acks: BotBrowserAck[]; lastSeq: number }> {
    return this.browsers().send(botId, viewId, holdId, inputs, RemoteBotBrowsers.connectionOf(node))
  }

  async open(node: string, botId: string, input: { url?: string; viewId?: string; platform?: 'mac' | 'other' }): Promise<{ browser: BotBrowserView; hold?: BotBrowserHold }> {
    // Opened, the browser is the device's (an older window's open, with no view, too): its hold ends as any other.
    this.held(node, botId)
    const answer = await this.browsers().open(botId, input.url, { connectionId: RemoteBotBrowsers.connectionOf(node), ...(input.viewId ? { viewId: input.viewId } : {}), ...(input.platform ? { platform: input.platform } : {}) })
    return { ...answer, browser: withoutFrame(answer.browser) }
  }

  /** The device's tab operations: a new tab of its own is its view's hold there, which ends as any other. */
  /** The device lets the bot go on from its ask on the page its hold shows: only that ask, under that hold, now. */
  async resume(node: string, botId: string, viewId: string, holdId: string, requestId: string): Promise<{ browser: BotBrowserView }> {
    const browsers = this.browsers()
    const resume = resumeAskOf(browsers)
    if (!resume) throw new DomainRpcError('unsupported', 'Update Mousse on this computer to let its bot go on from there.')
    const connectionId = RemoteBotBrowsers.connectionOf(node)
    requireResumable(await browsers.view(botId, { viewId, connectionId }), holdId, requestId)
    const answer = await resume(botId, viewId, holdId, requestId, connectionId)
    return { browser: withoutFrame(answer.browser as BotBrowserView) }
  }

  async tab(node: string, botId: string, viewId: string, request: BotBrowserTabRequest): Promise<{ browser: BotBrowserView; hold?: BotBrowserHold }> {
    if (request.op === 'new') this.held(node, botId)
    const answer = await this.browsers().tab(botId, viewId, request, RemoteBotBrowsers.connectionOf(node))
    return { ...answer, browser: withoutFrame(answer.browser) }
  }

  private held(node: string, botId: string): void {
    this.holders.set(node, (this.holders.get(node) ?? new Set()).add(botId))
  }

  // ------------------------------------------------------------------ the live view (`mousse.botview`)

  /** A view's stream another computer opened (the engine checked its pairing; this checks the bot level). */
  accept(node: NodeId | string, stream: EngineStream): void {
    const channel = new Channel(stream)
    const view: View = {
      node,
      channel,
      connectionId: `${RemoteBotBrowsers.connectionOf(node)}:v${++this.serial}`,
      ended: false,
      peerEnded: false,
      lifetime: new AbortController(),
      sender: new ViewSender(channel, REMOTE_VIEW_PART_BYTES, this.options.pacer),
      startedAt: this.now(),
      frames: 0,
      bytes: 0
    }
    this.views.add(view)
    channel.onEnd(() => {
      view.peerEnded = true
      clearTimeout(view.linger)
      this.end(view)
    })
    let queue = Promise.resolve()
    channel.onMessage((message) => {
      // An ack is read at once: the next picture may wait for it.
      if (message.header.t === 'ack') return view.sender.ack((message.header as Partial<ViewAck>).n)
      // One watch at a time, in order: each is answered before the next is read.
      queue = queue.then(() => this.watch(view, message)).catch(() => undefined)
    })
  }

  private async watch(view: View, message: EngineMessage): Promise<void> {
    if (view.ended) return
    const watch = message.header as Partial<BotViewWatch>
    try {
      if (
        watch.t !== 'watch' ||
        !isBotId(watch.botId) ||
        !isWatchId(watch.watchId) ||
        !isCount(watch.width, 1, 10_000) ||
        !isCount(watch.fps, 1, 60) ||
        (watch.viewId !== undefined && !isWatchId(watch.viewId)) ||
        (view.botId !== undefined && (view.botId !== watch.botId || view.watchId !== watch.watchId))
      )
        throw new NetError('bad_request')
      this.admit(view.node, watch.botId)
      const browsers = this.browsers()
      const botId = watch.botId
      view.botId = botId
      view.watchId = watch.watchId
      // A stream that once said it acks stays paced: a renewal without the flag never leaves the pacer waiting on acks.
      const paced = watch.acks === 1 || view.sender.paced
      const fps = Math.min(paced ? REMOTE_VIEW_MAX_FPS : UNPACED_VIEW_MAX_FPS, watch.fps)
      if (paced) view.sender.pace(fps)
      const browser = await browsers.watch(botId, watch.watchId, {
        width: Math.min(paced ? REMOTE_VIEW_MAX_WIDTH : UNPACED_VIEW_MAX_WIDTH, watch.width),
        fps,
        connectionId: view.connectionId,
        ...(watch.viewId ? { viewId: watch.viewId } : {}),
        lifetime: view.lifetime.signal,
        emit: (event) => this.emit(view, event)
      })
      if (view.ended) return
      const told = withoutFrame(await this.withHold(view.node, botId, watch.viewId, browser))
      view.shownTab = told.tabId
      view.channel.send(fitViewMessage({ t: 'view' as const, browser: told, ...(view.sender.paced ? { acks: true as const } : {}) }) satisfies BotViewMessage)
    } catch (error) {
      if (view.ended) return
      try {
        view.channel.send({ t: 'error', error: toWireError(error) } satisfies BotViewMessage)
      } catch {
        // Gone already.
      }
      this.reset(view, error instanceof NetError ? error.code : 'refused')
    }
  }

  /**
   * A view's state with the hold the device has, when it has it: the view's stream watches under a connection of its
   * own, and the device's hold is bound to the device's (`connectionOf`), so a window that opened its view again (on
   * another path, say) gets its hold back and goes on with it.
   */
  private async withHold(node: string, botId: string, viewId: string | undefined, browser: BotBrowserView): Promise<BotBrowserView> {
    if (!viewId || browser.holder !== 'this-view' || (browser as { hold?: unknown }).hold || !this.holders.get(node)?.has(botId)) return browser
    try {
      const held = await this.browsers().view(botId, { connectionId: RemoteBotBrowsers.connectionOf(node), viewId })
      const hold = (held as { hold?: BotBrowserView['hold'] }).hold
      return hold ? { ...browser, hold } : browser
    } catch {
      return browser
    }
  }

  /** Watching needs Use and the bot in the device's reach, read on each watch; a bot that is not there answers alike. */
  private admit(node: string, botId: string): void {
    const level = this.level(node)
    if (level === 'off') throw new NetError('forbidden', "This computer doesn't let this device reach its bots.", { details: { reason: 'bots_off' } })
    if (!this.allowed(node, botId, 'use')) throw new NetError('stream_unknown', 'This bot is gone.')
    try {
      this.options.bot(botId)
    } catch {
      throw new NetError('stream_unknown', 'This bot is gone.')
    }
  }

  /**
   * One update, its picture in parts; resolves once the next may go (the stream took this one, and the pacer lets
   * another go), so the browser holds the next until then.
   */
  private async emit(view: View, event: BotBrowserFrameEvent): Promise<void> {
    if (view.ended || !view.channel.isOpen()) throw new NetError('peer_offline')
    const { botId: _botId, frame, ...rest } = event
    if (rest.tabId) view.shownTab = rest.tabId
    if (!frame) {
      view.channel.send({ t: 'update', event: fitUpdate(rest, view.shownTab) } satisfies BotViewMessage)
      await view.channel.drained()
      return
    }
    const { data, ...meta } = frame
    const bytes = Buffer.from(data, 'base64')
    view.frames += 1
    view.bytes += bytes.length
    // Long keys that would not fit beside the picture's first part go just before it, on the same stream.
    const { before, head } = splitPictureUpdate(rest, meta, REMOTE_VIEW_PART_BYTES, view.shownTab)
    if (before) view.channel.send({ t: 'update', event: before } satisfies BotViewMessage)
    await view.sender.picture(bytes, (pieces, n) => ({ t: 'update', event: { ...head, frame: meta }, pieces, n }) satisfies BotViewMessage, { t: 'part' } satisfies BotViewMessage)
  }

  private reset(view: View, reason: string): void {
    if (view.ended) return
    view.channel.reset(reason)
    this.end(view)
  }

  private end(view: View): void {
    if (view.ended) return
    view.ended = true
    this.views.delete(view)
    view.lifetime.abort()
    view.sender.close()
    // This computer's half ends too (as a subscription's does), so neither helper keeps the stream's place; if the
    // other side never ends its own, the stream is reset after a while.
    try {
      view.channel.end()
      if (!view.peerEnded) {
        view.linger = setTimeout(() => {
          if (!view.peerEnded) view.channel.reset('cancelled')
        }, this.options.lingerMs ?? engineLimits().tunnelCloseLingerMs)
        view.linger.unref?.()
      }
    } catch {
      view.channel.reset('cancelled')
    }
    if (view.botId && view.watchId) this.options.browsers()?.unwatch(view.botId, view.watchId, view.connectionId)
    this.options.counted?.({ frames: view.frames, bytes: view.bytes, ms: this.now() - view.startedAt })
  }

  /**
   * A device's reach changed, or a bot went: each view it may no longer watch ends at once (`forbidden`), and each hold
   * it may no longer have ends as if its lease ran out.
   */
  reconcile(): void {
    for (const view of [...this.views]) {
      if (view.botId === undefined) continue
      let present = true
      try {
        this.options.bot(view.botId)
      } catch {
        present = false
      }
      const reason = !present ? 'stream_unknown' : !this.allowed(view.node, view.botId, 'use') ? 'forbidden' : undefined
      if (reason) this.finish(view, reason)
    }
    for (const [node, bots] of [...this.holders]) {
      for (const botId of [...bots]) {
        if (this.allowed(node, botId, 'full')) continue
        this.endHold(node, botId)
      }
    }
  }

  /**
   * A device no longer reaches this computer (its connection closed, it was blocked or removed): its views end and its
   * holds end at once, as if their leases ran out.
   */
  releaseNode(node: string): void {
    for (const view of [...this.views]) if (view.node === node) this.finish(view, 'forbidden')
    for (const botId of [...(this.holders.get(node) ?? [])]) this.endHold(node, botId)
  }

  private endHold(node: string, botId: string): void {
    const bots = this.holders.get(node)
    bots?.delete(botId)
    if (bots && !bots.size) this.holders.delete(node)
    void this.options.browsers()?.endHoldsOf(botId, RemoteBotBrowsers.connectionOf(node)).catch(() => undefined)
  }

  /**
   * Ends a view this computer no longer shows the device, in order on its stream: its window learns the hold it had
   * ended, then why the view ends; then the stream's FIN (a reset could lose what went before it).
   */
  private finish(view: View, reason: string): void {
    if (view.ended) return
    try {
      if (view.watchId && view.botId && this.holders.get(view.node)?.has(view.botId))
        view.channel.send({ t: 'update', event: { watchId: view.watchId, holdEnded: 'expired', control: 'bot', holder: 'bot' } } satisfies BotViewMessage)
      view.channel.send({ t: 'end', reason } satisfies BotViewMessage)
    } catch {
      this.reset(view, reason)
      return
    }
    this.end(view)
  }

  /** The views open now (tests). */
  get viewCount(): number {
    return this.views.size
  }

  close(): void {
    this.offReach?.()
    for (const view of [...this.views]) this.reset(view, 'closed')
  }

  private now(): number {
    return this.options.now?.() ?? Date.now()
  }
}

/** A view's state alone: a picture goes on the view's stream, never in a call's reply. */
function withoutFrame(browser: BotBrowserView): BotBrowserView {
  if (!(browser as { frame?: unknown }).frame) return browser
  const { frame: _frame, ...rest } = browser as BotBrowserView & { frame?: unknown }
  return rest as BotBrowserView
}
