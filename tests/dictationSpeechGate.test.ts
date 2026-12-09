import { readFileSync } from 'node:fs'
import * as ort from 'onnxruntime-web'
import { describe, expect, it, vi } from 'vitest'
import { createSileroSpeechGate, detectSpeechRange, gatedTranscribe, trimSamplesToSpeech, type SpeechGate } from '../src/renderer/dictation/speechGate'
import type { SttEngine } from '../src/renderer/dictation/sttWorkerHost'

const RATE = 16_000
const FRAME = 512
const model = readFileSync(new URL('../src/renderer/voice/models/silero_vad.onnx', import.meta.url))
const pcm = readFileSync(new URL('./voiceTurnDetector/speech.s16le', import.meta.url))
const speech = Float32Array.from({ length: pcm.length / 2 }, (_, i) => pcm.readInt16LE(i * 2) / 32768)

function noise(seconds: number, level: number, seed = 9): Float32Array {
  const out = new Float32Array(seconds * RATE)
  for (let i = 0; i < out.length; i++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    out[i] = (seed / 2 ** 32 - 0.5) * 2 * level
  }
  return out
}

function hum(seconds: number): Float32Array {
  const out = noise(seconds, 0.003)
  for (let i = 0; i < out.length; i++) out[i] += 0.02 * Math.sin(2 * Math.PI * 50 * i / RATE) + 0.01 * Math.sin(2 * Math.PI * 100 * i / RATE)
  return out
}

function realGate(): SpeechGate {
  ort.env.wasm.numThreads = 1
  return createSileroSpeechGate(async () => ort, async () => model)
}

describe('detectSpeechRange', () => {
  it('returns null for noise-only probabilities', () => {
    expect(detectSpeechRange([0.1, 0.2, 0.05, 0.3, 0.1], FRAME, 5 * FRAME)).toBeNull()
  })

  it('finds quiet speech above the 0.4 threshold', () => {
    const probs = [0.1, 0.1, 0.45, 0.42, 0.5, 0.41, 0.44, 0.1]
    expect(detectSpeechRange(probs, FRAME, probs.length * FRAME)).toEqual({ startSample: 2 * FRAME, endSample: 7 * FRAME })
  })

  it('rejects a single-frame spike and keeps the span between real speech runs', () => {
    expect(detectSpeechRange([0, 0.99, 0, 0, 0], FRAME, 5 * FRAME)).toBeNull()
    const probs = [0.99, 0, 0.9, 0.9, 0.9, 0.9, 0.9, 0, 0, 0.9, 0.9, 0.9, 0.9, 0.9, 0, 0.99]
    expect(detectSpeechRange(probs, FRAME, probs.length * FRAME)).toEqual({ startSample: 2 * FRAME, endSample: 14 * FRAME })
  })

  it('keeps a 3-frame short word like "hi"', () => {
    const probs = [0.05, 0.1, 0.924, 0.906, 0.678, 0.1, 0.05]
    expect(detectSpeechRange(probs, FRAME, probs.length * FRAME)).toEqual({ startSample: 2 * FRAME, endSample: 5 * FRAME })
  })

  it('keeps a short opening word before a pause and a longer phrase, through trimming', () => {
    const probs = [0, 0.924, 0.906, 0.678, ...Array(20).fill(0.05), ...Array(30).fill(0.95), ...Array(30).fill(0.02)]
    const total = probs.length * FRAME
    const range = detectSpeechRange(probs, FRAME, total)!
    expect(range).toEqual({ startSample: FRAME, endSample: 54 * FRAME })
    const clip = Float32Array.from({ length: total }, (_, i) => i)
    const trimmed = trimSamplesToSpeech(clip, RATE, range)
    expect(trimmed[0]).toBe(0)
    expect(trimmed[trimmed.length - 1]).toBe(54 * FRAME + RATE / 2 - 1)
  })

  it('clamps the end to the clip length when the last frame was padded', () => {
    expect(detectSpeechRange([0.9, 0.9, 0.9, 0.9, 0.9], FRAME, 5 * FRAME - 100)).toEqual({ startSample: 0, endSample: 5 * FRAME - 100 })
  })
})

describe('trimSamplesToSpeech', () => {
  const clip = Float32Array.from({ length: 5 * RATE }, (_, i) => i)

  it('keeps 0.5 s on each side of the speech', () => {
    const out = trimSamplesToSpeech(clip, RATE, { startSample: 2 * RATE, endSample: 3 * RATE })
    expect(out.length).toBe(2 * RATE)
    expect(out[0]).toBe(1.5 * RATE)
    expect(out[out.length - 1]).toBe(3.5 * RATE - 1)
  })

  it('clamps the margin at the start and end of the buffer', () => {
    const out = trimSamplesToSpeech(clip, RATE, { startSample: 0.2 * RATE, endSample: 4.8 * RATE })
    expect(out).toBe(clip)
    const head = trimSamplesToSpeech(clip, RATE, { startSample: 0.1 * RATE, endSample: RATE })
    expect([head[0], head.length]).toEqual([0, 1.5 * RATE])
  })
})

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

  it('rejects a single 32 ms burst of noise', async () => {
    const clip = new Float32Array(RATE)
    clip.set(noise(1, 0.4).subarray(0, FRAME), RATE / 2)
    expect(await realGate().analyze(clip, RATE)).toEqual({ hasSpeech: false, range: null })
  })

  it('rejects white noise and room hum, reusing one session with a fresh state per clip', async () => {
    const gate = realGate()
    const create = vi.spyOn(ort.InferenceSession, 'create')
    try {
      expect(await gate.analyze(noise(2, 0.05), RATE)).toEqual({ hasSpeech: false, range: null })
      expect(await gate.analyze(hum(2), RATE)).toEqual({ hasSpeech: false, range: null })
      expect((await gate.analyze(speech, RATE)).hasSpeech).toBe(true)
      expect(create).toHaveBeenCalledTimes(1)
    } finally {
      create.mockRestore()
    }
  })

  it('fails open, warning once, when the model cannot load', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const gate = createSileroSpeechGate(async () => ort, async () => { throw new Error('no wasm') })
      expect(await gate.analyze(noise(1, 0.05), RATE)).toEqual({ hasSpeech: true, range: null })
      expect(await gate.analyze(noise(1, 0.05), RATE)).toEqual({ hasSpeech: true, range: null })
      expect(warn).toHaveBeenCalledTimes(1)
    } finally {
      warn.mockRestore()
    }
  })
})

describe('gatedTranscribe', () => {
  const clip = Float32Array.from({ length: 5 * RATE }, (_, i) => i)
  const engine = (): SttEngine & { transcribe: ReturnType<typeof vi.fn> } => ({ warm: async () => {}, transcribe: vi.fn(async () => 'text') })
  const gate = (result: Awaited<ReturnType<SpeechGate['analyze']>>): SpeechGate => ({ analyze: async () => result })
  const range = { startSample: 2 * RATE, endSample: 3 * RATE }

  it('skips the model when the clip has no speech', async () => {
    const e = engine()
    expect(await gatedTranscribe(e, gate({ hasSpeech: false, range: null }), { runtime: 'cohere-asr', sampleRate: RATE }, clip, [], {})).toBe('')
    expect(e.transcribe).not.toHaveBeenCalled()
  })

  it('trims a Whisper clip to the speech plus 0.5 s', async () => {
    const e = engine()
    await gatedTranscribe(e, gate({ hasSpeech: true, range }), { runtime: 'whisper', sampleRate: RATE }, clip, [], { language: 'en' })
    const sent = e.transcribe.mock.calls[0][0] as Float32Array
    expect([sent.length, sent[0]]).toEqual([2 * RATE, 1.5 * RATE])
    expect(e.transcribe.mock.calls[0][2]).toEqual({ language: 'en' })
  })

  it('leaves Parakeet and Cohere clips whole when they hold speech', async () => {
    for (const runtime of ['nemo-transducer', 'cohere-asr'] as const) {
      const e = engine()
      await gatedTranscribe(e, gate({ hasSpeech: true, range }), { runtime, sampleRate: RATE }, clip, [], {})
      expect(e.transcribe.mock.calls[0][0]).toBe(clip)
    }
  })

  it('transcribes the whole clip when the gate throws', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const e = engine()
      const broken: SpeechGate = { analyze: async () => { throw new Error('boom') } }
      expect(await gatedTranscribe(e, broken, { runtime: 'whisper', sampleRate: RATE }, clip, [], {})).toBe('text')
      expect(e.transcribe.mock.calls[0][0]).toBe(clip)
    } finally {
      warn.mockRestore()
    }
  })
})
