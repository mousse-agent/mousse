import { describe, expect, it } from 'vitest'
import { MAX_SPEECH_THREADS, speechModelThreads, threadsPerWorker } from '../src/renderer/speechModels/threads'

describe('threads for a local speech model', () => {
  it('uses half the logical cores, up to four', () => {
    expect(speechModelThreads(2, true)).toBe(1)
    expect(speechModelThreads(4, true)).toBe(2)
    expect(speechModelThreads(6, true)).toBe(3)
    expect(speechModelThreads(8, true)).toBe(MAX_SPEECH_THREADS)
    expect(speechModelThreads(24, true)).toBe(MAX_SPEECH_THREADS)
  })

  it('uses one thread on one core or an unknown core count', () => {
    expect(speechModelThreads(1, true)).toBe(1)
    expect(speechModelThreads(undefined, true)).toBe(1)
    expect(speechModelThreads(0, true)).toBe(1)
  })

  it('uses one thread when the window has no shared memory', () => {
    expect(speechModelThreads(24, false)).toBe(1)
  })
})

describe('threads for each worker of a read aloud model', () => {
  it('gives a single worker the whole budget', () => {
    expect(threadsPerWorker(MAX_SPEECH_THREADS, 1)).toBe(4)
  })

  it('splits the budget between workers that run at once', () => {
    expect(threadsPerWorker(4, 2)).toBe(2)
    expect(threadsPerWorker(3, 2)).toBe(1)
  })

  it('never gives a worker less than one thread', () => {
    expect(threadsPerWorker(1, 2)).toBe(1)
    expect(threadsPerWorker(4, 0)).toBe(4)
  })
})
