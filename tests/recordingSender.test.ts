import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { phoneSpeechMethods } from '../src/mms/bridge/remote/speech'
import type { RpcContext } from '../src/mms/net/contracts'
import { SpeechRelay } from '../src/mms/speech/SpeechRelay'
import { PATIENCE_MS, RecordingSender, type SentWords } from '../src/shared/recordingSender'
import { base64ToBytes } from '../src/renderer/speechRelay/audioEncoding'

class LinkDown extends Error {}

/**
 * A computer that hears the bytes it is sent as words (`1 2 3`), behind a link a test can cut, with the real relay and
 * call checks. While the link is away calls fail and nothing comes back, also what was already asked.
 */
function computer() {
  const newRelay = () => new SpeechRelay({ now: () => Date.now(), setTimeout: (callback, ms) => {
    const timer = setTimeout(callback, ms)
    return { cancel: () => clearTimeout(timer) }
  } })
  let relay = newRelay()
  let link = Promise.withResolvers<never>()
  link.promise.catch(() => undefined)
  let up = true
  const calls: Array<{ method: string; params: Record<string, unknown> }> = []
  const state = { refuse: null as object | null, jobs: 0, /** Holds the text back until it resolves. */ slow: null as Promise<void> | null }

  const work = async (own: SpeechRelay): Promise<void> => {
    for (;;) {
      const { jobs } = await own.wait('window')
      if (relay !== own) return
      for (const { id } of jobs) {
        own.take('window', id)
        state.jobs++
        void (async () => {
          const heard: number[] = []
          for (let next = 0, end = false; !end; ) {
            const answer = await own.audio('window', id, next)
            for (const piece of answer.pieces) heard.push(...base64ToBytes(piece))
            next += answer.pieces.length
            end = answer.end
            const { active } = await own.progress('window', id, { type: 'words', settled: heard.slice(0, -1).join(' '), open: heard.slice(-1).map((byte) => ` ${byte}`).join('') })
            if (!active) return
          }
          await state.slow
          own.finish('window', id, state.refuse ?? { ok: true, text: heard.join(' ') })
        })()
      }
    }
  }
  void work(relay)

  const call = async (method: string, params: Record<string, unknown>, onProgress?: (data: unknown) => void): Promise<unknown> => {
    calls.push({ method, params })
    if (!up) throw new LinkDown()
    const now = link
    const row = phoneSpeechMethods(relay).find((entry) => entry.method === method)!
    const answer = row.handle(row.validate(params), {
      id: 'rpc', caller: { node: 'node_phone', user: 'user' }, signal: new AbortController().signal, deadlineAt: 0,
      progress: (data: unknown) => { if (link === now && up) onProgress?.(data) }
    } as unknown as RpcContext)
    const value = await Promise.race([answer, now.promise]) as { ok?: boolean; error?: string }
    if (value.ok === false) throw new Error(value.error)
    return value
  }
  return {
    calls,
    state,
    call,
    cut: () => {
      up = false
      link.reject(new LinkDown())
    },
    mend: () => {
      up = true
      link = Promise.withResolvers<never>()
      link.promise.catch(() => undefined)
    },
    /** The service there starts again: it remembers no recording. */
    restart: () => {
      relay.shutdown()
      relay = newRelay()
      void work(relay)
    }
  }
}

describe('a recording sent while it is made', () => {
  let there: ReturnType<typeof computer>
  let shown: string[]
  let recording: RecordingSender
  const record = (): RecordingSender => new RecordingSender({
    call: (method, params, options) => there.call(method, params, options.onProgress),
    linkBroke: (error) => error instanceof LinkDown,
    encode: (bytes) => Buffer.from(bytes).toString('base64')
  }, { mimeType: 'audio/webm' }, ({ settled, open }: SentWords) => shown.push((settled + open).trim()))
  const say = async (...bytes: number[]): Promise<void> => {
    recording.add(new Uint8Array(bytes))
    await vi.advanceTimersByTimeAsync(10)
  }

  beforeEach(async () => {
    vi.useFakeTimers()
    there = computer()
    shown = []
    recording = record()
    await vi.advanceTimersByTimeAsync(10)
  })
  afterEach(() => vi.useRealTimers())

  it('shows the words meanwhile and gives the text', async () => {
    await say(1, 2)
    await say(3)
    expect(shown).toEqual(['1 2', '1 2 3'])
    recording.add(new Uint8Array([4]))
    expect(await recording.finish()).toBe('1 2 3 4')
    expect(recording.bytes).toBe(4)
  })

  it('a link that breaks loses nothing: what is said meanwhile follows when it is back', async () => {
    await say(1, 2)
    there.cut()
    await say(3)
    await vi.advanceTimersByTimeAsync(50_000)
    await say(4)
    expect(shown.at(-1)).toBe('1 2')
    there.mend()
    await vi.advanceTimersByTimeAsync(1_100)
    expect(shown.at(-1)).toBe('1 2 3 4')
    await say(5)
    expect(await recording.finish()).toBe('1 2 3 4 5')
    // The computer went on with the same work.
    expect(there.state.jobs).toBe(1)
  })

  it('sends all of it again to a computer that let it go, and the words never go back to fewer', async () => {
    await say(1, 2)
    await say(3)
    there.cut()
    there.restart()
    there.mend()
    await vi.advanceTimersByTimeAsync(1_100)
    await say(4)
    expect(shown).toEqual(['1 2', '1 2 3', '1 2 3 4'])
    expect(await recording.finish()).toBe('1 2 3 4')
    expect(there.state.jobs).toBe(2)
  })

  it.each([['goes on there', 1], ['starts again there', 2]])('a link that breaks between the last sound and the text loses nothing when the service %s', async (_name, jobs) => {
    const slow = Promise.withResolvers<void>()
    there.state.slow = slow.promise
    await say(1, 2)
    await say(3)
    const text = recording.finish()
    await vi.advanceTimersByTimeAsync(3_000)
    expect(there.calls.at(-1)).toMatchObject({ method: 'speech.upload', params: { end: true } })
    there.cut()
    if (jobs === 2) there.restart()
    await vi.advanceTimersByTimeAsync(2_000)
    there.mend()
    await vi.advanceTimersByTimeAsync(2_000)
    slow.resolve()
    expect(await text).toBe('1 2 3')
    expect(there.state.jobs).toBe(jobs)
    // Nothing more is sent once the text is here.
    const sent = there.calls.length
    await vi.advanceTimersByTimeAsync(60_000)
    expect(there.calls).toHaveLength(sent)
  })

  it('gives up a while after the stop when the link stays away, and the same recording can be sent again', async () => {
    await say(1, 2)
    there.cut()
    await say(3)
    // While the person still speaks it waits as long as it takes.
    await vi.advanceTimersByTimeAsync(5 * 60_000)
    let failure: unknown
    void recording.finish().catch((error: unknown) => { failure = error })
    await vi.advanceTimersByTimeAsync(PATIENCE_MS - 1_000)
    expect(failure).toBeUndefined()
    await vi.advanceTimersByTimeAsync(3_000)
    expect(failure).toBeInstanceOf(LinkDown)
    there.mend()
    expect(await recording.finish()).toBe('1 2 3')
  })

  it('ends with what the computer said when it refuses, and asks anew when it is finished again', async () => {
    there.state.refuse = { ok: false, code: 'no_model', error: 'Choose a model' }
    await say(1)
    await expect(recording.finish()).rejects.toThrow('Choose a model')
    there.state.refuse = null
    expect(await recording.finish()).toBe('1')
  })

  it('throws the recording away there when it is cancelled, and nothing more is sent', async () => {
    await say(1)
    recording.cancel()
    await say(2)
    await vi.advanceTimersByTimeAsync(5_000)
    expect(there.calls.at(-1)).toMatchObject({ method: 'speech.upload', params: { cancel: true } })
    const sent = there.calls.length
    recording.cancel()
    expect(there.calls).toHaveLength(sent)
    expect(shown).toEqual(['1'])
    // Asked for after all, it is sent anew.
    expect(await recording.finish()).toBe('1 2')
  })

  it('sends the sound of a long recording in pieces a call can carry', async () => {
    recording.add(new Uint8Array(100_000).fill(7))
    await recording.finish()
    const sizes = there.calls.filter(({ method }) => method === 'speech.upload').map(({ params }) => String(params.data).length)
    expect(Math.max(...sizes)).toBe(48 * 1024)
    expect(sizes).toHaveLength(3)
  })
})
