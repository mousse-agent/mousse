import { randomBytes } from 'node:crypto'
import {
  PHONE_SPEECH_IDLE_MS,
  PHONE_SPEECH_MAX_JOBS,
  PHONE_SPEECH_MAX_UNREAD_BYTES,
  PHONE_SPEECH_MAX_UPLOADS,
  PHONE_SPEECH_UNREAD_WAIT_MS,
  PHONE_SPEECH_WORK_MS,
  SPEECH_HOST_FRESH_MS,
  SPEECH_HOST_WAIT_MS,
  SPEECH_JOB_TAKE_TIMEOUT_MS,
  type PhoneSpeechErrorCode,
  type PhoneSpeechKind,
  type PhoneSpeechRefusal,
  type PhoneSpeechUploaded,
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
  from?: SpeechJobCaller
  /** Connection of the window working on it, once taken. */
  host?: string
  /** Windows already told about it; each hears of a job once. */
  announced: Set<string>
  progress(data: unknown): void | Promise<void>
  settle(value: unknown): void
  takeTimer?: { cancel(): void }
  /** A `listen` job: the recording it reads while the other device sends it. */
  recording?: Recording
}

interface Waiter {
  resolve(value: SpeechWaitResult): void
  timer: { cancel(): void }
}

/**
 * A recording another device sends while it is made, and the window's `listen` job on it. It belongs to neither the
 * call that asks for its words nor the link that call came over: when the link breaks, the window goes on, and the
 * device asks again under the same name and goes on from the sound that is here.
 */
interface Recording {
  key: string
  node: string
  /** Sound the window has not read yet; `read` counts the pieces it has, which are let go. */
  parts: Buffer[]
  read: number
  /** Bytes that came, from the recording's start. */
  bytes: number
  /** The device said this is all of it. */
  end: boolean
  /** See `SpeechSubmitOptions`, of the call that started the work. */
  stillMay?: () => boolean
  as?: (data: unknown) => unknown
  /** The window's work; absent until the words are asked for. */
  job?: { answer: Promise<unknown>; stop(): void }
  /** The job ended, or the recording was let go: nothing reads it any more. */
  settled: boolean
  /** The last progress, for a device that asks again. */
  words?: unknown
  /** The call that waits for the words now. */
  listener?: { progress(data: unknown): void | Promise<void>; left: Promise<unknown>; leave(): void }
  /** Windows waiting for more sound, and pieces waiting for the window to read what is here. */
  waiting: Set<() => void>
  idle: { cancel(): void }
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
  /** The device that asked, for the window to tell a phone from another computer. */
  from?: SpeechJobCaller
  /** A recording: whether the device may still have what the window makes of it. Asked before all it is sent. */
  stillMay?(): boolean
  /** A recording: what the device gets of something the window made of it, asked as it is sent and as it is sent again. */
  as?(data: unknown): unknown
}

const EMPTY_WAIT: SpeechWaitResult = { jobs: [], cancelled: [] }
const NOT_ITS_ANY_MORE = 'This recording was stopped, because whose device this is has changed. Say it again.'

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
  private readonly recordings = new Map<string, Recording>()
  private lastWaitAt: number
  private ended = false

  constructor(private readonly clock: SpeechRelayClock) {
    // A service that just started: a window that was open comes back in a moment.
    this.lastWaitAt = clock.now()
  }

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
    recording?: Recording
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
        ...(options.from ? { from: options.from } : {}),
        ...(recording ? { recording } : {}),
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
      ...(job.from ? { from: job.from } : {})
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
   * Turns the recording `upload` into text while `node` sends it: a window's words go to `options.progress` as they
   * come, and its text is the answer. Asked again under the same name (the link broke), the new call gets the words so
   * far and goes on; the call before it ends. A link that breaks does not end a call here: `options.signal` does when the
   * device loses its access, and the recording goes with it.
   */
  async listen(
    node: string,
    upload: string,
    params: Record<string, unknown>,
    options: SpeechSubmitOptions
  ): Promise<unknown> {
    const key = uploadKey(node, upload)
    const recording = this.recordings.get(key) ?? this.startRecording(key, node)
    if (!recording) return refusal('busy', 'Too many recordings are being sent at once.')
    if (this.lost(recording)) return refusal('failed', NOT_ITS_ANY_MORE)
    recording.listener?.leave()
    let leave: () => void = () => undefined
    const left = new Promise<PhoneSpeechRefusal>((resolve) => {
      leave = () => resolve(refusal('failed', 'The request was replaced by a newer one.'))
    })
    const listener = (recording.listener = { progress: options.progress, left, leave })
    if (!recording.job) {
      recording.stillMay = options.stillMay
      recording.as = options.as
      recording.job = this.hear(recording, params, options.from)
    }
    if (recording.words) void Promise.resolve(listener.progress(this.sent(recording, recording.words))).catch(() => undefined)
    this.touch(recording)
    const cancel = (): void => {
      if (recording.listener === listener) this.dropUpload(recording)
    }
    options.signal.addEventListener('abort', cancel, { once: true })
    try {
      const answer = await Promise.race([recording.job.answer, left])
      return this.lost(recording) ? refusal('failed', NOT_ITS_ANY_MORE) : answer && this.sent(recording, answer)
    } finally {
      options.signal.removeEventListener('abort', cancel)
    }
  }

  /**
   * Adds sound that starts at byte `at` of a recording, and answers how much of it is here. What came before is
   * accepted again without change; sound after a gap is not taken, so the sender goes on from the answer. The answer
   * waits a little while the window has too much left to read, and never so long that the link seems broken.
   */
  async appendUpload(
    node: string,
    upload: string,
    at: number,
    data: Buffer,
    end: boolean
  ): Promise<PhoneSpeechUploaded | PhoneSpeechRefusal> {
    const key = uploadKey(node, upload)
    const known = this.recordings.get(key)
    // Nothing is held for a recording whose start is not here.
    if (!known && at > 0) return { ok: true, bytes: 0 }
    const recording = known ?? this.startRecording(key, node)
    if (!recording) return refusal('busy', 'Too many recordings are being sent at once.')
    if (at > recording.bytes) return { ok: true, bytes: recording.bytes }
    const fresh = data.subarray(recording.bytes - at)
    if (fresh.byteLength && !recording.end) {
      recording.bytes += fresh.byteLength
      if (!recording.settled) recording.parts.push(fresh)
    }
    if (end) recording.end = true
    this.touch(recording)
    this.wakeReaders(recording)
    let waited = false
    const timer = this.clock.setTimeout(() => {
      waited = true
      this.wakeReaders(recording)
    }, PHONE_SPEECH_UNREAD_WAIT_MS)
    while (!waited && !recording.settled && recording.parts.reduce((sum, part) => sum + part.byteLength, 0) > PHONE_SPEECH_MAX_UNREAD_BYTES)
      await new Promise<void>((resolve) => recording.waiting.add(resolve))
    timer.cancel()
    return { ok: true, bytes: recording.bytes }
  }

  /**
   * Pieces of a `listen` job's recording from `from` on, at once when there are any, else when the next arrives or
   * after a while (none, not at the end). The pieces before `from` are let go: the window has them.
   */
  audio(connection: string, id: string, from: number): Promise<SpeechAudioAnswer> {
    const job = this.jobs.get(id)
    const recording = job?.recording
    if (!job || job.host !== connection || !recording) return Promise.resolve({ pieces: [], end: true })
    const known = recording.parts.splice(0, Math.max(0, from - recording.read)).length
    recording.read += known
    if (known) this.wakeReaders(recording)
    const ready = (): SpeechAudioAnswer | null => {
      if (recording.settled) return { pieces: [], end: true }
      const pieces = recording.parts.map((piece) => piece.toString('base64'))
      return pieces.length || recording.end ? { pieces, end: recording.end } : null
    }
    const now = ready()
    if (now) return Promise.resolve(now)
    return new Promise((resolve) => {
      const timer = this.clock.setTimeout(() => done({ pieces: [], end: false }), SPEECH_HOST_WAIT_MS)
      const wake = (): void => {
        const answer = ready()
        if (answer) done(answer)
        else recording.waiting.add(wake)
      }
      const done = (answer: SpeechAudioAnswer): void => {
        timer.cancel()
        recording.waiting.delete(wake)
        resolve(answer)
      }
      recording.waiting.add(wake)
    })
  }

  /** The device threw the recording away. */
  cancelUpload(node: string, upload: string): void {
    const recording = this.recordings.get(uploadKey(node, upload))
    if (recording) this.dropUpload(recording)
  }

  /** Drops a recording whose device may not have what its job says any more (`stillMay`), and says whether it did. */
  private lost(recording: Recording): boolean {
    if (!recording.stillMay || recording.stillMay()) return false
    this.dropUpload(recording)
    return true
  }

  private sent(recording: Recording, data: unknown): unknown {
    return recording.as ? recording.as(data) : data
  }

  private dropUpload(recording: Recording): void {
    if (this.recordings.get(recording.key) !== recording) return
    this.recordings.delete(recording.key)
    recording.idle.cancel()
    recording.settled = true
    recording.parts = []
    recording.job?.stop()
    this.wakeReaders(recording)
  }

  private startRecording(key: string, node: string): Recording | undefined {
    const open = [...this.recordings.values()].filter((entry) => entry.node === node && !entry.settled)
    if (open.length >= PHONE_SPEECH_MAX_UPLOADS) return undefined
    const recording: Recording = {
      key, node, parts: [], read: 0, bytes: 0, end: false, settled: false, waiting: new Set(), idle: { cancel: () => undefined }
    }
    this.recordings.set(key, recording)
    return recording
  }

  /** Hands the recording to a window as a `listen` job. */
  private hear(
    recording: Recording,
    params: Record<string, unknown>,
    from: SpeechJobCaller | undefined
  ): NonNullable<Recording['job']> {
    const controller = new AbortController()
    const { answer } = this.start('listen', 'dictation', params, {
      signal: controller.signal,
      progress: async (data) => {
        if (this.lost(recording)) return
        recording.words = data
        this.touch(recording)
        // A device whose link broke asks again; the window works on meanwhile.
        const { listener } = recording
        if (listener) await Promise.race([listener.progress(this.sent(recording, data)), listener.left]).catch(() => undefined)
      },
      ...(from ? { from } : {})
    }, recording)
    void answer.then(() => {
      if (recording.settled) return
      // Kept a while, so a device whose link broke still gets the answer.
      recording.settled = true
      recording.parts = []
      this.touch(recording)
      this.wakeReaders(recording)
    })
    return { answer, stop: () => controller.abort() }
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
    for (const recording of [...this.recordings.values()]) this.dropUpload(recording)
  }

  private touch(recording: Recording): void {
    recording.idle.cancel()
    const ms = recording.end && !recording.settled ? PHONE_SPEECH_WORK_MS : PHONE_SPEECH_IDLE_MS
    recording.idle = this.clock.setTimeout(() => this.dropUpload(recording), ms)
  }

  private wakeReaders(recording: Recording): void {
    const waiting = [...recording.waiting]
    recording.waiting.clear()
    for (const wake of waiting) wake()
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

function uploadKey(node: string, upload: string): string {
  return `${node}\u0000${upload}`
}
