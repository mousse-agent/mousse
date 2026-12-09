import { joinTranscriptParts } from './postProcess'
import { findLocalSttModel, type LocalSttModelId } from '../../shared/dictation'
import { isSilent, MIN_SEGMENT_SECONDS } from './audio'
import { DICTATION_CHUNKS, LiveChunker, type LiveChunkOptions } from './liveChunker'
import { transcribeLocalSamples } from './localEngine'
import { capturePcm, type PcmCapture } from './pcmCapture'
import { errorText } from '../lib/errorText'

/**
 * Local dictation that transcribes while the user speaks: the microphone's raw audio is cut into
 * pieces at pauses (`liveChunker.ts`) and each piece goes to the model as soon as it ends, so
 * stopping only waits for the audio since the last pause.
 */
export interface LiveTranscription {
  /**
   * Returns the turn's text through an absolute sample position from this capture's start.
   * The position must be within the buffered PCM and defaults to the latest received sample.
   * Later samples stay buffered for the next turn.
   */
  flush: (endSample?: number) => Promise<string>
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
  /** Receives the turn's text so far and whether that turn is still being recorded. */
  onPartial?: (text: string, current: boolean) => void
  /** Feeds the detector from the same capture that supplies the sample positions for flush. */
  onSamples?: (samples: Float32Array) => void
  /** Tests replace the Web Audio capture. */
  capture?: typeof capturePcm
  /** How audio is cut into pieces; dictation's pause segmentation by default. */
  chunks?: Omit<LiveChunkOptions, 'sampleRate'>
}

export async function startLiveTranscription(
  modelId: LocalSttModelId,
  stream: MediaStream,
  { onPartial, onSamples, capture = capturePcm, chunks = DICTATION_CHUNKS }: LiveTranscriptionOptions = {}
): Promise<LiveTranscription> {
  const model = findLocalSttModel(modelId)
  if (!model) throw new Error(`Unknown local dictation model: ${modelId}`)
  const chunker = new LiveChunker({
    sampleRate: model.sampleRate,
    ...chunks,
    maxSeconds: Math.min(chunks.maxSeconds, model.maxSegmentSeconds)
  })
  const minSamples = Math.ceil(MIN_SEGMENT_SECONDS * model.sampleRate)
  const freshTurn = () => ({ parts: [] as string[], failure: null as Error | null, discarded: false })
  let current = freshTurn()
  let queue: Promise<void> = Promise.resolve()
  let listening = true
  let cancelled = false
  let recordedSamples = 0
  let pieces = 0

  /** Queues a piece; pieces are transcribed one at a time, in order. */
  const send = (piece: Float32Array): void => {
    if (piece.length < minSamples || isSilent(piece)) return
    const turn = current
    pieces++
    queue = queue.then(async () => {
      if (cancelled || turn.discarded || turn.failure) return
      try {
        const text = await transcribeLocalSamples(model.id, piece)
        if (cancelled || turn.discarded || !text) return
        turn.parts.push(text)
        onPartial?.(joinTranscriptParts(turn.parts), turn === current)
      } catch (error) {
        turn.failure = error instanceof Error ? error : new Error(errorText(error))
      }
    })
  }

  const pcm: PcmCapture = await capture(stream, model.sampleRate, (samples) => {
    if (!listening) return
    recordedSamples += samples.length
    for (const piece of chunker.push(samples)) send(piece)
    onSamples?.(samples)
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
      if (turn.failure) throw turn.failure
      return joinTranscriptParts(turn.parts)
    },
    discard: () => {
      current.discarded = true
      current = freshTurn()
      chunker.finish()
    },
    finish: () => {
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
      })
      return { captured, text }
    },
    cancel: () => {
      listening = false
      cancelled = true
      pcm.close()
    }
  }
}
