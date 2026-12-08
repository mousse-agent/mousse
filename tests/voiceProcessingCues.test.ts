import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CUE_PHRASES, CUE_TIMING, ProcessingCues, createCuePicker, type CueContext } from '../src/renderer/voice/processingCues'

const contextOf = (phrase: string): CueContext | undefined =>
  (Object.keys(CUE_PHRASES) as CueContext[]).find((context) => CUE_PHRASES[context].includes(phrase))

/** A cue speaker whose playback the test finishes. */
function fakeVoice() {
  const spoken: Array<{ phrase: string; abort: ReturnType<typeof vi.fn>; finish: () => void }> = []
  const speak = vi.fn((phrase: string) => {
    const { promise, resolve } = Promise.withResolvers<void>()
    const abort = vi.fn(() => resolve())
    spoken.push({ phrase, abort, finish: resolve })
    return { done: promise, abort }
  })
  return { speak, spoken, contexts: () => spoken.map(({ phrase }) => contextOf(phrase)) }
}

/** Lets a finished cue's playback settle, so its follow-up is scheduled from this moment. */
async function settle(): Promise<void> {
  for (let tick = 0; tick < 5; tick++) await Promise.resolve()
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
})

afterEach(() => {
  vi.useRealTimers()
})

describe('timing', () => {
  it('says nothing for a reply that starts within the initial delay', async () => {
    const voice = fakeVoice()
    const cues = new ProcessingCues({ speak: voice.speak })
    cues.setWaiting(true)
    await vi.advanceTimersByTimeAsync(CUE_TIMING.initialDelayMs - 1)
    cues.setWaiting(false)
    await vi.advanceTimersByTimeAsync(120_000)
    expect(voice.speak).not.toHaveBeenCalled()
  })

  it('speaks the first cue at the initial delay, then follow-ups at growing intervals counted from each cue’s end', async () => {
    const voice = fakeVoice()
    const cues = new ProcessingCues({ speak: voice.speak })
    cues.setWaiting(true)
    await vi.advanceTimersByTimeAsync(CUE_TIMING.initialDelayMs)
    expect(voice.speak).toHaveBeenCalledOnce()
    expect(cues.speaking).toBe(true)

    // No follow-up is scheduled while a cue still plays, however long it takes.
    await vi.advanceTimersByTimeAsync(60_000)
    expect(voice.speak).toHaveBeenCalledOnce()

    for (const [index, gap] of [12_000, 18_000, 25_000, 30_000, 30_000].entries()) {
      voice.spoken.at(-1)!.finish()
      await settle()
      await vi.advanceTimersByTimeAsync(gap - 1)
      expect(voice.speak).toHaveBeenCalledTimes(index + 1)
      await vi.advanceTimersByTimeAsync(1)
      expect(voice.speak).toHaveBeenCalledTimes(index + 2)
    }
  })

  it('restarts with the initial delay for the next wait', async () => {
    const voice = fakeVoice()
    const cues = new ProcessingCues({ speak: voice.speak })
    cues.setWaiting(true)
    await vi.advanceTimersByTimeAsync(CUE_TIMING.initialDelayMs)
    cues.setWaiting(false)
    cues.setWaiting(true)
    await vi.advanceTimersByTimeAsync(CUE_TIMING.initialDelayMs - 1)
    expect(voice.speak).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(1)
    expect(voice.speak).toHaveBeenCalledTimes(2)
    // A new wait opens with a first cue again.
    expect(voice.contexts()).toEqual(['thinking', 'thinking'])
  })

  it('repeating the current wait keeps its schedule', async () => {
    const voice = fakeVoice()
    const cues = new ProcessingCues({ speak: voice.speak })
    cues.setWaiting(true)
    await vi.advanceTimersByTimeAsync(CUE_TIMING.initialDelayMs - 1000)
    cues.setWaiting(true)
    await vi.advanceTimersByTimeAsync(1000)
    expect(voice.speak).toHaveBeenCalledOnce()
  })
})

describe('context', () => {
  it.each<[string, (cues: ProcessingCues) => void, CueContext]>([
    ['nothing happened yet', () => {}, 'thinking'],
    ['a tool started', (cues) => cues.noteTool(), 'checking']
  ])('opens with a phrase for the wait: %s', async (_case, during, expected) => {
    const voice = fakeVoice()
    const cues = new ProcessingCues({ speak: voice.speak })
    cues.setWaiting(true)
    during(cues)
    await vi.advanceTimersByTimeAsync(CUE_TIMING.initialDelayMs)
    expect(voice.contexts()).toEqual([expected])
  })

  it('says it is still working, checking again after another tool, and that it is taking a while once the wait runs long', async () => {
    const voice = fakeVoice()
    const cues = new ProcessingCues({ speak: voice.speak })
    const next = async (): Promise<void> => {
      voice.spoken.at(-1)!.finish()
      await settle()
      await vi.runOnlyPendingTimersAsync()
    }
    cues.setWaiting(true)
    await vi.advanceTimersByTimeAsync(CUE_TIMING.initialDelayMs) // 4 s
    await next() // 16 s
    cues.noteTool()
    await next() // 34 s
    await next() // 59 s
    expect(voice.contexts()).toEqual(['thinking', 'working', 'checking', 'long'])
  })

  it('ignores a tool noted outside a wait', async () => {
    const voice = fakeVoice()
    const cues = new ProcessingCues({ speak: voice.speak })
    cues.noteTool()
    cues.setWaiting(true)
    await vi.advanceTimersByTimeAsync(CUE_TIMING.initialDelayMs)
    expect(voice.contexts()).toEqual(['thinking'])
  })
})

describe('stopping', () => {
  it('stops a cue mid-word when the wait ends and schedules nothing after it', async () => {
    const voice = fakeVoice()
    const cues = new ProcessingCues({ speak: voice.speak })
    cues.setWaiting(true)
    await vi.advanceTimersByTimeAsync(CUE_TIMING.initialDelayMs)
    cues.setWaiting(false)
    expect(voice.spoken[0]!.abort).toHaveBeenCalledOnce()
    expect(cues.speaking).toBe(false)
    await vi.advanceTimersByTimeAsync(120_000)
    expect(voice.speak).toHaveBeenCalledOnce()
  })

  it('dispose stops a pending first cue', async () => {
    const voice = fakeVoice()
    const cues = new ProcessingCues({ speak: voice.speak })
    cues.setWaiting(true)
    cues.dispose()
    await vi.advanceTimersByTimeAsync(120_000)
    expect(voice.speak).not.toHaveBeenCalled()
  })

  it('stays quiet for the rest of the wait when no voice can speak', async () => {
    const speak = vi.fn(() => null)
    const cues = new ProcessingCues({ speak })
    cues.setWaiting(true)
    await vi.advanceTimersByTimeAsync(120_000)
    expect(speak).toHaveBeenCalledOnce()
    expect(cues.speaking).toBe(false)
  })
})

describe('variety', () => {
  // Several random sources, including ones that always pick the first or the last phrase.
  const sources: Array<[string, () => () => number]> = [
    ['always first', () => () => 0],
    ['always last', () => () => 0.999],
    ['seeded', () => {
      let seed = 7
      return () => (seed = (seed * 16807) % 2147483647) / 2147483647
    }]
  ]

  it.each(sources)('never repeats a phrase back to back, across contexts too (%s)', (_case, source) => {
    const pick = createCuePicker(source())
    const contexts: CueContext[] = ['thinking', 'working', 'working', 'checking', 'working', 'long', 'long', 'long', 'long', 'long', 'working']
    let previous: string | undefined
    for (let round = 0; round < 20; round++) {
      for (const context of contexts) {
        const phrase = pick(context)
        expect(CUE_PHRASES[context]).toContain(phrase)
        expect(phrase).not.toBe(previous)
        previous = phrase
      }
    }
  })

  it.each(sources)('uses every phrase of a context before repeating one (%s)', (_case, source) => {
    const pick = createCuePicker(source())
    const pool = CUE_PHRASES.working
    expect(new Set(pool.map(() => pick('working')))).toEqual(new Set(pool))
  })
})
