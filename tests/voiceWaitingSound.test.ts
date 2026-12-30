import { readFileSync } from 'node:fs'
import * as ort from 'onnxruntime-web'
import { describe, expect, it } from 'vitest'
import { TurnDetector } from '../src/renderer/voice/turnDetector'
import { createVoiceActivityModel, VAD_SAMPLE_RATE } from '../src/renderer/voice/vad'
import { playWaitingSound } from '../src/renderer/voice/waitingSound'

/** An audio context that keeps what it was asked to play; `sound` is what comes out of it. */
function speaker() {
  let played = new Float32Array()
  let from = Infinity
  let to = Infinity
  const fades: number[] = []
  const node = <T extends object>(extra: T) => ({ connect: (next: unknown) => next, disconnect: () => undefined, ...extra })
  const source = node({ loop: false, start: (at: number) => { from = at }, stop: (at: number) => { to = at } })
  const context = {
    currentTime: 0,
    sampleRate: VAD_SAMPLE_RATE,
    createBuffer: () => ({ copyToChannel: (samples: Float32Array<ArrayBuffer>) => { played = samples } }),
    createBufferSource: () => source,
    createGain: () => node({ gain: { setTargetAtTime: (_: number, at: number) => { fades.push(at) } } })
  }
  return {
    context: context as unknown as BaseAudioContext & { currentTime: number },
    fades,
    /** `seconds` of it as the microphone would take it, `gain` times as loud. */
    sound(seconds: number, gain = 1): Float32Array {
      return Float32Array.from({ length: seconds * VAD_SAMPLE_RATE }, (_, index) => {
        const at = index - Math.round(from * VAD_SAMPLE_RATE)
        return at < 0 || index >= to * VAD_SAMPLE_RATE || (!source.loop && at >= played.length) ? 0 : played[at % played.length]! * gain
      })
    }
  }
}

/** When each note in `sound` starts, in seconds: sound after at least 40 ms of near silence. */
function notes(sound: Float32Array): number[] {
  const starts: number[] = []
  let quiet = Infinity
  sound.forEach((sample, index) => {
    if (Math.abs(sample) < 0.003) quiet++
    else {
      if (quiet > 0.04 * VAD_SAMPLE_RATE) starts.push(index / VAD_SAMPLE_RATE)
      quiet = 0
    }
  })
  return starts
}

const vad = readFileSync(new URL('../src/renderer/voice/models/silero_vad.onnx', import.meta.url))
const pcm = readFileSync(new URL('./voiceTurnDetector/speech.s16le', import.meta.url))
/** "Can you hear me?" */
const QUESTION = Float32Array.from({ length: pcm.length / 2 }, (_, at) => pcm.readInt16LE(at * 2) / 32768)

/** What voice chat takes `sound` for, with its real speech model. */
async function hears(sound: Float32Array) {
  ort.env.wasm.numThreads = 1
  const model = await createVoiceActivityModel(ort, vad)
  const detector = new TurnDetector(() => 800)
  return [...await model.push(sound)].map((probability) => detector.push(probability)?.type).filter(Boolean)
}

describe('the waiting sound', () => {
  it('starts half a second into the wait, then sounds three notes every 3 seconds for as long as it takes', () => {
    const { context, sound } = speaker()
    playWaitingSound(context)
    const starts = notes(sound(60))
    expect(starts).toHaveLength(60)
    starts.forEach((start, index) => expect(start).toBeCloseTo(0.5 + Math.floor(index / 3) * 3 + (index % 3) * 0.28, 1))
  })

  it('fades out at once when stopped', () => {
    const { context, fades, sound } = speaker()
    const stop = playWaitingSound(context)
    context.currentTime = 0.55
    stop()
    expect(fades).toEqual([0.55])
    expect(notes(sound(20))).toHaveLength(1)
  })

  it('makes no sound when the wait is over before it starts', () => {
    const { context, sound } = speaker()
    const stop = playWaitingSound(context)
    context.currentTime = 0.3
    stop()
    expect(notes(sound(20))).toEqual([])
  })

  it.each([
    ['as loud as it is made', 1],
    ['right at the microphone', 4]
  ])('is never taken for the person, %s', async (_what, gain) => {
    const { context, sound } = speaker()
    playWaitingSound(context)
    const heard = sound(20, gain)
    expect(heard.some((sample) => sample > 0.1)).toBe(true)
    expect(await hears(heard)).toEqual([])
  })

  it.each([0.45, 0.7, 1.4])('hides no word said over it, %s seconds in', async (from) => {
    const { context, sound } = speaker()
    playWaitingSound(context)
    const said = sound(6)
    QUESTION.forEach((sample, index) => { said[Math.round(from * VAD_SAMPLE_RATE) + index]! += sample })
    expect(await hears(said)).toEqual(['speech-started', 'speech-confirmed', 'speech-ended'])
  })
})
