/**
 * A recording on its way to the computer that turns it into text: it is sent while it is made, and the words come back
 * meanwhile. The phone app keeps a copy of this file (`src/connection/recordingSender.ts`), so both do the same when a
 * link breaks. See `speech.listen` and `speech.upload` in `speechRelay.ts`.
 *
 * The device with the microphone keeps all of the sound until it has the text. When the link breaks, the same call is
 * made again until it gets through; the computer says how much of the sound it holds and the rest follows, from the
 * start if it holds none. After a stop it gives up once the link was away for `PATIENCE_MS`. `finish` can then be
 * called again: it sends everything anew, under the same name, so the computer knows whose recording it is. Never after a
 * final no (`RecordingPort.final`), so what one person said does not
 * go out as another's.
 */

/** All the words so far, `settled + open`, spaces included; `open` may still become other words. */
export interface SentWords {
  settled: string
  open: string
}

export interface RecordingPort {
  /** One call to the computer; resolves with its answer and throws for a refusal, as for a link that broke. */
  call(method: 'speech.listen' | 'speech.upload', params: Record<string, unknown>, options: { signal?: AbortSignal; onProgress?: (data: unknown) => void }): Promise<unknown>
  /** Whether `error` says the call did not get through or its answer was lost, so it is worth making again. */
  linkBroke(error: unknown): boolean
  /** Whether `error` says this recording may not go there any more: no access, or the device is somebody else's by now. */
  final(error: unknown): boolean
  encode(bytes: Uint8Array): string
}

/** Raw bytes of one piece: 48 KiB of base64, the most one request carries. */
const PIECE_BYTES = 36 * 1024
const RETRY_MS = 1_000
/** How long the link may be away after the stop before the wait for the text ends. */
export const PATIENCE_MS = 20_000

/** One try at the whole recording. */
interface Try {
  /** Bytes the computer holds. */
  sent: number
  /** The link broke since the computer said how much it holds; its service may have started again and hold none. */
  unsure: boolean
  text: Promise<string>
  failed: boolean
  /** It ended with a final no. */
  over: boolean
  stop: AbortController
}

export class RecordingSender {
  private sound = new Uint8Array(64 * 1024)
  private length = 0
  private stoppedAt: number | undefined
  /** The recording's name on the computer. */
  private readonly upload = `rec_${crypto.randomUUID()}`
  private current: Try
  /** The last call to throw away what the computer holds; nothing is sent before it ended. */
  private cleared: Promise<unknown> = Promise.resolve()
  /** Wakes the sending when there is something new to send. */
  private wake: () => void = () => undefined
  /** The length of the longest text shown before the computer had to start again: shorter ones wait until it is back there. */
  private shown = 0
  private catchUp = 0

  constructor(
    private readonly port: RecordingPort,
    private readonly params: { mimeType: string; model?: unknown },
    private readonly onWords: (words: SentWords) => void
  ) {
    this.current = this.start()
  }

  /** Bytes recorded so far. */
  get bytes(): number {
    return this.length
  }

  add(bytes: Uint8Array): void {
    if (this.length + bytes.length > this.sound.length) {
      const larger = new Uint8Array(Math.max(this.sound.length * 2, this.length + bytes.length))
      larger.set(this.sound.subarray(0, this.length))
      this.sound = larger
    }
    this.sound.set(bytes, this.length)
    this.length += bytes.length
    this.wake()
  }

  /** Nothing more is recorded: sends the rest and gives the text, or says again why it may not go. */
  finish(): Promise<string> {
    this.stoppedAt = Date.now()
    if (this.current.failed && !this.current.over) this.current = this.start(true)
    this.wake()
    return this.current.text
  }

  /** The recording is thrown away; nothing to do once its text is here. */
  cancel(): void {
    const { stop } = this.current
    if (stop.signal.aborted) return
    this.current.failed = true
    stop.abort()
    this.wake()
    this.cleared = this.clear().catch(() => undefined)
  }

  /** The computer throws away what it holds of the recording. */
  private clear(signal?: AbortSignal): Promise<unknown> {
    return this.port.call('speech.upload', { upload: this.upload, at: 0, data: '', cancel: true }, signal ? { signal } : {})
  }

  /** `again`: an earlier try ended, and the computer may still hold it and its answer. */
  private start(again = false): Try {
    this.catchUp = this.shown
    const stop = new AbortController()
    const next: Try = { sent: 0, unsure: false, failed: false, over: false, stop, text: Promise.resolve('') }
    const fail = (error: unknown): never => {
      next.failed = true
      next.over = this.port.final(error)
      stop.abort()
      this.wake()
      throw error
    }
    const ready = again ? this.cleared.then(() => this.through(stop.signal, () => this.clear(stop.signal))) : undefined
    const sending = ready ? ready.then(() => this.send(next)) : this.send(next)
    // The answer comes from the listening; a piece that is refused ends it too.
    next.text = Promise.race([ready ? ready.then(() => this.listen(next)) : this.listen(next), sending.then(() => new Promise<never>(() => undefined))]).then((text) => {
      stop.abort()
      return text
    }, fail)
    next.text.catch(() => undefined)
    return next
  }

  private async listen(next: Try): Promise<string> {
    const { stop } = next
    const ask = () => this.port.call('speech.listen', { upload: this.upload, ...this.params }, { signal: stop.signal, onProgress: (data) => this.show(data, stop.signal) })
    const answer = await this.through(stop.signal, ask, () => {
      next.unsure = true
      this.wake()
    })
    const { text } = answer as { text?: unknown }
    return typeof text === 'string' ? text : ''
  }

  private show(data: unknown, signal: AbortSignal): void {
    const { type, settled, open } = (data ?? {}) as { type?: unknown; settled?: unknown; open?: unknown }
    if (signal.aborted || type !== 'words' || typeof settled !== 'string' || typeof open !== 'string') return
    const length = settled.length + open.length
    if (length < this.catchUp) return
    this.catchUp = 0
    this.shown = length
    this.onWords({ settled, open })
  }

  /**
   * Sends what is waiting as soon as the piece before it is there, so a slow link makes larger pieces by itself. Goes on
   * until the text is here: a computer that let the recording go gets all of it again, also after the stop.
   */
  private async send(next: Try): Promise<void> {
    const { stop } = next
    let ended = false
    for (;;) {
      if (stop.signal.aborted) return
      if (next.sent === this.length && (this.stoppedAt === undefined || (ended && !next.unsure))) {
        await new Promise<void>((resolve) => { this.wake = resolve })
        continue
      }
      next.unsure = false
      const at = next.sent
      const piece = this.sound.slice(at, Math.min(this.length, at + PIECE_BYTES))
      const end = this.stoppedAt !== undefined && at + piece.length === this.length
      const params = { upload: this.upload, at, data: this.port.encode(piece), ...(end ? { end: true } : {}) }
      const { bytes } = await this.through(stop.signal, () => this.port.call('speech.upload', params, { signal: stop.signal })) as { bytes: number }
      // The computer holds less than it did: its service started again, so its words start again too.
      if (bytes < at) this.catchUp = this.shown
      next.sent = Math.min(bytes, this.length)
      ended = end && next.sent === this.length
    }
  }

  /** Makes `call` until it gets through. A call that ran a while says the link was there meanwhile. */
  private async through(signal: AbortSignal, call: () => Promise<unknown>, broke?: () => void): Promise<unknown> {
    let away: number | undefined
    for (;;) {
      const started = Date.now()
      try {
        return await call()
      } catch (error) {
        if (signal.aborted || !this.port.linkBroke(error)) throw error
        broke?.()
        const now = Date.now()
        if (away === undefined || now - started > PATIENCE_MS) away = now
        if (this.stoppedAt !== undefined && now - Math.max(away, this.stoppedAt) >= PATIENCE_MS) throw error
        await new Promise((resolve) => setTimeout(resolve, RETRY_MS))
        if (signal.aborted) throw error
      }
    }
  }
}
