import { PROVIDER_STT_MAX_BYTES, type DictationSelection } from '../../shared/dictation'
import { LIVE_CHUNKS } from '../dictation/liveChunker'
import { prepareToListen } from '../dictation/listen'
import { listenThere } from '../dictation/listenThere'
import { startLiveTranscription, type LiveTranscription } from '../dictation/liveTranscription'
import type { LiveWords } from '../dictation/liveWords'
import { capturePcm } from '../dictation/pcmCapture'
import { transcribeRecording } from '../dictation/transcribe'
import type { DictationRoute } from '../speech/speechRoute'
import { encodeWav } from '../speechRelay/audioEncoding'
import { startTurnDetector, type TurnDetectorEvent } from './turnDetector'
import { VAD_FRAME_SAMPLES, VAD_SAMPLE_RATE } from './vad'
import { writeVoiceWords } from './voiceNames'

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
const MAX_WAITING_FRAMES = Math.ceil(10_000 / FRAME_MS)
/** A provider model takes one recording per turn, up to a size. */
const MAX_RECORDING_FRAMES = Math.floor((PROVIDER_STT_MAX_BYTES - 44) / (2 * VAD_FRAME_SAMPLES))
/** Another computer hears a turn only once it has this much sound or ended: most noise is over before. */
const HOLD_SECONDS = 1

/**
 * `began`: a sound that may be speech; capture started, nothing to show yet.
 * `started`: the turn is confirmed as speech. `sustained`: long enough to interrupt playback.
 * `ended`: a confirmed turn ended. `short`: a turn too short to confirm ended; it may hold one word.
 * The session finishes `ended` and `short` turns with finishTurn, or rejects them with drop.
 * `dropped`: a turn ended as noise and was dropped. `settled`: the audio captured before a settle call is decided.
 */
export type SpeechEvent = 'began' | 'started' | 'sustained' | 'ended' | 'short' | 'dropped' | 'settled'

interface VoiceInputOptions {
  /** A local model or another computer transcribes while the user speaks; a provider gets each turn's recording. */
  selection: DictationRoute
  stream: MediaStream
  /** The quiet that ends a turn, as set now: it may change while listening. */
  endOfTurnMs: () => number
  signal: AbortSignal
  onSpeech: (event: SpeechEvent) => void
  /** All the words of the turn so far, null for none. */
  onWords: (words: LiveWords | null) => void
  onError: (error: Error) => void
}

export interface VoiceInput {
  /** Used for mute. */
  setEnabled: (enabled: boolean) => void
  /** Whether audio that may be speech is being captured, including a turn not yet confirmed as speech. */
  capturing: () => boolean
  /** Rejects the turn that just ended, keeping the audio already captured after it. */
  drop: () => void
  /**
   * Playback is starting: decides an unconfirmed turn from the audio captured until now, including audio
   * still in the capture buffer, once the detector has scored it. A possible word becomes `started`, the
   * user talking; anything else is dropped. Then `settled`. Sound from the speakers cannot decide it.
   */
  settle: () => void
  /** Whether audio captured before a settle call is still being delivered or scored. */
  settling: () => boolean
  /** Discards everything captured so far, including audio on its way to the detector. */
  discard: () => void
  /**
   * Completes a detected turn, or cuts it at the latest captured sample on Send now. The text is what was heard: the names
   * voice chat writes are put in as it is sent (`writeVoiceNames`).
   */
  finishTurn: (sendNow?: boolean) => Promise<string>
  close: () => void
}

/** The VAD scores the same PCM the transcriber gets. Only confirmed turn audio and pre-roll reach STT. */
export async function startVoiceInput(options: VoiceInputOptions): Promise<VoiceInput> {
  const { selection, stream, endOfTurnMs, signal, onSpeech, onWords, onError } = options
  const pending: Float32Array[] = []
  const preRoll: Float32Array[] = []
  const recording: Float32Array[] = []
  let liveSamples = 0
  let appendLive: ((samples: Float32Array) => void) | undefined
  let recordingOverflow = false
  let enabled = false
  /** Capturing a turn from its first possible speech frame. */
  let hearing = false
  /** The session was told about this turn: it was confirmed as speech, or ended as a short word. */
  let announced = false
  let consecutive = 0
  let bridged = 0
  let sustained = false
  /** Waiting for the capture buffer before a settle call; a reset or a newer call supersedes it. */
  let settleFlush: object | undefined
  /** Frames still to score before a settle call is decided; undefined when none is pending. */
  let settleRemaining: number | undefined
  let partialFrame = new Float32Array(VAD_FRAME_SAMPLES)
  let filled = 0

  const append = (samples: Float32Array): void => {
    if (appendLive) {
      liveSamples += samples.length
      appendLive(samples)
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
      handleFrame(probability, transition)
      if (settleRemaining !== undefined && --settleRemaining <= 0) decideSettle()
    }
  })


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
    settleFlush = undefined
    settleRemaining = undefined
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

  let live: LiveTranscription | undefined
  let pcm: Awaited<ReturnType<typeof capturePcm>> | undefined
  try {
    signal.throwIfAborted()
    prepareToListen(selection)
    if (selection.source !== 'provider') {
      const feed = {
        onWords: (words: LiveWords | null, current: boolean) => { if (current) onWords(words && writeVoiceWords(words)) },
        capture: async (_stream: MediaStream, _rate: number, onSamples: (samples: Float32Array) => void) => {
          appendLive = onSamples
          // Only voice input owns the worklet. Live transcription consumes its selected frames.
          return { flush: async () => {}, close: () => { appendLive = undefined } }
        }
      }
      live = selection.source === 'remote'
        ? await listenThere(selection.node, stream, { ...feed, holdSeconds: HOLD_SECONDS })
        // Short pieces keep the wait at the end of a turn short.
        : await startLiveTranscription(selection, stream, { ...feed, chunks: LIVE_CHUNKS })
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

  /** The audio from before playback is scored: a possible word is the user talking, anything else is dropped. */
  function decideSettle(): void {
    settleRemaining = undefined
    if (hearing && !announced) {
      if (detector.mayBeWord()) {
        announced = true
        onSpeech('started')
      } else {
        detector.endTurn()
        dropTurn()
      }
    }
    onSpeech('settled')
  }

  const settle = (): void => {
    if (!enabled || signal.aborted || settleFlush || settleRemaining !== undefined) return
    const token = {}
    settleFlush = token
    void pcm?.flush().then(() => {
      if (settleFlush !== token || signal.aborted) return
      settleFlush = undefined
      // A frame the boundary falls inside is scored too, once the next few milliseconds complete it.
      const waiting = pending.length + (filled ? 1 : 0)
      if (waiting) settleRemaining = waiting
      else decideSettle()
    })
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
    settling: () => Boolean(settleFlush) || settleRemaining !== undefined,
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
      if (live) return live.flush(liveSamples)
      const frames = recording.splice(0)
      const overflow = recordingOverflow
      recordingOverflow = false
      if (overflow) {
        throw new Error('This recording is too long for a provider model. Use Send now for shorter turns or choose a local model.')
      }
      const samples = new Float32Array(frames.reduce((size, frame) => size + frame.length, 0))
      let offset = 0
      for (const frame of frames) {
        samples.set(frame, offset)
        offset += frame.length
      }
      const wav = new Blob([encodeWav(samples, VAD_SAMPLE_RATE)], { type: 'audio/wav' })
      return transcribeRecording(wav, selection as DictationSelection, undefined, signal, { postProcess: false })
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
