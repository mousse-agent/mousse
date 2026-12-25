import { expect, it, vi } from 'vitest'
import { transcribeWithProvider } from '../src/renderer/dictation/providerEngine'
import { samplesOfPcm } from '../src/renderer/speechRelay/audioEncoding'
import { encodeFrame } from '../src/mms/protocol/framing'
import { PROVIDER_STT_MAX_BYTES, type ProviderTranscriptionRequest } from '../src/shared/dictation'

it('sends the longest piece whole, as a WAV file that fits one request to the daemon', async () => {
  const ask = vi.fn(async (_request: ProviderTranscriptionRequest) => ({ text: 'Hello.' }))
  vi.stubGlobal('window', { mousse: { dictation: { transcribeWithProvider: ask } } })
  const samples = Float32Array.from({ length: 28 * 16_000 }, (_, at) => 0.5 * Math.sin(at / 10))
  expect(await transcribeWithProvider('openai', 'whisper-1', samples, 16_000)).toBe('Hello.')
  const { audio, mimeType } = ask.mock.calls[0]![0]
  expect(mimeType).toBe('audio/wav')
  const header = new DataView(audio.buffer)
  expect(String.fromCharCode(...audio.subarray(0, 4), ...audio.subarray(8, 12))).toBe('RIFFWAVE')
  expect([header.getUint32(24, true), header.getUint32(4, true), header.getUint32(40, true)]).toEqual([16_000, audio.length - 8, audio.length - 44])
  const heard = samplesOfPcm(audio.subarray(44))
  expect(heard).toHaveLength(samples.length)
  expect(heard[12_345]).toBeCloseTo(samples[12_345]!, 3)
  expect(audio.length).toBeLessThan(PROVIDER_STT_MAX_BYTES / 2)
  expect(() => encodeFrame({ audioBase64: Buffer.from(audio).toString('base64') })).not.toThrow()
  vi.unstubAllGlobals()
})
