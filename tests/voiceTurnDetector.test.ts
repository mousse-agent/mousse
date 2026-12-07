import { readFileSync } from 'node:fs'
import * as ort from 'onnxruntime-web'
import { describe, expect, it, vi } from 'vitest'
import { startTurnDetector, TurnDetector, type TurnDetectorEvent } from '../src/renderer/voice/turnDetector'
import { createVoiceActivityModel, VAD_FRAME_SAMPLES, VAD_SAMPLE_RATE } from '../src/renderer/voice/vad'

const model = readFileSync(new URL('../src/renderer/voice/models/silero_vad.onnx', import.meta.url))
const pcm = readFileSync(new URL('./voiceTurnDetector/speech.s16le', import.meta.url))
const speech = Float32Array.from({ length: pcm.length / 2 }, (_, i) => pcm.readInt16LE(i * 2) / 32768)
const silence = (seconds: number): Float32Array => new Float32Array(Math.round(seconds * VAD_SAMPLE_RATE))

function keyboardNoise(): Float32Array {
  const samples = silence(2)
  let seed = 71
  for (const onset of [0.15, 0.26, 0.42, 0.51, 0.57, 0.87, 0.96]) {
    const start = Math.round(onset * VAD_SAMPLE_RATE)
    for (let i = 0; i < 400; i++) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
      samples[start + i] = (seed / 2 ** 32 - 0.5) * 0.45 * Math.exp(-i / 80)
    }
  }
  return samples
}

/** A pitched squeak, like a chair or a door: harmonics with a voice-like spectrum, gliding up for a moment. */
function squeak(seconds: number): Float32Array {
  const samples = silence(seconds)
  let phase = 0
  let seed = 5
  for (let i = 0; i < samples.length; i++) {
    // A slightly unsteady pitch, as friction gives.
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    const pitch = 180 + 80 * i / samples.length + 8 * (seed / 2 ** 32 - 0.5)
    phase += 2 * Math.PI * pitch / VAD_SAMPLE_RATE
    let value = 0
    for (let harmonic = 1; harmonic < 20; harmonic++) {
      const hz = pitch * harmonic
      const gain = Math.exp(-((hz - 700) ** 2) / 2e5) + 0.6 * Math.exp(-((hz - 1200) ** 2) / 3e5) + 0.1
      value += gain * Math.sin(harmonic * phase) / harmonic
    }
    samples[i] = 0.3 * value * Math.min(1, i / 300, (samples.length - i) / 300)
  }
  return samples
}

async function scores(clip: Float32Array): Promise<Float32Array> {
  ort.env.wasm.numThreads = 1
  return (await createVoiceActivityModel(ort, model)).push(clip)
}

async function detect(...clips: Float32Array[]): Promise<TurnDetectorEvent[]> {
  ort.env.wasm.numThreads = 1
  const vad = await createVoiceActivityModel(ort, model)
  const detector = new TurnDetector()
  const events: TurnDetectorEvent[] = []
  for (const clip of clips) {
    // The capture boundary can fall in the middle of a model frame.
    for (let offset = 0; offset < clip.length; offset += 733) {
      const values = await vad.push(clip.subarray(offset, offset + 733))
      for (const value of values) {
        const event = detector.push(value)
        if (event) events.push(event)
      }
    }
  }
  return events
}

describe('voice turns on 16 kHz audio', () => {
  it('opens a listening session when the worker is ready and closes it on request', async () => {
    const terminate = vi.fn()
    vi.stubGlobal('Worker', class extends EventTarget {
      terminate = terminate

      constructor() {
        super()
        queueMicrotask(() => this.dispatchEvent(new MessageEvent('message', { data: { type: 'ready' } })))
      }
    })
    try {
      const detector = await startTurnDetector({ onEvent: vi.fn(), onError: vi.fn() })
      detector.close()
      expect(terminate).toHaveBeenCalledOnce()
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('starts on speech and waits for quiet before ending', async () => {
    const lead = silence(0.2)
    const events = await detect(lead, speech, silence(1))
    expect(events.map((event) => event.type)).toEqual(['speech-started', 'speech-ended'])
    expect(events[0].sample).toBeGreaterThan(lead.length)
    expect(events[0].sample).toBeLessThan(lead.length + speech.length)
    const quietSeconds = (events[1].sample - lead.length - speech.length) / VAD_SAMPLE_RATE
    expect(quietSeconds).toBeGreaterThan(0.65)
    expect(quietSeconds).toBeLessThan(1)
  })

  it.each([
    [0.5, ['speech-started', 'speech-ended']],
    [1, ['speech-started', 'speech-ended', 'speech-started', 'speech-ended']]
  ])('finds the right turn boundaries across a %s second pause', async (pause, types) => {
    const events = await detect(speech, silence(pause), speech, silence(1))
    expect(events.map((event) => event.type)).toEqual(types)
  })

  it('stays quiet through silence and keyboard noise', async () => {
    expect(await detect(silence(1), keyboardNoise(), silence(1))).toEqual([])
  })

  it('stays quiet through a squeak the model briefly takes for a voice', async () => {
    const clip = squeak(0.4)
    // The model does score part of it as speech, so one confident frame is not enough to start a turn.
    expect(Math.max(...await scores(clip))).toBeGreaterThanOrEqual(0.5)
    expect(await detect(silence(0.5), clip, silence(1))).toEqual([])
  })

  it.each([
    [undefined, 25],
    [200, 16],
    [1000, 32],
    [2000, 47]
  ])('ends at the first full frame at or beyond the configured pause of %s ms', (ms, frames) => {
    const detector = new TurnDetector(ms)
    const events = scripted(detector, [0.9, 0.9, 0.9, 0.9, 0.9])
    expect(events).toEqual([{ type: 'speech-started', sample: 5 * VAD_FRAME_SAMPLES }])
    for (let frame = 1; frame < frames; frame++) expect(detector.push(0)).toBeUndefined()
    expect(detector.push(0)?.type).toBe('speech-ended')
  })
})

function scripted(detector: TurnDetector, probabilities: number[]): TurnDetectorEvent[] {
  return probabilities.flatMap((probability) => detector.push(probability) ?? [])
}

const repeat = (times: number, pattern: number[]): number[] => Array.from({ length: times }, () => pattern).flat()
const start = [0.9, 0.9, 0.9, 0.9, 0.9]

// Probabilities per 32 ms frame. A turn starts on 160 ms of speech-like frames and ends on 800 ms of quiet.
describe('turn decisions on model scores', () => {
  it.each([
    ['a single confident frame (a click or creak)', repeat(10, [0.9, 0, 0, 0])],
    ['bursts of four frames with a 96 ms gap', repeat(10, [0.9, 0.9, 0.9, 0.9, 0, 0, 0])],
    ['steady borderline frames', repeat(40, [0.45])]
  ])('does not start on %s', (_case, probabilities) => {
    expect(scripted(new TurnDetector(), probabilities)).toEqual([])
  })

  it.each([
    ['160 ms of speech', start, 5],
    ['speech with brief dips between syllables', [0.9, 0.9, 0.2, 0.9, 0.1, 0.1, 0.9, 0.9], 8]
  ])('starts on %s, at the frame that confirms it', (_case, probabilities, frame) => {
    expect(scripted(new TurnDetector(), probabilities)).toEqual([{ type: 'speech-started', sample: frame * VAD_FRAME_SAMPLES }])
  })

  it('ends a turn on time through single-frame noise in the pause', () => {
    const detector = new TurnDetector()
    scripted(detector, start)
    const pause = repeat(5, [0, 0, 0, 0, 0.9])
    expect(scripted(detector, pause)).toEqual([{ type: 'speech-ended', sample: (start.length + pause.length) * VAD_FRAME_SAMPLES }])
  })

  it('keeps the turn going when speech resumes in the pause', () => {
    const detector = new TurnDetector()
    scripted(detector, start)
    expect(scripted(detector, [...repeat(20, [0]), 0.4, 0.4, ...repeat(24, [0])])).toEqual([])
    expect(detector.push(0)?.type).toBe('speech-ended')
  })

  it('needs a fresh onset after a turn ends', () => {
    const detector = new TurnDetector()
    scripted(detector, [...start, ...repeat(25, [0])])
    expect(scripted(detector, [0.9, 0.9, 0, 0, 0])).toEqual([])
    expect(scripted(detector, start).map((event) => event.type)).toEqual(['speech-started'])
  })
})
