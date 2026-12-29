import { readFileSync } from 'node:fs'
import * as ort from 'onnxruntime-web'
import { describe, expect, it } from 'vitest'
import { TurnDetector } from '../src/renderer/voice/turnDetector'
import { createVoiceActivityModel, VAD_SAMPLE_RATE } from '../src/renderer/voice/vad'
import { playWaitingSound } from '../src/renderer/voice/waitingSound'

type Level = { value: number; at: number }

/** One beep as the audio context was asked for it: `loudness` from nothing, to its peak, and back. */
class Tone {
  frequency = { value: 0 }
  from = 0
  to = 0
  ended = false
  onended: (() => void) | null = null
  constructor(readonly loudness: Level[]) {}
  start(at: number): void { this.from = at }
  stop(at: number): void { this.to = at }
  connect(to: unknown): unknown { return to }
}

/** An audio context that keeps what it was asked to play; `until` moves its clock on, and `sound` is what came out of it. */
function speaker() {
  const tones: Tone[] = []
  let loudness: Level[] = []
  const node = (extra: object) => ({ connect: (to: unknown) => to, disconnect: () => undefined, ...extra })
  const context = {
    currentTime: 0,
    createBiquadFilter: () => node({ frequency: {} }),
    createOscillator: () => {
      const tone = new Tone(loudness = [])
      tones.push(tone)
      return tone
    },
    createGain: () => {
      const levels = loudness
      const to = (value: number, at: number): void => { levels.push({ value, at }) }
      return node({ gain: { setValueAtTime: to, linearRampToValueAtTime: to, exponentialRampToValueAtTime: to, setTargetAtTime: () => undefined } })
    }
  }
  return {
    context: context as unknown as BaseAudioContext,
    tones,
    until(seconds: number) {
      const over = () => tones.find((tone) => !tone.ended && tone.to <= seconds)
      for (let tone = over(); tone; tone = over()) {
        context.currentTime = tone.to
        tone.ended = true
        tone.onended?.()
      }
      context.currentTime = seconds
    },
    /** `seconds` of it as the microphone would take it, `gain` times as loud. */
    sound(seconds: number, gain: number): Float32Array {
      const out = new Float32Array(seconds * VAD_SAMPLE_RATE)
      for (const { frequency, from, to, loudness: [start, peak, end] } of tones) {
        for (let at = Math.ceil(from * VAD_SAMPLE_RATE); at < Math.min(to * VAD_SAMPLE_RATE, out.length); at++) {
          const now = at / VAD_SAMPLE_RATE
          const level = now < peak!.at
            ? (peak!.value * (now - start!.at)) / (peak!.at - start!.at)
            : peak!.value * (end!.value / peak!.value) ** ((now - peak!.at) / (end!.at - peak!.at))
          out[at]! += Math.sin(2 * Math.PI * frequency.value * (now - from)) * level * gain
        }
      }
      return out
    }
  }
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
  it('goes on until it is stopped, and then beeps no more', () => {
    const { context, tones, until } = speaker()
    const stop = playWaitingSound(context)
    until(60)
    expect(tones.filter(({ ended }) => ended).length).toBeGreaterThan(5)
    stop()
    const made = tones.length
    until(120)
    expect(tones).toHaveLength(made)
  })

  it.each([
    ['as loud as it is made', 1],
    ['right at the microphone', 4]
  ])('is never taken for the person, %s', async (_what, gain) => {
    const { context, sound, until } = speaker()
    playWaitingSound(context)
    until(20)
    const beeps = sound(20, gain)
    expect(beeps.some((sample) => sample > 0.1)).toBe(true)
    expect(await hears(beeps)).toEqual([])
  })

  it('hides no word said over it', async () => {
    const { context, sound, until } = speaker()
    playWaitingSound(context)
    until(20)
    const said = sound(6, 1)
    const at = 1.4 * VAD_SAMPLE_RATE
    QUESTION.forEach((sample, index) => { said[at + index]! += sample })
    expect(await hears(said)).toEqual(['speech-started', 'speech-confirmed', 'speech-ended'])
  })
})
