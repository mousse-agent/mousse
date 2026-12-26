import type { LocalModelState } from '../../shared/localModels'
import {
  PHONE_SPEECH_MAX_TEXT_BYTES,
  PHONE_SPEECH_METHODS,
  type NamedSpeechModel,
  type PhoneSpeechAudioPart,
  type PhoneSpeechChoice,
  type PhoneSpeechDownloadProgress,
  type PhoneSpeechErrorCode,
  type PhoneSpeechKind,
  type PhoneSpeechMethod,
  type PhoneSpeechOptions,
  type PhoneSpeechRefusal,
  type PhoneSpeechSelection,
  type SpeechConfigureParams,
  type SpeechRemoteProgressEvent
} from '../../shared/speechRelay'
import { RecordingSender, type SentWords } from '../../shared/recordingSender'
import { ipcErrorMessage } from '../utils/voiceErrors'
import { creditHeard, trackAudioElementCues, type SpeakOptions } from '../readAloud/playback'
import { projectSpansAcrossParts, type SpeechHighlightSpan, type SpeechPiece } from '../readAloud/speechText'
import { base64ToBytes, bytesToBase64 } from '../speechRelay/audioEncoding'
import { createLevelMeter } from './audioLevels'
import { forOlderComputer, notReadyText, RemoteSpeechError } from './olderComputer'
import { currentSpeechPreferences, useSpeechPreferences, type RemoteSpeechModel } from './speechPreferences'

export { RemoteSpeechError }

const progressHandlers = new Map<string, (data: unknown) => void>()
let unsubscribeProgress: (() => void) | null = null
let requestSeq = 0

function nextRequestId(prefix: string): string {
  requestSeq += 1
  const rand = Math.random().toString(36).slice(2, 10)
  return `${prefix}_${Date.now().toString(36)}_${requestSeq}_${rand}`
}

function attachProgressListener(): void {
  if (unsubscribeProgress || progressHandlers.size === 0) return
  const subscribe = window.mousse?.speech?.onRemoteProgress
  if (!subscribe) return
  unsubscribeProgress = subscribe((event: SpeechRemoteProgressEvent) => {
    const handler = progressHandlers.get(event.requestId)
    if (handler) handler(event.data)
  })
}

function detachProgressListenerIfIdle(): void {
  if (progressHandlers.size > 0 || !unsubscribeProgress) return
  unsubscribeProgress()
  unsubscribeProgress = null
}

function isRefusal(value: unknown): value is PhoneSpeechRefusal {
  return (
    Boolean(value) &&
    typeof value === 'object' &&
    (value as { ok?: unknown }).ok === false &&
    typeof (value as { code?: unknown }).code === 'string' &&
    typeof (value as { error?: unknown }).error === 'string'
  )
}

function unwrapSpeechAnswer<T>(value: unknown, fallbackError: string): T {
  if (isRefusal(value)) throw new RemoteSpeechError(value.code, value.error, value.stopped === true)
  if (!value || typeof value !== 'object') throw new Error(fallbackError)
  return value as T
}

/**
 * Sends one speech RPC (`speech.*`) to another connected computer through this daemon's
 * `speech.remote.call` bridge, streaming live progress and cancelling cleanly on abort.
 */
export async function remoteSpeechCall<T>(
  node: string,
  method: PhoneSpeechMethod,
  params: Record<string, unknown>,
  options: { signal?: AbortSignal; onProgress?: (data: unknown) => void } = {}
): Promise<T> {
  if (options.signal?.aborted) throw new Error('The request was cancelled.')
  const requestId = nextRequestId('sr')
  if (options.onProgress) {
    progressHandlers.set(requestId, options.onProgress)
    attachProgressListener()
  }
  const onAbort = (): void => {
    void window.mousse.platformRequest
      .request('speech.remote.cancel', { requestId })
      .catch(() => undefined)
  }
  options.signal?.addEventListener('abort', onAbort, { once: true })
  try {
    return await window.mousse.platformRequest.request<T>('speech.remote.call', {
      node,
      method,
      params,
      requestId,
      // This window may run with a service from before the update, which would send the warm-up without asking that
      // computer whether its dictation goes on. It refuses a field it does not know, and nothing goes out.
      ...(method === PHONE_SPEECH_METHODS.warm && params.kind === 'dictation' ? { asksFirst: true } : {})
    })
  } finally {
    options.signal?.removeEventListener('abort', onAbort)
    if (options.onProgress) {
      progressHandlers.delete(requestId)
      detachProgressListenerIfIdle()
    }
  }
}

/** The model this computer asks `node` for; undefined for that computer's own choice. */
function modelAskedOf(node: string, kind: PhoneSpeechKind): RemoteSpeechModel | undefined {
  return currentSpeechPreferences().remoteModels?.[node]?.[kind]
}

/** `error`, with the picked model's name (`label`) when it says that model is not ready there. */
function withName(error: unknown, label: string | undefined): unknown {
  return label && error instanceof RemoteSpeechError && error.code === 'no_model' ? new RemoteSpeechError('no_model', notReadyText(label)) : error
}

/** What `node` offers for `kind`; with `model`, also the voice and voices of that model. */
export async function fetchRemoteSpeechOptions(
  node: string,
  kind: PhoneSpeechKind,
  signal?: AbortSignal,
  model?: PhoneSpeechChoice
): Promise<PhoneSpeechOptions> {
  const ask = (params: Record<string, unknown>) => remoteSpeechCall<unknown>(node, PHONE_SPEECH_METHODS.options, params, { signal })
  const read = async (params: Record<string, unknown>) =>
    unwrapSpeechAnswer<PhoneSpeechOptions>(await ask(params), 'Could not read speech settings from the remote computer.')
  if (!model) return read({ kind })
  try {
    return await read({ kind, model })
  } catch (error) {
    const plain = signal?.aborted ? null : await forOlderComputer({ kind, model }, error, async () => ({}))
    if (!plain) throw error
    // The voices in this answer are those of that computer's own choice, not of `model`.
    const { voice: _voice, modelVoices: _voices, ...offer } = await read(plain)
    return offer
  }
}

/** Saves which model `node` itself uses for `kind`; nothing changes on this computer. */
export async function chooseRemoteSpeechModel(
  node: string,
  kind: PhoneSpeechKind,
  selection: PhoneSpeechChoice
): Promise<PhoneSpeechSelection> {
  const answer = await remoteSpeechCall<unknown>(node, PHONE_SPEECH_METHODS.choose, { kind, selection })
  return unwrapSpeechAnswer<{ ok: true; selection: PhoneSpeechSelection }>(answer, 'Could not save the model on the other computer.').selection
}

/** Saves the speed or the voice `node` itself reads aloud with. */
export async function configureRemoteSpeech(node: string, patch: SpeechConfigureParams): Promise<void> {
  const answer = await remoteSpeechCall<unknown>(node, PHONE_SPEECH_METHODS.configure, { ...patch })
  unwrapSpeechAnswer<{ ok: true }>(answer, 'Could not save the setting on the other computer.')
}

export async function downloadRemoteSpeechModel(
  node: string,
  kind: PhoneSpeechKind,
  modelId: string,
  options: { signal?: AbortSignal; onStatus?: (state: LocalModelState) => void } = {}
): Promise<LocalModelState> {
  const answer = await remoteSpeechCall<unknown>(
    node,
    PHONE_SPEECH_METHODS.download,
    { kind, modelId },
    {
      signal: options.signal,
      onProgress: (data) => {
        const progress = data as Partial<PhoneSpeechDownloadProgress> | null
        if (progress?.type === 'status' && progress.state) options.onStatus?.(progress.state)
      }
    }
  )
  const ok = unwrapSpeechAnswer<{ ok: true; state: LocalModelState }>(
    answer,
    'Could not download the model on the remote computer.'
  )
  return ok.state
}

export async function cancelRemoteSpeechDownload(
  node: string,
  kind: PhoneSpeechKind,
  modelId: string
): Promise<LocalModelState> {
  const answer = await remoteSpeechCall<unknown>(node, PHONE_SPEECH_METHODS.cancelDownload, { kind, modelId })
  const ok = unwrapSpeechAnswer<{ ok: true; state: LocalModelState }>(
    answer,
    'Could not cancel the download on the remote computer.'
  )
  return ok.state
}

export async function deleteRemoteSpeechModel(
  node: string,
  kind: PhoneSpeechKind,
  modelId: string
): Promise<{ state: LocalModelState; selection: PhoneSpeechSelection | null }> {
  const answer = await remoteSpeechCall<unknown>(node, PHONE_SPEECH_METHODS.deleteModel, { kind, modelId })
  const ok = unwrapSpeechAnswer<{ ok: true; state: LocalModelState; selection: PhoneSpeechSelection | null }>(
    answer,
    'Could not delete the model on the remote computer.'
  )
  return { state: ok.state, selection: ok.selection }
}

// ---------------------------------------------------------------------------------------------
// Remote STT (Dictation)
// ---------------------------------------------------------------------------------------------

/**
 * Gets the dictation model `node` runs for this computer ready, unless another computer is chosen first. The service
 * sends it only where it cannot stop a dictation (`registerSpeechRemoteMethods.ts`).
 */
export function warmRemoteDictation(node: string): void {
  const model = modelAskedOf(node, 'dictation')?.model
  const stop = new AbortController()
  const unfollow = useSpeechPreferences.subscribe(({ preferences }) => preferences.dictationNode !== node && stop.abort())
  void remoteSpeechCall(node, PHONE_SPEECH_METHODS.warm, { kind: 'dictation', ...(model ? { model } : {}) }, { signal: stop.signal })
    .catch(() => undefined)
    .finally(unfollow)
}

const codeOf = (error: unknown): string => String((error as { code?: unknown } | null)?.code)

/** Codes of a call that did not get through, or whose answer was lost: that computer's link, or this one's own service. */
const LINK_BROKE: ReadonlySet<string> = new Set([
  'computer_offline', 'computer_connecting', 'rate_limited', 'deadline_exceeded', 'service_reconnecting', 'service_connection_lost', 'service_timeout'
])

/** Codes of a computer that does not let this one in, or is not paired with it any more. */
const NO_ACCESS: ReadonlySet<string> = new Set(['computer_forbidden', 'unknown_computer'])

/**
 * Sends a recording to `node` while it is made: the words so far come back as `onWords`, and `finish` gives the text.
 * It runs with `model`, or else the one this computer asks `node` for.
 */
export function sendRecording(
  node: string,
  { mimeType, model }: { mimeType: string; model?: PhoneSpeechChoice },
  onWords: (words: SentWords) => void
): RecordingSender {
  const asked = model ? undefined : modelAskedOf(node, 'dictation')
  const named = model ?? asked?.model
  /** That computer holds sound of this recording: a no from then on ends it, and is no sign of a computer that never took any. */
  let taken = false
  return new RecordingSender({
    call: async (method, params, options) => {
      try {
        const answer = unwrapSpeechAnswer<{ bytes?: number }>(await remoteSpeechCall<unknown>(node, method, params, options), 'Dictation failed on the remote computer.')
        if (answer.bytes) taken = true
        return answer
      } catch (error) {
        // `bad_request` is that computer, `invalid_params` this one's own service, while it runs an older version.
        if (['bad_request', 'invalid_params'].includes(codeOf(error)))
          throw new RemoteSpeechError('invalid', 'Dictation on another computer needs the same version of Mousse on both. Update and restart Mousse on both computers.')
        if (taken && NO_ACCESS.has(codeOf(error))) throw new RemoteSpeechError('failed', ipcErrorMessage(error), true)
        throw withName(error, asked?.label)
      }
    },
    linkBroke: (error) => LINK_BROKE.has(codeOf(error)),
    final: (error) => (error instanceof RemoteSpeechError && error.stopped) || NO_ACCESS.has(codeOf(error)),
    encode: bytesToBase64
  }, { mimeType, ...(named ? { model: named } : {}) }, onWords)
}

// ---------------------------------------------------------------------------------------------
// Remote TTS (Read aloud)
// ---------------------------------------------------------------------------------------------

export interface AssembledAudioClip {
  audio: Uint8Array<ArrayBuffer>
  mimeType: string
  rate: number
}

/** Reassembles streamed `PhoneSpeechAudioPart` pieces into ordered, playable audio clips. */
export class ClipAssembler {
  private readonly pending = new Map<
    number,
    { parts: Map<number, Uint8Array>; lastPart: number | null; mimeType: string; rate: number }
  >()
  private nextClip = 0

  push(part: PhoneSpeechAudioPart): AssembledAudioClip[] {
    let entry = this.pending.get(part.clip)
    if (!entry) {
      entry = { parts: new Map(), lastPart: null, mimeType: part.mimeType, rate: part.rate }
      this.pending.set(part.clip, entry)
    }
    entry.parts.set(part.part, base64ToBytes(part.data))
    if (part.last) entry.lastPart = part.part

    const ready: AssembledAudioClip[] = []
    while (true) {
      const current = this.pending.get(this.nextClip)
      if (!current || current.lastPart === null) break
      const expected = current.lastPart + 1
      if (current.parts.size < expected) break
      let total = 0
      const ordered: Uint8Array[] = []
      let complete = true
      for (let i = 0; i < expected; i += 1) {
        const chunk = current.parts.get(i)
        if (!chunk) {
          complete = false
          break
        }
        ordered.push(chunk)
        total += chunk.byteLength
      }
      if (!complete) break
      const merged = new Uint8Array(new ArrayBuffer(total))
      let offset = 0
      for (const chunk of ordered) {
        merged.set(chunk, offset)
        offset += chunk.byteLength
      }
      ready.push({ audio: merged, mimeType: current.mimeType, rate: current.rate })
      this.pending.delete(this.nextClip)
      this.nextClip += 1
    }
    return ready
  }
}

const textEncoder = new TextEncoder()

/** Splits text into UTF-8 chunks that each fit inside `PHONE_SPEECH_MAX_TEXT_BYTES`. */
export function splitRemoteSpeechText(text: string, maxBytes = PHONE_SPEECH_MAX_TEXT_BYTES): string[] {
  const trimmed = text.trim()
  if (!trimmed) return []
  if (textEncoder.encode(trimmed).byteLength <= maxBytes) return [trimmed]
  const chunks: string[] = []
  let current = ''
  const flush = (): void => {
    if (current.trim()) chunks.push(current.trim())
    current = ''
  }
  for (const paragraph of trimmed.split(/\n{2,}/)) {
    const piece = paragraph.trim()
    if (!piece) continue
    const candidate = current ? `${current}\n\n${piece}` : piece
    if (textEncoder.encode(candidate).byteLength <= maxBytes) {
      current = candidate
      continue
    }
    flush()
    if (textEncoder.encode(piece).byteLength <= maxBytes) {
      current = piece
      continue
    }
    // Single oversized paragraph: split on words, falling back to characters.
    for (const word of piece.split(/\s+/)) {
      const next = current ? `${current} ${word}` : word
      if (textEncoder.encode(next).byteLength <= maxBytes) {
        current = next
      } else {
        flush()
        if (textEncoder.encode(word).byteLength <= maxBytes) {
          current = word
        } else {
          let buf = ''
          for (const char of word) {
            if (textEncoder.encode(buf + char).byteLength > maxBytes) {
              if (buf) chunks.push(buf)
              buf = char
            } else {
              buf += char
            }
          }
          current = buf
        }
      }
    }
  }
  flush()
  return chunks
}

/** Told as a clip ends or is stopped: the seconds of its audio played, and the share (0 when its length is unknown). */
type ClipPlayed = (seconds: number, share: number) => void

function playAssembledClip(
  clip: AssembledAudioClip,
  options: SpeakOptions,
  output: { context: AudioContext; node: AudioNode },
  onStart: () => void,
  spans?: readonly SpeechHighlightSpan[],
  clearOnEnd = true,
  onPlayed?: ClipPlayed
): Promise<void> {
  return new Promise((resolve, reject) => {
    if (options.signal.aborted) return resolve()
    const url = URL.createObjectURL(new Blob([clip.audio], { type: clip.mimeType }))
    const audio = new Audio(url)
    audio.preservesPitch = true
    audio.defaultPlaybackRate = clip.rate
    audio.playbackRate = clip.rate
    output.context.createMediaElementSource(audio).connect(output.node)
    const stopCueTracking = trackAudioElementCues(audio, spans, options.onActiveCue, clearOnEnd)
    let unsubscribe = (): void => undefined
    const finish = (error?: Error, ended = false): void => {
      const seconds = Math.max(0, ended ? audio.currentTime : audio.currentTime - (output.context.outputLatency || 0) * clip.rate)
      onPlayed?.(seconds, ended ? 1 : Number.isFinite(audio.duration) && audio.duration > 0 ? Math.min(1, seconds / audio.duration) : 0)
      stopCueTracking()
      unsubscribe()
      options.signal.removeEventListener('abort', onAbort)
      audio.onended = null
      audio.onerror = null
      audio.pause()
      audio.removeAttribute('src')
      audio.load()
      URL.revokeObjectURL(url)
      if (error) reject(error)
      else resolve()
    }
    const onAbort = (): void => finish()
    const play = (): void => {
      audio
        .play()
        .then(onStart, (error: unknown) =>
          finish(error instanceof Error ? error : new Error(String(error)))
        )
    }
    options.signal.addEventListener('abort', onAbort)
    audio.onended = () => finish(undefined, true)
    audio.onerror = () => finish(new Error('The audio returned by the remote computer could not be played.'))
    unsubscribe = options.pause.subscribe((paused) => {
      if (paused) audio.pause()
      else play()
    })
    if (!options.pause.paused) play()
  })
}

/** Size a reading is cut into, so each part is fetched while the one before it plays and a lost one is small. */
export const REMOTE_SPEAK_PART_BYTES = 1500

/**
 * Cuts `markdown` into parts of whole paragraphs of about `partBytes` each, for reading on another computer. A code
 * block stays in one part, and only a part over the request limit is cut further.
 */
export function splitRemoteSpeechParts(markdown: string, partBytes = REMOTE_SPEAK_PART_BYTES): string[] {
  const groups: string[] = []
  let current = ''
  let inFence = false
  for (const paragraph of markdown.trim().split(/\n{2,}/)) {
    if (!paragraph.trim()) continue
    const candidate = current ? `${current}\n\n${paragraph}` : paragraph
    if (current && !inFence && textEncoder.encode(candidate).byteLength > partBytes) {
      groups.push(current)
      current = paragraph
    } else {
      current = candidate
    }
    if ((paragraph.match(/^\s*(```|~~~)/gm)?.length ?? 0) % 2 === 1) inFence = !inFence
  }
  if (current.trim()) groups.push(current)
  return groups.flatMap((group) => splitRemoteSpeechText(group))
}

/** Waits before each new try of a part that failed or came back incomplete. */
export const REMOTE_SPEAK_RETRY_DELAYS_MS = [300, 1000, 2500]
/** Refusals that another try would only repeat. */
const FINAL_REFUSALS: ReadonlySet<PhoneSpeechErrorCode> = new Set(['no_model', 'invalid'])

interface SegmentFetch {
  /** The next clip of this part, in order; null once every clip that will arrive has been taken. */
  next(): Promise<AssembledAudioClip | null>
  /** Settles when no more clips will arrive: null when the part came in whole, else the last error. */
  outcome: Promise<unknown>
  /** Bytes of all its clips, once the part came in whole. */
  size(): number | undefined
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve()
    const done = (): void => {
      clearTimeout(timer)
      signal.removeEventListener('abort', done)
      resolve()
    }
    const timer = setTimeout(done, ms)
    signal.addEventListener('abort', done, { once: true })
  })
}

/**
 * Starts fetching one part's audio from `node` at once and keeps its clips until they are played. A try that fails or
 * comes back with clips missing is tried again after a short wait; the clips already kept are not sent to the
 * speakers twice.
 */
function fetchSegment(
  node: string,
  text: string,
  /** The speed and the model to ask for. */
  wishes: Record<string, unknown>,
  /** Fields this computer turned out to be too old for; kept for the parts that follow. */
  unsupported: Set<string>,
  signal: AbortSignal,
  retryDelays: readonly number[]
): SegmentFetch {
  const queue: AssembledAudioClip[] = []
  let kept = 0
  let bytes = 0
  let whole = false
  let finished = false
  let wake: (() => void) | null = null
  const notify = (): void => {
    const fn = wake
    wake = null
    fn?.()
  }

  const outcome = (async (): Promise<unknown> => {
    for (let attempt = 0; ; attempt++) {
      const skip = kept
      let seen = 0
      const assembler = new ClipAssembler()
      const params: Record<string, unknown> = { text }
      for (const [field, wish] of Object.entries(wishes)) if (wish !== undefined && !unsupported.has(field)) params[field] = wish
      try {
        const answer = await remoteSpeechCall<unknown>(node, PHONE_SPEECH_METHODS.speak, params, {
          signal,
          onProgress: (data) => {
            const part = data as Partial<PhoneSpeechAudioPart> | null
            if (part?.type !== 'audio' || typeof part.data !== 'string') return
            for (const clip of assembler.push(part as PhoneSpeechAudioPart)) {
              seen += 1
              if (seen <= skip) continue
              kept += 1
              bytes += clip.audio.byteLength
              queue.push(clip)
              notify()
            }
          }
        })
        const ok = unwrapSpeechAnswer<{ ok: true; clips: number }>(answer, 'Read aloud failed on the remote computer.')
        // A clip with a part missing never assembles, and holds back the ones after it.
        if (typeof ok.clips === 'number' && kept < ok.clips) throw new Error(`Got ${kept} of ${ok.clips} clips.`)
        whole = true
        return null
      } catch (error) {
        if (signal.aborted) return null
        let failure = error
        try {
          const fewer = kept === 0 ? await forOlderComputer(params, error, () => fetchRemoteSpeechOptions(node, 'readAloud', signal)) : null
          if (fewer) {
            for (const field of Object.keys(params)) if (!(field in fewer)) unsupported.add(field)
            attempt -= 1
            continue
          }
        } catch (refused) {
          if (signal.aborted) return null
          failure = refused
        }
        const final = failure instanceof RemoteSpeechError && FINAL_REFUSALS.has(failure.code)
        if (final || attempt >= retryDelays.length) return failure
        console.warn(`[read aloud] part failed, trying again (${attempt + 1}/${retryDelays.length})`, failure)
        await sleep(retryDelays[attempt]!, signal)
        if (signal.aborted) return null
      }
    }
  })().finally(() => {
    finished = true
    notify()
  })

  const next = (): Promise<AssembledAudioClip | null> => {
    if (queue.length > 0) return Promise.resolve(queue.shift()!)
    if (finished || signal.aborted) return Promise.resolve(null)
    return new Promise((resolve) => {
      const onAbort = (): void => {
        wake = null
        resolve(null)
      }
      signal.addEventListener('abort', onAbort, { once: true })
      wake = () => {
        signal.removeEventListener('abort', onAbort)
        resolve(queue.length > 0 ? queue.shift()! : next())
      }
    })
  }

  return { next, outcome, size: () => (whole ? bytes : undefined) }
}

/** One `speech.speak` request's text, and the silence to leave after its audio, in seconds. */
interface RemoteSegment {
  text: string
  pauseAfter: number
  spans?: readonly SpeechHighlightSpan[]
}

export interface RemoteSpeakTuning {
  /** Waits before each new try of a failed part. */
  retryDelays?: readonly number[]
  /** Waits out the silence after a part; resolves early when `signal` aborts. */
  wait?: (ms: number, signal: AbortSignal) => Promise<void>
}

/**
 * Reads the parts `nextSegment` hands out on `node`, in order, through one `AudioContext`. The part after the one
 * playing is requested once this one has arrived, while it still plays, and never more than one ahead. A part's
 * `pauseAfter` is left as silence before the next one starts. A part that still fails after a few quiet tries is
 * skipped and logged; reading goes on with the rest. Only a reading that cannot start (its first part fails, or no
 * clip plays) rejects, and nothing has played then. A stop ends playback at once and cancels the request in flight.
 */
async function playRemoteSegments(
  node: string,
  nextSegment: (signal: AbortSignal) => Promise<RemoteSegment | null>,
  options: SpeakOptions,
  { retryDelays = REMOTE_SPEAK_RETRY_DELAYS_MS, wait = sleep }: RemoteSpeakTuning
): Promise<void> {
  const asked = modelAskedOf(node, 'readAloud')
  const wished: NamedSpeechModel | undefined = asked && { model: asked.model, ...(asked.voice ? { voice: asked.voice } : {}) }
  let started = false
  let playError: unknown = null
  // Ends the fetches of this reading however it ends, so no part is read on the other computer for nobody.
  const fetching = new AbortController()
  const signal = AbortSignal.any([options.signal, fetching.signal])
  let output: { context: AudioContext; node: AudioNode } | null = null
  const speakers = (): { context: AudioContext; node: AudioNode } => {
    if (output) return output
    const context = new AudioContext()
    const meter = createLevelMeter(context)
    meter.analyser.connect(context.destination)
    options.onLevels(meter.levels)
    return (output = { context, node: meter.analyser })
  }
  const onStart = (): void => {
    if (started) return
    started = true
    options.onPlaying()
  }
  const unsupported = new Set<string>()
  const fetchNext = async (): Promise<{ fetch: SegmentFetch; pauseAfter: number; spans?: readonly SpeechHighlightSpan[] } | null> => {
    const segment = await nextSegment(signal)
    if (!segment || signal.aborted) return null
    const speed = options.speed()
    return {
      fetch: fetchSegment(node, segment.text, { speed, ...wished }, unsupported, signal, retryDelays),
      pauseAfter: segment.pauseAfter / Math.max(1, speed),
      spans: segment.spans
    }
  }

  try {
    let upcoming = fetchNext()
    let silence: Promise<void> = Promise.resolve()
    for (;;) {
      const part = await upcoming
      if (!part || options.signal.aborted) break
      // The next part is requested once this one has arrived. If this was a first part that failed, the reading
      // ends below and `fetching` cancels that request.
      upcoming = part.fetch.outcome.then(fetchNext)
      await silence
      const partSpans = part.spans && part.spans.length > 0 ? part.spans : undefined
      // What was heard of the part, over all its clips: their bytes say how far into it each one is.
      let seconds = 0
      let playedBytes = 0
      let clipPlaying = false
      let credited = false
      const credit = (): void => {
        if (credited || clipPlaying) return
        credited = true
        const size = part.fetch.size()
        if (size && playedBytes) creditHeard(partSpans, seconds || 1, ((seconds || 1) * size) / playedBytes, options.onHeard)
        else creditHeard(partSpans, seconds, Infinity, options.onHeard)
      }
      options.signal.addEventListener('abort', credit, { once: true })
      try {
        for (;;) {
          const clip = await part.fetch.next()
          if (!clip || options.signal.aborted) break
          await options.pause.whenPlaying(options.signal)
          if (options.signal.aborted) break
          // Keep single-sentence remote pieces highlighted across every clip returned for that piece.
          // Multi-span pieces cannot be timed reliably across opaque host-split clips without protocol changes.
          const clipSpans = partSpans && partSpans.length === 1 ? partSpans : undefined
          try {
            clipPlaying = true
            await playAssembledClip(clip, options, speakers(), onStart, clipSpans, false, (played, share) => {
              seconds += played
              playedBytes += share * clip.audio.byteLength
              clipPlaying = false
              if (options.signal.aborted) credit()
            })
          } catch (error) {
            playError ??= error
            console.warn('[read aloud] a clip could not be played; skipping it', error)
          }
        }
      } finally {
        clipPlaying = false
        credit()
        options.signal.removeEventListener('abort', credit)
        if (partSpans) options.onActiveCue?.(null)
      }
      // A stop ends playback now: the cancel goes to the other computer, whose answer may come late or never.
      if (options.signal.aborted) return
      const failure = await part.fetch.outcome
      if (failure) {
        console.warn('[read aloud] skipped a part after retries', failure)
        if (!started) throw withName(failure, asked?.label)
      }
      // Counts from the end of this part, while the next one arrives.
      silence = part.pauseAfter > 0 ? wait(part.pauseAfter * 1000, signal) : Promise.resolve()
    }
    if (!started && !options.signal.aborted && playError) throw playError
  } finally {
    fetching.abort()
    if (output) void output.context.close().catch(() => undefined)
  }
}

/** Synthesizes `markdown` on `node` via `speech.speak` and plays it here, cut into parts (`splitRemoteSpeechParts`). */
export async function speakOnRemoteComputer(
  node: string,
  markdown: string,
  options: SpeakOptions,
  tuning: RemoteSpeakTuning = {}
): Promise<void> {
  const segments = splitRemoteSpeechParts(markdown)
  let index = 0
  if (segments.length === 0) return
  await playRemoteSegments(
    node,
    async () => (index < segments.length ? { text: segments[index++]!, pauseAfter: 0 } : null),
    options,
    tuning
  )
}

/**
 * Reads a reply that is still streaming in on `node`, one piece per request: the next piece is requested while the one
 * before it plays, and each piece's `pauseAfter` is kept as silence after it.
 */
export async function speakPiecesOnRemoteComputer(
  node: string,
  pieces: AsyncIterable<SpeechPiece>,
  options: SpeakOptions,
  tuning: RemoteSpeakTuning = {}
): Promise<void> {
  const buffered: RemoteSegment[] = []
  let ended = false
  let failure: unknown = null
  let wake: (() => void) | null = null
  const notify = (): void => {
    const fn = wake
    wake = null
    fn?.()
  }
  const pump = (async () => {
    try {
      for await (const piece of pieces) {
        const parts = splitRemoteSpeechParts(piece.text)
        const projected = projectSpansAcrossParts(piece.spans, parts.map((text) => text.length))
        parts.forEach((text, index) => {
          const spans = projected[index]
          buffered.push({
            text,
            pauseAfter: index === parts.length - 1 ? Math.max(0, piece.pauseAfter ?? 0) : 0,
            ...(spans ? { spans } : {})
          })
        })
        if (parts.length > 0) notify()
      }
    } catch (error) {
      failure = error
    } finally {
      ended = true
      notify()
    }
  })()

  const nextSegment = async (signal: AbortSignal): Promise<RemoteSegment | null> => {
    while (buffered.length === 0 && !ended && !signal.aborted) {
      await new Promise<void>((resolve) => {
        const done = (): void => {
          signal.removeEventListener('abort', done)
          wake = null
          resolve()
        }
        wake = done
        signal.addEventListener('abort', done, { once: true })
      })
    }
    return signal.aborted ? null : (buffered.shift() ?? null)
  }

  await playRemoteSegments(node, nextSegment, options, tuning)
  if (options.signal.aborted) return
  await pump
  if (failure) throw failure
}
