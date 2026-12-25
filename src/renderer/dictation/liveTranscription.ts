import { joinTranscriptParts } from './postProcess'
import { findLocalSttModel, type DictationSelection } from '../../shared/dictation'
import { isSilent, MIN_SEGMENT_SECONDS } from './audio'
import { DICTATION_CHUNKS, LiveChunker, type LiveChunkOptions } from './liveChunker'
import { agreedLength, type LiveWords } from './liveWords'
import { localEngineState, transcribeLocalSamples } from './localEngine'
import { capturePcm, type PcmCapture } from './pcmCapture'
import { howAgain, transcribeWithProvider } from './providerEngine'
import { startSpeechCheck } from './speechCheck'
import { MissingSpeech } from './missingSpeech'

/** Passes over the open piece start at least this far apart, and the first once it holds this much. */
const PASS_SECONDS = 1
/** Quiet this long means the speaker paused: a pass that starts now would only hold up the final text. */
const PAUSE_SECONDS = 0.2
/** A pause this long is worth one more pass when the last one did not hear the words before it. */
const LONG_PAUSE_SECONDS = 1

/** An online model hears pieces at this rate and of at most this length: longer ones cut fewer sentences, and show later. */
const ONLINE = { sampleRate: 16_000, maxSegmentSeconds: 28 }

/** A failed piece is sent again after this long, then after twice as long and so on, but not past the second time. */
const TRY_AGAIN_MS = 500
const TRY_AGAIN_FOR_MS = 10_000
/**
 * "Too many requests" is waited out, as long as the service says or in growing steps up to `STEP`. Past one `WAIT` or
 * `FOR` in all, such as when the day's requests are used up, the person gets the other words and Retry.
 */
const TOO_MANY_STEP_MS = 10_000
const TOO_MANY_WAIT_MS = 60_000
const TOO_MANY_FOR_MS = 5 * 60_000
/** Requests on their way at once for one recording: a long one can arrive in one go, from a phone or after a lost link. */
const REQUESTS_AT_ONCE = 3

/**
 * What hears the pieces. `ready` says whether passes over the open piece may run; an online model makes none, each would
 * be paid for. With `atOnce` a piece does not wait for the one before it, which is only on its way.
 */
interface PieceModel {
  label: string
  sampleRate: number
  maxSegmentSeconds: number
  transcribe(samples: Float32Array): Promise<string>
  /** Whether the recording holds speech between two of its samples; a piece without is not transcribed. */
  hasSpeech?(from: number, to: number): Promise<boolean>
  /** How a piece that failed with `error` may be sent again; without it, or null, it is not. */
  howAgain?: typeof howAgain
  /** Gets the sound as it is recorded. */
  push?(samples: Float32Array): void
  ready(): boolean
  atOnce?: boolean
  close?(): void
}

function pieceModel(selection: DictationSelection, knownSpeech: boolean): PieceModel {
  if (selection.source === 'provider') {
    const { providerId, modelId, label } = selection
    const check = knownSpeech ? null : startSpeechCheck()
    return {
      ...ONLINE,
      label,
      push: (samples) => check?.push(samples),
      transcribe: (samples) => transcribeWithProvider(providerId, modelId, samples, ONLINE.sampleRate),
      hasSpeech: check?.hasSpeech,
      howAgain,
      ready: () => false,
      atOnce: true,
      close: () => check?.close()
    }
  }
  const model = findLocalSttModel(selection.modelId)
  if (!model) throw new Error(`Unknown local dictation model: ${selection.modelId}`)
  return { ...model, transcribe: (samples) => transcribeLocalSamples(model.id, samples), ready: () => localEngineState(model.id) === 'ready' }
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
   * Later samples stay buffered for the next turn. Throws `MissingSpeech` when a piece of it could not be heard.
   */
  flush: (endSample?: number) => Promise<string>
  /** The stop was asked and only its tail is still to come: the final text goes before any words on the way to it. */
  ending: () => void
  /** Drops the current turn and its pending audio without closing the capture. */
  discard: () => void
  /**
   * Stops listening. `captured` settles once the audio up to the stop is in, after which the
   * microphone can be released. `text` is the transcript since the start or the latest flush, as `flush` gives it.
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
  /** Only speech is captured, so nothing checks for it before a piece goes to an online model. */
  knownSpeech?: boolean
}

export async function startLiveTranscription(
  selection: DictationSelection,
  stream: MediaStream,
  { onWords, onSamples, capture = capturePcm, chunks = DICTATION_CHUNKS, knownSpeech = false }: LiveTranscriptionOptions = {}
): Promise<LiveTranscription> {
  const model = pieceModel(selection, knownSpeech)
  const chunker = new LiveChunker({
    sampleRate: model.sampleRate,
    ...chunks,
    maxSeconds: Math.min(chunks.maxSeconds, model.maxSegmentSeconds)
  })
  const minSamples = Math.ceil(MIN_SEGMENT_SECONDS * model.sampleRate)
  /** `heard` is the open piece's text by its last pass, `agreed` how much of it the pass before heard too. */
  const freshTurn = () => ({
    parts: [] as string[],
    heard: '',
    agreed: 0,
    /** Pieces that could not be heard, with their place in `parts`. */
    missing: [] as Array<{ at: number; piece: Float32Array; error: unknown }>,
    discarded: false
  })
  type Turn = ReturnType<typeof freshTurn>
  let current = freshTurn()
  let queue: Promise<void> = Promise.resolve()
  let listening = true
  let cancelled = false
  let recordedSamples = 0
  /** Where the open piece starts. */
  let openSample = 0
  let pieces = 0
  /** Finished pieces whose final pass is still to come or running. */
  let waiting = 0
  let passes = onWords !== undefined
  let passing = false
  /** How much of the open piece the last pass heard. */
  let passedSamples = 0
  /** The recording's length at which the next pass may start: the sound is the clock. */
  let nextPass = 0

  const report = (turn: Turn): void => {
    const settled = joinTranscriptParts([...turn.parts, turn.heard.slice(0, turn.agreed)])
    const text = joinTranscriptParts([...turn.parts, turn.heard])
    onWords?.(text ? { settled, open: text.slice(settled.length) } : null, turn === current)
  }

  let placesFree = REQUESTS_AT_ONCE
  const forPlace: Array<() => void> = []
  /** The service takes no request before this. */
  let closedUntil = 0
  const until = (time: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, time - Date.now()))

  const transcribe = async (piece: Float32Array, dropped: () => boolean): Promise<string> => {
    let failedAt = 0
    let refusedAt = 0
    let wait = TRY_AGAIN_MS
    let step = TRY_AGAIN_MS
    for (let nextAt = 0; ; ) {
      if (nextAt > Date.now()) await until(nextAt)
      if (placesFree > 0) placesFree--
      else await new Promise<void>((resolve) => forPlace.push(resolve))
      try {
        while (closedUntil > Date.now() && !dropped()) await until(closedUntil)
        return dropped() ? '' : await model.transcribe(piece)
      } catch (error) {
        const again = model.howAgain?.(error)
        const now = Date.now()
        if (again?.tooMany) {
          refusedAt ||= now
          const pause = again.afterMs ?? step
          if (pause > TOO_MANY_WAIT_MS || now + pause - refusedAt > TOO_MANY_FOR_MS) throw error
          closedUntil = Math.max(closedUntil, now + pause)
          step = Math.min(step * 2, TOO_MANY_STEP_MS)
        } else {
          failedAt ||= now
          if (!again || now + wait - failedAt > TRY_AGAIN_FOR_MS) throw error
          nextAt = now + wait
          wait *= 2
        }
      } finally {
        // Not before a refusal is noted above: the next one waits too.
        const next = forPlace.shift()
        if (next) next()
        else placesFree++
      }
    }
  }

  const wholeText = (turn: Turn): string => {
    const text = joinTranscriptParts(turn.parts)
    if (!turn.missing.length) return text
    throw new MissingSpeech(turn.missing[0]!.error, text, async () => {
      await Promise.all(turn.missing.splice(0).map(async ({ at, piece }) => {
        try {
          turn.parts[at] = await transcribe(piece, () => false)
        } catch (error) {
          turn.missing.push({ at, piece, error })
        }
      }))
      return wholeText(turn)
    })
  }

  /** Queues a finished piece for its final pass. Its text goes after the pieces before it, whichever is heard first. */
  const send = (piece: Float32Array): void => {
    passedSamples = 0
    const from = openSample
    openSample += piece.length
    if (piece.length < minSamples || isSilent(piece)) return
    const turn = current
    pieces++
    waiting++
    const hear = async (): Promise<{ text: string } | { error: unknown }> => {
      try {
        const speech = !model.hasSpeech || await model.hasSpeech(from, from + piece.length)
        return { text: speech ? await transcribe(piece, () => cancelled || turn.discarded) : '' }
      } catch (error) {
        return { error }
      }
    }
    const early = model.atOnce ? hear() : null
    queue = queue.then(async () => {
      if (cancelled || turn.discarded) return
      const result = await (early ?? hear())
      if (cancelled || turn.discarded) return
      if ('error' in result) turn.missing.push({ at: turn.parts.length, piece, error: result.error })
      else if (!result.text && !turn.heard) return
      // The words the open piece's passes heard stand in for a piece that failed.
      turn.parts.push('error' in result ? turn.heard : result.text)
      turn.heard = ''
      turn.agreed = 0
      report(turn)
    }).finally(() => { waiting-- })
  }

  /**
   * Hears the open piece again when there is something new in it and the model is free. After a pass the model rests as
   * long as the pass took, so a slow model never works more than half of the time.
   */
  const passAgain = async (): Promise<void> => {
    const { pendingSamples, soundEnd } = chunker
    const pause = pendingSamples - soundEnd
    if (!passes || passing || waiting > 0 || recordedSamples < nextPass || pendingSamples < PASS_SECONDS * model.sampleRate) return
    if (soundEnd <= passedSamples || (pause >= PAUSE_SECONDS * model.sampleRate && pause < LONG_PAUSE_SECONDS * model.sampleRate)) return
    if (!model.ready()) return
    const turn = current
    const started = recordedSamples
    passing = true
    passedSamples = pendingSamples
    try {
      const text = await model.transcribe(chunker.peek())
      if (cancelled || turn.discarded) return
      turn.agreed = agreedLength(turn.heard, text)
      turn.heard = text
      report(turn)
    } catch (error) {
      // The final passes go on and report what is wrong, if it still is.
      passes = false
      console.warn('[dictation] Words are shown only at pauses from here:', error)
    } finally {
      passing = false
      nextPass = Math.max(started + PASS_SECONDS * model.sampleRate, 2 * recordedSamples - started)
    }
  }

  const pcm: PcmCapture = await capture(stream, model.sampleRate, (samples) => {
    if (!listening) return
    recordedSamples += samples.length
    model.push?.(samples)
    for (const piece of chunker.push(samples)) send(piece)
    void passAgain()
    onSamples?.(samples)
  }).catch((error: unknown) => {
    model.close?.()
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
      return wholeText(turn)
    },
    ending: () => { passes = false },
    discard: () => {
      current.discarded = true
      current = freshTurn()
      passedSamples = 0
      openSample += chunker.finish().length
    },
    finish: () => {
      passes = false
      const stopped = performance.now()
      const captured = pcm.flush(0).then(() => {
        listening = false
        pcm.close()
      })
      const text = captured.then(async () => {
        const tail = chunker.finish()
        send(tail)
        await queue
        model.close?.()
        console.info(
          `[dictation] ${model.label} live: ${(recordedSamples / model.sampleRate).toFixed(1)} s of audio in ${pieces} piece(s), ` +
            `the last ${(tail.length / model.sampleRate).toFixed(1)} s done ${Math.round(performance.now() - stopped)} ms after the stop`
        )
        return wholeText(current)
      })
      return { captured, text }
    },
    cancel: () => {
      listening = false
      cancelled = true
      model.close?.()
      pcm.close()
    }
  }
}
