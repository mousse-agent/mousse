import { describe, expect, it } from 'vitest'
import { LiveChunker } from '../src/renderer/dictation/liveChunker'

const RATE = 16_000
const OPTIONS = { sampleRate: RATE, minSeconds: 3, pauseSeconds: 0.3, maxSeconds: 12 }

/** Speech-like sound: a loud tone. */
const speech = (seconds: number): Float32Array => Float32Array.from({ length: Math.round(seconds * RATE) }, (_, i) => 0.3 * Math.sin(i * 0.2))

/** Feeds `audio` in 64 ms blocks, as the capture worklet sends it. */
function feed(chunker: LiveChunker, audio: Float32Array): Float32Array[] {
  const pieces: Float32Array[] = []
  for (let offset = 0; offset < audio.length; offset += 1024) pieces.push(...chunker.push(audio.subarray(offset, offset + 1024)))
  return pieces
}

const seconds = (piece: Float32Array): number => piece.length / RATE

describe('cutting live dictation audio at pauses', () => {
  it('never makes a piece longer than twelve seconds', () => {
    const chunker = new LiveChunker(OPTIONS)
    const pieces = feed(chunker, speech(40))
    for (const piece of pieces) expect(seconds(piece)).toBeLessThanOrEqual(12)
    const total = pieces.reduce((sum, piece) => sum + piece.length, 0) + chunker.finish().length
    expect(total).toBe(40 * RATE)
  })
})
