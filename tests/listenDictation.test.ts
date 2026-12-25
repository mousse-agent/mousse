import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { DictationSelection } from '../src/shared/dictation'

const mocks = vi.hoisted(() => ({
  heard: [] as number[],
  whole: null as Float32Array | null,
  decoder: { onSamples: (_samples: Float32Array): void => undefined, push: vi.fn(), flush: vi.fn(), close: vi.fn() }
}))
vi.mock('../src/renderer/dictation/listen', () => ({ prepareToListen: vi.fn() }))
vi.mock('../src/renderer/dictation/audio', () => ({ decodeRecording: async () => mocks.whole }))
vi.mock('../src/renderer/dictation/transcribe', () => ({ postProcessDictation: (text: string) => text, postProcessWords: (words: unknown) => words }))
vi.mock('../src/renderer/speechRelay/opusStream', () => ({
  createOpusStreamDecoder: (_rate: number, onSamples: (samples: Float32Array) => void) => ((mocks.decoder.onSamples = onSamples), mocks.decoder)
}))
vi.mock('../src/renderer/dictation/liveTranscription', () => ({
  startLiveTranscription: async (_selection: unknown, _stream: unknown, options: { capture: (stream: unknown, rate: number, onSamples: (samples: Float32Array) => void) => Promise<unknown> }) => {
    await options.capture({}, 16_000, (samples) => mocks.heard.push(...samples))
    return { finish: () => ({ text: Promise.resolve(`${mocks.heard.length} samples`) }), cancel: vi.fn() }
  }
}))
vi.stubGlobal('MediaStream', class {})
const { listenDictation } = await import('../src/renderer/speechRelay/listenDictation')
const { pcmOfSamples } = await import('../src/renderer/speechRelay/audioEncoding')

const MODEL: DictationSelection = { source: 'local', modelId: 'moonshine-base', label: 'Moonshine Base' }

beforeEach(() => {
  mocks.heard.length = 0
  mocks.whole = Float32Array.from([0, 1, 2, 3, 4])
  for (const fn of [mocks.decoder.push, mocks.decoder.flush, mocks.decoder.close]) fn.mockReset()
  mocks.decoder.flush.mockResolvedValue(undefined)
  vi.spyOn(console, 'warn').mockImplementation(() => undefined)
})

describe('a recording from another device, heard while it comes', () => {
  it('reads the plain sound of another computer as it comes', async () => {
    const listening = await listenDictation(MODEL, 'audio/pcm;rate=16000', () => undefined, true)
    listening.add(pcmOfSamples(Float32Array.from([0.5, -1])))
    expect(mocks.heard).toEqual([expect.closeTo(0.5, 3), -1])
    expect(await listening.finish()).toBe('2 samples')
  })

  it('decodes a kind it cannot read as it comes once all of it is there', async () => {
    const listening = await listenDictation(MODEL, 'audio/mp4', () => undefined, true)
    listening.add(new Uint8Array([9]))
    expect(mocks.heard).toEqual([])
    expect(await listening.finish()).toBe('5 samples')
    expect(mocks.decoder.push).not.toHaveBeenCalled()
  })

  it.each(['push', 'flush'] as const)('goes on after the sound it has when the recording cannot be read further (%s)', async (step) => {
    const listening = await listenDictation(MODEL, 'audio/webm;codecs=opus', () => undefined, true)
    mocks.decoder.push.mockImplementationOnce(() => mocks.decoder.onSamples(Float32Array.from([0, 1])))
    listening.add(new Uint8Array([1]))
    expect(mocks.heard).toEqual([0, 1])
    if (step === 'push') mocks.decoder.push.mockImplementationOnce(() => { throw new Error('damaged') })
    else mocks.decoder.flush.mockRejectedValueOnce(new Error('damaged'))
    listening.add(new Uint8Array([2]))
    await listening.finish()
    // Nothing heard twice and nothing left out.
    expect(mocks.heard).toEqual([0, 1, 2, 3, 4])
  })
})
