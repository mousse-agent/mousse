import { randomBytes } from 'node:crypto'
import {
  PHONE_SPEECH_MAX_JOBS,
  PHONE_SPEECH_MAX_RECORDING_BYTES,
  PHONE_SPEECH_MAX_UPLOADS,
  PHONE_SPEECH_STREAM_IDLE_MS,
  PHONE_SPEECH_UPLOAD_TTL_MS,
  SPEECH_HOST_FRESH_MS,
  SPEECH_HOST_WAIT_MS,
  SPEECH_JOB_TAKE_TIMEOUT_MS,
  type PhoneSpeechErrorCode,
  type PhoneSpeechKind,
  type PhoneSpeechRefusal,
  type SpeechAudioAnswer,
  type SpeechJobCaller,
  type SpeechJobInput,
  type SpeechJobNotice,
  type SpeechJobOp
} from '../../shared/speechRelay'

/** The parts of the Net clock the relay uses; tests pass a manual one. */
export interface SpeechRelayClock {
  now(): number
  setTimeout(callback: () => void, ms: number): { cancel(): void }
}

export function refusal(code: PhoneSpeechErrorCode, error: string): PhoneSpeechRefusal {
  return { ok: false, code, error }
}

export const NO_HOST_MESSAGE =
  'Mousse is not open on this computer. Open it there to use its speech models from your phone.'

interface Job {
  notice: SpeechJobNotice
  params: Record<string, unknown>
  audio?: Buffer
  from?: SpeechJobCaller
  /** Connection of the window working on it, once taken. */
  host?: string
  /** Windows already told about it; each hears of a job once. */
  announced: Set<string>
  progress(data: unknown): void | Promise<void>
  settle(value: unknown): void
  takeTimer?: { cancel(): void }
  /** A `listen` job: the recording it reads while the phone sends it. */
  upload?: Upload
}

interface Waiter {
  resolve(value: SpeechWaitResult): void
  timer: { cancel(): void }
}

interface Upload {
  node: string
  parts: Buffer[]
  bytes: number
  expiry: { cancel(): void }
  /** A window transcribing the recording while it arrives. */
  stream?: Stream
}

/**
 * A `listen` job a window runs on a recording while the phone still sends it, so that when the phone asks for the
 * text only the end of it is left to transcribe.
 */
interface Stream {
  job: string
  /** The model the recording's first piece named (`modelKey`); the window's own choice when it named none. */
  model: string
  /** The window's answer, or a refusal once the job ended without one. */
  answer: Promise<unknown>
  settled: boolean
  /** Pieces in the whole recording, once the phone asked for the text; until then the window waits for more. */
  parts?: number
  /** Where the window's progress goes once the phone asked for the text. */
  sink?: (data: unknown) => void | Promise<void>
  /** Windows waiting for the next piece. */
  readers: Set<() => void>
  idle: { cancel(): void }
  cancel(): void
}

export interface SpeechWaitResult {
  jobs: SpeechJobNotice[]
  /** Jobs this window took whose phone request ended; stop working on them. */
  cancelled: string[]
}

export interface SpeechSubmitOptions {
  signal: AbortSignal
  /** Sends interim data to the phone; rejects when it could not be sent. */
  progress(data: unknown): void | Promise<void>
  audio?: Buffer
  /** The device that asked, for the window to tell a phone from another computer. */
  from?: SpeechJobCaller
}

const EMPTY_WAIT: SpeechWaitResult = { jobs: [], cancelled: [] }

/**
 * Hands phone speech requests to an open Mousse window of the same profile and carries the
 * window's answers back. The window long-polls `wait`, claims a job with `take`, streams
 * `progress` and ends it with `finish`. A phone request settles with the window's answer, or with
 * a refusal when no window is open, none picks the job up in time, or the window closes.
 */
export class SpeechRelay {
  private readonly jobs = new Map<string, Job>()
  private readonly waiters = new Map<string, Waiter>()
  private readonly cancelNotices = new Map<string, Set<string>>()
  private readonly uploads = new Map<string, Upload>()
  private lastWaitAt = Number.NEGATIVE_INFINITY
  private ended = false

  constructor(private readonly clock: SpeechRelayClock) {}

  /** True while a window waits for work or waited moments ago. */
  hostAttached(): boolean {
    return this.waiters.size > 0 || this.clock.now() - this.lastWaitAt < SPEECH_HOST_FRESH_MS
  }

  /** Runs one request in a window; resolves with the window's answer or a refusal. Never rejects. */
  submit(
    op: SpeechJobOp,
    kind: PhoneSpeechKind,
    params: Record<string, unknown>,
    options: SpeechSubmitOptions
  ): Promise<unknown> {
    return this.start(op, kind, params, options).answer
  }

  /** `submit`, with the job's id when a window may take it (none for a request refused at once). */
  private start(
    op: SpeechJobOp,
    kind: PhoneSpeechKind,
    params: Record<string, unknown>,
    options: SpeechSubmitOptions,
    upload?: Upload
  ): { id?: string; answer: Promise<unknown> } {
    if (options.signal.aborted)
      return { answer: Promise.resolve(refusal('failed', 'The request was cancelled.')) }
    if (this.jobs.size >= PHONE_SPEECH_MAX_JOBS)
      return {
        answer: Promise.resolve(
          refusal('busy', 'The computer is busy with other speech requests. Try again in a moment.')
        )
      }
    if (!this.hostAttached()) return { answer: Promise.resolve(refusal('no_host', NO_HOST_MESSAGE)) }
    const id = `sj_${randomBytes(12).toString('base64url')}`
    const answer = new Promise<unknown>((resolve) => {
      const onAbort = (): void => {
        const current = this.jobs.get(id)
        if (!current) return
        if (current.host) this.notifyCancel(current.host, id)
        current.settle(refusal('failed', 'The request was cancelled.'))
      }
      const job: Job = {
        notice: { id, op, kind },
        params,
        announced: new Set(),
        ...(options.audio ? { audio: options.audio } : {}),
        ...(options.from ? { from: options.from } : {}),
        ...(upload ? { upload } : {}),
        progress: options.progress,
        settle: (value) => {
          if (this.jobs.get(id) !== job) return
          this.jobs.delete(id)
          job.takeTimer?.cancel()
          options.signal.removeEventListener('abort', onAbort)
          resolve(value)
        }
      }
      this.jobs.set(id, job)
      job.takeTimer = this.clock.setTimeout(() => {
        if (!job.host) job.settle(refusal('no_host', NO_HOST_MESSAGE))
      }, SPEECH_JOB_TAKE_TIMEOUT_MS)
      options.signal.addEventListener('abort', onAbort, { once: true })
      this.wakeAll()
    })
    return { id, answer }
  }

  // -------------------------------------------------------------------------------------------
  // Window side
  // -------------------------------------------------------------------------------------------

  /** Resolves with queued jobs and cancellations at once, or when one arrives, or after a while. */
  wait(connection: string): Promise<SpeechWaitResult> {
    // A wait admitted before the profile shut down may only reach here afterwards.
    if (this.ended) return Promise.resolve(EMPTY_WAIT)
    this.lastWaitAt = this.clock.now()
    this.waiters.get(connection)?.resolve(EMPTY_WAIT)
    const ready = this.collect(connection)
    if (ready.jobs.length || ready.cancelled.length) return Promise.resolve(ready)
    return new Promise((resolve) => {
      const waiter: Waiter = {
        timer: this.clock.setTimeout(() => waiter.resolve(EMPTY_WAIT), SPEECH_HOST_WAIT_MS),
        resolve: (value) => {
          if (this.waiters.get(connection) !== waiter) return
          this.waiters.delete(connection)
          waiter.timer.cancel()
          this.lastWaitAt = this.clock.now()
          resolve(value)
        }
      }
      this.waiters.set(connection, waiter)
    })
  }

  /** Claims a queued job for this window; null when another window took it or it ended. */
  take(connection: string, id: string): SpeechJobInput | null {
    const job = this.jobs.get(id)
    if (!job || job.host) return null
    job.host = connection
    job.takeTimer?.cancel()
    return {
      ...job.notice,
      params: job.params,
      ...(job.from ? { from: job.from } : {}),
      ...(job.audio ? { audioBase64: job.audio.toString('base64') } : {})
    }
  }

  /**
   * Forwards progress to the phone and answers once it is sent, so the window sends the next piece
   * at the pace of the link. `active: false` tells the window to stop; that includes a piece the
   * phone link could not take, which also ends the request.
   */
  async progress(connection: string, id: string, data: unknown): Promise<{ active: boolean }> {
    const job = this.jobs.get(id)
    if (!job || job.host !== connection) return { active: false }
    try {
      await job.progress(data)
    } catch {
      job.settle(refusal('failed', 'The phone could not receive the result.'))
      return { active: false }
    }
    return { active: this.jobs.get(id) === job }
  }

  finish(connection: string, id: string, result: unknown): void {
    const job = this.jobs.get(id)
    if (job && job.host === connection) job.settle(result)
  }

  /** A window's connection closed: its wait ends and the jobs it took fail. */
  connectionClosed(connection: string): void {
    this.waiters.get(connection)?.resolve(EMPTY_WAIT)
    this.cancelNotices.delete(connection)
    for (const job of [...this.jobs.values()]) {
      if (job.host === connection)
        job.settle(refusal('failed', 'Mousse on the computer stopped before it finished.'))
    }
  }

  // -------------------------------------------------------------------------------------------
  // Recordings
  // -------------------------------------------------------------------------------------------

  /**
   * Adds piece `index` of a recording. A piece sent again is accepted again without change. The first piece also
   * hands the recording to a window as a `listen` job, which transcribes it while the rest arrives; `from` is the
   * device that sends it, `model` the model it names.
   */
  appendUpload(
    node: string,
    upload: string,
    index: number,
    data: Buffer,
    from?: SpeechJobCaller,
    model?: unknown
  ): { ok: true; bytes: number } | PhoneSpeechRefusal {
    const key = uploadKey(node, upload)
    let entry = this.uploads.get(key)
    if (!entry) {
      if (index !== 0)
        return refusal('invalid', 'This recording is no longer on the computer. Record it again.')
      if ([...this.uploads.values()].filter((value) => value.node === node).length >= PHONE_SPEECH_MAX_UPLOADS)
        return refusal('busy', 'Too many recordings are being sent at once.')
      entry = { node, parts: [], bytes: 0, expiry: { cancel: () => undefined } }
      this.uploads.set(key, entry)
    }
    if (index < entry.parts.length) return { ok: true, bytes: entry.bytes }
    if (index > entry.parts.length)
      return refusal('invalid', 'A piece of the recording went missing. Record it again.')
    if (entry.bytes + data.byteLength > PHONE_SPEECH_MAX_RECORDING_BYTES) {
      this.dropUpload(node, upload)
      return refusal('invalid', 'The recording is too long. Record a shorter message.')
    }
    entry.parts.push(data)
    entry.bytes += data.byteLength
    this.touchUpload(key, entry)
    if (index === 0) this.listen(entry, from, model)
    else if (entry.stream) this.heard(entry.stream)
    return { ok: true, bytes: entry.bytes }
  }

  /**
   * Pieces of a `listen` job's recording from `from` on, at once when there are any, else when the next arrives or
   * after a while (none, not at the end). `end` says the window has every piece: the phone asked for the text.
   */
  audio(connection: string, id: string, from: number): Promise<SpeechAudioAnswer> {
    const job = this.jobs.get(id)
    const entry = job?.upload
    const stream = entry?.stream
    if (!job || job.host !== connection || !entry || !stream || stream.job !== id)
      return Promise.resolve({ pieces: [], end: true })
    const ready = (): SpeechAudioAnswer | null => {
      if (stream.settled) return { pieces: [], end: true }
      const pieces = entry.parts.slice(from).map((piece) => piece.toString('base64'))
      const end = stream.parts !== undefined && from + pieces.length >= stream.parts
      return pieces.length || end ? { pieces, end } : null
    }
    const now = ready()
    if (now) return Promise.resolve(now)
    return new Promise((resolve) => {
      const timer = this.clock.setTimeout(() => done({ pieces: [], end: false }), SPEECH_HOST_WAIT_MS)
      const wake = (): void => {
        const answer = ready()
        if (answer) done(answer)
      }
      const done = (answer: SpeechAudioAnswer): void => {
        timer.cancel()
        stream.readers.delete(wake)
        resolve(answer)
      }
      stream.readers.add(wake)
    })
  }

  /**
   * The text of a recording a window transcribed while it arrived, once the phone asks for it with `parts` pieces:
   * the window gets the last pieces and finishes. Null when no window did (none was open, the model takes whole
   * recordings, that job failed or was stopped, or it listens with another model than the request names): the caller
   * transcribes the whole recording then. A cancelled request answers as cancelled.
   */
  async listened(
    node: string,
    upload: string,
    parts: number,
    options: { signal: AbortSignal; progress(data: unknown): void | Promise<void>; model?: unknown }
  ): Promise<unknown> {
    const stream = this.uploads.get(uploadKey(node, upload))?.stream
    if (!stream || stream.settled) return null
    if (stream.model !== modelKey(options.model)) {
      stream.cancel()
      return null
    }
    stream.parts = parts
    stream.sink = options.progress
    stream.idle.cancel()
    this.heard(stream)
    const cancel = (): void => stream.cancel()
    options.signal.addEventListener('abort', cancel, { once: true })
    try {
      const answer = await stream.answer
      if (options.signal.aborted) return refusal('failed', 'The request was cancelled.')
      const ok = !!answer && typeof answer === 'object' && (answer as { ok?: unknown }).ok === true
      return ok ? answer : null
    } finally {
      options.signal.removeEventListener('abort', cancel)
    }
  }

  /** Starts a window's `listen` job on a recording whose first piece just came. */
  private listen(entry: Upload, from: SpeechJobCaller | undefined, model: unknown): void {
    const controller = new AbortController()
    let stream: Stream | undefined
    const started = this.start(
      'listen',
      'dictation',
      model === undefined ? {} : { model },
      {
        signal: controller.signal,
        // Partial text goes to the phone only once it asked for the text.
        progress: (data) => stream?.sink?.(data),
        ...(from ? { from } : {})
      },
      entry
    )
    if (!started.id) return
    const current: Stream = {
      job: started.id,
      model: modelKey(model),
      answer: started.answer,
      settled: false,
      readers: new Set(),
      idle: { cancel: () => undefined },
      cancel: () => controller.abort()
    }
    stream = current
    entry.stream = current
    this.heard(current)
    void started.answer.then(() => {
      current.settled = true
      current.idle.cancel()
      for (const wake of [...current.readers]) wake()
    })
  }

  /** A piece came, or the phone asked for the text: waiting windows read on, and a stalled stream is stopped later. */
  private heard(stream: Stream): void {
    for (const wake of [...stream.readers]) wake()
    stream.idle.cancel()
    if (stream.parts === undefined && !stream.settled)
      stream.idle = this.clock.setTimeout(() => stream.cancel(), PHONE_SPEECH_STREAM_IDLE_MS)
  }

  /** The whole recording when exactly `parts` pieces arrived. */
  recording(node: string, upload: string, parts: number): Buffer | PhoneSpeechRefusal {
    const key = uploadKey(node, upload)
    const entry = this.uploads.get(key)
    if (!entry)
      return refusal('invalid', 'This recording is no longer on the computer. Record it again.')
    if (entry.parts.length !== parts)
      return refusal('invalid', 'The recording did not arrive completely. Record it again.')
    if (entry.bytes === 0) return refusal('invalid', 'The recording is empty.')
    this.touchUpload(key, entry)
    return Buffer.concat(entry.parts)
  }

  dropUpload(node: string, upload: string): void {
    const key = uploadKey(node, upload)
    const entry = this.uploads.get(key)
    if (!entry) return
    this.uploads.delete(key)
    this.forget(entry)
  }

  /** Ends the relay for the rest of the profile's life: open and later waits return at once. */
  shutdown(): void {
    this.ended = true
    this.close()
  }

  /** Releases windows and settles jobs. Net disable uses this and may serve again later. */
  close(): void {
    for (const waiter of [...this.waiters.values()]) waiter.resolve(EMPTY_WAIT)
    for (const job of [...this.jobs.values()])
      job.settle(refusal('failed', 'Mousse on the computer is shutting down.'))
    const entries = [...this.uploads.values()]
    this.uploads.clear()
    for (const entry of entries) this.forget(entry)
  }

  private touchUpload(key: string, entry: Upload): void {
    entry.expiry.cancel()
    entry.expiry = this.clock.setTimeout(() => {
      if (this.uploads.get(key) !== entry) return
      this.uploads.delete(key)
      this.forget(entry)
    }, PHONE_SPEECH_UPLOAD_TTL_MS)
  }

  /** A recording left the computer: its timers stop and a window still listening to it stops too. */
  private forget(entry: Upload): void {
    entry.expiry.cancel()
    entry.stream?.idle.cancel()
    entry.stream?.cancel()
  }

  private collect(connection: string): SpeechWaitResult {
    const jobs: SpeechJobNotice[] = []
    for (const job of this.jobs.values()) {
      if (job.host || job.announced.has(connection)) continue
      job.announced.add(connection)
      jobs.push(job.notice)
    }
    const cancelled = [...(this.cancelNotices.get(connection) ?? [])]
    this.cancelNotices.delete(connection)
    return { jobs, cancelled }
  }

  private notifyCancel(connection: string, id: string): void {
    const set = this.cancelNotices.get(connection) ?? new Set<string>()
    set.add(id)
    this.cancelNotices.set(connection, set)
    this.waiters.get(connection)?.resolve(this.collect(connection))
  }

  private wakeAll(): void {
    for (const [connection, waiter] of [...this.waiters]) waiter.resolve(this.collect(connection))
  }
}

/** Tells two named models apart, whatever order their fields came in; empty for none named. */
function modelKey(model: unknown): string {
  if (!model || typeof model !== 'object') return ''
  const { source, providerId, modelId } = model as Record<string, unknown>
  return JSON.stringify([source, providerId ?? null, modelId])
}

function uploadKey(node: string, upload: string): string {
  return `${node}\u0000${upload}`
}
