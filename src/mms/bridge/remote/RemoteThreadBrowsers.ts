import { NetError } from '../../../shared/net'
import { DomainRpcError } from '../../protocol/domainRegistry'
import type { ThreadBrowserFrameEvent, ThreadBrowserView } from '../../../shared/browser/threadView'
export { THREAD_VIEW_STREAM_METHOD } from '../../../shared/browser/threadView'
import type { WatchedBrowserAck, WatchedBrowserHold, WatchedBrowserHoldRequest, WatchedBrowserPageSize, ThreadBrowserTabRequest, WatchedBrowserSent, WatchedBrowserTabRequest } from '../../../shared/browser/watched'
import type { RpcCaller } from '../../net/contracts'
import type { ThreadBrowsers } from '../../browser/viewer/ThreadBrowsers'
import { REMOTE_VIEW_CONNECTION_PREFIX } from '../../../shared/browser/threadView'
import { isCount, isWatchId, pageSize, requireCloseAnswer, requireResumable, requireTabOperation, resumeAskOf } from '../../browser/viewer/watchedParams'
import { toWireError, type Channel } from '../../netEngine/session/transport'
import { engineLimits } from '../../netEngine/limits'
import type { EngineMessage } from '../../netEngine/session/frame'
import { fitUpdate, fitViewMessage, splitPictureUpdate } from './viewWire'
import { ViewSender } from '../../netEngine/session/viewFrames'
import { REMOTE_VIEW_MAX_FPS, REMOTE_VIEW_MAX_WIDTH, REMOTE_VIEW_PART_BYTES, UNPACED_VIEW_MAX_FPS, UNPACED_VIEW_MAX_WIDTH, type BotViewCount, type ViewAck } from './RemoteBotBrowsers'

/**
 * A thread agent's browser as the user's other computers see it (issue #2706): the same live view a bot's browser has
 * across computers, for a thread that runs here. Its pictures go on one stream per view a window shows, and its state,
 * holds, input and files for a page's file picker through the routed rows (`browser.view.get`, `browser.view.hold`,
 * `browser.view.send`, `browser.view.files`).
 *
 * - **No new lane.** A view's stream is a `mousse.rpc` stream of the thread's connection whose first message is a
 *   watch (`browser.watch`), opened as bulk (`THREAD_VIEW_STREAM_METHOD`), so its pictures go behind chat, calls and
 *   terminals. An older computer answers it `bad_request`; a viewer reads the routed rows' versions first and says to
 *   update instead.
 * - **No new permission.** Watching is held to what a `browser.view.get` call would be (the routed family's checks:
 *   Works on threads, not blocked, the owner's switch, a thread this computer shares), and taking it and its input to
 *   what `browser.view.hold` and `browser.view.send` would be ("Work on threads"). Read on every watch, renewed every
 *   few seconds, and on every change of a device's access (`reconcile`): a device that loses them loses its view and its
 *   hold at once.
 * - **The automatic hold, unchanged.** The browser is the person's while they use it, and goes back to the agent after
 *   `WATCHED_BROWSER_IDLE_GIVE_BACK_MS` without input (their window gives it back), when they reply, or when its hold's
 *   lease runs out. Nothing opens another browser.
 * - Pictures as a bot's: numbered, in parts, paced by the viewer's acks (`ViewSender`), at most `REMOTE_VIEW_MAX_WIDTH`
 *   wide and `REMOTE_VIEW_MAX_FPS` a second. The page is laid out at the viewer's size, as a window here lays it out.
 */

/** A watch of a thread's browser, sent first on a view's stream and again to renew it (or change its size). */
export interface ThreadViewWatch {
  t: 'browser.watch'
  threadId: string
  watchId: string
  width: number
  fps: number
  viewId?: string
  page?: WatchedBrowserPageSize
  /** This viewer acks each picture (`ViewAck`) once the answer says this computer reads them. */
  acks?: 1
}

/** What another computer's calls and views use of the threads' browsers. */
export type RemoteThreadBrowsersPort = Pick<ThreadBrowsers, 'view' | 'watch' | 'unwatch' | 'hold' | 'send' | 'tab' | 'chooseFiles' | 'checkFiles' | 'endHoldsOf'>

const isThreadId = (value: unknown): value is string => typeof value === 'string' && /^[a-zA-Z0-9:_-]{1,160}$/.test(value)

interface View {
  node: string
  caller: RpcCaller
  channel: Channel
  connectionId: string
  threadId?: string
  watchId?: string
  ended: boolean
  peerEnded: boolean
  linger?: ReturnType<typeof setTimeout>
  /** Ends the browser's watch with the stream. */
  lifetime: AbortController
  sender: ViewSender
  startedAt: number
  /** The tab the viewer was last told it shows: its address is never cut short (`viewWire`). */
  shownTab?: string
  /**
   * What the device's view was told of tab operations: none yet (an older host names none, and the view is never told
   * any), the host's, or `[]` because the device may not use the browser now.
   */
  tabOps?: 'host' | 'withheld'
  frames: number
  bytes: number
}

export interface RemoteThreadBrowsersOptions {
  /** The profile's thread browsers; undefined while it shuts down. */
  browsers(): RemoteThreadBrowsersPort | undefined
  /**
   * Throws unless `caller` may watch `threadId` here now, as a `browser.view.get` call of its would be checked; a thread
   * that is not here, or not shared, is refused as gone (`stream_unknown`).
   */
  admit(caller: RpcCaller, threadId: string): void
  /** Throws unless `caller` may still use the browser here (`browser.view.hold`): a hold it may not have ends. */
  mayUse(caller: RpcCaller): void
  now?(): number
  lingerMs?: number
  counted?(count: BotViewCount): void
  /** The pacing of views whose viewer acks (tests). */
  pacer?: ConstructorParameters<typeof ViewSender>[2]
}

export class RemoteThreadBrowsers {
  private readonly views = new Set<View>()
  /** The devices that took a thread's browser, by node: the caller they took it as, and the threads. */
  private readonly holders = new Map<string, { caller: RpcCaller; threads: Set<string> }>()
  private serial = 0

  constructor(private readonly options: RemoteThreadBrowsersOptions) {}

  /** The connection id another device's holds are bound to here: one per device. */
  static connectionOf(node: string): string {
    return `${REMOTE_VIEW_CONNECTION_PREFIX}${node}`
  }

  private browsers(): RemoteThreadBrowsersPort {
    const browsers = this.options.browsers()
    if (!browsers) throw new NetError('conflict', 'The browser is unavailable on this computer.')
    return browsers
  }

  // ------------------------------------------------------------------ the routed rows (after `OwnerRoutes`' gate)

  async view(caller: RpcCaller, threadId: string, viewId?: string): Promise<{ browser: ThreadBrowserView }> {
    const browser = await this.browsers().view(threadId, { connectionId: RemoteThreadBrowsers.connectionOf(caller.node), ...(viewId ? { viewId } : {}) })
    return { browser: this.forDevice(caller, browser) }
  }

  async hold(caller: RpcCaller, threadId: string, viewId: string, request: WatchedBrowserHoldRequest): Promise<{ browser: ThreadBrowserView; hold?: WatchedBrowserHold }> {
    if (request.op === 'take') this.noteHolder(caller, threadId)
    const answer = await this.browsers().hold(threadId, viewId, request, RemoteThreadBrowsers.connectionOf(caller.node))
    return { ...answer, browser: this.forDevice(caller, answer.browser) }
  }

  /**
   * The device's tab operation (`browser.view.tab`), as this device's view: another view's hold is refused there. A new
   * tab is the device's hold, so the device is noted as a holder first: losing its access ends it as any other hold.
   */
  async tab(caller: RpcCaller, threadId: string, viewId: string, request: ThreadBrowserTabRequest): Promise<{ browser: ThreadBrowserView; hold?: WatchedBrowserHold }> {
    const connectionId = RemoteThreadBrowsers.connectionOf(caller.node)
    // Only what this device's view is offered now, checked before anything changes.
    const current = await this.browsers().view(threadId, { connectionId, viewId })
    requireTabOperation(current, request.op)
    requireCloseAnswer(current, request)
    if (request.op === 'new') this.noteHolder(caller, threadId)
    // The host's `ThreadBrowsers.tab` takes the answer once it asks (`closePrompt`); until then none matches above.
    const answer = await this.browsers().tab(threadId, viewId, request as WatchedBrowserTabRequest, connectionId)
    return { ...answer, browser: this.forDevice(caller, answer.browser) }
  }

  /** Whether the device may use the browser now (`browser.view.hold`'s checks). */
  private mayUse(caller: RpcCaller): boolean {
    try {
      this.options.mayUse(caller)
      return true
    } catch {
      return false
    }
  }

  /** A view as the device is told it: no picture, and no tab operations while it may not use the browser. */
  private forDevice(caller: RpcCaller, browser: ThreadBrowserView): ThreadBrowserView {
    const view = withoutFrame(browser)
    if (!(view.tabOperations?.length || view.ask) || this.mayUse(caller)) return view
    // A device that may not use the browser is offered no tab operation, and no ask to answer.
    const { ask: _ask, ...rest } = view
    return { ...rest, ...(view.tabOperations ? { tabOperations: [] } : {}) }
  }

  /** A view's state as the device's view stream is told it, noting what it was told of tab operations. */
  private toldView(view: View, browser: ThreadBrowserView): ThreadBrowserView {
    const told = this.forDevice(view.caller, browser)
    if (told.tabOperations) view.tabOps = told.tabOperations.length || !browser.tabOperations?.length ? 'host' : 'withheld'
    return told
  }

  private toldOperations(view: View, operations: NonNullable<ThreadBrowserView['tabOperations']>): NonNullable<ThreadBrowserView['tabOperations']> {
    const withheld = operations.length > 0 && !this.mayUse(view.caller)
    view.tabOps = withheld ? 'withheld' : 'host'
    return withheld ? [] : operations
  }

  /**
   * The device lets the agent go on from its ask on the page its hold shows (`browser.view.resume`): only that ask, under
   * that hold, now; a host without Resume refuses.
   */
  async resume(caller: RpcCaller, threadId: string, viewId: string, holdId: string, requestId: string): Promise<{ browser: ThreadBrowserView }> {
    const browsers = this.browsers()
    const resume = resumeAskOf(browsers)
    if (!resume) throw new DomainRpcError('unsupported', 'Update Mousse on this computer to let its agent go on from there.')
    const connectionId = RemoteThreadBrowsers.connectionOf(caller.node)
    requireResumable(await browsers.view(threadId, { connectionId, viewId }), holdId, requestId)
    const answer = await resume(threadId, viewId, holdId, requestId, connectionId)
    return { browser: this.forDevice(caller, answer.browser as ThreadBrowserView) }
  }

  private noteHolder(caller: RpcCaller, threadId: string): void {
    const held = this.holders.get(caller.node) ?? { caller, threads: new Set<string>() }
    held.caller = caller
    held.threads.add(threadId)
    this.holders.set(caller.node, held)
  }

  send(caller: RpcCaller, threadId: string, viewId: string, holdId: string, inputs: WatchedBrowserSent[]): Promise<{ acks: WatchedBrowserAck[]; lastSeq: number }> {
    return this.browsers().send(threadId, viewId, holdId, inputs, RemoteThreadBrowsers.connectionOf(caller.node))
  }

  /** Throws unless the device may give the page `count` files under its hold now, before any is kept here. */
  checkFiles(caller: RpcCaller, threadId: string, viewId: string, holdId: string, count: number): void {
    this.browsers().checkFiles(threadId, viewId, holdId, count, RemoteThreadBrowsers.connectionOf(caller.node))
  }

  /**
   * Files the device sent for the page's file picker, already kept here (`browser.view.files`): a one-time token for its
   * hold's `files` input, bound to that hold and so to the device, as its input is. `release` removes them if the token
   * goes unused (another choice replaces it, or the hold ends).
   */
  chooseFiles(caller: RpcCaller, threadId: string, viewId: string, holdId: string, paths: string[], release?: () => unknown): Promise<{ token: string; count: number }> {
    return this.browsers().chooseFiles(threadId, viewId, holdId, paths, RemoteThreadBrowsers.connectionOf(caller.node), release)
  }

  // ------------------------------------------------------------------ the live view (a `mousse.rpc` stream)

  /**
   * A view's stream another computer opened (its first message a `browser.watch`): the engine checked its pairing; this
   * checks the thread's. Answers the listener for the stream's messages, the first included.
   */
  accept(caller: RpcCaller, channel: Channel): (message: EngineMessage) => void {
    const view: View = {
      node: caller.node,
      caller,
      channel,
      connectionId: `${RemoteThreadBrowsers.connectionOf(caller.node)}:v${++this.serial}`,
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
    return (message) => {
      // An ack is read at once: the next picture may wait for it.
      if (message.header.t === 'ack') return view.sender.ack((message.header as Partial<ViewAck>).n)
      // One watch at a time, in order: each is answered before the next is read.
      queue = queue.then(() => this.watch(view, message)).catch(() => undefined)
    }
  }

  private async watch(view: View, message: EngineMessage): Promise<void> {
    if (view.ended) return
    const watch = message.header as Partial<ThreadViewWatch>
    try {
      if (
        watch.t !== 'browser.watch' ||
        !isThreadId(watch.threadId) ||
        !isWatchId(watch.watchId) ||
        !isCount(watch.width, 1, 10_000) ||
        !isCount(watch.fps, 1, 60) ||
        (watch.viewId !== undefined && !isWatchId(watch.viewId)) ||
        (view.threadId !== undefined && (view.threadId !== watch.threadId || view.watchId !== watch.watchId))
      )
        throw new NetError('bad_request')
      const page = checkedPage(watch.page)
      const threadId = watch.threadId
      this.options.admit(view.caller, threadId)
      const browsers = this.browsers()
      view.threadId = threadId
      view.watchId = watch.watchId
      // A stream that once said it acks stays paced: a renewal without the flag never leaves the pacer waiting on acks.
      const paced = watch.acks === 1 || view.sender.paced
      const fps = Math.min(paced ? REMOTE_VIEW_MAX_FPS : UNPACED_VIEW_MAX_FPS, watch.fps)
      if (paced) view.sender.pace(fps)
      const browser = await browsers.watch(threadId, watch.watchId, {
        width: Math.min(paced ? REMOTE_VIEW_MAX_WIDTH : UNPACED_VIEW_MAX_WIDTH, watch.width),
        fps,
        connectionId: view.connectionId,
        ...(watch.viewId ? { viewId: watch.viewId } : {}),
        ...(page ? { page } : {}),
        lifetime: view.lifetime.signal,
        emit: (event) => this.emit(view, event)
      })
      if (view.ended) return
      const told = this.toldView(view, await this.withHold(view.node, threadId, watch.viewId, browser))
      view.shownTab = told.tabId
      view.channel.send(fitViewMessage({ t: 'view' as const, browser: told, ...(view.sender.paced ? { acks: true as const } : {}) }))
    } catch (error) {
      if (view.ended) return
      try {
        view.channel.send({ t: 'error', error: toWireError(error) })
      } catch {
        // Gone already.
      }
      this.reset(view, error instanceof NetError ? error.code : 'refused')
    }
  }

  /** A view's state with the hold the device has there: its hold is bound to the device, never to one view's stream. */
  private async withHold(node: string, threadId: string, viewId: string | undefined, browser: ThreadBrowserView): Promise<ThreadBrowserView> {
    if (!viewId || browser.holder !== 'this-view' || browser.hold || !this.holders.get(node)?.threads.has(threadId)) return browser
    try {
      const held = await this.browsers().view(threadId, { connectionId: RemoteThreadBrowsers.connectionOf(node), viewId })
      return held.hold ? { ...browser, hold: held.hold } : browser
    } catch {
      return browser
    }
  }

  /** One update, its picture in parts; resolves once the next may go, so the browser holds the next until then. */
  private async emit(view: View, event: ThreadBrowserFrameEvent): Promise<void> {
    if (view.ended || !view.channel.isOpen()) throw new NetError('peer_offline')
    const { threadId: _threadId, frame, ...told } = event
    // Tab operations reach a device only while it may use the browser.
    const offered = told.tabOperations ? { ...told, tabOperations: this.toldOperations(view, told.tabOperations) } : told
    // An ask to answer reaches a device only while it may use the browser.
    const rest = offered.ask && !this.mayUse(view.caller) ? { ...offered, ask: null } : offered
    if (rest.tabId) view.shownTab = rest.tabId
    if (!frame) {
      view.channel.send({ t: 'update', event: fitUpdate(rest, view.shownTab) })
      await view.channel.drained()
      return
    }
    const { data, ...meta } = frame
    const bytes = Buffer.from(data, 'base64')
    view.frames += 1
    view.bytes += bytes.length
    // Long keys that would not fit beside the picture's first part go just before it, on the same stream.
    const { before, head } = splitPictureUpdate(rest, meta, REMOTE_VIEW_PART_BYTES, view.shownTab)
    if (before) view.channel.send({ t: 'update', event: before })
    await view.sender.picture(bytes, (pieces, n) => ({ t: 'update', event: { ...head, frame: meta }, pieces, n }), { t: 'part' })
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
    // This computer's half ends too, so neither helper keeps the stream's place; if the other side never ends its
    // own, the stream is reset after a while.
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
    if (view.threadId && view.watchId) this.options.browsers()?.unwatch(view.threadId, view.watchId, view.connectionId)
    this.options.counted?.({ frames: view.frames, bytes: view.bytes, ms: this.now() - view.startedAt })
  }

  /**
   * A device's access changed, or "Work on threads" went off here: each view it may no longer watch ends at once
   * (`forbidden`, or `stream_unknown` for a thread no longer shared), and each hold it may no longer have (it may not
   * use the browser, or no longer sees a thread it holds) ends as if its lease ran out.
   */
  reconcile(): void {
    for (const view of [...this.views]) {
      if (view.threadId === undefined) continue
      try {
        this.options.admit(view.caller, view.threadId)
      } catch (error) {
        this.finish(view, error instanceof NetError && error.code === 'stream_unknown' ? 'stream_unknown' : 'forbidden')
        continue
      }
      // A view told the host's tab operations: a device that may still watch but no longer use the browser is told at
      // once it has none, and told them again once it may. A view never told any (an older host) is never told now.
      if (!view.ended && view.watchId && view.tabOps) void this.retell(view)
    }
    for (const [node, held] of [...this.holders]) {
      try {
        this.options.mayUse(held.caller)
      } catch {
        this.endHolds(node)
        continue
      }
      // A thread it no longer sees: that thread's hold ends; its holds of the others go on.
      const lost = [...held.threads].filter((threadId) => {
        try {
          this.options.admit(held.caller, threadId)
          return false
        } catch {
          return true
        }
      })
      if (!lost.length) continue
      for (const threadId of lost) held.threads.delete(threadId)
      if (!held.threads.size) this.holders.delete(node)
      void this.options.browsers()?.endHoldsOf(RemoteThreadBrowsers.connectionOf(node), lost).catch(() => undefined)
    }
  }

  private async retell(view: View): Promise<void> {
    const may = this.mayUse(view.caller)
    if (may === (view.tabOps === 'host')) return
    let operations: NonNullable<ThreadBrowserView['tabOperations']> = []
    if (may) {
      try {
        const current = await this.browsers().view(view.threadId!, { connectionId: view.connectionId })
        if (!current.tabOperations) return
        operations = current.tabOperations
      } catch {
        return
      }
      // The device's access may have changed again while this was read: the newest check wins.
      if (!this.mayUse(view.caller) || view.ended) return
    }
    view.tabOps = may ? 'host' : 'withheld'
    try {
      view.channel.send({ t: 'update', event: { watchId: view.watchId!, tabOperations: operations } })
    } catch {
      // Gone already.
    }
  }

  /**
   * The device's last connection to this computer closed (nothing serves it any more): the holds it took end, so the
   * agent has its browser back now rather than when their leases run out. Its views are left to end with their own
   * streams, and nothing is refused: when it connects again it watches as before, holding nothing until it takes it.
   */
  disconnected(node: string): void {
    this.endHolds(node)
  }

  /** A device no longer reaches this computer (blocked, removed): its views and its holds end at once. */
  releaseNode(node: string): void {
    for (const view of [...this.views]) if (view.node === node) this.finish(view, 'forbidden')
    this.endHolds(node)
  }

  private endHolds(node: string): void {
    if (!this.holders.delete(node)) return
    void this.options.browsers()?.endHoldsOf(RemoteThreadBrowsers.connectionOf(node)).catch(() => undefined)
  }

  /**
   * Ends a view this computer no longer shows the device, in order on its stream: its window learns the hold it had
   * ended, then why the view ends; then the stream's FIN.
   */
  private finish(view: View, reason: string): void {
    if (view.ended) return
    try {
      if (view.watchId && view.threadId && this.holders.get(view.node)?.threads.has(view.threadId))
        view.channel.send({ t: 'update', event: { watchId: view.watchId, holdEnded: 'expired', control: 'bot', holder: 'bot' } })
      view.channel.send({ t: 'end', reason })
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
    for (const view of [...this.views]) this.reset(view, 'closed')
  }

  private now(): number {
    return this.options.now?.() ?? Date.now()
  }
}

/** The page size a watch asks for, within the bounds; a malformed one is a bad watch. */
function checkedPage(value: unknown): WatchedBrowserPageSize | undefined {
  try {
    return pageSize(value)
  } catch {
    throw new NetError('bad_request')
  }
}

/** A view's state alone: a picture goes on the view's stream, never in a call's reply. */
function withoutFrame(browser: ThreadBrowserView): ThreadBrowserView {
  if (!browser.frame) return browser
  const { frame: _frame, ...rest } = browser
  return rest
}
