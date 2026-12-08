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

  it('starts on speech, confirms it and waits for quiet before ending', async () => {
    const lead = silence(0.2)
    const events = await detect(lead, speech, silence(1))
    expect(events.map((event) => event.type)).toEqual(['speech-started', 'speech-confirmed', 'speech-ended'])
    expect(events[0].sample).toBeGreaterThan(lead.length)
    expect(events[1].sample - events[0].sample).toBe(4 * VAD_FRAME_SAMPLES)
    expect(events[1].sample).toBeLessThan(lead.length + speech.length)
    const quietSeconds = (events[2].sample - lead.length - speech.length) / VAD_SAMPLE_RATE
    expect(quietSeconds).toBeGreaterThan(0.65)
    expect(quietSeconds).toBeLessThan(1)
  })

  it.each([
    [0.5, 1],
    [1, 2]
  ])('finds the right turn boundaries across a %s second pause', async (pause, turns) => {
    const events = await detect(speech, silence(pause), speech, silence(1))
    expect(events.map((event) => event.type)).toEqual(
      Array.from({ length: turns }, () => ['speech-started', 'speech-confirmed', 'speech-ended']).flat()
    )
  })

  it('stays quiet through silence and keyboard noise', async () => {
    expect(await detect(silence(1), keyboardNoise(), silence(1))).toEqual([])
  })

  it('never confirms a squeak the model briefly takes for a voice as the user talking', async () => {
    const clip = squeak(0.4)
    // The model scores part of it as speech, which used to start a turn with all its effects.
    expect(Math.max(...await scores(clip))).toBeGreaterThanOrEqual(0.5)
    // Two frames in a row could be a quick word, so speech-to-text gets to judge it.
    expect(types(await detect(silence(0.5), clip, silence(1)))).toEqual(['speech-started', 'speech-ended'])
  })

  it.each([
    [undefined, 25],
    [200, 16],
    [1000, 32],
    [2000, 47]
  ])('ends at the first full frame at or beyond the configured pause of %s ms', (ms, frames) => {
    const detector = new TurnDetector(ms)
    expect(types(scripted(detector, confirm))).toEqual(['speech-started', 'speech-confirmed'])
    for (let frame = 1; frame < frames; frame++) expect(detector.push(0)).toBeUndefined()
    expect(detector.push(0)?.type).toBe('speech-ended')
  })
})

function scripted(detector: TurnDetector, probabilities: number[]): TurnDetectorEvent[] {
  return probabilities.flatMap((probability) => detector.push(probability) ?? [])
}

const types = (events: TurnDetectorEvent[]): string[] => events.map((event) => event.type)
const repeat = (times: number, pattern: number[]): number[] => Array.from({ length: times }, () => pattern).flat()
const quiet = (frames: number): number[] => repeat(frames, [0])
const confirm = [0.9, 0.9, 0.9, 0.9, 0.9]

// Model scores per 32 ms frame. Capture starts on the first confident frame; 160 ms of confident frames
// confirm the turn as speech; 800 ms of quiet end it.
describe('turn decisions on model scores', () => {
  // What a person might make near the microphone, and what the turn becomes.
  it.each([
    ['a single confident frame (a click or creak)', [0.9], ['speech-started', 'noise-ended']],
    ['separate clicks', [0.9, 0, 0, 0, 0.9, 0, 0, 0, 0.9], ['speech-started', 'noise-ended']],
    ['two clicks 96 ms apart', [0.9, 0, 0, 0.9], ['speech-started', 'noise-ended']],
    ['steady borderline sound (a fan)', repeat(40, [0.45]), []],
    ['one short word ("no")', [0.773, 0.856, 0.974, 0.364, 0.351], ['speech-started', 'speech-ended']],
    ['one quick word ("no", said fast)', [0.544, 0.633, 0.2], ['speech-started', 'speech-ended']],
    ['160 ms of speech', confirm, ['speech-started', 'speech-confirmed', 'speech-ended']],
    ['speech with brief dips between syllables', [0.9, 0.9, 0.2, 0.9, 0.1, 0.1, 0.9, 0.9], ['speech-started', 'speech-confirmed', 'speech-ended']]
  ])('%s', (_case, probabilities, expected) => {
    expect(types(scripted(new TurnDetector(), [...probabilities, ...quiet(60)]))).toEqual(expected)
  })

  it('confirms at the fifth confident frame, counting across dips but not across a 96 ms gap', () => {
    const detector = new TurnDetector()
    expect(scripted(detector, [0.9, 0.9, 0, 0, 0, 0.9, 0.9, 0.2, 0.9, 0.9, 0.9])).toEqual([
      { type: 'speech-started', sample: VAD_FRAME_SAMPLES },
      { type: 'speech-confirmed', sample: 11 * VAD_FRAME_SAMPLES }
    ])
  })

  it('ends a turn through single-frame noise in the pause, counting only the quiet frames', () => {
    const detector = new TurnDetector()
    scripted(detector, confirm)
    const pause = [...repeat(6, [0, 0, 0, 0, 0.9]), 0]
    // The 25th quiet frame is the 31st of the pause.
    expect(scripted(detector, pause)).toEqual([{ type: 'speech-ended', sample: (confirm.length + 31) * VAD_FRAME_SAMPLES }])
  })

  it('keeps speech that resumes on the pause deadline in the same turn', () => {
    const detector = new TurnDetector()
    scripted(detector, confirm)
    expect(scripted(detector, [...quiet(24), ...confirm, ...quiet(24)])).toEqual([])
    expect(detector.push(0)?.type).toBe('speech-ended')
  })

  it('keeps a confirmed turn going through borderline frames', () => {
    const detector = new TurnDetector()
    scripted(detector, confirm)
    expect(scripted(detector, [...quiet(20), 0.4, 0.4, ...quiet(24)])).toEqual([])
    expect(detector.push(0)?.type).toBe('speech-ended')
  })

  it('starts each turn afresh', () => {
    const detector = new TurnDetector()
    scripted(detector, [...confirm, ...quiet(25)])
    expect(types(scripted(detector, [0.9, ...quiet(25)]))).toEqual(['speech-started', 'noise-ended'])
    expect(types(scripted(detector, confirm))).toEqual(['speech-started', 'speech-confirmed'])
  })
})
