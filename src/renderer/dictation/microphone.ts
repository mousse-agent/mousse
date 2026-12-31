import type { RnnoiseWorkletNode } from '@sapphi-red/web-noise-suppressor'
import rnnoiseWorkletUrl from '@sapphi-red/web-noise-suppressor/rnnoiseWorklet.js?url'
import rnnoiseWasmUrl from '@sapphi-red/web-noise-suppressor/rnnoise.wasm?url'
import rnnoiseSimdWasmUrl from '@sapphi-red/web-noise-suppressor/rnnoise_simd.wasm?url'
import { keepSounding } from '../readAloud/playback'
import { createLevelMeter, type AudioLevels } from '../speech/audioLevels'
import primarySpeakerWorkletUrl from '../speech/primarySpeakerWorklet.ts?worker&url'

/** The microphone as dictation records it. `stop` releases the device and any audio processing. */
export interface Microphone {
  stream: MediaStream
  /** Loudness of the audio being recorded, for the sound wave. */
  levels: AudioLevels
  /**
   * Resolves once everything heard so far has come out of `stream`. RNNoise holds about 21 ms and the primary
   * speaker gate runs 96 ms behind the microphone, so a recording cut without waiting would lose its last word.
   */
  drain: () => Promise<void>
  /** Mutes or unmutes the device itself, so processing that learns from what it hears hears nothing while muted. */
  setEnabled: (enabled: boolean) => void
  stop: () => void
}

/** RNNoise works on 48 kHz audio. */
const RNNOISE_SAMPLE_RATE = 48_000
/** A suspended audio context never answers a drain; the stop does not wait longer than this. */
const DRAIN_TIMEOUT_MS = 500
/**
 * RNNoise holds 992 samples at 48 kHz (20.67 ms: its frames plus the worklet's buffering). This covers that with
 * render blocks to spare.
 */
export const RNNOISE_DRAIN_MS = 40

/** Audio kept after the user stops, because a stop often lands while the last word is still sounding. */
export const RECORDING_TAIL_MS = 200
/** The longest the tail grows while speech carries on past `RECORDING_TAIL_MS`. */
export const MAX_RECORDING_TAIL_MS = 600
/** The tail grows in steps this long, each while the microphone still hears speech. */
const RECORDING_TAIL_STEP_MS = 50
/** A wave bar at or above this level (about -58 dB in the speech band) is speech still going on. */
export const TAIL_SPEECH_LEVEL = 0.45
/** Registered by `primarySpeakerWorklet.ts`. */
export const PRIMARY_SPEAKER_PROCESSOR = 'mousse-primary-speaker'

export interface MicrophoneOptions {
  /** Run the audio through RNNoise to remove background noise. */
  reduceNoise: boolean
  /**
   * Keep only the voice of the person who speaks first and turn other voices down (`speech/primarySpeaker.ts`).
   * Voice chat and dictation use it; meeting recordings, which want everyone, do not.
   */
  isolateVoice?: boolean
  /**
   * The browser's echo cancellation, noise suppression and automatic gain control. Voice chat needs them: the bot's
   * voice plays from the speakers while the microphone is open. Dictation leaves them off (the default), because
   * they smear consonants and pump the level, which costs speech-to-text accuracy; RNNoise does the noise removal
   * when the user asks for it. With `isolateVoice`, gain control stays off so bystanders are not boosted.
   */
  browserProcessing?: boolean
  /**
   * For a microphone that stays open as long as voice chat does. When the device goes away (unplugged, or its sound server
   * restarted) it is opened again into the same stream, as muted as it was. This is told once when that cannot be done,
   * such as when its permission was taken back.
   */
  onLost?: (error: unknown) => void
}

/** Waits before each try to open a microphone that went away. */
const MICROPHONE_BACK_MS = [0, 500, 1_000, 2_000, 4_000]
/** A try without an answer for this long has failed: a sound server that is gone may never answer. */
const MICROPHONE_OPEN_MS = 3_000

const isRefused = (error: unknown): boolean => ['NotAllowedError', 'SecurityError'].includes((error as Partial<Error> | null)?.name ?? '')

/**
 * Opens a microphone that went away, as `open` did, only when the browser says that it still may be used: nobody is asked
 * for it here. One that is dead, or comes too late, is closed and counts as a failure. `wanted` turns false when voice
 * chat ends, and then no device is touched.
 */
async function openAgain(open: () => Promise<MediaStream>, wanted: () => boolean): Promise<MediaStream> {
  let waited = true
  const opening = (async (): Promise<MediaStream | null> => {
    const permission = await navigator.permissions?.query({ name: 'microphone' as PermissionName }).catch(() => undefined)
    if (!waited || !wanted()) return null
    if (permission?.state !== 'granted') throw new DOMException('The microphone may no longer be used', 'NotAllowedError')
    return open()
  })()
  const stream = await Promise.race([opening, delay(MICROPHONE_OPEN_MS).then(() => null)])
  if (stream?.getAudioTracks()[0]?.readyState === 'live') return stream
  waited = false
  void opening.then((late) => { if (late) stopTracks(late) }, () => undefined)
  throw new DOMException('The microphone did not open', 'NotReadableError')
}

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

/** True while the loudest bar of the wave says someone is still speaking. */
export function hearsSpeech(levels: AudioLevels): boolean {
  return levels().some((level) => level >= TAIL_SPEECH_LEVEL)
}

/**
 * Waits out the recording tail after a stop: `RECORDING_TAIL_MS`, then 50 ms more at a time while `speaking()`
 * says the last word is still sounding, never past `MAX_RECORDING_TAIL_MS` from the start by `now()`, however late a
 * timer fires. `stopped()` ends it before the next step (a cancel). Returns how long the tail ran. `sleep` and `now`
 * are replaceable so tests do not wait in real time.
 */
export async function waitForRecordingTail(
  speaking: () => boolean,
  {
    sleep = delay,
    now = () => performance.now(),
    stopped = () => false
  }: { sleep?: (ms: number) => Promise<void>; now?: () => number; stopped?: () => boolean } = {}
): Promise<number> {
  const start = now()
  if (stopped()) return 0
  const deadline = start + MAX_RECORDING_TAIL_MS
  await sleep(RECORDING_TAIL_MS)
  while (!stopped() && now() < deadline && speaking()) {
    await sleep(Math.min(RECORDING_TAIL_STEP_MS, deadline - now()))
  }
  return now() - start
}

/**
 * What a stop waits for before the recording ends: the tail, then the audio still inside the microphone's
 * processing. A cancel (`stopped()`) skips whatever of the tail is left.
 */
export async function finishMicrophone(microphone: Pick<Microphone, 'levels' | 'drain'>, stopped?: () => boolean): Promise<void> {
  await waitForRecordingTail(() => hearsSpeech(microphone.levels), { stopped })
  await microphone.drain()
}

type NoiseSuppressorModule = typeof import('@sapphi-red/web-noise-suppressor')

let noiseSuppressorModule: Promise<NoiseSuppressorModule> | null = null

function loadNoiseSuppressor(): Promise<NoiseSuppressorModule> {
  if (!noiseSuppressorModule) {
    const loading = import('@sapphi-red/web-noise-suppressor')
    loading.catch(() => {
      if (noiseSuppressorModule === loading) noiseSuppressorModule = null
    })
    noiseSuppressorModule = loading
  }
  return noiseSuppressorModule
}

let rnnoiseBinary: Promise<ArrayBuffer> | null = null

function loadRnnoiseBinary(): Promise<ArrayBuffer> {
  if (!rnnoiseBinary) {
    const loading = loadNoiseSuppressor().then(({ loadRnnoise }) =>
      loadRnnoise({ url: rnnoiseWasmUrl, simdUrl: rnnoiseSimdWasmUrl })
    )
    loading.catch(() => {
      if (rnnoiseBinary === loading) rnnoiseBinary = null
    })
    rnnoiseBinary = loading
  }
  return rnnoiseBinary
}

const stopTracks = (stream: MediaStream): void => stream.getTracks().forEach((track) => track.stop())
/** Told when the device goes away, also when it already has; a track that is stopped here does not tell. */
function onEnded(stream: MediaStream, listener: () => void): void {
  const track = stream.getAudioTracks()[0]
  if (track?.readyState === 'ended') listener()
  else track?.addEventListener('ended', listener, { once: true })
}
const enableTracks = (stream: MediaStream, enabled: boolean): void => stream.getTracks().forEach((track) => { track.enabled = enabled })

/**
 * Opens the microphone, raw unless `browserProcessing` asks for the browser's echo cancellation, noise suppression
 * and gain control. With `reduceNoise`, the audio also goes through RNNoise, a small neural network that removes
 * steady and sudden background noise (fans, typing, traffic) that the browser filter leaves in.
 * With `isolateVoice`, it then goes through the primary speaker gate, which keeps the voice of whoever
 * speaks first and turns other people's voices down. A stage that cannot start is left out, and the
 * audio is recorded without it.
 */
export async function openMicrophone({ reduceNoise, isolateVoice = false, browserProcessing = false, onLost }: MicrophoneOptions): Promise<Microphone> {
  const open = (): Promise<MediaStream> => navigator.mediaDevices.getUserMedia({
    audio: {
      echoCancellation: browserProcessing,
      noiseSuppression: browserProcessing,
      // Gain control lifts quieter voices across the room, which undoes the primary speaker gate's loudness cue.
      autoGainControl: browserProcessing && !isolateVoice,
      channelCount: 1
    }
  })
  let input = await open()
  if (!reduceNoise && !isolateVoice) return plainMicrophone(input, onLost)
  let context: AudioContext | undefined
  try {
    context = reduceNoise ? new AudioContext({ sampleRate: RNNOISE_SAMPLE_RATE }) : new AudioContext()
    const denoise = reduceNoise ? await startRnnoise(context) : null
    const gate = isolateVoice ? await startPrimarySpeakerGate(context) : null
    if (!denoise && !gate) {
      void context.close().catch(() => undefined)
      return plainMicrophone(input, onLost)
    }
    let source = context.createMediaStreamSource(input)
    const output = context.createMediaStreamDestination()
    const meter = createLevelMeter(context)
    let last: AudioNode = source
    if (denoise) last = last.connect(denoise)
    if (gate) last = last.connect(gate.node)
    last.connect(output)
    last.connect(meter.analyser)
    // A suspended context would record silence, so it has to be running before the recorder starts.
    await context.resume()
    if (context.state !== 'running') throw new Error(`The audio context is ${context.state}`)
    const graph = context
    let enabled = true
    let stopped = false
    const reopen = async (): Promise<void> => {
      let failure: unknown
      for (const wait of MICROPHONE_BACK_MS) {
        if (wait) await delay(wait)
        if (stopped) return
        try {
          const next = await openAgain(open, () => !stopped)
          if (stopped) return stopTracks(next)
          enableTracks(next, enabled)
          source.disconnect()
          stopTracks(input)
          input = next
          source = graph.createMediaStreamSource(input)
          source.connect(denoise ?? gate!.node)
          onEnded(input, () => void reopen())
          return
        } catch (error) {
          failure = error
          if (isRefused(error)) break
        }
      }
      if (!stopped) onLost?.(failure)
    }
    if (onLost) {
      onEnded(input, () => void reopen())
      keepSounding(graph, { onLost })
    }
    return {
      stream: output.stream,
      levels: meter.levels,
      // RNNoise comes first, so what it still holds has to reach the gate before the gate is asked to let it out.
      drain: async () => {
        if (denoise) await delay(RNNOISE_DRAIN_MS)
        await gate?.drain()
      },
      setEnabled: (next) => {
        enabled = next
        enableTracks(input, enabled)
        enableTracks(output.stream, enabled)
      },
      stop: () => {
        stopped = true
        source.disconnect()
        denoise?.destroy()
        gate?.close()
        stopTracks(output.stream)
        stopTracks(input)
        void graph.close().catch(() => undefined)
      }
    }
  } catch (error) {
    void context?.close().catch(() => undefined)
    console.warn('Microphone audio processing is unavailable; recording without it.', error)
    return plainMicrophone(input, onLost)
  }
}

async function startRnnoise(context: AudioContext): Promise<RnnoiseWorkletNode | null> {
  // @sapphi-red/web-noise-suppressor subclasses AudioWorkletNode at module load.
  if (typeof AudioWorkletNode === 'undefined') {
    console.warn('Background noise reduction is unavailable; recording without it.')
    return null
  }
  try {
    const [noiseSuppressor, wasmBinary] = await Promise.all([
      loadNoiseSuppressor(),
      loadRnnoiseBinary(),
      context.audioWorklet.addModule(rnnoiseWorkletUrl)
    ])
    return new noiseSuppressor.RnnoiseWorkletNode(context, { wasmBinary, maxChannels: 1 })
  } catch (error) {
    console.warn('Background noise reduction is unavailable; recording without it.', error)
    return null
  }
}

interface PrimarySpeakerStage {
  node: AudioWorkletNode
  /** Resolves once the gate has let out everything it held when asked (it answers on the audio clock). */
  drain: () => Promise<void>
  close: () => void
}

async function startPrimarySpeakerGate(context: AudioContext): Promise<PrimarySpeakerStage | null> {
  try {
    await context.audioWorklet.addModule(primarySpeakerWorkletUrl)
    const node = new AudioWorkletNode(context, PRIMARY_SPEAKER_PROCESSOR, {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      outputChannelCount: [1],
      channelCount: 1,
      channelCountMode: 'explicit'
    })
    const drains: Array<() => void> = []
    let closed = false
    node.port.onmessage = (event: MessageEvent<{ type?: string }>) => {
      if (event.data?.type === 'drained') drains.splice(0).forEach((done) => done())
      else if (event.data?.type === 'enrolled') console.info('[speech] Locked on to the primary speaker; other voices are turned down.')
    }
    return {
      node,
      drain: () =>
        closed
          ? Promise.resolve()
          : new Promise<void>((resolve) => {
              const done = (): void => {
                clearTimeout(timer)
                resolve()
              }
              const timer = setTimeout(done, DRAIN_TIMEOUT_MS)
              drains.push(done)
              node.port.postMessage('drain')
            }),
      close: () => {
        closed = true
        node.disconnect()
        node.port.onmessage = null
        drains.splice(0).forEach((done) => done())
      }
    }
  } catch (error) {
    console.warn('Primary speaker isolation is unavailable; recording every voice.', error)
    return null
  }
}

/** The microphone with no processing of ours, metered in a context of its own. Lost, it cannot be opened into its stream again. */
function plainMicrophone(input: MediaStream, onLost?: (error: unknown) => void): Microphone {
  if (onLost) onEnded(input, () => onLost(new Error('The microphone went away')))
  const context = new AudioContext()
  const meter = createLevelMeter(context)
  const source = context.createMediaStreamSource(input)
  source.connect(meter.analyser)
  void context.resume().catch(() => undefined)
  return {
    stream: input,
    levels: meter.levels,
    drain: () => Promise.resolve(),
    setEnabled: (enabled) => enableTracks(input, enabled),
    stop: () => {
      source.disconnect()
      stopTracks(input)
      void context.close().catch(() => undefined)
    }
  }
}
