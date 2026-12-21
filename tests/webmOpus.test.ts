import { describe, expect, it } from 'vitest'
import { WebmOpusReader, type OpusFrame } from '../src/renderer/speechRelay/webmOpus'

// Hand-authored live WebM in the shape a phone's MediaRecorder writes: a Segment and Clusters of unknown size,
// SimpleBlocks without lacing, elements the reader skips (a Void, and Tags larger than one push). Real phone
// recordings were checked against the browser's whole-file decoder separately; this proves the reader's side.

function vint(value: number): number[] {
  for (let length = 1; length <= 8; length += 1) {
    if (value < 2 ** (7 * length) - 1) {
      const bytes: number[] = []
      for (let index = length - 1; index >= 0; index -= 1) bytes.push(Math.floor(value / 256 ** index) % 256)
      bytes[0] |= 0x100 >> length
      return bytes
    }
  }
  throw new Error('too large')
}
const UNKNOWN = [0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]
const idBytes = (id: number) => (id > 0xffffff ? [id >>> 24, (id >> 16) & 0xff, (id >> 8) & 0xff, id & 0xff] : id > 0xffff ? [id >> 16, (id >> 8) & 0xff, id & 0xff] : id > 0xff ? [id >> 8, id & 0xff] : [id])
const element = (id: number, body: number[]) => [...idBytes(id), ...vint(body.length), ...body]
const open = (id: number) => [...idBytes(id), ...UNKNOWN]
const text = (value: string) => [...new TextEncoder().encode(value)]
const OPUS_HEAD = [...text('OpusHead'), 1, 1, 0x38, 0x01, 0x80, 0xbb, 0, 0, 0, 0, 0]

function block(relative: number, payload: number[], flags = 0x80): number[] {
  return element(0xa3, [0x81, (relative >> 8) & 0xff, relative & 0xff, flags, ...payload])
}

function recording(flags = 0x80): Uint8Array {
  return new Uint8Array([
    ...element(0x1a45dfa3, element(0x4282, text('webm'))),
    ...open(0x18538067),
    ...element(0x1549a966, element(0x2ad7b1, [0x0f, 0x42, 0x40])),
    ...element(0x1654ae6b, element(0xae, [
      ...element(0xd7, [1]),
      ...element(0x86, text('A_OPUS')),
      ...element(0x63a2, OPUS_HEAD),
      ...element(0xe1, element(0x9f, [1]))
    ])),
    ...element(0xec, [0, 0, 0, 0]),
    ...open(0x1f43b675),
    ...element(0xe7, [0]),
    ...block(0, [1, 2, 3]),
    ...block(20, [4, 5]),
    ...element(0x1254c367, new Array(3000).fill(7)),
    ...open(0x1f43b675),
    ...element(0xe7, [0x03, 0xe8]),
    ...block(-20, [6]),
    ...block(0, [8, 9], flags)
  ])
}

/** What the recording above holds: each block's payload at its cluster time plus offset, in microseconds. */
const FRAMES = [
  { timestamp: 0, data: [1, 2, 3] },
  { timestamp: 20_000, data: [4, 5] },
  { timestamp: 980_000, data: [6] },
  { timestamp: 1_000_000, data: [8, 9] }
]

function readInPieces(bytes: Uint8Array, sizes: (index: number) => number): { reader: WebmOpusReader; frames: OpusFrame[] } {
  const reader = new WebmOpusReader()
  const frames: OpusFrame[] = []
  for (let at = 0, index = 0; at < bytes.length; index += 1) {
    const size = Math.max(1, sizes(index))
    frames.push(...reader.push(bytes.subarray(at, at + size)))
    at += size
  }
  return { reader, frames }
}

describe('reading a WebM/Opus recording while it arrives', () => {
  it('finds the same Opus track and frames however the recording is split', () => {
    const bytes = recording()
    let seed = 7
    const random = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31), (seed % 700) + 1)
    for (const sizes of [() => bytes.length, () => 1, () => 13, random]) {
      const { reader, frames } = readInPieces(bytes, sizes)
      expect(reader.track).toEqual({ head: new Uint8Array(OPUS_HEAD), channels: 1 })
      expect(frames.map((frame) => ({ timestamp: frame.timestamp, data: [...frame.data] }))).toEqual(FRAMES)
    }
  })

  it('refuses what it cannot read as it comes, so the whole recording is transcribed instead', () => {
    expect(() => new WebmOpusReader().push(new Uint8Array([...text('OggS'), 0, 2, 0, 0]))).toThrow()
    expect(() => new WebmOpusReader().push(recording(0x82))).toThrow(/laced/)
  })
})
