import { findLocalSttModel, type LocalSttModel, type LocalSttModelId } from '../../shared/dictation'
import type { DictationVocabularyTerm } from '../../shared/dictationVocabulary'
import { serveModelFiles } from '../speechModels/pageSupport'
import { MIN_SEGMENT_SECONDS, decodeRecording, isSilent, peakRms, splitIntoSegments } from './audio'
import { frameAudioForModel } from './audioFraming'
import { serveNativeListening, type NativeListening } from './nativeListening'
import { joinTranscriptParts } from './postProcess'
import type { SpeechGateOutcome } from './speechGate'
import type { LocalSttWorkerEvent, LocalSttWorkerRequest } from './workerProtocol'

interface Answer {
  text: string
  gate?: SpeechGateOutcome
}

interface Pending {
  /** False for a warm-up, which another model may replace. */
  transcribes: boolean
  /** The worker that has it. */
  worker: object
  resolve: (answer: Answer) => void
  reject: (error: Error) => void
}

/**
 * The loaded model holds WebAssembly memory that is only returned when the worker ends, so the
 * worker is shut down when dictation has been idle for a while. Loading it again takes a second or
 * more (several for the larger models), so the wait covers a run of dictations, as for read aloud.
 */
export const IDLE_DISPOSE_MS = 5 * 60_000

/** How far the model of the current worker has got. */
export type LocalEngineState = 'cold' | 'loading' | 'ready'

/** The current profile's vocabulary, sent with every transcription (Settings, Speech). */
let vocabulary: readonly DictationVocabularyTerm[] = []

/** Sets the terms local transcriptions use from now on; speech preferences call this. */
export function setLocalDictationVocabulary(terms: readonly DictationVocabularyTerm[]): void {
  vocabulary = terms
}

/** Spoken language (`null` lets the model detect it), sent with every transcription (Settings, Speech). */
let language: string | null = null

/** Sets the language local transcriptions use from now on; `'auto'` lets the model detect it. */
export function setLocalDictationOptions(options: { language: string }): void {
  language = options.language === 'auto' ? null : options.language
}

function createWorker(model: LocalSttModel): Worker {
  switch (model.runtime) {
    case 'nemo-transducer':
      return new Worker(new URL('./parakeetWorker.ts', import.meta.url), { type: 'module' })
    case 'whisper':
      return new Worker(new URL('./whisperWorker.ts', import.meta.url), { type: 'module' })
    case 'moonshine':
      return new Worker(new URL('./moonshineWorker.ts', import.meta.url), { type: 'module' })
    case 'cohere-asr':
      return new Worker(new URL('./cohereWorker.ts', import.meta.url), { type: 'module' })
  }
}

/** A speech session can own its worker independently of the page's dictation worker. */
export function createLocalEngine() {
  interface LoadedModel {
    modelId: LocalSttModelId
    worker: Worker
    warming: Promise<void> | null
    ready: boolean
    listening?: NativeListening
    /** Recordings that hold it (`holdForRecording`). */
    recordings: number
  }
  /** One worker at a time, for the model that was used last. */
  let worker: LoadedModel | null = null
  /** Models that recordings still hold after another one was asked for. Each ends with its last recording. */
  const aside = new Set<LoadedModel>()
  let lastRequestId = 0
  /** Warm-ups and transcriptions in flight; the worker is never disposed under them. */
  let busy = 0
  let idleTimer: ReturnType<typeof setTimeout> | null = null
  const pending = new Map<number, Pending>()
  /** The worker that has `modelId`, or is loading it. */
  function loaded(modelId: LocalSttModelId): LoadedModel | null {
    return [worker, ...aside].find((model) => model?.modelId === modelId) ?? null
  }

  /** Ends a worker, and its requests with `error`. */
  function end(model: LoadedModel, error: Error): void {
    if (worker === model) worker = null
    aside.delete(model)
    model.worker.terminate()
    model.listening?.end()
    for (const [id, request] of pending) {
      if (request.worker !== model) continue
      pending.delete(id)
      request.reject(error)
    }
  }

  const stopped = (): Error => new Error('The local speech engine was stopped')

  function ensureWorker(model: LocalSttModel): LoadedModel {
    const existing = loaded(model.id)
    if (existing) return existing
    if (worker?.recordings) aside.add(worker)
    else unloadIdle()
    const created = createWorker(model)
    const native = model.runtime === 'cohere-asr' && window.mousse.dictation.nativeListening
    const init: LocalSttWorkerRequest = { type: 'init', modelId: model.id, ...(native ? { native } : {}) }
    created.postMessage(init)
    serveModelFiles(created, (path) => window.mousse.dictation.readLocalModelFile(model.id, path))
    const listening = native ? serveNativeListening(created, model.id) : undefined
    created.addEventListener('message', (event: MessageEvent<LocalSttWorkerEvent>) => {
      const message = event.data
      if (message.type !== 'result' && message.type !== 'error') return
      const request = pending.get(message.id)
      if (!request) return
      pending.delete(message.id)
      if (message.type === 'result') request.resolve({ text: message.text, gate: message.gate })
      else request.reject(new Error(message.message))
    })
    created.addEventListener('error', (event) => {
      end(started, new Error(event.message || 'The local speech engine stopped unexpectedly'))
    })
    const started: LoadedModel = { modelId: model.id, worker: created, warming: null, ready: false, listening, recordings: 0 }
    worker = started
    return started
  }

  function cancelIdleDispose(): void {
    if (idleTimer) clearTimeout(idleTimer)
    idleTimer = null
  }

  function scheduleIdleDispose(): void {
    cancelIdleDispose()
    idleTimer = setTimeout(() => {
      idleTimer = null
      if (busy === 0) unloadIdle()
    }, IDLE_DISPOSE_MS)
  }

  /** Marks the start of work that must keep the worker alive; the returned function marks its end. */
  function hold(): () => void {
    cancelIdleDispose()
    busy++
    return () => {
      busy--
      if (busy === 0 && worker) scheduleIdleDispose()
    }
  }

  /** Drops the loaded model, e.g. after its files were deleted or when it has been idle. */
  function disposeLocalEngine(): void {
    unloadIdle()
    if (worker) end(worker, stopped())
    for (const model of aside) end(model, stopped())
  }

  /** Drops the loaded model unless a recording holds it, which needs no files any more. */
  function unloadIdle(): void {
    cancelIdleDispose()
    if (worker && !worker.recordings) end(worker, stopped())
  }

  /**
   * Sends one request to the worker of `model`, starting it if needed, and waits for the answer. Aborting `signal` tells
   * the worker to stop; its answer is still waited for, so nobody takes the model for free before it is.
   */
  function ask(model: LocalSttModel, message: (id: number) => LocalSttWorkerRequest, transfer: Transferable[] = [], signal?: AbortSignal): Promise<Answer> {
    return new Promise((resolve, reject) => {
      // Before the request is registered: switching models stops the old worker and fails its requests.
      const target = ensureWorker(model)
      const id = ++lastRequestId
      const request = message(id)
      const stop = (): void => target.worker.postMessage({ type: 'cancel', id } satisfies LocalSttWorkerRequest)
      // A recording's signal outlives its pieces, so each takes its listener along when it is answered.
      const settled = (): void => signal?.removeEventListener('abort', stop)
      pending.set(id, {
        resolve: (answer) => { settled(); resolve(answer) },
        reject: (error) => { settled(); reject(error) },
        transcribes: request.type === 'transcribe',
        worker: target
      })
      target.worker.postMessage(request, transfer)
      signal?.addEventListener('abort', stop, { once: true })
    })
  }

  function markReady(modelId: LocalSttModelId): void {
    const model = loaded(modelId)
    if (model) model.ready = true
  }

  /** Whether the worker for `modelId` has its model loaded, is loading it, or has none. */
  function localEngineState(modelId: LocalSttModelId): LocalEngineState {
    const model = loaded(modelId)
    if (!model) return 'cold'
    return model.ready ? 'ready' : model.warming ? 'loading' : 'cold'
  }

  /**
   * Keeps the native engine from being unloaded while a recording runs, also through a long silence: its model may be
   * gone from the disk by the time the next words come. The returned function ends that. Does nothing on WebAssembly.
   */
  function holdForRecording(modelId: LocalSttModelId): () => void {
    const model = loaded(modelId)
    if (!model?.listening) return () => undefined
    const release = hold()
    model.recordings++
    let held = true
    return () => {
      if (!held) return
      held = false
      model.recordings--
      release()
      if (aside.has(model) && !model.recordings) end(model, stopped())
    }
  }

  /**
   * Whether `modelId` was deleted while the native engine had it loaded: a recording that had begun goes on to its end,
   * and a new one must not start.
   */
  function onlyForBegunRecordings(modelId: LocalSttModelId): boolean {
    return loaded(modelId)?.listening?.modelDeleted() === true
  }

  /**
   * Starts the worker for `modelId` and loads its model, so a recording that starts now does not wait
   * for loading when it stops. When that model is loaded or loading it only restarts the idle unload. Never replaces
   * a model that is transcribing: that would fail the words of whoever is using it. A failure is left for the
   * transcription that follows to report.
   */
  function warmLocalEngine(modelId: LocalSttModelId): void {
    const model = findLocalSttModel(modelId)
    if (!model) return
    if (worker && !loaded(model.id) && (worker.recordings || [...pending.values()].some((request) => request.transcribes))) return
    const release = hold()
    const current = ensureWorker(model)
    if (current.warming || current.ready) {
      release()
      return
    }
    const started = performance.now()
    current.warming = ask(model, (id) => ({ type: 'warm', id }))
      .then(() => {
        current.ready = true
        console.info(`[dictation] ${model.label} ready in ${Math.round(performance.now() - started)} ms`)
      })
      .catch(() => {
        // Let the next recording try again; the transcription reports the error.
        current.warming = null
      })
      .finally(release)
  }

  // Cohere always transcribes verbatim, so it never drops or rephrases words on its own; fillers are
  // removed afterwards by `postProcessTranscript` when the user asks for it.
  function transcribeSegment(model: LocalSttModel, samples: Float32Array, names = true, signal?: AbortSignal): Promise<Answer> {
    // Framing always returns a fresh buffer: segments are views of one large buffer, and
    // transferring a view would detach all of it.
    const copy = frameAudioForModel(model, samples)
    return ask(model, (id) => ({ type: 'transcribe', id, samples: copy, vocabulary: names ? vocabulary : [], language, cohereStyle: 'verbatim' }), [copy.buffer], signal)
  }

  /**
   * Transcribes one piece of 16 kHz audio (at most the model's longest segment) with a local model.
   * Live dictation sends each piece as the user pauses (`liveTranscription.ts`). `names` false: somebody else's words,
   * which the model hears without this person's vocabulary. `signal`: stops it where the engine can.
   */
  async function transcribeLocalSamples(modelId: LocalSttModelId, samples: Float32Array, names = true, signal?: AbortSignal): Promise<string> {
    const model = findLocalSttModel(modelId)
    if (!model) throw new Error(`Unknown local dictation model: ${modelId}`)
    const release = hold()
    try {
      const { text } = await transcribeSegment(model, samples, names, signal)
      markReady(model.id)
      return text
    } finally {
      release()
    }
  }

  /**
   * Transcribes a recording with a local model, one segment at a time. `onPartial` receives the
   * text of the segments done so far after each one. Aborting `signal` stops before the next
   * segment goes to the worker and rejects; the segment the worker is already on stops too where the engine can.
   */
  async function transcribeWithLocalModel(
    modelId: LocalSttModelId,
    recording: Blob,
    onPartial?: (text: string) => void,
    signal?: AbortSignal
  ): Promise<string> {
    const model = findLocalSttModel(modelId)
    if (!model) throw new Error(`Unknown local dictation model: ${modelId}`)
    const release = hold()
    try {
      signal?.throwIfAborted()
      const state = localEngineState(model.id)
      const started = performance.now()
      const samples = await decodeRecording(recording, model.sampleRate)
      const decoded = performance.now()
      const minSamples = Math.ceil(MIN_SEGMENT_SECONDS * model.sampleRate)
      const parts: string[] = []
      const gates: SpeechGateOutcome[] = []
      let segments = 0
      for (const segment of splitIntoSegments(samples, model.sampleRate, model.maxSegmentSeconds)) {
        signal?.throwIfAborted()
        if (segment.length < minSamples || isSilent(segment)) continue
        segments++
        const { text, gate } = await transcribeSegment(model, segment, true, signal).catch((error: unknown) => {
          signal?.throwIfAborted()
          throw error
        })
        gates.push(gate ?? 'off')
        if (text) {
          parts.push(text)
          if (!signal?.aborted) onPartial?.(joinTranscriptParts(parts))
        }
      }
      signal?.throwIfAborted()
      markReady(model.id)
      const seconds = (samples.length / model.sampleRate).toFixed(1)
      console.info(
        `[dictation] ${model.label}: ${seconds} s of audio, decoded in ${Math.round(decoded - started)} ms, ` +
          `${segments} segment(s) in ${Math.round(performance.now() - decoded)} ms, model was ${state}`
      )
      if (parts.length === 0 && samples.length > 0) {
        // Why a recording gave no text: too quiet, the speech gate said no speech, or the model heard nothing.
        console.info(
          `[dictation] ${model.id}: no text from ${seconds} s of audio, peak RMS ${peakRms(samples, model.sampleRate).toFixed(4)}, ` +
            `speech gate ${gates.length ? gates.join(', ') : 'not run (silent)'}`
        )
      }
      return joinTranscriptParts(parts)
    } finally {
      release()
    }
  }

  return { disposeLocalEngine, unloadIdle, localEngineState, holdForRecording, onlyForBegunRecordings, warmLocalEngine, transcribeLocalSamples, transcribeWithLocalModel }
}

export const {
  disposeLocalEngine,
  unloadIdle,
  localEngineState,
  holdForRecording,
  onlyForBegunRecordings,
  warmLocalEngine,
  transcribeLocalSamples,
  transcribeWithLocalModel
} = createLocalEngine()
