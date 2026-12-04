import type { Channel } from './transport'
import type { EngineMessage } from './frame'

/**
 * Pictures on an engine stream, for any live view (a bot's browser, a thread agent's browser): one picture is a head
 * message that carries its first part and says how many parts it has, then one message for each further part. A
 * message is at most `maxMessageBytes`, so a picture is cut into parts under it.
 *
 * Backpressure is the producer's: after each picture it awaits `channel.drained()`, and, when the viewer says it
 * received each picture, its `FramePacer`; its own latest-wins slot drops the pictures that came meanwhile. Nothing
 * here queues or sends again.
 *
 * Each view keeps its own wire (the head's and part's headers, the part size) and its own limits; this file only packs
 * and assembles the bytes.
 */

/** The headers of a picture's messages: the head, given how many parts there are, and each part after it. */
export interface FrameHeaders {
  head(pieces: number): EngineMessage['header']
  part: EngineMessage['header']
}

/** A picture's bytes in parts of at most `partBytes`; a picture with no bytes is one empty part. */
export function frameParts(bytes: Uint8Array, partBytes: number): Uint8Array[] {
  if (!Number.isInteger(partBytes) || partBytes <= 0) throw new RangeError('partBytes must be a positive integer')
  const parts: Uint8Array[] = []
  for (let at = 0; at < bytes.length; at += partBytes) parts.push(bytes.subarray(at, at + partBytes))
  if (!parts.length) parts.push(new Uint8Array())
  return parts
}

/**
 * Sends one picture: the head with its first part, then each next part, all at once so nothing comes between them on
 * the stream. Returns how many parts it sent. The caller then awaits `channel.drained()` before its next picture.
 */
export function sendFrame(channel: Pick<Channel, 'send'>, bytes: Uint8Array, headers: FrameHeaders, partBytes: number): number {
  const parts = frameParts(bytes, partBytes)
  channel.send(headers.head(parts.length), [parts[0]!])
  for (const part of parts.slice(1)) channel.send(headers.part, [part])
  return parts.length
}

/** What a picture may take on the receiving side: how many parts its head may say, and how many bytes in all. */
export interface FrameAssemblyLimits {
  maxParts: number
  maxBytes: number
}

/** A whole picture: what its head said about it, and its bytes. */
export interface AssembledFrame<T> {
  meta: T
  bytes: Buffer
}

interface Assembling<T> {
  meta: T
  left: number
  bytes: number
  parts: Uint8Array[]
}

/**
 * One stream's pictures put back together, one at a time and within its limits. Only a whole picture comes out.
 *
 * A sender writes a picture's head and parts back to back (`sendFrame`), so any other message between them means the
 * picture is not whole: the receiver calls `reset` on every message that is not a part (an update without a picture
 * too), and when the stream ends or resets or access is revoked. A new head drops the picture before it as well. A
 * head or part without its bytes (a message with no binary part, unlike an empty one) drops the picture, as does a
 * head that says too many parts or parts that go over the bytes; the parts still to come complete nothing. A part
 * with no picture in progress is ignored.
 */
export class FrameAssembler<T> {
  private current?: Assembling<T>

  constructor(private readonly limits: FrameAssemblyLimits) {}

  /** A head: starts a picture of `pieces` parts, `first` its first; the whole picture when that is its only part. */
  start(meta: T, pieces: number, first: Uint8Array | undefined): AssembledFrame<T> | undefined {
    this.current = undefined
    if (!Number.isInteger(pieces) || pieces < 1 || pieces > this.limits.maxParts) return undefined
    if (!first) return undefined
    this.current = { meta, left: pieces, bytes: 0, parts: [] }
    return this.add(first)
  }

  /** The next part of the picture in progress; the whole picture with its last part. */
  push(part: Uint8Array | undefined): AssembledFrame<T> | undefined {
    if (!this.current) return undefined
    if (!part) {
      this.current = undefined
      return undefined
    }
    return this.add(part)
  }

  /** Drops the picture in progress, if any. */
  reset(): void {
    this.current = undefined
  }

  /** Whether a picture is in progress. */
  get assembling(): boolean {
    return this.current !== undefined
  }

  private add(part: Uint8Array): AssembledFrame<T> | undefined {
    const current = this.current!
    current.bytes += part.byteLength
    if (current.bytes > this.limits.maxBytes) {
      this.current = undefined
      return undefined
    }
    current.parts.push(part)
    current.left -= 1
    if (current.left > 0) return undefined
    this.current = undefined
    return { meta: current.meta, bytes: Buffer.concat(current.parts.map((each) => Buffer.from(each.buffer, each.byteOffset, each.byteLength))) }
  }
}

/** The most pictures a view keeps on their way to its viewer at once, on a link fast enough for them. */
export const VIEW_MAX_IN_FLIGHT = 6
/** A picture the viewer has not said it received after this long no longer holds a place (the link is slow). */
export const VIEW_ACK_TIMEOUT_MS = 2_000
/** While the link is slow, one picture in this many goes beside another, to learn whether it is fast again. */
export const VIEW_PROBE_EVERY = 8
/** How long the shortest round trip is remembered for: a route that changed is learned again after it. */
const MIN_RTT_WINDOW_MS = 10_000
/** The fewest round trips kept for the shortest one, whatever their age. */
const MIN_RTT_SAMPLES = 64

export interface FramePacerOptions {
  /** The view's rate: a picture that waits more than half its interval behind another means the link is slow. */
  fps: number
  maxInFlight?: number
  ackTimeoutMs?: number
  now?(): number
}

/**
 * How many pictures of one view may be on their way at once, from the viewer's word that each arrived (`ack`).
 *
 * Each picture's round trip is measured from its send to its ack, and the shortest recent one is the link's own delay
 * (with a picture's own transfer in it). A picture sent while another was still on its way shows the link: what its
 * trip takes beyond the shortest is the time it waited behind the others.
 *
 * - While such pictures hardly wait (under a quarter of a picture's interval), one more may go at once, up to what the
 *   round trip holds at the view's rate and one more (at most `maxInFlight`): a long round trip no longer caps the rate
 *   at one picture per trip.
 * - Once they wait over half an interval, the link carries less than that: one fewer goes, down to one. A link too
 *   slow for two keeps one on its way, so none waits in the link, and the producer's latest-wins slot keeps only the
 *   newest. Then one picture in `VIEW_PROBE_EVERY` goes beside another, to learn whether it is fast again.
 *
 * The first picture goes alone and the second beside it, so the link is learned at once. Bounded: at most
 * `maxInFlight` pictures are remembered, and one never acked frees its place after `ackTimeoutMs` (back to one).
 */
export class FramePacer {
  private readonly inFlight = new Map<number, { at: number; timer: ReturnType<typeof setTimeout>; beside: boolean }>()
  private readonly samples: Array<{ at: number; rtt: number }> = []
  private readonly waiters: Array<() => void> = []
  private interval: number
  private minRtt = 0
  private excess = 0
  /** How many may be on their way, as the link has shown it carries them. */
  private limit = 1
  /** A picture may go beside the one on its way, to learn whether a slow link is fast again. */
  private probing = false
  /** Pictures acked alone since the last probe. */
  private alone = VIEW_PROBE_EVERY - 1
  private closed = false

  constructor(private readonly options: FramePacerOptions) {
    this.interval = 1_000 / Math.max(1, options.fps)
  }

  /** The view's rate changed (a renewal at another `fps`). */
  setFps(fps: number): void {
    this.interval = 1_000 / Math.max(1, fps)
  }

  /** How many pictures may be on their way now. */
  get window(): number {
    if (this.probing) return 2
    return Math.min(this.limit, this.target())
  }

  /** As many as the round trip holds at the view's rate, and one more: at least 2, at most `maxInFlight`. */
  private target(): number {
    return Math.min(this.options.maxInFlight ?? VIEW_MAX_IN_FLIGHT, Math.max(2, Math.ceil(this.minRtt / this.interval) + 1))
  }

  /** Whether the link reads as slow now (one picture at a time). */
  get slowLink(): boolean {
    return this.limit === 1
  }

  /** Pictures sent and not acked yet. */
  get pending(): number {
    return this.inFlight.size
  }

  /** Picture `n` was sent now. */
  sent(n: number): void {
    if (this.closed) return
    const timer = setTimeout(() => {
      if (!this.inFlight.delete(n)) return
      // Never heard of: the link is too slow (or the picture was lost with its stream).
      this.limit = 1
      this.probing = false
      this.alone = 0
      this.wake()
    }, this.options.ackTimeoutMs ?? VIEW_ACK_TIMEOUT_MS)
    timer.unref?.()
    this.inFlight.set(n, { at: this.now(), timer, beside: this.inFlight.size > 0 })
  }

  /** The viewer received picture `n`; an ack of a picture not waiting (late, or never sent) changes nothing. */
  acked(n: number): void {
    const sent = this.inFlight.get(n)
    if (!sent) return
    clearTimeout(sent.timer)
    this.inFlight.delete(n)
    const now = this.now()
    const rtt = Math.max(0, now - sent.at)
    this.samples.push({ at: now, rtt })
    while (this.samples.length > MIN_RTT_SAMPLES && now - this.samples[0]!.at > MIN_RTT_WINDOW_MS) this.samples.shift()
    if (this.samples.length > MIN_RTT_SAMPLES * 4) this.samples.splice(0, this.samples.length - MIN_RTT_SAMPLES * 4)
    this.minRtt = Math.min(...this.samples.map((sample) => sample.rtt))
    if (sent.beside) {
      const waited = rtt - this.minRtt
      if (this.probing) {
        // The probe: two at once only if it hardly waited.
        this.probing = false
        this.alone = 0
        if (waited < this.interval / 4) {
          this.limit = 2
          this.excess = waited
        }
      } else {
        this.excess = this.excess * 0.6 + waited * 0.4
        if (waited > this.interval / 2 && this.excess > this.interval / 2) {
          this.limit = Math.max(1, this.limit - 1)
          // The next change needs its own evidence.
          this.excess = this.interval / 4
          this.alone = 0
        } else if (waited < this.interval / 4 && this.excess < this.interval / 4) this.limit = Math.min(this.target(), this.limit + 1)
      }
    } else if (this.limit === 1 && !this.probing && ++this.alone >= VIEW_PROBE_EVERY) this.probing = true
    this.wake()
  }

  /** Settles once another picture may go (or the pacer closed). */
  ready(): Promise<void> {
    if (this.closed || this.inFlight.size < this.window) return Promise.resolve()
    return new Promise((resolve) => this.waiters.push(resolve))
  }

  /** The view ended: nothing waits any more, and nothing is remembered. */
  close(): void {
    this.closed = true
    for (const sent of this.inFlight.values()) clearTimeout(sent.timer)
    this.inFlight.clear()
    this.wake()
  }

  private wake(): void {
    while (this.waiters.length && (this.closed || this.inFlight.size < this.window)) this.waiters.shift()!()
  }

  private now(): number {
    return this.options.now?.() ?? Date.now()
  }
}

/**
 * The owner's side of one view's pictures: each numbered on its stream (`n`, in its head), sent in parts, and the next
 * held back until the stream took this one (`drained`) and, once the viewer said it acks (`pace`), until the pacer lets
 * another go. An older viewer never says it: its pictures go one after the other under the stream's credit alone.
 */
export class ViewSender {
  private sent = 0
  private pacer?: FramePacer

  constructor(
    private readonly channel: Pick<Channel, 'send' | 'drained'>,
    private readonly partBytes: number,
    private readonly pacerOptions: Omit<FramePacerOptions, 'fps'> = {}
  ) {}

  /** The viewer acks each picture: from now on they are paced by its acks, at `fps`. */
  pace(fps: number): void {
    if (this.pacer) this.pacer.setFps(fps)
    else this.pacer = new FramePacer({ ...this.pacerOptions, fps })
  }

  get paced(): boolean {
    return this.pacer !== undefined
  }

  /** The viewer's ack of picture `n`. */
  ack(n: unknown): void {
    if (typeof n === 'number' && Number.isSafeInteger(n)) this.pacer?.acked(n)
  }

  /** Sends one picture; settles once the next may go. */
  async picture(bytes: Uint8Array, head: (pieces: number, n: number) => EngineMessage['header'], part: EngineMessage['header']): Promise<void> {
    const n = ++this.sent
    sendFrame(this.channel, bytes, { head: (pieces) => head(pieces, n), part }, this.partBytes)
    this.pacer?.sent(n)
    await this.channel.drained()
    await this.pacer?.ready()
  }

  close(): void {
    this.pacer?.close()
  }
}
