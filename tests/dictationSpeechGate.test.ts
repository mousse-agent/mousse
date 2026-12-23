import { readFileSync } from 'node:fs'
import * as ort from 'onnxruntime-web'
import { describe, expect, it } from 'vitest'
import { createSileroSpeechGate, gatedTranscribe, type SpeechGate } from '../src/renderer/dictation/speechGate'

const RATE = 16_000
const FRAME = 512
const model = readFileSync(new URL('../src/renderer/voice/models/silero_vad.onnx', import.meta.url))
const pcm = readFileSync(new URL('./voiceTurnDetector/speech.s16le', import.meta.url))
const speech = Float32Array.from({ length: pcm.length / 2 }, (_, i) => pcm.readInt16LE(i * 2) / 32768)

function realGate(): SpeechGate {
  ort.env.wasm.numThreads = 1
  return createSileroSpeechGate(async () => ort, async () => model)
}

describe('Silero speech gate on the bundled model', () => {
  it('hears speech and finds its range', async () => {
    const clip = new Float32Array(RATE * 3)
    clip.set(speech, RATE)
    const result = await realGate().analyze(clip, RATE)
    expect(result.hasSpeech).toBe(true)
    expect(result.range!.startSample).toBeGreaterThanOrEqual(RATE - FRAME)
    expect(result.range!.startSample).toBeLessThan(RATE + 0.3 * RATE)
    expect(result.range!.endSample).toBeLessThanOrEqual(RATE + speech.length + 0.3 * RATE)
    expect(result.range!.endSample).toBeGreaterThan(RATE + speech.length / 2)
  })

  it('hears a 128 ms slice of real speech between silences', async () => {
    const clip = new Float32Array(RATE + 2048)
    clip.set(speech.subarray(1024, 3072), RATE / 2)
    const result = await realGate().analyze(clip, RATE)
    expect(result.hasSpeech).toBe(true)
    expect(result.range!.startSample).toBeLessThanOrEqual(RATE / 2 + FRAME)
    expect(result.range!.endSample).toBeGreaterThanOrEqual(RATE / 2 + 2048 - FRAME)
  })
})

describe('gatedTranscribe edge trimming by model runtime', () => {
  const clip = Float32Array.from({ length: RATE * 3 }, (_, i) => i)
  const range = { startSample: RATE, endSample: RATE * 2 }
  const speechGate: SpeechGate = { analyze: async () => ({ hasSpeech: true, range }) }

  it.each([
    { runtime: 'moonshine' as const, start: RATE - 0.2 * RATE, end: RATE * 2 + 0.2 * RATE },
    { runtime: 'whisper' as const, start: RATE - 0.5 * RATE, end: RATE * 2 + 0.5 * RATE },
    { runtime: 'nemo-transducer' as const, start: 0, end: clip.length },
    { runtime: 'cohere-asr' as const, start: 0, end: clip.length }
  ])('$runtime receives samples [$start, $end)', async ({ runtime, start, end }) => {
    let seen: Float32Array | null = null
    const out = await gatedTranscribe(
      {
        transcribe: async (samples) => {
          seen = samples
          return 'ok'
        }
      },
      speechGate,
      { runtime, sampleRate: RATE },
      clip,
      [],
      {}
    )
    expect(out).toEqual({ text: 'ok', gate: 'speech' })
    expect(seen).not.toBeNull()
    expect(seen!.length).toBe(end - start)
    expect(seen![0]).toBe(start)
    expect(seen![seen!.length - 1]).toBe(end - 1)
  })

  it('skips Moonshine when Silero finds no speech', async () => {
    let called = false
    const out = await gatedTranscribe(
      {
        transcribe: async () => {
          called = true
          return 'hallucinated'
        }
      },
      { analyze: async () => ({ hasSpeech: false, range: null }) },
      { runtime: 'moonshine', sampleRate: RATE },
      clip,
      [],
      {}
    )
    expect(out).toEqual({ text: '', gate: 'none' })
    expect(called).toBe(false)
  })

  it('passes the full clip to Moonshine when the speech gate fails open', async () => {
    let seen: Float32Array | null = null
    const out = await gatedTranscribe(
      {
        transcribe: async (samples) => {
          seen = samples
          return 'ok'
        }
      },
      { analyze: async () => ({ hasSpeech: true, range: null }) },
      { runtime: 'moonshine', sampleRate: RATE },
      clip,
      [],
      {}
    )
    expect(out).toEqual({ text: 'ok', gate: 'off' })
    expect(seen).toBe(clip)
  })
})
