import { joinTranscriptParts } from './postProcess'
import { findLocalSttModel, type DictationSelection } from '../../shared/dictation'
import { encodeWav } from '../speechRelay/audioEncoding'
import { isSilent, MIN_SEGMENT_SECONDS, peakRms } from './audio'
import { DICTATION_CHUNKS, FRAME_SECONDS, LiveChunker, SILENCE_FLOOR, type LiveChunkOptions } from './liveChunker'
import { agreedLength, type LiveWords } from './liveWords'
import { holdForRecording, localEngineState, transcribeLocalSamples } from './localEngine'
import { capturePcm, type PcmCapture } from './pcmCapture'
import { transcribeWithProvider } from './providerEngine'
import { errorText } from '../lib/errorText'

/** Passes over the open piece start at least this far apart, and the first once it holds this much. */
const PASS_SECONDS = 1
/** Quiet this long means the speaker paused: a pass that starts now hears every word, so its text can be the final text. */
const PAUSE_SECONDS = 0.2
/**
 * Longest pass that is over before a voice turn that ends now needs its final text, 0.8 s after the last word. One that
 * starts in a pause has longer: it is the final text, unless at least one more word and another 0.8 s follow.
 */
const PASS_LIMIT_MS = { talking: 600, paused: 1200 }
/**
 * For each model, how many seconds of sound took it longer than `PASS_LIMIT_MS`: a piece that long gets no pass until one
 * is fast enough again. Kept between recordings, as each turn from a phone is one.
 */
const tooLong = new Map<string, { talking: number; paused: number }>()
/** After a pause this long the recording is most likely over: a slow model starts too, as its pass is then the final one. */
const LONG_PAUSE_SECONDS = 1
/** Sound this much louder than the pause a pass ended in may be a word the pass did not hear. */
const NEW_SOUND_RATIO = 1.5

/** An online model hears pieces at this rate and of at most this length: well under what one request may carry. */
const ONLINE = { sampleRate: 16_000, maxSegmentSeconds: 28 }

/** What hears the pieces. `ready` says whether passes over the open piece may run; an online model makes none, each would be paid for. */
interface PieceModel {
  label: string
  sampleRate: number
  maxSegmentSeconds: number
  /** `signal`: nobody wants the text any more; a model on this computer then stops where it can. */
  transcribe(samples: Float32Array, signal: AbortSignal): Promise<string>
  ready(): boolean
  /** Keeps the model loaded until the returned function is called. */
  hold(): () => void
}

function pieceModel(selection: DictationSelection, names: boolean): PieceModel {
  if (selection.source === 'provider') {
    const { providerId, modelId, label } = selection
    return {
      ...ONLINE,
      label,
      transcribe: (samples) => transcribeWithProvider(providerId, modelId, new Blob([encodeWav(samples, ONLINE.sampleRate)], { type: 'audio/wav' })),
      ready: () => false,
      hold: () => () => undefined
    }
  }
  const model = findLocalSttModel(selection.modelId)
  if (!model) throw new Error(`Unknown local dictation model: ${selection.modelId}`)
  return { ...model, transcribe: (samples, signal) => transcribeLocalSamples(model.id, samples, names, signal), ready: () => localEngineState(model.id) === 'ready', hold: () => holdForRecording(model.id) }
}

/** Whether `piece` holds only more of the same quiet after `from`, where a pass that ended in a pause stopped hearing it. */
function onlyQuietAfter(piece: Float32Array, from: number, sampleRate: number): boolean {
  if (from === piece.length) return true
  // The pass may end within a window the chunker had not measured yet, where the next word may start.
  const measured = Math.max(0, from - Math.round(FRAME_SECONDS * sampleRate))
  const pause = piece.subarray(Math.max(0, from - Math.round(PAUSE_SECONDS * sampleRate)), measured)
  return peakRms(piece.subarray(measured), sampleRate) <= Math.max(SILENCE_FLOOR, NEW_SOUND_RATIO * peakRms(pause, sampleRate))
}

/**
 * Dictation that transcribes while the user speaks: the microphone's raw audio is cut into
 * pieces at pauses (`liveChunker.ts`) and each piece goes to the model as soon as it ends, so
 * stopping only waits for the audio since the last pause. The piece still being spoken is heard
 * again and again meanwhile, so its words show early; its final pass replaces them.
 */
export interface LiveTranscription {
  /**
   * Returns the turn's text through an absolute sample position from this capture's start.
   * The position must be within the buffered PCM and defaults to the latest received sample.
   * Later samples stay buffered for the next turn.
   */
  flush: (endSample?: number) => Promise<string>
  /** The stop was asked and only its tail is still to come: the final text goes before any words on the way to it. */
  ending: () => void
  /** Drops the current turn and its pending audio without closing the capture. */
  discard: () => void
  /**
   * Stops listening. `captured` settles once the audio up to the stop is in, after which the
   * microphone can be released. `text` is the transcript since the start or the latest flush.
   */
  finish: () => { captured: Promise<void>; text: Promise<string> }
  /** Stops listening and drops the transcript. */
  cancel: () => void
}

export interface LiveTranscriptionOptions {
  /** Receives all of the turn's words so far, null for none, and whether that turn is still being recorded. */
  onWords?: (words: LiveWords | null, current: boolean) => void
  /** Feeds the detector from the same capture that supplies the sample positions for flush. */
  onSamples?: (samples: Float32Array) => void
  /** Tests replace the Web Audio capture. */
  capture?: typeof capturePcm
  /** How audio is cut into pieces; dictation's pause segmentation by default. */
  chunks?: Omit<LiveChunkOptions, 'sampleRate'>
  /** False for somebody else's words: the model does not get this person's vocabulary. */
  names?: boolean
}

export async function startLiveTranscription(
  selection: DictationSelection,
  stream: MediaStream,
  { onWords, onSamples, capture = capturePcm, chunks = DICTATION_CHUNKS, names = true }: LiveTranscriptionOptions = {}
): Promise<LiveTranscription> {
  const model = pieceModel(selection, names)
  const chunker = new LiveChunker({
    sampleRate: model.sampleRate,
    ...chunks,
    maxSeconds: Math.min(chunks.maxSeconds, model.maxSegmentSeconds)
  })
  const minSamples = Math.ceil(MIN_SEGMENT_SECONDS * model.sampleRate)
  /** Every turn's; a cancel stops them all. */
  const stops = new Set<AbortController>()
  /** `heard` is the open piece's text by its last pass, `agreed` how much of it the pass before heard too. */
  const freshTurn = () => {
    const stop = new AbortController()
    stops.add(stop)
    return { parts: [] as string[], heard: '', agreed: 0, failure: null as Error | null, discarded: false, stop }
  }
  type Turn = ReturnType<typeof freshTurn>
  let current = freshTurn()
  let queue: Promise<void> = Promise.resolve()
  let listening = true
  let cancelled = false
  let recordedSamples = 0
  let pieces = 0
  /** Finished pieces whose final pass is still to come or running. */
  let waiting = 0
  let passes = onWords !== undefined
  let passing = false
  /** The last pass over the open piece: how much it heard, whether that ended in a pause, and its text once it is there. */
  let lastPass: { samples: number; paused: boolean; text: Promise<string> } | null = null
  const slowFrom = tooLong.get(model.label) ?? { talking: Infinity, paused: Infinity }
  tooLong.set(model.label, slowFrom)
  /** The recording's length at which the next pass may start: the sound is the clock. */
  let nextPass = 0

  const report = (turn: Turn): void => {
    const settled = joinTranscriptParts([...turn.parts, turn.heard.slice(0, turn.agreed)])
    const text = joinTranscriptParts([...turn.parts, turn.heard])
    onWords?.(text ? { settled, open: text.slice(settled.length) } : null, turn === current)
  }

  const transcribe = async (samples: Float32Array, turn: Turn): Promise<string> => {
    // The time says how fast the model is only when it is loaded and does nothing else.
    const timed = model.ready() && !passing
    const started = performance.now()
    const text = await model.transcribe(samples, turn.stop.signal)
    if (timed) {
      const took = performance.now() - started
      const seconds = samples.length / model.sampleRate
      for (const when of ['talking', 'paused'] as const) {
        if (took > PASS_LIMIT_MS[when]) slowFrom[when] = Math.min(slowFrom[when], seconds)
        else if (seconds >= slowFrom[when]) slowFrom[when] = Infinity
      }
    }
    return text
  }

  /** Queues a finished piece for its final pass; pieces are transcribed one at a time, in order. */
  const send = (piece: Float32Array): void => {
    const pass = lastPass
    lastPass = null
    const heardAll = pass?.paused && pass.samples <= piece.length && onlyQuietAfter(piece, pass.samples, model.sampleRate) ? pass.text : null
    if (piece.length < minSamples || isSilent(piece)) return
    const turn = current
    pieces++
    waiting++
    queue = queue.then(async () => {
      if (cancelled || turn.discarded) return
      // A pass that failed or heard nothing is not taken for the final one.
      const heard = await heardAll?.catch(() => '')
      if (cancelled || turn.discarded) return
      const text = heard || await transcribe(piece, turn).catch((error: unknown) => {
        // Stopped on purpose is no failure.
        if (!cancelled && !turn.discarded) turn.failure ??= error instanceof Error ? error : new Error(errorText(error))
        return turn.heard
      })
      if (cancelled || turn.discarded || (!text && !turn.heard)) return
      if (text) turn.parts.push(text)
      turn.heard = ''
      turn.agreed = 0
      report(turn)
    }).finally(() => { waiting-- })
  }

  /**
   * Hears the open piece again when there is something new in it and the model is free: at each pause, and between pauses
   * while the model is fast enough. After a pass the model rests as long as the pass took, but not into a pause.
   */
  const passAgain = async (): Promise<void> => {
    const { pendingSamples, soundEnd } = chunker
    const pause = (pendingSamples - soundEnd) / model.sampleRate
    const paused = pause >= PAUSE_SECONDS
    if (!passes || passing || waiting > 0 || !soundEnd || pendingSamples < PASS_SECONDS * model.sampleRate) return
    if (lastPass && soundEnd <= lastPass.samples && (lastPass.paused || !paused)) return
    if (pause < LONG_PAUSE_SECONDS && pendingSamples >= slowFrom[paused ? 'paused' : 'talking'] * model.sampleRate) return
    // A piece long enough for its pause to end it gets its final pass right away.
    if (paused ? pendingSamples >= chunks.minSeconds * model.sampleRate : recordedSamples < nextPass) return
    if (!model.ready()) return
    const turn = current
    const started = recordedSamples
    const heard = transcribe(chunker.peek(), turn)
    passing = true
    lastPass = { samples: pendingSamples, paused, text: heard }
    try {
      const text = await heard
      if (cancelled || turn.discarded) return
      turn.agreed = agreedLength(turn.heard, text)
      turn.heard = text
      report(turn)
    } catch (error) {
      if (cancelled || turn.discarded) return
      // The final passes go on and report what is wrong, if it still is.
      passes = false
      console.warn('[dictation] Words are shown only at pauses from here:', error)
    } finally {
      passing = false
      nextPass = Math.max(started + PASS_SECONDS * model.sampleRate, 2 * recordedSamples - started)
    }
  }

  const release = model.hold()
  const pcm: PcmCapture = await capture(stream, model.sampleRate, (samples) => {
    if (!listening) return
    recordedSamples += samples.length
    for (const piece of chunker.push(samples)) send(piece)
    void passAgain()
    onSamples?.(samples)
  }).catch((error: unknown) => {
    release()
    throw error
  })

  return {
    flush: async (endSample = recordedSamples) => {
      const pending = chunker.pendingSamples
      const take = endSample - (recordedSamples - pending)
      if (!Number.isInteger(take) || take < 0 || take > pending) {
        throw new RangeError('The voice turn boundary is outside the buffered audio')
      }
      send(chunker.finish(take))
      const turn = current
      current = freshTurn()
      await queue
      stops.delete(turn.stop)
      if (turn.failure) throw turn.failure
      return joinTranscriptParts(turn.parts)
    },
    ending: () => { passes = false },
    discard: () => {
      current.discarded = true
      current.stop.abort()
      stops.delete(current.stop)
      current = freshTurn()
      lastPass = null
      chunker.finish()
    },
    finish: () => {
      passes = false
      const stopped = performance.now()
      const captured = pcm.flush().then(() => {
        listening = false
        pcm.close()
      })
      const text = captured.then(async () => {
        const tail = chunker.finish()
        send(tail)
        await queue
        if (current.failure) throw current.failure
        console.info(
          `[dictation] ${model.label} live: ${(recordedSamples / model.sampleRate).toFixed(1)} s of audio in ${pieces} piece(s), ` +
            `the last ${(tail.length / model.sampleRate).toFixed(1)} s done ${Math.round(performance.now() - stopped)} ms after the stop`
        )
        return joinTranscriptParts(current.parts)
      }).finally(release)
      return { captured, text }
    },
    cancel: () => {
      listening = false
      cancelled = true
      for (const stop of stops) stop.abort()
      release()
      pcm.close()
    }
  }
}
