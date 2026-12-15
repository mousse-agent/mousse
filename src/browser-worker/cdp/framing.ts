/**
 * Chromium --remote-debugging-pipe default framing: ASCIIZ (NUL-terminated JSON).
 * Confirmed against Chromium DevToolsPipeHandler ProtocolMode::kASCIIZ
 * (content/browser/devtools/devtools_pipe_handler.cc). CBOR mode is not used.
 */

export const CDP_MAX_MESSAGE_BYTES = 16 * 1024 * 1024

export class CdpFrameTooLargeError extends Error {
  constructor(size: number) {
    super(`CDP message size ${size} exceeds max ${CDP_MAX_MESSAGE_BYTES}`)
    this.name = 'CdpFrameTooLargeError'
  }
}

export class CdpFrameDecodeError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'CdpFrameDecodeError'
  }
}

export function encodeCdpMessage(value: unknown): Buffer {
  const body = Buffer.from(JSON.stringify(value), 'utf-8')
  if (body.length > CDP_MAX_MESSAGE_BYTES) throw new CdpFrameTooLargeError(body.length)
  return Buffer.concat([body, Buffer.from([0])])
}

/** A decoder's first buffer, and the size above which an emptied buffer is let go rather than kept. */
const INITIAL_CAPACITY = 64 * 1024

/**
 * Splits the pipe's bytes into CDP messages. The bytes wait in one buffer, between `start` (the next message) and
 * `end`; `scan` is how far the search for a message's NUL has gone, so each byte is searched once. A message is read
 * where it lies, without a copy. The buffer grows by doubling, up to the most that may wait (one full message and its
 * NUL), and moves its waiting bytes to the front only when as many have been read before them as wait, so a
 * multi-megabyte message arriving in small chunks costs time in proportion to its size. A buffer grown past
 * `INITIAL_CAPACITY` is let go once what it held has been read, or swapped for a small one when little still waits.
 *
 * Limits, as before: at most `CDP_MAX_MESSAGE_BYTES + 1` bytes may wait, complete messages not yet read included
 * (more clears everything and throws); a message without its NUL that already has more than `CDP_MAX_MESSAGE_BYTES`
 * waiting clears everything and throws when read; a message of exactly `CDP_MAX_MESSAGE_BYTES` is read.
 */
export class CdpAsciiDecoder {
  private buffer = Buffer.alloc(0)
  private start = 0
  private end = 0
  private scan = 0

  push(chunk: Buffer): void {
    if (!chunk.length) return
    const waiting = this.end - this.start
    if (waiting + chunk.length > CDP_MAX_MESSAGE_BYTES + 1) {
      this.reset()
      throw new CdpFrameTooLargeError(CDP_MAX_MESSAGE_BYTES + 1)
    }
    if (this.buffer.length - this.end < chunk.length) this.makeRoom(waiting, waiting + chunk.length)
    chunk.copy(this.buffer, this.end)
    this.end += chunk.length
  }

  shift(): unknown | null {
    const idx = this.end > this.scan ? this.buffer.subarray(0, this.end).indexOf(0, this.scan) : -1
    if (idx < 0) {
      this.scan = this.end
      const waiting = this.end - this.start
      if (waiting > CDP_MAX_MESSAGE_BYTES) {
        this.reset()
        throw new CdpFrameTooLargeError(waiting)
      }
      return null
    }
    const body = this.buffer.subarray(this.start, idx)
    this.start = idx + 1
    this.scan = this.start
    let text: string | undefined
    if (body.length <= CDP_MAX_MESSAGE_BYTES) text = body.toString('utf-8')
    // Read: the buffer starts over, and one grown for a large message is let go (or, with a little still waiting, swapped
    // for a small one).
    if (this.start === this.end) this.release()
    else if (this.buffer.length > INITIAL_CAPACITY && this.end - this.start <= INITIAL_CAPACITY / 4) this.shrink()
    if (text === undefined) throw new CdpFrameTooLargeError(body.length)
    try {
      return JSON.parse(text)
    } catch {
      throw new CdpFrameDecodeError('Malformed CDP JSON message')
    }
  }

  /** Room for `needed` waiting bytes: the waiting ones move to the front when that is cheap enough, or the buffer grows. */
  private makeRoom(waiting: number, needed: number): void {
    if (needed <= this.buffer.length && this.start >= waiting) {
      this.buffer.copy(this.buffer, 0, this.start, this.end)
    } else {
      const capacity = Math.min(CDP_MAX_MESSAGE_BYTES + 1, Math.max(needed, INITIAL_CAPACITY, this.buffer.length * 2))
      const next = Buffer.allocUnsafe(capacity)
      this.buffer.copy(next, 0, this.start, this.end)
      this.buffer = next
    }
    this.scan -= this.start
    this.start = 0
    this.end = waiting
  }

  private shrink(): void {
    const next = Buffer.allocUnsafe(INITIAL_CAPACITY)
    this.buffer.copy(next, 0, this.start, this.end)
    this.buffer = next
    this.scan -= this.start
    this.end -= this.start
    this.start = 0
  }

  private release(): void {
    this.start = 0
    this.end = 0
    this.scan = 0
    if (this.buffer.length > INITIAL_CAPACITY) this.buffer = Buffer.alloc(0)
  }

  shiftAll(): unknown[] {
    const out: unknown[] = []
    for (;;) {
      const next = this.shift()
      if (next === null) break
      out.push(next)
    }
    return out
  }

  reset(): void {
    this.buffer = Buffer.alloc(0)
    this.start = 0
    this.end = 0
    this.scan = 0
  }

  get pendingBytes(): number {
    return this.end - this.start
  }
}
