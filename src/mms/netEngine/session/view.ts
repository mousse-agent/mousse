import {
  isBotLiveKind,
  LiveMessages,
  type LiveBatch,
  type LiveChange,
  type LivePosition,
  type LiveSubject
} from '../../../shared/bridge/live'
import { NetError } from '../../../shared/net/errors'
import { engineLimits } from '../limits'
import type { EngineMessage } from './frame'
import { Channel, fromWireError, REFUSED_HERE, type EngineConnection, type EngineLabel } from './transport'

export interface ViewHandlers {
  /** Up to where the reader has the view: asked whenever a stream for it opens. */
  after(): LivePosition | undefined
  batch(batch: LiveBatch): void
  notice(change: LiveChange): void
  /** The view ended, once, and not through `close`. */
  ended(error: NetError): void
}

/** A view opened on a renewed connection, waiting to move there. */
export interface PreparedView {
  commit(): void
  abort(): void
}

/** A stream refused before it opened: there was no place for it, here or on the other computer. */
const NO_PLACE: ReadonlySet<string> = new Set(['refused', 'refused_stream', REFUSED_HERE])

/** Ends a stream cleanly, and resets it after a short linger when the other computer leaves its half open. */
function closeChannel(channel: Channel): void {
  if (channel.isOpen()) {
    const timer = setTimeout(() => channel.reset('cancelled'), engineLimits().tunnelCloseLingerMs)
    timer.unref?.()
    channel.onEnd(() => clearTimeout(timer))
  }
  try {
    channel.end()
  } catch {
    channel.reset('cancelled')
  }
}

/**
 * One live view read from another computer. It is on the client's current connection; when the client moves to a better
 * path, the view opens there from the last batch applied here, and moves once the first batch there has arrived whole.
 */
export class ClientView {
  private channel?: Channel
  private messages = new LiveMessages()
  private stopped = false

  constructor(
    private readonly subject: LiveSubject,
    private readonly handlers: ViewHandlers,
    private readonly gone: () => void
  ) {}

  start(connection: EngineConnection): void {
    const channel = this.open(connection)
    this.channel = channel
    channel.onMessage((message) => this.take(channel, message))
    channel.onEnd((reason) => this.lost(channel, reason))
  }

  private open(connection: EngineConnection): Channel {
    const label: EngineLabel = isBotLiveKind(this.subject.kind) ? 'mousse.botsub' : 'mousse.sub'
    const channel = new Channel(connection.open(label))
    const after = this.handlers.after()
    channel.send({ t: 'view', ...this.subject, ...(after ? { after } : {}) })
    return channel
  }

  /** Opens the view on `next` too, and resolves once its first batch is there whole; `commit` moves the view. */
  prepare(next: EngineConnection, deadlineMs: number): Promise<PreparedView | undefined> {
    if (this.stopped) return Promise.resolve(undefined)
    return new Promise((resolve, reject) => {
      const early: EngineMessage[] = []
      let state: 'waiting' | 'ready' | 'moved' | 'dropped' = 'waiting'
      let ended: { reason?: string } | undefined
      let channel: Channel
      const drop = (): void => {
        if (state === 'moved' || state === 'dropped') return
        state = 'dropped'
        clearTimeout(timer)
        if (channel) closeChannel(channel)
      }
      const refuse = (error: NetError): void => {
        if (state !== 'waiting') return
        drop()
        reject(error)
      }
      const timer = setTimeout(() => refuse(new NetError('deadline_exceeded')), deadlineMs)
      const commit = (): void => {
        if (state !== 'ready') return
        if (this.stopped) return drop()
        state = 'moved'
        const old = this.channel
        this.channel = channel
        this.messages = new LiveMessages()
        if (old) closeChannel(old)
        for (const message of early.splice(0)) this.take(channel, message)
        if (ended) this.lost(channel, ended.reason)
      }
      try {
        channel = this.open(next)
      } catch {
        return refuse(new NetError('peer_offline'))
      }
      channel.onEnd((reason) => {
        if (state === 'waiting') return refuse(new NetError('peer_offline'))
        if (state === 'ready') ended = reason === undefined ? {} : { reason }
        else if (state === 'moved') this.lost(channel, reason)
      })
      channel.onMessage((message) => {
        if (state === 'moved') return this.take(channel, message)
        if (state === 'dropped') return
        if (state === 'waiting' && message.header.t === 'end') return refuse(fromWireError(message.header.error))
        // Notices are the old stream's until the move, so none is told twice.
        if (message.header.t !== 'notice') early.push(message)
        if (state === 'waiting' && message.header.t === 'batch' && message.header.more !== true) {
          state = 'ready'
          clearTimeout(timer)
          resolve({ commit, abort: drop })
        }
      })
    })
  }

  private take(channel: Channel, message: EngineMessage): void {
    if (this.stopped || this.channel !== channel) return
    try {
      if (message.header.t === 'end') return this.fail(fromWireError(message.header.error))
      const whole = this.messages.read(message.header, message.parts)
      if (!whole) return
      if ('batch' in whole) this.handlers.batch(whole.batch)
      else this.handlers.notice(whole.notice)
    } catch (error) {
      this.fail(error instanceof NetError ? error : new NetError('internal'))
    }
  }

  private lost(channel: Channel, reason: string | undefined): void {
    if (this.channel !== channel) return
    this.fail(new NetError(reason !== undefined && NO_PLACE.has(reason) ? 'rate_limited' : 'peer_offline'))
  }

  fail(error: NetError): void {
    if (this.stopped) return
    this.close()
    this.handlers.ended(error)
  }

  close(): void {
    if (this.stopped) return
    this.stopped = true
    this.gone()
    if (this.channel) closeChannel(this.channel)
  }
}
