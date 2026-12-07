import { RnnoiseWorkletNode, loadRnnoise } from '@sapphi-red/web-noise-suppressor'
import rnnoiseWorkletUrl from '@sapphi-red/web-noise-suppressor/rnnoiseWorklet.js?url'
import rnnoiseWasmUrl from '@sapphi-red/web-noise-suppressor/rnnoise.wasm?url'
import rnnoiseSimdWasmUrl from '@sapphi-red/web-noise-suppressor/rnnoise_simd.wasm?url'
import { createLevelMeter, type AudioLevels } from '../speech/audioLevels'
import primarySpeakerWorkletUrl from '../speech/primarySpeakerWorklet.ts?worker&url'

/** The microphone as dictation records it. `stop` releases the device and any audio processing. */
export interface Microphone {
  stream: MediaStream
  /** Loudness of the audio being recorded, for the sound wave. */
  levels: AudioLevels
  /**
   * Resolves once everything heard so far has come out of `stream`. The primary speaker gate runs 96 ms behind
   * the microphone, so a recording cut without waiting would lose its last word.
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
}

let rnnoiseBinary: Promise<ArrayBuffer> | null = null

function loadRnnoiseBinary(): Promise<ArrayBuffer> {
  if (!rnnoiseBinary) {
    const loading = loadRnnoise({ url: rnnoiseWasmUrl, simdUrl: rnnoiseSimdWasmUrl })
    loading.catch(() => {
      if (rnnoiseBinary === loading) rnnoiseBinary = null
    })
    rnnoiseBinary = loading
  }
  return rnnoiseBinary
}

const stopTracks = (stream: MediaStream): void => stream.getTracks().forEach((track) => track.stop())
const enableTracks = (stream: MediaStream, enabled: boolean): void => stream.getTracks().forEach((track) => { track.enabled = enabled })

/**
 * Opens the microphone with the browser's echo cancellation, noise suppression and gain control.
 * With `reduceNoise`, the audio also goes through RNNoise, a small neural network that removes
 * steady and sudden background noise (fans, typing, traffic) that the browser filter leaves in.
 * With `isolateVoice`, it then goes through the primary speaker gate, which keeps the voice of whoever
 * speaks first and turns other people's voices down. A stage that cannot start is left out, and the
 * audio is recorded without it.
 */
export async function openMicrophone({ reduceNoise, isolateVoice = false }: MicrophoneOptions): Promise<Microphone> {
  const input = await navigator.mediaDevices.getUserMedia({
    audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 }
  })
  if (!reduceNoise && !isolateVoice) return plainMicrophone(input)
  let context: AudioContext | undefined
  try {
    context = reduceNoise ? new AudioContext({ sampleRate: RNNOISE_SAMPLE_RATE }) : new AudioContext()
    const denoise = reduceNoise ? await startRnnoise(context) : null
    const gate = isolateVoice ? await startPrimarySpeakerGate(context) : null
    if (!denoise && !gate) {
      void context.close().catch(() => undefined)
      return plainMicrophone(input)
    }
    const source = context.createMediaStreamSource(input)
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
    return {
      stream: output.stream,
      levels: meter.levels,
      drain: () => gate?.drain() ?? Promise.resolve(),
      setEnabled: (enabled) => {
        enableTracks(input, enabled)
        enableTracks(output.stream, enabled)
      },
      stop: () => {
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
    return plainMicrophone(input)
  }
}

async function startRnnoise(context: AudioContext): Promise<RnnoiseWorkletNode | null> {
  try {
    const [wasmBinary] = await Promise.all([loadRnnoiseBinary(), context.audioWorklet.addModule(rnnoiseWorkletUrl)])
    return new RnnoiseWorkletNode(context, { wasmBinary, maxChannels: 1 })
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

/** The browser-filtered microphone, metered in a context of its own. */
function plainMicrophone(input: MediaStream): Microphone {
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
