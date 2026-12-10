import { espeakSafeText, hasSpokenContent } from '../../shared/espeakText'
import { findLocalTtsModel, type LocalTtsModel, type LocalTtsModelId } from '../../shared/readAloud'
import type { LocalTtsWorkerEvent, LocalTtsWorkerRequest } from './localTtsWorker'
import { MAX_START_DELAY_SECONDS, gapAfter, startDelaySeconds, trimSilence, type SegmentTiming } from './localPlayback'
import { playClipStream, type SpeakOptions, type StreamOutput } from './playback'
import { createLevelMeter } from '../speech/audioLevels'
import { serveModelFiles } from '../speechModels/pageSupport'
import { speechModelThreads, threadsPerWorker } from '../speechModels/threads'
import { NativeTtsSlot, nativeKokoroUnavailable, type TtsWorker } from './nativeSlot'
import { spokenShortForms, spokenShortFormsIfEnglish } from './shortForms'
import { createStreamSegmenter, splitSpeechSegments, type SentenceCut, type SpeechPiece, type SpeechSegment } from './speechText'
import { errorText } from '../lib/errorText'

/**
 * Workers on WebAssembly share one model's thread budget (`speechModelThreads`, at most 4), so two
 * workers get two threads each and a model limited to one worker gets all of them. Two workers
 * voicing consecutive segments in parallel stay ahead of playback.
 */
const POOL_SIZE = 2
/** Kokoro's native engine voices about 3x real time, so one slot stays ahead of playback. */
const NATIVE_POOL_SIZE = 1
/** Segments voiced ahead of the one playing; each holds a few seconds of audio. */
const LOOKAHEAD_SEGMENTS = 8
/**
 * A loaded worker holds about 500 MB that is only returned when the worker ends, and an open
 * native slot keeps its engine's model loaded, so the pool is shut down after the last playback.
 * The delay is long enough that reading the next paragraph does not pay for loading the model
 * again.
 */
const IDLE_DISPOSE_MS = 5 * 60_000

/**
 * The workers of the model that was used last; another model replaces them. `leases` records which
 * running reads and phone jobs use each worker, so a stopped one can tell whether a worker still
 * voicing its segment is needed by anyone else.
 */
let pool: { model: LocalTtsModel; workers: TtsWorker[]; leases: Map<TtsWorker, Set<object>>; openedByStream?: true } | null = null
/** True while `disposeLocalEngine` ends the jobs; no worker is replaced meanwhile. */
let disposing = false
let lastRequestId = 0
let activeSessions = 0
/** Ends each running read or phone job with an error; its workers are about to be terminated. */
const sessionStops = new Set<(error: Error) => void>()
let idleTimer: ReturnType<typeof setTimeout> | null = null

function send(target: TtsWorker, message: LocalTtsWorkerRequest): void {
  target.postMessage(message)
}

/** Kokoro runs natively unless its engine failed to start this session; the others run on WebAssembly. */
const runsNatively = (model: LocalTtsModel): boolean => model.runtime === 'kokoro' && !nativeKokoroUnavailable()

/** Kokoro gets a native slot unless one failed to start this session; the others get WebAssembly workers. */
function createWorker(model: LocalTtsModel): TtsWorker {
  if (model.runtime === 'kokoro' && !nativeKokoroUnavailable()) return new NativeTtsSlot(model, () => createWebWorker(model))
  return createWebWorker(model)
}

/** Each model family runs in its own worker file. */
function createWebWorker(model: LocalTtsModel): Worker {
  let created: Worker
  switch (model.runtime) {
    case 'kitten':
      created = new Worker(new URL('./kittenWorker.ts', import.meta.url), { type: 'module' })
      break
    case 'supertonic':
      created = new Worker(new URL('./supertonicWorker.ts', import.meta.url), { type: 'module' })
      break
    case 'pocket':
      created = new Worker(new URL('./pocketWorker.ts', import.meta.url), { type: 'module' })
      break
    case 'phonon':
      created = new Worker(new URL('./phononWorker.ts', import.meta.url), { type: 'module' })
      break
    default:
      created = new Worker(new URL('./kokoroWorker.ts', import.meta.url), { type: 'module' })
  }
  serveModelFiles(created, (path) => window.mousse.readAloud.readLocalModelFile(model.id, path))
  const budget = speechModelThreads(navigator.hardwareConcurrency, typeof SharedArrayBuffer === 'function')
  send(created, { type: 'init', modelId: model.id, threads: threadsPerWorker(budget, model.maxWorkers ?? POOL_SIZE) })
  return created
}

/**
 * Starts workers for `model` for `segments` segments: one for a one-segment message, and never
 * more than the model allows. Another model's workers are replaced, ending the jobs using them.
 * The returned workers are leased to `lease` until `releaseWorkers`.
 */
function ensurePool(model: LocalTtsModel, segments: number, lease: object): TtsWorker[] {
  if (pool && pool.model.id !== model.id) disposeLocalEngine('Reading stopped because another voice model started')
  pool ??= { model, workers: [], leases: new Map() }
  const size = Math.min(runsNatively(model) ? NATIVE_POOL_SIZE : (model.maxWorkers ?? POOL_SIZE), segments)
  while (pool.workers.length < size) pool.workers.push(createPoolWorker(model))
  const workers = pool.workers.slice(0, size)
  for (const worker of workers) {
    const holders = pool.leases.get(worker) ?? new Set<object>()
    holders.add(lease)
    pool.leases.set(worker, holders)
  }
  return workers
}

/** A word each worker of a held engine voices, so its model has loaded and run once before the first reply. */
const WARM_UP_TEXT = 'Hi.'

/**
 * Keeps `modelId` ready for voice chat until the returned release is called: every worker starts
 * now and voices a word, so the first reply does not wait for the model to load, and the workers
 * stay loaded between replies instead of being dropped when each one ends. Releasing drops them
 * when the hold opened them and nothing else uses them, as the end of a streamed reply did.
 */
export function holdLocalEngine(modelId: LocalTtsModelId, voice?: string): () => void {
  const model = findLocalTtsModel(modelId)
  if (!model) return () => undefined
  cancelIdleDispose()
  activeSessions++
  const lease = {}
  const previousPool = pool
  const workers = ensurePool(model, Infinity, lease)
  if (pool && pool !== previousPool) pool.openedByStream = true
  for (const worker of workers) {
    send(worker, speakRequest(++lastRequestId, { text: WARM_UP_TEXT, startsMidSentence: false, endsMidSentence: false }, voice ?? model.defaultVoice, 1))
  }
  let released = false
  return () => {
    if (released) return
    released = true
    releaseWorkers(lease, workers, new Map())
    activeSessions--
    if (activeSessions === 0 && pool) {
      if (pool.openedByStream) disposeLocalEngine()
      else scheduleIdleDispose()
    }
  }
}

/** Watch a slot for its whole lifetime, including while a stream is waiting for the next sentence. */
function createPoolWorker(model: LocalTtsModel): TtsWorker {
  const worker = createWorker(model)
  worker.addEventListener('error', (event) => {
    if (pool?.workers.includes(worker)) disposeLocalEngine(event.message || 'The local voice engine stopped unexpectedly')
  })
  return worker
}

/**
 * Ends `lease` on its workers. A native slot still voicing one of its segments gets `cancel`,
 * which stops it at once. A WebAssembly worker still voicing one is terminated and replaced at
 * once when no other running job holds it, because its synthesis cannot be interrupted and the
 * next read would wait behind it; the replacement loads the model before the next read needs it.
 * A worker another job holds only gets `cancel`, which drops the result.
 */
function releaseWorkers(lease: object, workers: readonly TtsWorker[], inFlight: ReadonlyMap<number, { worker: TtsWorker }>): void {
  const current = disposing ? null : pool
  for (const worker of workers) current?.leases.get(worker)?.delete(lease)
  for (const [id, { worker }] of inFlight) {
    const index = current ? current.workers.indexOf(worker) : -1
    if (current && index >= 0 && !worker.cancelsInPlace && !current.leases.get(worker)?.size) {
      current.leases.delete(worker)
      worker.terminate()
      current.workers[index] = createPoolWorker(current.model)
    } else {
      send(worker, { type: 'cancel', id })
    }
  }
}

function cancelIdleDispose(): void {
  if (idleTimer) clearTimeout(idleTimer)
  idleTimer = null
}

function scheduleIdleDispose(): void {
  cancelIdleDispose()
  idleTimer = setTimeout(() => {
    idleTimer = null
    if (activeSessions === 0) disposeLocalEngine()
  }, IDLE_DISPOSE_MS)
}

/**
 * Drops the loaded model, e.g. after its files were deleted or when it has been idle. Jobs still
 * using it fail with `reason` instead of waiting for workers that no longer answer.
 */
export function disposeLocalEngine(reason = 'The voice model was unloaded while reading'): void {
  cancelIdleDispose()
  disposing = true
  try {
    for (const worker of pool?.workers ?? []) worker.terminate()
    pool = null
    for (const stop of [...sessionStops]) stop(new Error(reason))
  } finally {
    disposing = false
  }
}

/**
 * The segments `model` voices for `text`. Short forms are written out first, so segment lengths
 * count what is actually said: always for the English voices, never for the Pocket voices of other
 * languages, and for Supertonic, which speaks many languages, only when the text looks English.
 */
function segmentsFor(model: LocalTtsModel, text: string): SpeechSegment[] {
  return voiced(model, splitSpeechSegments(spokenText(model, text)))
}

const usesEspeak = (model: LocalTtsModel): boolean => model.runtime === 'kokoro' || model.runtime === 'kitten'

/** Drops segments an English espeak voice has nothing to say in, such as one of only punctuation. */
function voiced(model: LocalTtsModel, segments: SpeechSegment[]): SpeechSegment[] {
  return usesEspeak(model) ? segments.filter((segment) => hasSpokenContent(segment.text)) : segments
}

function spokenText(model: LocalTtsModel, text: string): string {
  if (model.runtime === 'pocket' && model.language !== 'en') return text
  if (model.runtime === 'supertonic') return spokenShortFormsIfEnglish(text)
  if (!usesEspeak(model)) return spokenShortForms(text, { espeak: false })
  // The English espeak voices would read other scripts and emoji as Unicode names and codes.
  return espeakSafeText(spokenShortForms(text, { espeak: true }))
}

/** A request to voice `segment`. */
function speakRequest(id: number, segment: SpeechSegment, voice: string, speed: number): LocalTtsWorkerRequest {
  const { text, startsMidSentence, endsMidSentence } = segment
  return { type: 'speak', id, text, voice, speed, cut: { startsMidSentence, endsMidSentence } }
}

interface SegmentState extends SegmentTiming {
  audio?: { samples: Float32Array; sampleRate: number }
}

const seconds = (): number => performance.now() / 1000

/** Speaks `text` with a local model. Resolves when playback ends or is aborted. */
export function speakWithLocalModel(
  modelId: LocalTtsModelId,
  text: string,
  { signal, onPlaying, voice, speed, pause, onLevels }: SpeakOptions
): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return resolve()
    const model = findLocalTtsModel(modelId)
    if (!model) return reject(new Error('This voice model is not available'))
    const segments = segmentsFor(model, text)
    if (segments.length === 0) return resolve()
    cancelIdleDispose()
    activeSessions++
    const lease = {}
    const workers = ensurePool(model, segments.length, lease)
    const context = new AudioContext()
    if (pause.paused) void context.suspend().catch(() => undefined)
    else void context.resume().catch(() => undefined)
    const meter = createLevelMeter(context)
    meter.analyser.connect(context.destination)
    onLevels(meter.levels)
    const states: SegmentState[] = segments.map((segment) => ({ chars: segment.text.length }))
    const inFlight = new Map<number, { index: number; worker: TtsWorker }>()
    const busy = new Set<TtsWorker>()
    const sources = new Set<AudioBufferSourceNode>()
    let nextDispatch = 0
    let nextPlay = 0
    let nextStart = 0
    let started = false
    let firstReadyAt: number | null = null
    let startTimer: ReturnType<typeof setTimeout> | null = null
    let settled = false

    const unsubscribePause = pause.subscribe((paused) => {
      void (paused ? context.suspend() : context.resume()).catch(() => undefined)
    })

    const settle = (error?: Error): void => {
      if (settled) return
      settled = true
      sessionStops.delete(settle)
      activeSessions--
      if (activeSessions === 0) scheduleIdleDispose()
      if (startTimer) clearTimeout(startTimer)
      unsubscribePause()
      for (const worker of workers) {
        worker.removeEventListener('message', onMessage)
      }
      releaseWorkers(lease, workers, inFlight)
      inFlight.clear()
      signal.removeEventListener('abort', onAbort)
      for (const source of sources) {
        source.onended = null
        try {
          source.stop()
        } catch {
          /* already stopped */
        }
      }
      sources.clear()
      void context.close().catch(() => undefined)
      if (error) reject(error)
      else resolve()
    }

    const dispatch = (): void => {
      for (const worker of workers) {
        if (nextDispatch >= segments.length || nextDispatch - nextPlay > LOOKAHEAD_SEGMENTS) return
        if (busy.has(worker)) continue
        const id = ++lastRequestId
        busy.add(worker)
        inFlight.set(id, { index: nextDispatch, worker })
        states[nextDispatch].startedAt = seconds()
        send(worker, speakRequest(id, segments[nextDispatch], voice ?? model.defaultVoice, speed()))
        nextDispatch++
      }
    }

    const schedule = (audio: { samples: Float32Array; sampleRate: number }, gap: number): void => {
      if (audio.samples.length === 0) return
      const buffer = context.createBuffer(1, audio.samples.length, audio.sampleRate)
      buffer.copyToChannel(audio.samples as Float32Array<ArrayBuffer>, 0)
      const source = context.createBufferSource()
      source.buffer = buffer
      source.connect(meter.analyser)
      const startAt = Math.max(nextStart, context.currentTime + 0.05)
      nextStart = startAt + buffer.duration + gap
      sources.add(source)
      source.onended = () => {
        sources.delete(source)
        drain()
      }
      source.start(startAt)
      if (!started) {
        started = true
        onPlaying()
      }
    }

    // Holds the first clip until synthesis is far enough ahead that no later segment arrives late.
    const readyToStart = (): boolean => {
      if (started || nextPlay > 0) return true
      if (!states[0].audio) return false
      const now = seconds()
      firstReadyAt ??= now
      const delay = Math.min(startDelaySeconds(states, workers.length, now), MAX_START_DELAY_SECONDS - (now - firstReadyAt))
      if (delay <= 0.05) return true
      if (!startTimer) {
        startTimer = setTimeout(() => {
          startTimer = null
          drain()
        }, delay * 1000)
      }
      return false
    }

    // Schedules finished audio in segment order and ends once the last segment has played.
    const drain = (): void => {
      if (settled || !readyToStart()) return
      while (nextPlay < states.length) {
        const state = states[nextPlay]
        if (!state.audio) break
        schedule(state.audio, gapAfter(segments[nextPlay]))
        state.audio = undefined
        nextPlay++
        dispatch()
      }
      if (nextPlay >= states.length && sources.size === 0) settle()
    }

    const onMessage = (event: MessageEvent<LocalTtsWorkerEvent>): void => {
      const message = event.data
      if (message.type === 'file-request') return
      const request = inFlight.get(message.id)
      if (!request) return
      inFlight.delete(message.id)
      busy.delete(request.worker)
      if (message.type === 'error') {
        settle(new Error(message.message))
        return
      }
      const state = states[request.index]
      const samples = trimSilence(message.samples, message.sampleRate)
      state.audio = { samples, sampleRate: message.sampleRate }
      state.finishedAt = seconds()
      state.seconds = samples.length / message.sampleRate + gapAfter(segments[request.index])
      dispatch()
      drain()
    }
    const onAbort = (): void => settle()

    for (const worker of workers) {
      worker.addEventListener('message', onMessage)
    }
    signal.addEventListener('abort', onAbort)
    sessionStops.add(settle)
    dispatch()
  })
}

export interface SynthesizeOptions {
  signal: AbortSignal
  /** Voice name of the model; its default when undefined. */
  voice: string | undefined
  /** Speaking pace, applied by the model. */
  speed: number
  /**
   * Receives each segment's speech, trimmed of the model's padding, in order. Every clip but the
   * last ends with the pause `gapAfter` gives its segment, so clips can play back to back. The next segment is
   * handed over only after this returns, and voicing runs only a few segments ahead of what was
   * handed over, so a slow receiver does not pile up audio.
   */
  onClip: (samples: Float32Array, sampleRate: number, cut: SentenceCut) => void | Promise<void>
  /** Number of extra segments that can be voiced before the current one is handed over. */
  lookahead?: number
}

/**
 * Voices `text` with a local model without playing it, for a paired phone that plays the
 * audio itself. Segments go to the same worker pool as read aloud; each one is handed over as soon
 * as it and every segment before it are done. Resolves after the last segment, or when aborted;
 * rejects when a segment fails or `onClip` throws.
 */
export function synthesizeWithLocalModel(
  modelId: LocalTtsModelId,
  text: string,
  { signal, voice, speed, onClip, lookahead = LOOKAHEAD_SEGMENTS }: SynthesizeOptions
): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return resolve()
    const model = findLocalTtsModel(modelId)
    if (!model) return reject(new Error('This voice model is not available'))
    const segments = segmentsFor(model, text)
    if (segments.length === 0) return resolve()
    cancelIdleDispose()
    activeSessions++
    const lease = {}
    const workers = ensurePool(model, segments.length, lease)
    const results: Array<{ samples: Float32Array; sampleRate: number } | undefined> = []
    const inFlight = new Map<number, { index: number; worker: TtsWorker }>()
    const busy = new Set<TtsWorker>()
    let nextDispatch = 0
    let nextEmit = 0
    let emitting = false
    let settled = false

    const settle = (error?: Error): void => {
      if (settled) return
      settled = true
      sessionStops.delete(settle)
      activeSessions--
      if (activeSessions === 0) scheduleIdleDispose()
      for (const worker of workers) {
        worker.removeEventListener('message', onMessage)
      }
      releaseWorkers(lease, workers, inFlight)
      inFlight.clear()
      signal.removeEventListener('abort', onAbort)
      if (error) reject(error)
      else resolve()
    }

    const dispatch = (): void => {
      for (const worker of workers) {
        if (nextDispatch >= segments.length || nextDispatch - nextEmit > lookahead) return
        if (busy.has(worker)) continue
        const id = ++lastRequestId
        busy.add(worker)
        inFlight.set(id, { index: nextDispatch, worker })
        send(worker, speakRequest(id, segments[nextDispatch], voice ?? model.defaultVoice, speed))
        nextDispatch++
      }
    }

    const onMessage = (event: MessageEvent<LocalTtsWorkerEvent>): void => {
      const message = event.data
      if (message.type === 'file-request') return
      const request = inFlight.get(message.id)
      if (!request) return
      inFlight.delete(message.id)
      busy.delete(request.worker)
      if (message.type === 'error') {
        settle(new Error(message.message))
        return
      }
      results[request.index] = { samples: trimSilence(message.samples, message.sampleRate), sampleRate: message.sampleRate }
      void emitReady()
      dispatch()
    }
    const emitReady = async (): Promise<void> => {
      if (emitting) return
      emitting = true
      try {
        while (!settled && nextEmit < segments.length && results[nextEmit]) {
          const clip = results[nextEmit]!
          results[nextEmit] = undefined
          if (clip.samples.length > 0) {
            // The receiver plays clips back to back, so the pause trimming removed is put back here.
            const last = nextEmit === segments.length - 1
            await onClip(last ? clip.samples : withTrailingGap(clip.samples, clip.sampleRate, gapAfter(segments[nextEmit])), clip.sampleRate, segments[nextEmit])
          }
          // Counted done only now, so voicing stays within the lookahead of what was handed over.
          nextEmit++
          if (signal.aborted || settled) return
          dispatch()
        }
        if (!settled && nextEmit >= segments.length) settle()
      } catch (error) {
        settle(error instanceof Error ? error : new Error(errorText(error)))
      } finally {
        emitting = false
      }
    }
    const onAbort = (): void => settle()

    for (const worker of workers) {
      worker.addEventListener('message', onMessage)
    }
    signal.addEventListener('abort', onAbort)
    sessionStops.add(settle)
    dispatch()
  })
}

/**
 * Voices a reply as it streams in. Each piece is cut into segments when it arrives, and every
 * segment goes to the first free worker at once, up to `LOOKAHEAD_SEGMENTS` ahead of the clip
 * playing: synthesis never waits for playback or for the previous sentence to finish. Clips play in
 * order, each as soon as it and the ones before it are ready.
 */
export async function speakWithLocalStream(
  modelId: LocalTtsModelId,
  pieces: AsyncIterable<SpeechPiece>,
  options: SpeakOptions
): Promise<void> {
  const model = findLocalTtsModel(modelId)
  if (!model) throw new Error('This voice model is not available')
  const { voice, speed, pause } = options
  const lease = {}
  const segment = createStreamSegmenter()
  const segments: SpeechSegment[] = []
  const results: Array<{ samples: Float32Array; sampleRate: number } | undefined> = []
  const inFlight = new Map<number, { index: number; worker: TtsWorker }>()
  const busy = new Set<TtsWorker>()
  let workers: TtsWorker[] = []
  let nextDispatch = 0
  let nextPlay = 0
  let textDone = false
  let failure: Error | undefined
  let wake = (): void => undefined
  const changed = (): void => wake()
  let fail!: (error: Error) => void
  const failed = new Promise<never>((_, reject) => { fail = reject })
  failed.catch(() => undefined)
  const stop = (error: Error): void => {
    failure ??= error
    fail(error)
    changed()
  }

  const dispatch = (): void => {
    for (const worker of workers) {
      if (nextDispatch >= segments.length || nextDispatch - nextPlay > LOOKAHEAD_SEGMENTS) return
      if (busy.has(worker)) continue
      const id = ++lastRequestId
      busy.add(worker)
      inFlight.set(id, { index: nextDispatch, worker })
      send(worker, speakRequest(id, segments[nextDispatch], voice ?? model.defaultVoice, speed()))
      nextDispatch++
    }
  }

  const onMessage = (event: MessageEvent<LocalTtsWorkerEvent>): void => {
    const message = event.data
    if (message.type === 'file-request') return
    const request = inFlight.get(message.id)
    if (!request) return
    inFlight.delete(message.id)
    busy.delete(request.worker)
    if (message.type === 'error') {
      stop(new Error(message.message))
      return
    }
    results[request.index] = { samples: trimSilence(message.samples, message.sampleRate), sampleRate: message.sampleRate }
    dispatch()
    changed()
  }

  /** Starts the workers with the first segment; another model's are replaced. */
  const startWorkers = (): void => {
    const previousPool = pool
    workers = ensurePool(model, Infinity, lease)
    if (pool && pool !== previousPool) pool.openedByStream = true
    for (const worker of workers) worker.addEventListener('message', onMessage)
    sessionStops.add(stop)
  }

  /** The next clip in order, or null once the reply has no more or was stopped. */
  const nextClip = async (signal: AbortSignal): Promise<{ samples: Float32Array; sampleRate: number } | null> => {
    for (;;) {
      if (failure) throw failure
      if (signal.aborted) return null
      const clip = results[nextPlay]
      if (clip) {
        results[nextPlay] = undefined
        return clip
      }
      if (textDone && nextPlay >= segments.length) return null
      await new Promise<void>((resolve) => { wake = resolve })
    }
  }

  cancelIdleDispose()
  activeSessions++
  try {
    await playClipStream(options, async (queueClip, signal) => {
      signal.addEventListener('abort', changed, { once: true })
      const reading = (async () => {
        try {
          for await (const piece of pieces) {
            if (signal.aborted || failure) return
            const added = voiced(model, segment({ text: spokenText(model, piece.text), continues: piece.continues }))
            if (added.length === 0) continue
            if (workers.length === 0) startWorkers()
            segments.push(...added)
            dispatch()
          }
        } finally {
          textDone = true
          changed()
        }
      })()
      reading.catch((error: unknown) => stop(error instanceof Error ? error : new Error(errorText(error))))
      let gap = 0
      for (;;) {
        const clip = await nextClip(signal)
        if (!clip) break
        const cut = segments[nextPlay]
        nextPlay++
        dispatch()
        if (clip.samples.length === 0) continue
        const before = gap
        gap = gapAfter(cut)
        await queueClip((output) => playLocalClip(clip.samples, clip.sampleRate, before, output, signal, pause))
      }
      await reading
    }, failed)
  } finally {
    sessionStops.delete(stop)
    for (const worker of workers) worker.removeEventListener('message', onMessage)
    releaseWorkers(lease, workers, inFlight)
    inFlight.clear()
    activeSessions--
    // Leave Read aloud's warm pool alone and keep workers leased by another job.
    if (activeSessions === 0 && pool) {
      if (pool.openedByStream) disposeLocalEngine()
      else scheduleIdleDispose()
    }
  }
}

function playLocalClip(
  samples: Float32Array,
  sampleRate: number,
  gap: number,
  { context, node, onStart }: StreamOutput,
  signal: AbortSignal,
  pause: SpeakOptions['pause']
): Promise<void> {
  return new Promise((resolve) => {
    const buffer = context.createBuffer(1, samples.length, sampleRate)
    buffer.copyToChannel(samples as Float32Array<ArrayBuffer>, 0)
    const source = context.createBufferSource()
    source.buffer = buffer
    source.connect(node)
    source.start(context.currentTime + gap)
    const unsubscribe = pause.subscribe((paused) => {
      void (paused ? context.suspend() : context.resume()).catch(() => undefined)
    })
    const finish = (): void => {
      source.onended = null
      unsubscribe()
      signal.removeEventListener('abort', abort)
      source.disconnect()
      resolve()
    }
    const abort = (): void => {
      source.stop()
      finish()
    }
    source.onended = finish
    signal.addEventListener('abort', abort, { once: true })
    onStart()
  })
}

/** `samples` followed by `seconds` of silence. */
function withTrailingGap(samples: Float32Array, sampleRate: number, seconds: number): Float32Array {
  const pad = Math.round(seconds * sampleRate)
  if (pad <= 0) return samples
  const out = new Float32Array(samples.length + pad)
  out.set(samples)
  return out
}
