import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SentWords } from '../src/shared/recordingSender'

interface Sent { bytes: number; onWords: (words: SentWords) => void; add: (bytes: Uint8Array) => void; finish: () => Promise<string>; cancel: ReturnType<typeof vi.fn> }
const senders = vi.hoisted(() => [] as unknown[]) as Sent[]
vi.mock('../src/renderer/speech/remoteSpeechClient', () => ({
  isFinalRefusal: (error: Error) => error.message === 'The device changed hands',
  sendRecording: (_node: string, _about: unknown, onWords: Sent['onWords']) => {
    const sender: Sent = { bytes: 0, onWords, add: (bytes) => { sender.bytes += bytes.length }, finish: async () => `${sender.bytes} bytes`, cancel: vi.fn() }
    senders.push(sender)
    return sender
  }
}))
type MissingSpeech = import('../src/renderer/dictation/missingSpeech').MissingSpeech
const { hearAgain } = await import('../src/renderer/dictation/missingSpeech')
const { listenThere } = await import('../src/renderer/dictation/listenThere')

const RATE = 16_000
const shown: Array<[string | null, boolean]> = []
const mic = { send: (_samples: Float32Array): void => undefined, closed: false, flushed: Promise.resolve() }
const start = (holdSeconds?: number) =>
  listenThere('studio', {} as MediaStream, {
    onWords: (words, current) => shown.push([words && words.settled + words.open, current]),
    ...(holdSeconds ? { holdSeconds } : {}),
    capture: async (_stream, rate, onSamples) => {
      expect(rate).toBe(RATE)
      mic.send = onSamples
      return { flush: () => mic.flushed, close: () => { mic.closed = true } }
    }
  })
const sound = (seconds: number) => new Float32Array(seconds * RATE)

beforeEach(() => {
  senders.length = 0
  shown.length = 0
  mic.closed = false
  mic.flushed = Promise.resolve()
})

describe('dictation heard by another computer', () => {
  it('sends 16-bit sound while it is recorded, and all of it before the text', async () => {
    const live = await start()
    expect(senders).toHaveLength(1)
    mic.send(sound(0.1))
    expect(senders[0]!.bytes).toBe(0)
    mic.send(sound(0.3))
    expect(senders[0]!.bytes).toBe(0.4 * RATE * 2)
    senders[0]!.onWords({ settled: 'Ask', open: ' not' })
    senders[0]!.onWords({ settled: '', open: '' })
    expect(shown).toEqual([['Ask not', true], [null, true]])
    mic.send(sound(0.1))
    expect(await live.finish().text).toBe(`${0.5 * RATE * 2} bytes`)
    expect(mic.closed).toBe(true)
  })

  it('stays cancelled when Cancel comes while the last sound of a stop is still coming in', async () => {
    const live = await start()
    mic.send(sound(1))
    const last = Promise.withResolvers<void>()
    mic.flushed = last.promise
    const { text } = live.finish()
    const finish = vi.spyOn(senders[0]!, 'finish')
    live.cancel()
    last.resolve()
    expect(await text).toBe('')
    expect(senders[0]!.cancel).toHaveBeenCalledOnce()
    expect(finish).not.toHaveBeenCalled()
  })

  it('keeps the words and the sound when the text does not come, and Retry asks for it again', async () => {
    const live = await start()
    mic.send(sound(1))
    senders[0]!.onWords({ settled: 'Ask', open: ' not' })
    const { finish } = senders[0]!
    senders[0]!.finish = async () => { throw new Error('No connection') }
    const failure = await live.finish().text.catch((error: unknown) => error as MissingSpeech)
    expect(failure).toMatchObject({ message: 'No connection', heard: 'Ask not' })
    senders[0]!.finish = finish
    expect(await (failure as MissingSpeech).retry()).toBe(`${RATE * 2} bytes`)
    expect(senders).toHaveLength(1)
  })

  it('offers no Retry and keeps no words after a final refusal, also one that comes with a Retry', async () => {
    const live = await start()
    mic.send(sound(1))
    senders[0]!.onWords({ settled: 'Ask', open: ' not' })
    senders[0]!.finish = async () => { throw new Error('No connection') }
    const failure = await live.finish().text.catch((error: unknown) => error as MissingSpeech) as MissingSpeech
    const final = new Error('The device changed hands')
    senders[0]!.finish = async () => { throw final }
    expect((await hearAgain(failure)).still).toMatchObject({ message: 'The device changed hands' })
    const later = await start()
    mic.send(sound(1))
    senders[1]!.onWords({ settled: 'Ask', open: ' not' })
    senders[1]!.finish = async () => { throw final }
    await expect(later.finish().text).rejects.toBe(final)
  })

  it('keeps each voice turn apart, and sends none that is dropped before it holds enough', async () => {
    const live = await start(1)
    mic.send(sound(0.5))
    live.discard()
    expect(senders).toHaveLength(0)
    expect(await live.flush()).toBe('')

    mic.send(sound(1))
    const first = live.flush()
    senders[0]!.onWords({ settled: 'late', open: '' })
    expect(shown).toEqual([['late', false]])
    // A short word is sent once the turn ends.
    mic.send(sound(0.5))
    expect(senders).toHaveLength(1)
    expect(await live.flush()).toBe(`${RATE} bytes`)
    expect(await first).toBe(`${2 * RATE} bytes`)

    mic.send(sound(2))
    live.discard()
    expect(senders[2]!.cancel).toHaveBeenCalledOnce()
    mic.send(sound(2))
    live.cancel()
    expect(senders[3]!.cancel).toHaveBeenCalledOnce()
  })
})
