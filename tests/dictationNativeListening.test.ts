import { afterEach, describe, expect, it, vi } from 'vitest'
import { MAX_LISTENERS_PER_OWNER, NativeListeners, type NativeListenersOptions } from '../src/main/dictation/NativeListeners'
import type { NativeTtsOwner } from '../src/main/readAloud/NativeTtsSlots'
import { listenFrame } from '../src/main/readAloud/voiceEngineProtocol'
import { createCohereEngine } from '../src/renderer/dictation/cohereEngine'
import { askPageToHear, serveNativeListening, type NativeEngine } from '../src/renderer/dictation/nativeListening'
import { COHERE_TRANSCRIBE_2_NANO, type NativeListenRequest } from '../src/shared/dictation'

const wasm = vi.hoisted(() => vi.fn(async () => 'from WebAssembly'))
vi.mock('../src/renderer/dictation/cohereRecognizer', () => ({
  parseCohereText: () => ({ frontend: { bins: 2 }, tokenizer: null }),
  cohereFeatures: (samples: Float32Array) => ({ data: new Float32Array(6), frames: 3, valid: samples.length ? 2 : 0 }),
  detokenizeCohere: (_tokenizer: unknown, ids: number[]) => `native ${ids.join(' ')}`,
  recognizeCohere: wasm
}))

const settle = async (): Promise<void> => {
  for (let index = 0; index < 10; index++) await new Promise((resolve) => setImmediate(resolve))
}
const FILES = { frontend: new Uint8Array(), tokenizer: new Uint8Array() }
const SPEECH: NativeListenRequest = { features: new Float32Array(6), bins: 2, frames: 3, valid: 2, prompt: [7], eosTokenId: 3, maxTokens: 512 }

/** An engine process a test answers by hand, in the engine's frames (native/voice-engine/src/protocol.rs). */
class FakeEngine {
  static all: FakeEngine[] = []
  kinds: number[] = []
  ids: number[] = []
  killed = false
  private data: (chunk: Uint8Array) => void = () => undefined
  exit: () => void = () => undefined
  constructor() { FakeEngine.all.push(this) }
  write(bytes: Uint8Array): void {
    this.kinds.push(bytes[4])
    if (bytes[4] === 6) this.ids.push(new DataView(bytes.buffer).getUint32(5, true))
  }
  onData(listener: (chunk: Uint8Array) => void): void { this.data = listener }
  onExit(listener: () => void): void { this.exit = listener }
  kill(): void { this.killed = true }
  answer(kind: number, id?: number, numbers: number[] = []): void {
    const values = id === undefined ? [] : [id, ...numbers]
    const out = new Uint8Array(5 + values.length * 4)
    const view = new DataView(out.buffer)
    view.setUint32(0, 1 + values.length * 4, true)
    out[4] = kind
    values.forEach((value, index) => view.setUint32(5 + index * 4, value, true))
    this.data(out)
  }
}

class Owner {
  gone = false
  readonly on = vi.fn((event: string, listener: (details?: unknown) => void) => { this.handlers[event] = listener })
  readonly handlers: Record<string, (details?: unknown) => void> = {}
  constructor(readonly id: number) {}
  isDestroyed(): boolean { return this.gone }
  send(): void {}
}
const owner = (id = 1): Owner & NativeTtsOwner => new Owner(id) as Owner & NativeTtsOwner

function listeners(options: Partial<NativeListenersOptions> = {}): NativeListeners {
  FakeEngine.all = []
  return new NativeListeners({ enabled: true, spawn: () => new FakeEngine(), model: () => COHERE_TRANSCRIBE_2_NANO, filePath: async (_id, path) => path, readFile: async () => new Uint8Array([1]), threads: 4, ...options })
}
async function opened(native: NativeListeners, by: NativeTtsOwner): Promise<{ id: number; engine: FakeEngine }> {
  const opening = native.open(by, 'cohere')
  await settle()
  const engine = FakeEngine.all.at(-1)!
  engine.answer(1)
  return { id: (await opening).id, engine }
}

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); wasm.mockClear() })

describe('the native speech engine in main', () => {
  it('has one engine for all windows, and each gets its own words in turn', async () => {
    const native = listeners()
    const [me, other] = [owner(1), owner(2)]
    const mine = native.open(me, 'cohere')
    const theirs = native.open(other, 'cohere')
    await settle()
    expect(FakeEngine.all).toHaveLength(1)
    const [engine] = FakeEngine.all
    engine.answer(1)
    const [first, second] = [native.listen(me, (await mine).id, SPEECH), native.listen(other, (await theirs).id, SPEECH)]
    await settle()
    // The second piece waits here, not in the engine.
    expect(engine.ids).toHaveLength(1)
    engine.answer(6, engine.ids[0], [40, 41])
    expect(await first).toEqual({ tokens: [40, 41] })
    // An answer that comes twice is not taken for the next piece's.
    engine.answer(6, engine.ids[0], [1])
    engine.answer(4, engine.ids[1])
    expect(await second).toEqual({ error: 'The speech engine could not hear this' })
  })

  it('stops one window\'s pieces on a cancel, keeps the model, and hears that window\'s next turn', async () => {
    const native = listeners()
    const [me, other] = [owner(1), owner(2)]
    const { id, engine } = await opened(native, me)
    const { id: theirs } = await native.open(other, 'cohere')
    const [running, next] = [native.listen(me, id, SPEECH), native.listen(other, theirs, SPEECH)]
    await settle()
    // Another window's cancel stops nothing of this one.
    native.cancel(other, theirs)
    expect(await next).toEqual({ cancelled: true })
    expect(engine.kinds.at(-1)).toBe(6)
    expect(() => native.cancel(other, id)).toThrow('not open')

    native.cancel(me, id)
    expect(engine.kinds.at(-1)).toBe(3)
    engine.answer(5, engine.ids[0])
    expect(await running).toEqual({ cancelled: true })
    const later = native.listen(me, id, SPEECH)
    await settle()
    engine.answer(6, engine.ids[1], [8])
    expect(await later).toEqual({ tokens: [8] })
    // With nothing running a cancel does nothing.
    const sent = engine.kinds.length
    native.cancel(me, id)
    expect([engine.kinds.length, engine.killed]).toEqual([sent, false])
  })

  it('starts nothing unless it was turned on, and gives another window no access', async () => {
    await expect(listeners({ enabled: false }).open(owner(), 'cohere')).rejects.toThrow('off')
    expect(FakeEngine.all).toHaveLength(0)
    const native = listeners()
    const { id, engine } = await opened(native, owner(1))
    expect(() => native.listen(owner(2), id, SPEECH)).toThrow('not open')
    expect(() => native.close(owner(2), id)).toThrow('not open')
    expect(engine.killed).toBe(false)
  })

  it.each([
    ['reloads', (me: Owner) => me.handlers['did-start-navigation']({ isMainFrame: true, isSameDocument: false })],
    ['closes', (me: Owner) => me.handlers.destroyed()]
  ])('stops only the pieces of a window that %s, and ends with the last window', async (_name, leave) => {
    const native = listeners()
    const [me, other] = [owner(1), owner(2)]
    const { id, engine } = await opened(native, me)
    const { id: theirs } = await native.open(other, 'cohere')
    const running = native.listen(me, id, SPEECH)
    const next = native.listen(other, theirs, SPEECH)
    await settle()
    leave(me)
    await expect(running).rejects.toThrow('window closed')
    expect([engine.killed, engine.kinds.at(-1)]).toEqual([false, 3])
    // The other window's piece goes once the engine let go of the stopped one, even if that had just finished.
    expect(engine.ids).toHaveLength(1)
    engine.answer(6, engine.ids[0], [9])
    engine.answer(6, engine.ids[1], [5])
    expect(await next).toEqual({ tokens: [5] })
    leave(other)
    expect(engine.killed).toBe(true)
  })

  it.each([
    ['crashes', (engine: FakeEngine) => engine.exit()],
    ['sends rubbish', (engine: FakeEngine) => engine.answer(99)]
  ])('tells every window when the engine %s, and starts a new one for the next', async (_name, happen) => {
    const native = listeners()
    const [me, other] = [owner(1), owner(2)]
    const { id, engine } = await opened(native, me)
    const { id: theirs } = await native.open(other, 'cohere')
    const waiting = [native.listen(me, id, SPEECH), native.listen(other, theirs, SPEECH)]
    await settle()
    happen(engine)
    for (const piece of waiting) await expect(piece).rejects.toThrow()
    expect(engine.killed).toBe(true)
    expect(() => native.listen(me, id, SPEECH)).toThrow('not open')
    const again = await opened(native, me)
    expect(again.engine).not.toBe(engine)
    // The old engine's late exit leaves the new one alone.
    engine.exit()
    expect(again.engine.killed).toBe(false)
  })

  it('ends an engine that hangs, while loading and while hearing, but counts no time spent in the queue', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const native = listeners({ deadlineMs: 100 })
    const loading = expect(native.open(owner(), 'cohere')).rejects.toThrow('in time')
    await settle()
    vi.advanceTimersByTime(100)
    await loading
    expect(FakeEngine.all[0].killed).toBe(true)
    const [me, other] = [owner(1), owner(2)]
    const { id, engine } = await opened(native, me)
    const first = native.listen(me, id, SPEECH)
    const second = native.listen(other, (await native.open(other, 'cohere')).id, SPEECH)
    await settle()
    vi.advanceTimersByTime(99)
    engine.answer(6, engine.ids[0], [1])
    expect(await first).toEqual({ tokens: [1] })
    vi.advanceTimersByTime(99)
    expect(engine.killed).toBe(false)
    const late = expect(second).rejects.toThrow('in time')
    vi.advanceTimersByTime(1)
    await late
  })

  it('goes on hearing a dictation whose model is deleted, through its pauses, but opens it for nobody new', async () => {
    const model = { there: true }
    const native = listeners({ filePath: async (_id, path) => { if (!model.there) throw new Error('not downloaded'); return path } })
    const [me, other] = [owner(1), owner(2)]
    const { id, engine } = await opened(native, me)
    const say = async (tokens: number[]): Promise<unknown> => {
      const heard = native.listen(me, id, SPEECH)
      await settle()
      engine.answer(6, engine.ids.at(-1), tokens)
      return heard
    }
    const during = native.listen(me, id, SPEECH)
    await settle()
    // The deletion waits for no speech, however long the dictation goes on.
    let locked: () => void = () => undefined
    const deleting = native.whileUnread(COHERE_TRANSCRIBE_2_NANO.id, () => new Promise<void>((resolve) => { locked = () => { model.there = false; resolve() } }))
    await settle()
    await expect(native.open(other, 'cohere')).rejects.toThrow('being deleted')
    engine.answer(6, engine.ids[0], [1])
    expect(await during).toEqual({ tokens: [1] })
    locked()
    await deleting
    expect(await say([2])).toEqual({ tokens: [2] })
    await expect(native.open(other, 'cohere')).rejects.toThrow('not downloaded')
    expect(engine.killed).toBe(false)
    expect(await say([3])).toEqual({ tokens: [3] })
    native.close(me, id)
    expect(engine.killed).toBe(true)
    await expect(native.open(other, 'cohere')).rejects.toThrow('not downloaded')
    expect(FakeEngine.all).toHaveLength(1)
  })

  it.each([
    ['has loaded it', (engine: FakeEngine) => engine.answer(1), true],
    ['has exited', (engine: FakeEngine) => engine.exit(), false]
  ])('deletes a model that is being loaded once the process %s', async (_name, happen, opens) => {
    const native = listeners()
    const me = owner()
    const opening = native.open(me, 'cohere').then(() => true, () => false)
    await settle()
    const [engine] = FakeEngine.all
    // The window may be gone by then; its process still reads until it has exited.
    if (!opens) me.handlers.destroyed()
    const remove = vi.fn(async () => undefined)
    const deleting = native.whileUnread(COHERE_TRANSCRIBE_2_NANO.id, remove)
    await settle()
    expect(remove).not.toHaveBeenCalled()
    happen(engine)
    await deleting
    expect(remove).toHaveBeenCalledTimes(1)
    expect(await opening).toBe(opens)
  })

  it('deletes a model only once the files a window needs of it are read too, and gives them to later windows from memory', async () => {
    let read: () => void = () => undefined
    const reading = new Promise<void>((resolve) => { read = resolve })
    const readFile = vi.fn(async (_id: string, path: string) => { await reading; return new TextEncoder().encode(path) })
    const native = listeners({ readFile })
    const opening = native.open(owner(1), 'cohere')
    await settle()
    FakeEngine.all[0].answer(1)
    const remove = vi.fn(async () => undefined)
    const deleting = native.whileUnread(COHERE_TRANSCRIBE_2_NANO.id, remove)
    await settle()
    expect(remove).not.toHaveBeenCalled()
    read()
    await deleting
    const files = { frontend: new TextEncoder().encode('frontend.f32'), tokenizer: new TextEncoder().encode('tokenizer.json') }
    expect(await opening).toMatchObject(files)
    expect(await native.open(owner(2), 'cohere')).toMatchObject(files)
    expect(readFile).toHaveBeenCalledTimes(2)
  })

  it('deletes a model only once a window that was joining its engine has it', async () => {
    let check: (() => void) | undefined
    const model = { there: true }
    const native = listeners({ filePath: async (_id, path) => {
      if (check === undefined) return path
      await new Promise<void>((resolve) => { check = resolve })
      if (!model.there) throw new Error('not downloaded')
      return path
    } })
    const { engine } = await opened(native, owner(1))
    check = () => undefined
    const joining = native.open(owner(2), 'cohere')
    const deleting = native.whileUnread(COHERE_TRANSCRIBE_2_NANO.id, async () => { model.there = false })
    await settle()
    expect(model.there).toBe(true)
    check()
    const { id } = await joining
    await deleting
    expect(model.there).toBe(false)
    const heard = native.listen(owner(2), id, SPEECH)
    await settle()
    engine.answer(6, engine.ids[0], [3])
    expect(await heard).toEqual({ tokens: [3] })
  })

  it('deletes nothing while the files of an engine that crashed are still being read', async () => {
    let read: () => void = () => undefined
    const reading = new Promise<void>((resolve) => { read = resolve })
    const native = listeners({ readFile: async () => { await reading; return new Uint8Array() } })
    const opening = expect(native.open(owner(), 'cohere')).rejects.toThrow('stopped')
    await settle()
    FakeEngine.all[0].exit()
    await opening
    const remove = vi.fn(async () => undefined)
    const deleting = native.whileUnread(COHERE_TRANSCRIBE_2_NANO.id, remove)
    await settle()
    expect(remove).not.toHaveBeenCalled()
    read()
    await deleting
  })

  it('runs one deletion at a time, also after one that failed, and then opens the model again', async () => {
    const native = listeners()
    const order: string[] = []
    let fail: (error: Error) => void = () => undefined
    const first = expect(native.whileUnread(COHERE_TRANSCRIBE_2_NANO.id, () => { order.push('first'); return new Promise((_resolve, reject) => { fail = reject }) })).rejects.toThrow('locked')
    const second = native.whileUnread(COHERE_TRANSCRIBE_2_NANO.id, async () => { order.push('second') })
    await settle()
    expect(order).toEqual(['first'])
    fail(new Error('locked'))
    await first
    await second
    expect(order).toEqual(['first', 'second'])
    await opened(native, owner())
  })

  it('refuses too many listeners, a second piece at once, a missing engine and speech that is not what it says', async () => {
    const native = listeners()
    const me = owner()
    const { id } = await opened(native, me)
    void native.listen(me, id, SPEECH).catch(() => undefined)
    expect(() => native.listen(me, id, SPEECH)).toThrow('still hearing')
    for (let count = 1; count < MAX_LISTENERS_PER_OWNER; count++) await native.open(me, 'cohere')
    await expect(native.open(me, 'cohere')).rejects.toThrow('Too many')
    await expect(listeners({ spawn: () => { throw new Error('not part of this build') } }).open(owner(), 'cohere')).rejects.toThrow('not part')
    expect(() => listenFrame(1, { ...SPEECH, frames: 4 })).toThrow('another size')
    for (const wrong of [{ prompt: [-1] }, { prompt: [2 ** 63] }, { maxTokens: 2 ** 32 + 512 }]) expect(() => listenFrame(1, { ...SPEECH, ...wrong })).toThrow('not speech')
  })
})

describe('dictation with the native engine', () => {
  const engineWith = (hear: NativeEngine['hear']) => {
    const load = vi.fn(async () => ({}) as never)
    return { load, hear: createCohereEngine({ model: COHERE_TRANSCRIBE_2_NANO, load, engine: { files: async () => FILES, hear } }) }
  }

  it('loads no WebAssembly model while the native engine hears', async () => {
    const { load, hear } = engineWith(async () => [4, 2])
    expect(await hear(new Float32Array(9))).toBe('native 4 2')
    expect(load).not.toHaveBeenCalled()
  })

  it('hears the same speech on WebAssembly when the native engine fails, and asks it no more', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const native = vi.fn(async () => { throw new Error('gone') })
    const { hear } = engineWith(native)
    const speech = new Float32Array(9)
    expect([await hear(speech), await hear(speech)]).toEqual(['from WebAssembly', 'from WebAssembly'])
    expect(native).toHaveBeenCalledTimes(1)
    expect((wasm.mock.calls as unknown[][])[0][1]).toBe(speech)
  })

  it('says why when the engine fails after its model was deleted, and never passes for silence', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const { load, hear } = engineWith(async () => { throw new Error('gone') })
    load.mockRejectedValue(new Error('Cohere is not downloaded') as never)
    for (let piece = 0; piece < 2; piece++) await expect(hear(new Float32Array(9))).rejects.toThrow('not downloaded')
  })

  it.each([
    ['before the engine is asked', false],
    ['while the engine hears', true]
  ])('hears stopped speech with neither engine when it stops %s, and the next natively', async (_name, asked) => {
    const stop = new AbortController()
    const told: Array<AbortSignal | undefined> = []
    const native = vi.fn(async (_speech: NativeListenRequest, signal?: AbortSignal) => {
      told.push(signal)
      // The engine may be done by then: its words are not used.
      if (native.mock.calls.length === 1 && asked) stop.abort()
      return [4]
    })
    const { load, hear } = engineWith(native)
    if (!asked) stop.abort()
    await expect(hear(new Float32Array(9), {}, stop.signal)).rejects.toThrow()
    expect(await hear(new Float32Array(9))).toBe('native 4')
    expect(told).toEqual(asked ? [stop.signal, undefined] : [undefined])
    expect(load).not.toHaveBeenCalled()
  })

  it('carries a stop from the worker to main without ending the engine, and answers later turns even when it broke meanwhile', async () => {
    let answer!: (result: unknown) => void
    const api = { nativeOpen: vi.fn(async () => ({ id: 9, ...FILES })), nativeListen: vi.fn(() => new Promise((resolve) => { answer = resolve })), nativeCancel: vi.fn(async () => undefined), nativeClose: vi.fn(async () => undefined), onLocalModelStatus: () => () => undefined }
    vi.stubGlobal('window', { mousse: { dictation: api } })
    const worker = Object.assign(new EventTarget(), { postMessage: (message: { type: string }) => { asking.handleMessage(message) } })
    const asking = askPageToHear((message) => { worker.dispatchEvent(new MessageEvent('message', { data: message })) })
    serveNativeListening(worker as unknown as Worker, 'cohere-transcribe-2-nano')

    const stop = new AbortController()
    const stopped = expect(asking.hear(SPEECH, stop.signal)).rejects.toThrow()
    await settle()
    stop.abort()
    await settle()
    expect(api.nativeCancel).toHaveBeenCalledWith(9)
    answer({ cancelled: true })
    await stopped
    expect(api.nativeClose).not.toHaveBeenCalled()

    const later = asking.hear(SPEECH)
    await settle()
    answer({ tokens: [6] })
    expect(await later).toEqual([6])
    // The stop came for a turn that is over.
    expect(api.nativeCancel).toHaveBeenCalledTimes(1)

    const broken = expect(asking.hear(SPEECH)).rejects.toThrow('broken')
    await settle()
    answer({ error: 'broken' })
    await broken
    await expect(asking.hear(SPEECH)).rejects.toThrow('broken')
  })

  it('opens its engine at once, ends it on a failure, and leaves none when the worker ends while it loads', async () => {
    let load!: (id: number) => void
    const api = {
      nativeOpen: vi.fn(() => new Promise((resolve) => { load = (id) => resolve({ id, ...FILES }) })),
      nativeListen: vi.fn(async (): Promise<unknown> => ({ tokens: [1] })),
      nativeClose: vi.fn(async () => undefined),
      onLocalModelStatus: () => () => undefined
    }
    vi.stubGlobal('window', { mousse: { dictation: api } })
    const start = () => {
      const worker = Object.assign(new EventTarget(), { postMessage: vi.fn() })
      const { end } = serveNativeListening(worker as unknown as Worker, 'cohere-transcribe-2-nano')
      const ask = (reqId: number, speech?: NativeListenRequest) => worker.dispatchEvent(new MessageEvent('message', { data: { type: 'native-request', reqId, speech } }))
      return { worker, end, ask }
    }
    const first = start()
    // Before the worker asks for anything: from here on main knows that the model is needed.
    expect(api.nativeOpen).toHaveBeenCalledTimes(1)
    first.ask(1)
    first.ask(2, SPEECH)
    load(9)
    await settle()
    expect(first.worker.postMessage.mock.calls.map(([message]) => message.answer)).toEqual([FILES, [1]])
    api.nativeListen.mockResolvedValueOnce({ error: 'broken' })
    first.ask(3, SPEECH)
    await settle()
    expect(first.worker.postMessage).toHaveBeenLastCalledWith({ type: 'native-response', reqId: 3, error: 'broken' })
    first.end()
    await settle()
    expect(api.nativeClose.mock.calls).toEqual([[9]])

    const second = start()
    second.ask(1, SPEECH)
    const heard = api.nativeListen.mock.calls.length
    second.end()
    load(10)
    await settle()
    expect(api.nativeClose).toHaveBeenCalledWith(10)
    expect(second.worker.postMessage).not.toHaveBeenCalled()
    expect(api.nativeListen).toHaveBeenCalledTimes(heard)
  })
})
