import { readFileSync } from 'node:fs'
import * as ort from 'onnxruntime-web'
import { describe, expect, it } from 'vitest'
import { createSileroSpeechGate, type SpeechGate } from '../src/renderer/dictation/speechGate'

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
