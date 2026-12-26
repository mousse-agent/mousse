import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { phoneSpeechMethods } from '../src/mms/bridge/remote/speech'
import type { RpcContext } from '../src/mms/net/contracts'
import { REMEMBERED, SpeechRelay } from '../src/mms/speech/SpeechRelay'
import { PHONE_SPEECH_MAX_UPLOADS } from '../src/shared/speechRelay'
import { PATIENCE_MS, RecordingSender, type SentWords } from '../src/shared/recordingSender'
import { base64ToBytes } from '../src/renderer/speechRelay/audioEncoding'

class LinkDown extends Error {}
class Refused extends Error {
  constructor(message: string, readonly final: boolean) { super(message) }
}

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
  const state = { /** Holds the calls that clear, before they arrive. */ clears: null as Promise<void> | null, /** Sound arrives, its answer does not. */ mute: false, /** Sound arrives, its answer waits. */ answers: null as Promise<void> | null, refuse: null as object | null, /** Whose the device is there. */ person: 'me', /** Every call is refused before it is looked at. */ denied: null as Refused | null, /** Only the next call is. */ once: false, jobs: 0, heard: [] as number[], /** The model gives up in the middle. */ endNow: false, /** Holds the text back until it resolves. */ slow: null as Promise<void> | null }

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
            state.heard = heard
            next += answer.pieces.length
            end = answer.end
            const { active } = await own.progress('window', id, { type: 'words', settled: heard.slice(0, -1).join(' '), open: heard.slice(-1).map((byte) => ` ${byte}`).join('') })
            if (!active) return
            if (state.endNow) break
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
    if (params.cancel && state.clears) await state.clears
    if (state.denied) {
      const { denied } = state
      if (state.once) state.denied = null
      throw denied
    }
    const now = link
    const row = phoneSpeechMethods(relay, undefined, () => state.person === 'me', undefined, () => state.person).find((entry) => entry.method === method)!
    const answer = row.handle(row.validate(params), {
      id: 'rpc', caller: { node: 'node_phone', user: 'user' }, signal: new AbortController().signal, deadlineAt: 0,
      progress: (data: unknown) => { if (link === now && up) onProgress?.(data) }
    } as unknown as RpcContext)
    if (state.mute && params.data) {
      await answer
      throw new LinkDown()
    }
    if (state.answers && params.data) {
      await answer
      await state.answers
    }
    const value = await Promise.race([answer, now.promise]) as { ok?: boolean; error?: string; stopped?: true }
    if (value.ok === false) throw new Refused(value.error!, value.stopped === true)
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
    /** The device is given to `person`: what the Devices page does. */
    give: (person: string) => {
      state.person = person
      relay.handedOver('node_phone')
    },
    remembered: () => (relay as unknown as { begun: Map<string, Map<string, unknown>> }).begun.get('node_phone')!.size,
    /** So many other recordings of the device that the computer forgets the ones before. */
    forget: () => {
      for (let other = 0; other <= REMEMBERED; other++) relay.cancelUpload('node_phone', `rec_other_${other}`, () => state.person)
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
    final: (error) => error instanceof Refused && error.final,
    noAccess: (error) => error instanceof Refused && error.message === 'no access any more',
    ended: (error) => new Refused(`${(error as Error).message}, and it had sound`, true),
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

  it.each([['gets through', true], ['is lost as well', false]])('gives up on a link that loses every answer slowly, also when the call that says it is not new %s', async (_how, known) => {
    recording.cancel()
    // Each call takes a while, though less than the sender waits in all.
    const later = () => new Promise((resolve) => setTimeout(resolve, 11_000))
    recording = new RecordingSender({
      call: async (method, params) => {
        if (method === 'speech.listen') return new Promise(() => undefined)
        await later()
        if (known && params.at === 1) return { ok: true, bytes: 0 }
        throw new LinkDown()
      },
      linkBroke: (error) => error instanceof LinkDown, final: () => false, noAccess: () => false, ended: (error) => error,
      encode: (bytes) => Buffer.from(bytes).toString('base64')
    }, { mimeType: 'audio/webm' }, () => undefined)
    recording.add(new Uint8Array([1, 2, 3, 4]))
    let failure: unknown
    recording.finish().catch((error: unknown) => { failure = error })
    await vi.advanceTimersByTimeAsync(60_000)
    expect(failure).toBeInstanceOf(LinkDown)
  })

  it('ends with what the computer said when it refuses, and asks anew when it is finished again', async () => {
    there.state.refuse = { ok: false, code: 'no_model', error: 'Choose a model' }
    await say(1)
    await expect(recording.finish()).rejects.toThrow('Choose a model')
    there.state.refuse = null
    expect(await recording.finish()).toBe('1')
  })

  it.each([['me', 'guest', false], ['guest', 'me', false], ['guest', 'other', true]])('a device that goes from %s to %s while it records (out of reach: %s) gives nobody the words and says why', async (from, to, away) => {
    recording.cancel()
    there.give(from)
    recording = record()
    await say(1)
    expect(shown).toEqual(['1'])
    if (away) there.cut()
    there.give(to)
    await say(2)
    if (away) {
      // Longer than the computer keeps a recording nobody asks for.
      await vi.advanceTimersByTimeAsync(20 * 60_000)
      there.mend()
    }
    await say(3)
    await vi.advanceTimersByTimeAsync(2_000)
    const { jobs } = there.state
    for (const _again of [1, 2]) {
      const answer = recording.finish()
      answer.catch(() => undefined)
      await vi.advanceTimersByTimeAsync(2_000)
      await expect(answer).rejects.toThrow('has changed')
    }
    expect(there.state.jobs).toBe(jobs)
    expect(there.state.heard).toEqual([1])
    expect(shown).toEqual(['1'])
    // What is said next is the new person's own.
    recording = record()
    await say(7)
    expect(await recording.finish()).toBe('7')
  })

  it('a recording that failed for a moment, or was cancelled, goes out again only as the same person\'s', async () => {
    for (const how of ['no model', 'busy', 'cancelled'] as const)
      for (const moved of [false, true]) {
        there.give('me')
        // Too many others are open, so this one is refused before it begins.
        const others = how === 'busy' ? Array.from({ length: PHONE_SPEECH_MAX_UPLOADS }, () => record()) : []
        await vi.advanceTimersByTimeAsync(10)
        there.state.endNow = how === 'no model'
        if (how === 'no model') there.state.refuse = { ok: false, code: 'no_model', error: 'Choose a model' }
        recording = record()
        await say(1)
        if (how === 'cancelled') recording.cancel()
        await vi.advanceTimersByTimeAsync(10)
        for (const other of others) other.cancel()
        there.state.refuse = null
        there.state.endNow = false
        if (moved) there.give('guest')
        await say(2)
        const { jobs } = there.state
        const answer = recording.finish()
        answer.catch(() => undefined)
        await vi.advanceTimersByTimeAsync(2_000)
        if (moved) await expect(answer, how).rejects.toThrow('has changed')
        else expect(await answer, how).toBe('1 2')
        expect(there.state.jobs - jobs, `${how} ${moved}`).toBe(moved ? 0 : 1)
      }
  })

  it('a device that was somebody else\'s for a while does not mix what both said, also much later', async () => {
    await say(1)
    there.cut()
    there.give('guest')
    await say(2)
    there.give('me')
    there.mend()
    await say(3)
    await vi.advanceTimersByTimeAsync(2_000)
    const { jobs } = there.state
    // Longer than the computer keeps anything of it.
    there.cut()
    await vi.advanceTimersByTimeAsync(20 * 60_000)
    there.mend()
    const answer = recording.finish()
    answer.catch(() => undefined)
    await vi.advanceTimersByTimeAsync(2_000)
    await expect(answer).rejects.toThrow('has changed')
    expect(there.state.jobs).toBe(jobs)
    expect(there.state.heard).toEqual([1])
  })

  it.each([
    ['forgotten, then given away', () => { there.forget(); there.give('guest') }, true],
    ['given away, then forgotten', () => { there.give('guest'); there.forget() }, true],
    ['restarted, then given away', () => { there.restart(); there.give('guest') }, true],
    ['given away and back, and forgotten', () => { there.give('guest'); there.give('me'); there.forget() }, true],
    ['only forgotten', () => there.forget(), false],
    ['only restarted', () => there.restart(), false]
  ])('a recording whose beginning the computer does not know any more is not begun again as somebody else\'s: %s', async (_how, happen, over) => {
    for (const retry of [false, true]) {
      there.restart()
      there.state.person = 'me'
      recording = record()
      await say(1)
      if (retry) recording.cancel()
      await vi.advanceTimersByTimeAsync(10)
      there.cut()
      await vi.advanceTimersByTimeAsync(20 * 60_000)
      happen()
      there.mend()
      await say(2)
      await vi.advanceTimersByTimeAsync(2_000)
      const answer = recording.finish()
      answer.catch(() => undefined)
      await vi.advanceTimersByTimeAsync(2_000)
      if (over) await expect(answer, `retry ${retry}`).rejects.toThrow('has changed')
      else expect(await answer, `retry ${retry}`).toBe('1 2')
      if (over) expect(there.state.heard).not.toContain(2)
    }
  })

  it.each([
    ['restarted, then given away', () => { there.restart(); there.give('guest') }, true],
    ['forgotten, then given away', () => { there.forget(); there.give('guest') }, true],
    ['only restarted', () => there.restart(), false]
  ])('the first sound arrived, but no answer said so, and then: %s', async (_how, happen, over) => {
    recording.cancel()
    await vi.advanceTimersByTimeAsync(10)
    there.state.mute = true
    recording = record()
    await say(1, 1)
    expect(there.state.heard).toEqual([1, 1])
    there.cut()
    there.state.mute = false
    // Longer than the computer keeps the sound.
    await vi.advanceTimersByTimeAsync(20 * 60_000)
    happen()
    const { jobs } = there.state
    there.mend()
    await say(2)
    await vi.advanceTimersByTimeAsync(3_000)
    const answer = recording.finish()
    answer.catch(() => undefined)
    await vi.advanceTimersByTimeAsync(3_000)
    if (over) await expect(answer).rejects.toThrow('has changed')
    else expect(await answer).toBe('1 1 2')
    expect(there.state.jobs - jobs).toBe(over ? 0 : 1)
  })

  it('a device that changed hands earlier loses nothing when its first sound does not arrive', async () => {
    recording.cancel()
    there.give('guest')
    there.give('me')
    recording = record()
    await vi.advanceTimersByTimeAsync(10)
    there.cut()
    await say(1, 1)
    await vi.advanceTimersByTimeAsync(3_000)
    there.mend()
    await vi.advanceTimersByTimeAsync(3_000)
    expect(await recording.finish()).toBe('1 1')
  })

  it('remembers no more recordings of a device than it says, also when many end at once', async () => {
    for (let one = 0; one < REMEMBERED + 5; one++) {
      const upload = `rec_many_${one}`
      void there.call('speech.upload', { upload, at: 0, data: 'AQ==', end: true })
      expect(await there.call('speech.listen', { upload, mimeType: 'audio/webm' })).toEqual({ ok: true, text: '1' })
    }
    expect(there.remembered()).toBe(REMEMBERED)
  })

  it('a device that changed hands earlier records, fails and tries again as any other', async () => {
    there.give('guest')
    there.give('me')
    there.forget()
    recording = record()
    await say(1)
    there.cut()
    await say(2)
    there.mend()
    await vi.advanceTimersByTimeAsync(2_000)
    there.state.refuse = { ok: false, code: 'busy', error: 'Busy' }
    await expect(recording.finish()).rejects.toThrow('Busy')
    there.state.refuse = null
    expect(await recording.finish()).toBe('1 2')
    recording.cancel()
  })

  it.each([
    ['its sound arrived, though no answer said so', true, 'it had sound'],
    ['none of its sound arrived', false, 'no access any more']
  ])('access that ends is a final no, told apart by whether %s', async (_how, arrives, says) => {
    recording.cancel()
    await vi.advanceTimersByTimeAsync(10)
    if (arrives) there.state.mute = true
    else there.state.denied = new Refused('no access any more', true)
    recording = record()
    await say(1)
    there.state.denied = new Refused('no access any more', true)
    await vi.advanceTimersByTimeAsync(2_000)
    const answer = await recording.finish().then(() => '', (error: Error) => error.message)
    expect(answer).toContain(says)
    if (!arrives) expect(answer).not.toContain('it had sound')
  })

  it('access that ends before the answer about the sound came waits for that answer', async () => {
    recording.cancel()
    await vi.advanceTimersByTimeAsync(10)
    const answers = Promise.withResolvers<void>()
    there.state.answers = answers.promise
    recording = record()
    await say(1)
    there.cut()
    there.mend()
    there.state.denied = new Refused('no access any more', true)
    await vi.advanceTimersByTimeAsync(2_000)
    const answer = recording.finish()
    answer.catch(() => undefined)
    answers.resolve()
    await expect(answer).rejects.toThrow('it had sound')
  })

  it('a final no to throwing the recording away holds too', async () => {
    await say(1)
    there.state.denied = new Refused('no access any more', true)
    recording.cancel()
    await vi.advanceTimersByTimeAsync(10)
    there.state.denied = null
    const { jobs } = there.state
    await expect(recording.finish()).rejects.toThrow('no access any more')
    expect(there.state.jobs).toBe(jobs)
  })

  it('a final no to throwing the recording away holds for a try that was already asked for', async () => {
    await say(1)
    const before = there.calls.length
    const denied = Promise.withResolvers<void>()
    there.state.clears = denied.promise
    recording.cancel()
    const answer = recording.finish()
    answer.catch(() => undefined)
    // Let in again right after the first call was refused.
    there.state.denied = new Refused('no access any more', true)
    there.state.once = true
    denied.resolve()
    await vi.advanceTimersByTimeAsync(2_000)
    await expect(answer).rejects.toThrow('no access any more')
    expect(there.calls.slice(before).filter(({ params }) => !params.cancel)).toEqual([])
  })

  it('a final no that comes after another failure still counts', async () => {
    recording.cancel()
    await vi.advanceTimersByTimeAsync(10)
    const late = Promise.withResolvers<void>()
    there.state.answers = late.promise.then(() => { throw new Refused('no access any more', true) })
    there.state.answers.catch(() => undefined)
    there.state.endNow = true
    there.state.refuse = { ok: false, code: 'busy', error: 'Busy' }
    recording = record()
    await say(1)
    there.state.endNow = false
    there.state.refuse = null
    const before = there.calls.length
    const answer = recording.finish()
    answer.catch(() => undefined)
    await vi.advanceTimersByTimeAsync(100)
    late.resolve()
    there.state.answers = null
    await vi.advanceTimersByTimeAsync(2_000)
    await expect(answer).rejects.toThrow('no access any more')
    expect(there.calls.slice(before).filter(({ params }) => !params.cancel)).toEqual([])
  })

  it('a slow call to throw an earlier try away does not end the newer one', async () => {
    await say(1)
    recording.cancel()
    await vi.advanceTimersByTimeAsync(10)
    const slow = Promise.withResolvers<void>()
    there.state.clears = slow.promise
    const second = recording.finish()
    second.catch(() => undefined)
    await vi.advanceTimersByTimeAsync(10)
    recording.cancel()
    there.state.clears = null
    const text = Promise.withResolvers<void>()
    there.state.slow = text.promise
    const third = recording.finish()
    await vi.advanceTimersByTimeAsync(500)
    slow.resolve()
    await vi.advanceTimersByTimeAsync(500)
    text.resolve()
    expect(await third).toBe('1')
    await expect(second).rejects.toThrow()
  })

  it('sends nothing once the device itself saw that it changed hands, also before anything arrived', async () => {
    recording.cancel()
    there.cut()
    recording = record()
    await say(1)
    const answer = recording.finish()
    answer.catch(() => undefined)
    recording.refuse(new Error('Somebody else has this device'))
    await expect(answer).rejects.toThrow('Somebody else')
    there.give('guest')
    there.mend()
    await vi.advanceTimersByTimeAsync(5_000)
    await expect(recording.finish()).rejects.toThrow('Somebody else')
    expect(there.state.heard).toEqual([])
  })

  it('a recording the computer let go still goes out as the same person\'s', async () => {
    await say(1)
    there.cut()
    await vi.advanceTimersByTimeAsync(20 * 60_000)
    there.mend()
    await say(2)
    await vi.advanceTimersByTimeAsync(2_000)
    expect(await recording.finish()).toBe('1 2')
  })

  it.each([['no access any more', true], ['busy', false]])('%s while the person speaks: sent at the end only when that was no final no', async (why, final) => {
    await say(1)
    there.state.denied = new Refused(why, final)
    await say(2)
    there.state.denied = null
    await say(3)
    const { jobs } = there.state
    if (final) await expect(recording.finish()).rejects.toThrow(why)
    else expect(await recording.finish()).toBe('1 2 3')
    expect(there.state.jobs).toBe(final ? jobs : jobs + 1)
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
