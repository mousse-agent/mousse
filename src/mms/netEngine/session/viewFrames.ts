import type { Channel } from './transport'
import type { EngineMessage } from './frame'

/**
 * Pictures on an engine stream, for any live view (a bot's browser today): one picture is a head message that carries
 * its first part and says how many parts it has, then one message for each further part. A message is at most
 * `maxMessageBytes`, so a picture is cut into parts under it.
 *
 * Backpressure is the producer's: after each picture it awaits `channel.drained()`, and its own latest-wins slot drops
 * the pictures that came meanwhile. Nothing here queues or sends again.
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
