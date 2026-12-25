import { afterEach, expect, it, vi } from 'vitest'
import { encodeOpus } from '../src/renderer/dictation/opusRecording'
import { WebmOpusReader } from '../src/renderer/speechRelay/webmOpus'

const HEAD = new TextEncoder().encode('OpusHead-and-its-settings')
let fails = false

/** Stands in for the browser's encoder: one frame for every 20 ms, holding its number. */
class Encoder {
  constructor(private readonly to: { output: (chunk: unknown, metadata?: unknown) => void; error: (error: Error) => void }) {}
  configure(): void {}
  encode({ numberOfFrames, sampleRate }: { numberOfFrames: number; sampleRate: number }): void {
    if (fails) return this.to.error(new Error('The encoder stopped'))
    for (let frame = 0; frame < (numberOfFrames / sampleRate) * 50; frame++) {
      const data = new Uint8Array(200).fill(frame % 256)
      this.to.output(
        { byteLength: data.length, timestamp: frame * 20_000, copyTo: (target: Uint8Array) => target.set(data) },
        frame === 0 ? { decoderConfig: { description: HEAD } } : undefined
      )
    }
  }
  flush(): Promise<void> { return fails ? Promise.reject(new Error('Aborted')) : Promise.resolve() }
  close(): void {}
}
class Sound {
  constructor(init: object) { Object.assign(this, init) }
  close(): void {}
}

afterEach(() => {
  fails = false
  vi.unstubAllGlobals()
})

it('writes the longest piece as a WebM recording a reader takes apart again, frame by frame', async () => {
  vi.stubGlobal('AudioEncoder', Encoder)
  vi.stubGlobal('AudioData', Sound)
  const file = await encodeOpus(new Float32Array(28 * 16_000), 16_000)
  const reader = new WebmOpusReader()
  const frames = reader.push(new Uint8Array(await file.arrayBuffer()))
  expect(reader.track).toMatchObject({ head: HEAD, channels: 1 })
  expect(frames).toHaveLength(1400)
  expect(frames[1399]).toMatchObject({ timestamp: 27_980_000, data: new Uint8Array(200).fill(1399 % 256) })
})

it('says why a piece could not be written', async () => {
  vi.stubGlobal('AudioEncoder', Encoder)
  vi.stubGlobal('AudioData', Sound)
  fails = true
  await expect(encodeOpus(new Float32Array(16_000), 16_000)).rejects.toThrow('The encoder stopped')
})
