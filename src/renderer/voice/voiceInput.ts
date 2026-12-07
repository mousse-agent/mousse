import { PROVIDER_STT_MAX_BYTES } from '../../shared/dictation'
import { PHONE_SPEECH_MAX_RECORDING_BYTES } from '../../shared/speechRelay'
import { startLiveTranscription } from '../dictation/liveTranscription'
import { warmLocalEngine } from '../dictation/localEngine'
import { capturePcm } from '../dictation/pcmCapture'
import { transcribeRecording } from '../dictation/transcribe'
import { transcribeOnRemoteComputer } from '../speech/remoteSpeechClient'
import type { DictationRoute } from '../speech/speechRoute'
import { encodeWav } from '../speechRelay/audioEncoding'
import { startTurnDetector, type TurnDetectorEvent } from './turnDetector'
import { VAD_FRAME_SAMPLES, VAD_SAMPLE_RATE } from './vad'

const FRAME_MS = 1000 * VAD_FRAME_SAMPLES / VAD_SAMPLE_RATE
const PRE_ROLL_FRAMES = Math.ceil(300 / FRAME_MS)
/**
 * Speech that interrupts playback: a quarter second of confident frames in one turn, counted from its first
 * frame. Up to two borderline frames in a row neither count nor break the run; anything else starts it again.
 */
const INTERRUPT_FRAMES = Math.ceil(250 / FRAME_MS)
const INTERRUPT_PROBABILITY = 0.5
const INTERRUPT_BRIDGE_PROBABILITY = 0.35
const INTERRUPT_BRIDGE_FRAMES = 2
/** The end of a word captured as playback starts: recorded, but never able to change the turn. */
const SETTLE_TAIL_FRAMES = Math.ceil(300 / FRAME_MS)
const MAX_WAITING_FRAMES = Math.ceil(10_000 / FRAME_MS)
/** A provider model and another computer both take one recording per turn, up to the same size. */
const MAX_RECORDING_FRAMES = Math.floor((Math.min(PROVIDER_STT_MAX_BYTES, PHONE_SPEECH_MAX_RECORDING_BYTES) - 44) / (2 * VAD_FRAME_SAMPLES))

/**
 * `began`: a sound that may be speech; capture started, nothing to show yet.
 * `started`: the turn is confirmed as speech. `sustained`: long enough to interrupt playback.
 * `ended`: a confirmed turn ended. `short`: a turn too short to confirm ended; it may hold one word.
 * The session finishes `ended` and `short` turns with finishTurn, or rejects them with drop.
 * `dropped`: a turn ended as noise and was dropped. `settled`: the audio captured before a settle call is decided.
 */
export type SpeechEvent = 'began' | 'started' | 'sustained' | 'ended' | 'short' | 'dropped' | 'settled'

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
  /** Whether audio that may be speech is being captured, including a turn not yet confirmed as speech. */
  capturing: () => boolean
  /** Rejects the turn that just ended, keeping the audio already captured after it. */
  drop: () => void
  /**
   * Playback is starting: decides an unconfirmed turn from the audio captured until now, once the detector
   * has scored it, so sound from the speakers cannot add to it. It ends as `short` or is dropped, then `settled`.
   */
  settle: () => void
  /** Whether audio captured before a settle call is still waiting for its scores. */
  settling: () => boolean
  /** Discards everything captured so far, including audio on its way to the detector. */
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
  /** Capturing a turn from its first possible speech frame. */
  let hearing = false
  /** The session was told about this turn: it was confirmed as speech, or ended as a short word. */
  let announced = false
  let consecutive = 0
  let bridged = 0
  let sustained = false
  /** Frames still to score before a settle call is decided; undefined when none is pending. */
  let settleRemaining: number | undefined
  /** Frames of a settled word's tail still to record; undefined when there is none. */
  let settleTail: number | undefined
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
      if (settleTail !== undefined) return recordTail(transition)
      handleFrame(probability, transition)
      if (settleRemaining !== undefined && --settleRemaining <= 0) decideSettle()
    }
  })

  /** Records the end of a word that playback started over, ignoring what the detector makes of it. */
  function recordTail(transition: TurnDetectorEvent | undefined): void {
    const frame = pending.shift()
    if (!frame || signal.aborted || !enabled || settleTail === undefined) return
    append(frame)
    settleTail--
    if (settleTail <= 0 || transition?.type === 'speech-ended' || transition?.type === 'noise-ended') endSettledWord()
  }

  function handleFrame(probability: number, transition: TurnDetectorEvent | undefined): void {
    const frame = pending.shift()
    if (!frame || signal.aborted || !enabled) return
    // Capture starts at the first frame that may be speech, so a short word is never cut.
    if (transition?.type === 'speech-started') {
      hearing = true
      announced = false
      sustained = false
      consecutive = 0
      bridged = 0
      for (const lead of preRoll.splice(0)) append(lead)
    }
    if (!hearing) {
      preRoll.push(frame)
      if (preRoll.length > PRE_ROLL_FRAMES) preRoll.shift()
      return
    }
    append(frame)
    if (probability >= INTERRUPT_PROBABILITY) {
      consecutive++
      bridged = 0
    } else if (probability >= INTERRUPT_BRIDGE_PROBABILITY && bridged < INTERRUPT_BRIDGE_FRAMES) {
      bridged++
    } else {
      consecutive = 0
      bridged = 0
    }
    const stillHearing = (): boolean => enabled && !signal.aborted && hearing
    // The session hears about a turn only once it is speech: noise never shows as hearing or stops a reply.
    switch (transition?.type) {
      case 'speech-started':
        onSpeech('began')
        return
      case 'noise-ended':
        dropTurn()
        onSpeech('dropped')
        return
      case 'speech-ended':
        onSpeech(announced ? 'ended' : 'short')
        return
      case 'speech-confirmed':
        announced = true
        onSpeech('started')
        if (!stillHearing()) return
    }
    if (announced && !sustained && consecutive >= INTERRUPT_FRAMES) {
      sustained = true
      onSpeech('sustained')
    }
  }

  const reset = (): void => {
    detector.reset()
    pending.length = 0
    filled = 0
    preRoll.length = 0
    hearing = false
    announced = false
    consecutive = 0
    bridged = 0
    sustained = false
    settleRemaining = undefined
    settleTail = undefined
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

  /** The audio from before playback is scored: a possible word keeps its tail, anything else is dropped. */
  function decideSettle(): void {
    settleRemaining = undefined
    if (hearing && !announced) {
      if (detector.mayBeWord()) {
        settleTail = SETTLE_TAIL_FRAMES
        return
      }
      detector.endTurn()
      dropTurn()
    }
    onSpeech('settled')
  }

  function endSettledWord(): void {
    settleTail = undefined
    detector.endTurn()
    onSpeech('short')
    onSpeech('settled')
  }

  const settle = (): void => {
    if (!enabled || signal.aborted || settleRemaining !== undefined || settleTail !== undefined) return
    if (!hearing && !pending.length) return
    if (pending.length) settleRemaining = pending.length
    else decideSettle()
  }

  /** Drops a turn the detector judged to be noise, keeping the frames already on their way. */
  function dropTurn(): void {
    hearing = false
    announced = false
    sustained = false
    consecutive = 0
    bridged = 0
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
    capturing: () => hearing,
    drop: dropTurn,
    settle,
    settling: () => settleRemaining !== undefined || settleTail !== undefined,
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
        announced = false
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
