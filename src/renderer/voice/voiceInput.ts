import { PROVIDER_STT_MAX_BYTES } from '../../shared/dictation'
import { PHONE_SPEECH_MAX_RECORDING_BYTES } from '../../shared/speechRelay'
import { startLiveTranscription } from '../dictation/liveTranscription'
import { warmLocalEngine } from '../dictation/localEngine'
import { capturePcm } from '../dictation/pcmCapture'
import { transcribeRecording } from '../dictation/transcribe'
import { transcribeOnRemoteComputer } from '../speech/remoteSpeechClient'
import type { DictationRoute } from '../speech/speechRoute'
import { encodeWav } from '../speechRelay/audioEncoding'
import { ONSET_MAX_FRAMES, startTurnDetector } from './turnDetector'
import { VAD_FRAME_SAMPLES, VAD_SAMPLE_RATE } from './vad'

const FRAME_MS = 1000 * VAD_FRAME_SAMPLES / VAD_SAMPLE_RATE
/** The lead-in before a turn, plus the frames the detector spends confirming that it is speech. */
const PRE_ROLL_FRAMES = Math.ceil(300 / FRAME_MS) + ONSET_MAX_FRAMES
/** Speech that interrupts playback: a quarter second of confident frames in a row, counted from its first frame. */
const INTERRUPT_FRAMES = Math.ceil(250 / FRAME_MS)
const INTERRUPT_PROBABILITY = 0.5
const MAX_WAITING_FRAMES = Math.ceil(10_000 / FRAME_MS)
/** A provider model and another computer both take one recording per turn, up to the same size. */
const MAX_RECORDING_FRAMES = Math.floor((Math.min(PROVIDER_STT_MAX_BYTES, PHONE_SPEECH_MAX_RECORDING_BYTES) - 44) / (2 * VAD_FRAME_SAMPLES))

type SpeechEvent = 'started' | 'sustained' | 'ended'

interface VoiceInputOptions {
  /** A local model transcribes while the user speaks; a provider or another computer gets each turn's recording. */
  selection: DictationRoute
  stream: MediaStream
  endOfTurnMs: number
  signal: AbortSignal
  onSpeech: (event: SpeechEvent) => void
  onPartial: (text: string) => void
  onError: (error: Error) => void
}

export interface VoiceInput {
  /** Used for mute and for playback when voice interruption is off. */
  setEnabled: (enabled: boolean) => void
  discard: () => void
  /** Completes a detected turn, or cuts it at the latest captured sample on Send now. */
  finishTurn: (sendNow?: boolean) => Promise<string>
  close: () => void
}

/** The VAD scores the same PCM the transcriber gets. Only confirmed turn audio and pre-roll reach STT. */
export async function startVoiceInput(options: VoiceInputOptions): Promise<VoiceInput> {
  const { selection, stream, endOfTurnMs, signal, onSpeech, onPartial, onError } = options
  const pending: Float32Array[] = []
  const preRoll: Float32Array[] = []
  const recording: Float32Array[] = []
  let localSamples = 0
  let appendLocal: ((samples: Float32Array) => void) | undefined
  let recordingOverflow = false
  let enabled = false
  let hearing = false
  let consecutive = 0
  let sustained = false
  let partialFrame = new Float32Array(VAD_FRAME_SAMPLES)
  let filled = 0

  const append = (samples: Float32Array): void => {
    if (appendLocal) {
      localSamples += samples.length
      appendLocal(samples)
    } else if (recording.length < MAX_RECORDING_FRAMES) {
      recording.push(samples)
    } else {
      recordingOverflow = true
    }
  }

  const detector = await startTurnDetector({
    endOfTurnMs,
    signal,
    onError,
    onFrame: (probability, transition) => {
      const frame = pending.shift()
      if (!frame || signal.aborted || !enabled) return
      // Count confident speech from its first frame, including the frames that confirmed the turn.
      consecutive = probability >= INTERRUPT_PROBABILITY ? consecutive + 1 : 0
      if (transition?.type === 'speech-started') {
        hearing = true
        sustained = false
        for (const lead of preRoll.splice(0)) append(lead)
        onSpeech('started')
        if (!enabled || signal.aborted || !hearing) return
      }
      if (!hearing) {
        preRoll.push(frame)
        if (preRoll.length > PRE_ROLL_FRAMES) preRoll.shift()
        return
      }
      append(frame)
      if (!sustained && consecutive >= INTERRUPT_FRAMES) {
        sustained = true
        onSpeech('sustained')
      }
      if (transition?.type === 'speech-ended') onSpeech('ended')
    }
  })

  const reset = (): void => {
    detector.reset()
    pending.length = 0
    filled = 0
    preRoll.length = 0
    hearing = false
    consecutive = 0
    sustained = false
  }

  const receive = (samples: Float32Array): void => {
    if (!enabled || signal.aborted) return
    for (let offset = 0; offset < samples.length;) {
      const take = Math.min(partialFrame.length - filled, samples.length - offset)
      partialFrame.set(samples.subarray(offset, offset + take), filled)
      filled += take
      offset += take
      if (filled < partialFrame.length) continue
      if (pending.length >= MAX_WAITING_FRAMES) {
        onError(new Error('Voice activity detection could not keep up with the microphone'))
        return
      }
      pending.push(partialFrame)
      detector.push(partialFrame)
      partialFrame = new Float32Array(VAD_FRAME_SAMPLES)
      filled = 0
    }
  }

  let live: Awaited<ReturnType<typeof startLiveTranscription>> | undefined
  let pcm: Awaited<ReturnType<typeof capturePcm>> | undefined
  try {
    signal.throwIfAborted()
    if (selection.source === 'local') {
      warmLocalEngine(selection.modelId)
      live = await startLiveTranscription(selection.modelId, stream, {
        onPartial: (text, current) => { if (current) onPartial(text) },
        capture: async (_stream, _rate, onSamples) => {
          appendLocal = onSamples
          // Only voice input owns the worklet. Live transcription consumes its selected frames.
          return { flush: async () => {}, close: () => { appendLocal = undefined } }
        }
      })
    }
    signal.throwIfAborted()
    pcm = await capturePcm(stream, VAD_SAMPLE_RATE, receive)
    signal.throwIfAborted()
  } catch (error) {
    detector.close()
    pcm?.close()
    live?.cancel()
    throw error
  }

  const discard = (): void => {
    reset()
    live?.discard()
    recording.length = 0
    recordingOverflow = false
  }

  return {
    setEnabled: (next) => {
      if (enabled === next) return
      enabled = next
      discard()
    },
    discard,
    finishTurn: async (sendNow) => {
      if (!hearing) return ''
      if (sendNow) {
        for (const frame of pending) append(frame)
        if (filled) append(partialFrame.subarray(0, filled))
        reset()
      } else {
        // Later frames already in the worklet or worker belong to the next turn.
        hearing = false
        consecutive = 0
      }
      if (live) return live.flush(localSamples)
      const frames = recording.splice(0)
      const overflow = recordingOverflow
      recordingOverflow = false
      if (overflow) {
        throw new Error(selection.source === 'remote'
          ? 'This recording is too long to transcribe on another computer. Use Send now for shorter turns.'
          : 'This recording is too long for a provider model. Use Send now for shorter turns or choose a local model.')
      }
      const samples = new Float32Array(frames.reduce((size, frame) => size + frame.length, 0))
      let offset = 0
      for (const frame of frames) {
        samples.set(frame, offset)
        offset += frame.length
      }
      const wav = new Blob([encodeWav(samples, VAD_SAMPLE_RATE)], { type: 'audio/wav' })
      return selection.source === 'remote'
        ? transcribeOnRemoteComputer(selection.node, wav, { signal })
        : transcribeRecording(wav, selection, undefined, signal)
    },
    close: () => {
      detector.close()
      pcm?.close()
      live?.cancel()
      pending.length = 0
      preRoll.length = 0
      recording.length = 0
    }
  }
}
