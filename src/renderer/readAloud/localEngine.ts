import { espeakSafeText, hasSpokenContent as hasEspeakContent } from '../../shared/espeakText'
import { findLocalTtsModel, type LocalTtsModel, type LocalTtsModelId } from '../../shared/readAloud'
import { errorText } from '../lib/errorText'
import { serveModelFiles } from '../speechModels/pageSupport'
import { speechModelThreads, threadsPerWorker } from '../speechModels/threads'
import type { LocalTtsWorkerEvent, LocalTtsWorkerRequest } from './localTtsWorker'
import { NativeTtsSlot, nativeKokoroUnavailable, type TtsWorker } from './nativeSlot'
import { AudioQueuePlayer, trimSilence, type SpeakOptions } from './playback'
import { createStreamSegmenter, hasSpokenContent, markdownToSpeechChunks, speechCapabilitiesFor, type SentenceCut, type SpeechAttachments, type SpeechChunk, type SpeechPiece, type SpeechSurface } from './speechText'

/** WebAssembly workers share one model's thread budget (at most 4), voicing segments in parallel. */
const POOL_SIZE = 2
/** Kokoro's native engine voices well ahead of real time on one slot. */
const NATIVE_POOL_SIZE = 1
/** Segments voiced ahead of the one currently playing or handed off. */
const LOOKAHEAD_SEGMENTS = 8
/** Unload workers 5 minutes after the last read or voice chat, so the next one soon after does not reload the model. */
const IDLE_DISPOSE_MS = 5 * 60_000
const WARM_UP_TEXT = 'Hi.'

let pool: {
  model: LocalTtsModel
  workers: TtsWorker[]
  leases: Map<TtsWorker, Set<object>>
  /** Workers that may still compute a segment nobody wants, by its request, kept because another read or voice chat holds them. */
  stopped: Map<TtsWorker, number>
} | null = null
let disposing = false
let lastRequestId = 0
let activeSessions = 0
const sessionStops = new Set<(error: Error) => void>()
let idleTimer: ReturnType<typeof setTimeout> | null = null

const send = (target: TtsWorker, message: LocalTtsWorkerRequest): void => target.postMessage(message)
const runsNatively = (model: LocalTtsModel): boolean => model.runtime === 'kokoro' && !nativeKokoroUnavailable()
const usesEspeak = (model: LocalTtsModel): boolean => model.runtime === 'kokoro' || model.runtime === 'kitten'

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

function createPoolWorker(model: LocalTtsModel): TtsWorker {
  const worker: TtsWorker = model.runtime === 'kokoro' && !nativeKokoroUnavailable()
    ? new NativeTtsSlot(model, () => createWebWorker(model))
    : createWebWorker(model)
  worker.addEventListener('error', (event) => {
    if (pool?.workers.includes(worker)) disposeLocalEngine(event.message || 'The local voice engine stopped unexpectedly')
  })
  return worker
}

function ensurePool(model: LocalTtsModel, segments: number, lease: object): TtsWorker[] {
  if (pool && pool.model.id !== model.id) disposeLocalEngine('Reading stopped because another voice model started')
  pool ??= { model, workers: [], leases: new Map(), stopped: new Map() }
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

function releaseWorkers(lease: object, workers: readonly TtsWorker[], inFlight: ReadonlyMap<number, { worker: TtsWorker }>): void {
  const current = disposing ? null : pool
  for (const [id, { worker }] of inFlight) {
    send(worker, { type: 'cancel', id })
    if (!worker.cancelsInPlace) current?.stopped.set(worker, Math.max(id, current.stopped.get(worker) ?? 0))
  }
  for (const worker of workers) {
    const index = current ? current.workers.indexOf(worker) : -1
    if (!current || index < 0) continue
    current.leases.get(worker)?.delete(lease)
    // The last one to leave: whoever comes next must not wait for a segment nobody wants.
    if (current.leases.get(worker)?.size || !current.stopped.delete(worker)) continue
    current.leases.delete(worker)
    worker.terminate()
    current.workers[index] = createPoolWorker(current.model)
  }
}

/** Has `worker` load its model, by voicing a word nobody hears. */
function warmUp(worker: TtsWorker, model: LocalTtsModel, voice: string | undefined): void {
  send(worker, { type: 'speak', id: ++lastRequestId, text: WARM_UP_TEXT, voice: voice ?? model.defaultVoice, speed: 1, cut: { startsMidSentence: false, endsMidSentence: false } })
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

/** Keeps `modelId` loaded and warm for voice chat until the returned release function runs, then to the idle unload. */
export function holdLocalEngine(modelId: LocalTtsModelId, voice?: string): () => void {
  const model = findLocalTtsModel(modelId)
  if (!model) return () => undefined
  cancelIdleDispose()
  activeSessions++
  const lease = {}
  const workers = ensurePool(model, Infinity, lease)
  const held = pool
  for (const worker of workers) warmUp(worker, model, voice)
  let released = false
  return () => {
    if (released) return
    released = true
    releaseWorkers(lease, workers, new Map())
    // One that took the place of a busy worker has no model loaded yet.
    if (pool && pool === held) for (const worker of pool.workers) if (!workers.includes(worker)) warmUp(worker, model, voice)
    activeSessions--
    if (activeSessions === 0 && pool) scheduleIdleDispose()
  }
}

/**
 * Loads `modelId` now, so a read that starts soon does not wait for it, then leaves it to the usual idle
 * unload (restarted when it is already loaded). Never touches a model a read is using.
 */
export function warmLocalEngine(modelId: LocalTtsModelId, voice?: string): void {
  const model = findLocalTtsModel(modelId)
  if (!model || (pool && activeSessions > 0)) return
  if (pool?.model.id !== model.id) {
    const lease = {}
    const workers = ensurePool(model, Infinity, lease)
    for (const worker of workers) warmUp(worker, model, voice)
    releaseWorkers(lease, workers, new Map())
  }
  scheduleIdleDispose()
}

/** Drops the loaded model and stops every active read using it. */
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

function chunksFor(
  model: LocalTtsModel,
  text: string,
  options?: { surface?: SpeechSurface; attachments?: SpeechAttachments; listContinues?: boolean }
): SpeechChunk[] {
  const english = model.runtime === 'pocket' && model.language !== 'en' ? false : undefined
  const chunks = markdownToSpeechChunks(text, {
    english,
    surface: options?.surface,
    attachments: options?.attachments,
    listContinues: options?.listContinues,
    capabilities: speechCapabilitiesFor(model)
  })
  if (!usesEspeak(model)) return chunks
  return chunks
    .map((chunk) => ({ ...chunk, text: espeakSafeText(chunk.text) }))
    .filter((chunk) => hasEspeakContent(chunk.text))
}

function withTrailingGap(samples: Float32Array, sampleRate: number, seconds: number): Float32Array {
  const pad = Math.round(seconds * sampleRate)
  if (pad <= 0) return samples
  const out = new Float32Array(samples.length + pad)
  out.set(samples)
  return out
}

interface QueueDriver {
  model: LocalTtsModel
  signal: AbortSignal
  voice: string | undefined
  speed: () => number
  lookahead?: number
  /** Called in chunk order once a chunk finishes synthesizing, with the speed it was voiced at. */
  onReady: (samples: Float32Array, sampleRate: number, chunk: SpeechChunk, isLast: boolean, speed: number) => void | Promise<void>
  /** Optional hook before settling (e.g. wait for AudioBufferSourceNode playback to drain). */
  isDrained?: () => boolean
  /** Optional cleanup when the queue settles. */
  onDispose?: () => void
  /** Optional source of streamed chunks. */
  feed?: (push: (chunks: readonly SpeechChunk[]) => void, signal: AbortSignal) => Promise<void>
}

/**
 * Single local TTS synthesis queue used by batch playback, phone synthesis, and streaming voice
 * chat. Dispatches up to `lookahead` segments ahead of playback with zero artificial start delay:
 * the first chunk plays the instant it finishes synthesizing.
 */
function runLocalQueue(initialChunks: readonly SpeechChunk[], driver: QueueDriver): { done: Promise<void>; notifyDrain: () => void; fail: (error: Error) => void } {
  let notifyDrain = (): void => undefined
  let fail: (error: Error) => void = () => undefined
  const done = new Promise<void>((resolve, reject) => {
    if (driver.signal.aborted) {
      driver.onDispose?.()
      return resolve()
    }
    const { model, signal, voice, speed, lookahead = LOOKAHEAD_SEGMENTS } = driver
    const chunks = [...initialChunks]
    const results: Array<{ samples: Float32Array; sampleRate: number; speed: number } | undefined> = []
    const inFlight = new Map<number, { index: number; worker: TtsWorker; speed: number }>()
    const busy = new Set<TtsWorker>()
    const lease = {}
    let workers: TtsWorker[] = []
    let nextDispatch = 0
    let nextEmit = 0
    let feedDone = !driver.feed
    let emitting = false
    let settled = false

    const ensureWorkers = (): void => {
      if (workers.length > 0) return
      workers = ensurePool(model, driver.feed ? Infinity : Math.max(1, chunks.length), lease)
      for (const worker of workers) worker.addEventListener('message', onMessage)
      sessionStops.add(settle)
    }

    const settle = (error?: Error): void => {
      if (settled) return
      settled = true
      sessionStops.delete(settle)
      activeSessions--
      if (activeSessions === 0 && pool) scheduleIdleDispose()
      for (const worker of workers) worker.removeEventListener('message', onMessage)
      releaseWorkers(lease, workers, inFlight)
      inFlight.clear()
      signal.removeEventListener('abort', onAbort)
      driver.onDispose?.()
      if (error) reject(error)
      else resolve()
    }

    const checkFinished = (): void => {
      if (!settled && feedDone && nextEmit >= chunks.length && !emitting && (driver.isDrained?.() ?? true)) {
        settle()
      }
    }
    notifyDrain = checkFinished
    fail = settle

    const dispatch = (): void => {
      if (settled || chunks.length === 0) return
      ensureWorkers()
      for (const worker of workers) {
        if (nextDispatch >= chunks.length || nextDispatch - nextEmit > lookahead) return
        if (busy.has(worker)) continue
        const chunk = chunks[nextDispatch]
        const id = ++lastRequestId
        const chunkSpeed = speed()
        busy.add(worker)
        inFlight.set(id, { index: nextDispatch, worker, speed: chunkSpeed })
        send(worker, {
          type: 'speak',
          id,
          text: chunk.text,
          voice: voice ?? model.defaultVoice,
          speed: chunkSpeed,
          cut: { startsMidSentence: chunk.startsMidSentence, endsMidSentence: chunk.endsMidSentence }
        })
        nextDispatch++
      }
    }

    const emitReady = async (): Promise<void> => {
      if (emitting || settled) return
      emitting = true
      try {
        while (!settled && nextEmit < chunks.length && results[nextEmit]) {
          const clip = results[nextEmit]!
          const chunk = chunks[nextEmit]
          const isLast = feedDone && nextEmit === chunks.length - 1
          results[nextEmit] = undefined
          if (clip.samples.length > 0) await driver.onReady(clip.samples, clip.sampleRate, chunk, isLast, clip.speed)
          nextEmit++
          if (signal.aborted || settled) return
          dispatch()
        }
      } catch (error) {
        settle(error instanceof Error ? error : new Error(errorText(error)))
      } finally {
        emitting = false
        checkFinished()
      }
    }

    const onMessage = (event: MessageEvent<LocalTtsWorkerEvent>): void => {
      const message = event.data
      if (message.type === 'file-request') return
      const request = inFlight.get(message.id)
      if (!request) return
      inFlight.delete(message.id)
      busy.delete(request.worker)
      // It works in order, so it is done with whatever was asked before this and stopped.
      if (message.id > (pool?.stopped.get(request.worker) ?? Infinity)) pool?.stopped.delete(request.worker)
      if (message.type === 'error') {
        settle(new Error(message.message))
        return
      }
      results[request.index] = { samples: trimSilence(message.samples, message.sampleRate), sampleRate: message.sampleRate, speed: request.speed }
      dispatch()
      void emitReady()
    }

    const onAbort = (): void => settle()

    cancelIdleDispose()
    activeSessions++
    signal.addEventListener('abort', onAbort)

    if (driver.feed) {
      driver.feed((added) => {
        if (settled || signal.aborted || added.length === 0) return
        chunks.push(...added)
        dispatch()
      }, signal).then(
        () => {
          feedDone = true
          checkFinished()
        },
        (error: unknown) => settle(error instanceof Error ? error : new Error(errorText(error)))
      )
    } else if (chunks.length === 0) {
      feedDone = true
      checkFinished()
    } else {
      dispatch()
    }
  })
  return { done, notifyDrain, fail }
}

/** Speaks `text` with a local model. Starts on the first ready chunk with zero artificial holdback. */
export function speakWithLocalModel(
  modelId: LocalTtsModelId,
  text: string,
  options: SpeakOptions,
  speechOptions?: { surface?: SpeechSurface; attachments?: SpeechAttachments }
): Promise<void> {
  if (options.signal.aborted) return Promise.resolve()
  const model = findLocalTtsModel(modelId)
  if (!model) return Promise.reject(new Error('This voice model is not available'))
  const chunks = chunksFor(model, text, speechOptions)
  if (chunks.length === 0) return Promise.resolve()
  const player = new AudioQueuePlayer(options, (error) => queue.fail(error))
  const queue = runLocalQueue(chunks, {
    model,
    signal: options.signal,
    voice: options.voice,
    speed: options.speed,
    onReady: async (samples, sampleRate, chunk, isLast, usedSpeed) => {
      if (options.pause.paused) await options.pause.whenPlaying(options.signal)
      player.enqueue(samples, sampleRate, isLast ? 0 : chunk.pauseAfter / Math.max(1, usedSpeed), () => queue.notifyDrain(), chunk.spans)
    },
    isDrained: () => player.activeCount === 0,
    onDispose: () => player.dispose()
  })
  return queue.done
}

export interface SynthesizeOptions {
  signal: AbortSignal
  voice: string | undefined
  speed: number
  onClip: (samples: Float32Array, sampleRate: number, cut: SentenceCut) => void | Promise<void>
  lookahead?: number
  /** `text` is a piece of a longer reply, whose numbered list may have begun before it. */
  listContinues?: boolean
}

/** Voices `text` with a local model without playing it, for a paired phone. */
export function synthesizeWithLocalModel(modelId: LocalTtsModelId, text: string, options: SynthesizeOptions): Promise<void> {
  if (options.signal.aborted) return Promise.resolve()
  const model = findLocalTtsModel(modelId)
  if (!model) return Promise.reject(new Error('This voice model is not available'))
  const chunks = chunksFor(model, text, { listContinues: options.listContinues })
  if (chunks.length === 0) return Promise.resolve()
  return runLocalQueue(chunks, {
    model,
    signal: options.signal,
    voice: options.voice,
    speed: () => options.speed,
    lookahead: options.lookahead,
    onReady: (samples, sampleRate, chunk, isLast, usedSpeed) =>
      options.onClip(isLast ? samples : withTrailingGap(samples, sampleRate, chunk.pauseAfter / Math.max(1, usedSpeed)), sampleRate, chunk)
  }).done
}

/** Voices a reply as it streams in, scheduling clips seamlessly on the AudioContext clock. */
export function speakWithLocalStream(modelId: LocalTtsModelId, pieces: AsyncIterable<SpeechPiece>, options: SpeakOptions): Promise<void> {
  if (options.signal.aborted) return Promise.resolve()
  const model = findLocalTtsModel(modelId)
  if (!model) return Promise.reject(new Error('This voice model is not available'))
  const segment = createStreamSegmenter()
  const player = new AudioQueuePlayer(options, (error) => queue.fail(error))
  const queue = runLocalQueue([], {
    model,
    signal: options.signal,
    voice: options.voice,
    speed: options.speed,
    feed: async (push, signal) => {
      for await (const piece of pieces) {
        if (signal.aborted) return
        const chunks = segment(piece)
          .map((chunk) => (usesEspeak(model) ? { ...chunk, text: espeakSafeText(chunk.text) } : chunk))
          .filter((chunk) => (usesEspeak(model) ? hasEspeakContent(chunk.text) : hasSpokenContent(chunk.text)))
        push(chunks)
      }
    },
    onReady: async (samples, sampleRate, chunk, isLast, usedSpeed) => {
      if (options.pause.paused) await options.pause.whenPlaying(options.signal)
      player.enqueue(samples, sampleRate, isLast ? 0 : chunk.pauseAfter / Math.max(1, usedSpeed), () => queue.notifyDrain(), chunk.spans)
    },
    isDrained: () => player.activeCount === 0,
    onDispose: () => player.dispose()
  })
  return queue.done
}
