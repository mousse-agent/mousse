import { liveParts, type LiveChange, type LivePosition } from '../../../shared/bridge/live'
import { NetError, type NodeId } from '../../../shared/net'
import { toWireError, type Channel } from '../../netEngine/session/transport'
import type { LiveView, ViewReader } from './LiveView'

/** The text of a reply being written goes at most this often. */
export const TEXT_MS = 100
/** Notices kept for a device whose stream is full; the oldest falls out first. */
const NOTICES_MAX = 256

export interface ViewStreamOptions {
  view: LiveView
  channel: Pick<Channel, 'send' | 'end' | 'reset' | 'onEnd' | 'isOpen' | 'drained'>
  reader: NodeId
  /** Up to where the device already has the view. */
  after?: LivePosition
  /** Throws unless the device may read the view now. Asked before every batch and notice. */
  check(): void
  /** The stream is over. `dropped`: the connection went, not the device. */
  gone(dropped: boolean): void
}

/**
 * One device reading a live view over one stream. One batch is on its way at a time, and the next is built only once
 * the stream took the last, from what is newest then: a slow device gets fewer, newer batches and nothing piles up.
 */
export class ViewStream implements ViewReader {
  private at?: LivePosition
  private started = false
  private sending = false
  /** Something was said since the last look for something to send. */
  private woken = false
  /** What the device may read changed while a batch was on its way. */
  private narrowed = false
  private ended = false
  private lastSentAt = 0
  private timer?: ReturnType<typeof setTimeout>
  private readonly notices = new Map<string, LiveChange>()

  constructor(private readonly options: ViewStreamOptions) {
    this.at = options.after
    options.channel.onEnd((reason) => this.close(reason !== undefined))
  }

  get node(): NodeId {
    return this.options.reader
  }

  start(): void {
    this.options.view.join(this)
    this.send()
  }

  wake(text: boolean): void {
    this.woken = true
    if (this.ended || this.sending) return
    if (!text) return this.schedule(0)
    if (!this.timer) this.schedule(Math.max(0, this.lastSentAt + TEXT_MS - Date.now()))
  }

  notice(key: string, change: LiveChange): void {
    this.notices.delete(key)
    this.notices.set(key, change)
    if (this.notices.size > NOTICES_MAX) this.notices.delete(this.notices.keys().next().value!)
    this.wake(false)
  }

  private schedule(ms: number): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = setTimeout(() => this.send(), ms)
    this.timer.unref?.()
  }

  private send(): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = undefined
    if (this.ended || this.sending) return
    this.sending = true
    void this.sendAll().catch((error) => this.end(error))
  }

  private async sendAll(): Promise<void> {
    try {
      // What is said between the last look and its answer here would wake nobody, so it is looked for again.
      do this.woken = false
      while ((await this.sendNext()) || this.woken)
    } finally {
      this.sending = false
    }
  }

  /** Sends what waits now; false when nothing does. */
  private async sendNext(): Promise<boolean> {
    const { view, channel, reader, check } = this.options
    if (this.ended) return false
    for (const [key, change] of this.notices) {
      this.notices.delete(key)
      this.narrowed = false
      check()
      await this.write({ t: 'notice', type: change.type }, JSON.stringify(change.data ?? null))
      if (this.ended) return false
    }
    // The first batch always goes, an empty one too: it tells the device that it has everything.
    if (this.started && view.isCurrent(this.at!)) return false
    if (this.started && view.onlyText(this.at!)) {
      const wait = this.lastSentAt + TEXT_MS - Date.now()
      if (wait > 0) {
        this.schedule(wait)
        return false
      }
    }
    this.narrowed = false
    const { batch, json } = await view.batch(reader, this.at)
    // After it is built: the state may have been read off the event loop, and access may have changed meanwhile.
    check()
    if (this.ended) return false
    this.at = batch.at
    // Nothing of it is for this device: it is not told either that something changed, such as a bot hidden from it or
    // the Groups of a Mousse ID it is not on.
    if (this.started && 'changes' in batch && !batch.changes.length) return false
    this.started = true
    this.lastSentAt = Date.now()
    await this.write({ t: 'batch', ...batch.at, ...('full' in batch ? { full: true } : {}) }, json)
    if (channel.isOpen()) return true
    this.close()
    return false
  }

  private async write(header: { t: string; [key: string]: unknown }, json: string): Promise<void> {
    const { channel } = this.options
    const parts = liveParts(json)
    for (const [index, part] of parts.entries()) {
      if (this.ended || !channel.isOpen()) return
      // It was built for what the device could read before. The device has shown nothing of it, and asks again.
      if (this.narrowed) return this.end(new NetError('cancelled'))
      channel.send(index < parts.length - 1 ? { ...header, more: true } : header, [part])
      await channel.drained()
    }
  }

  /** Ends the stream when the device may no longer read the view. `narrowed`: what it may read of it may be less now. */
  recheck(narrowed: boolean): void {
    if (this.ended) return
    if (narrowed) this.narrowed = true
    try {
      this.options.check()
    } catch (error) {
      this.end(error)
    }
  }

  end(error: unknown): void {
    if (this.ended) return
    const { channel } = this.options
    try {
      if (channel.isOpen()) channel.send({ t: 'end', error: toWireError(error) })
    } catch {
      channel.reset('internal')
    }
    this.close()
  }

  close(dropped = false): void {
    if (this.ended) return
    this.ended = true
    if (this.timer) clearTimeout(this.timer)
    this.options.view.leave(this)
    try {
      this.options.channel.end()
    } catch {
      this.options.channel.reset('cancelled')
    }
    this.options.gone(dropped)
  }
}
