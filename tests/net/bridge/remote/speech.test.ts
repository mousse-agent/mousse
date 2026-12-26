import { afterEach, describe, expect, it } from 'vitest'
import {
  PHONE_SPEECH_CAPABILITIES,
  phoneSpeechMethods,
  validatePhoneSpeechParams
} from '../../../../src/mms/bridge/remote/speech'
import { SpeechRelay, type SpeechRelayClock } from '../../../../src/mms/speech/SpeechRelay'
import {
  registerSpeechHostMethods,
  validateSpeechHostParams
} from '../../../../src/mms/speech/registerSpeechHostMethods'
import { DomainHandlerRegistry } from '../../../../src/mms/protocol/domainRegistry'
import type { HandlerContext } from '../../../../src/mms/protocol/handlers'
import { systemClock } from '../../../../src/mms/net/clock'
import type { IdentityService, RpcContext } from '../../../../src/mms/net/contracts'
import { NetDatabase } from '../../../../src/mms/net/store/database'
import { SqliteExecutionLedger } from '../../../../src/mms/net/store/executions'
import { DurableRpcDispatcher } from '../../../../src/mms/net/sync/rpcDispatcher'
import { NET_LOCAL_CAPABILITY } from '../../../../src/shared/net/local'
import { newId, type NodeCapability, type NodeDelegation, type NodeId, type Roster, type UserId } from '../../../../src/shared/net'
import {
  PHONE_SPEECH_IDLE_MS,
  PHONE_SPEECH_MAX_TEXT_BYTES,
  PHONE_SPEECH_MAX_UNREAD_BYTES,
  PHONE_SPEECH_MAX_UPLOADS,
  PHONE_SPEECH_UNREAD_WAIT_MS,
  PHONE_SPEECH_WORK_MS,
  PHONE_SPEECH_UPLOAD_CHUNK_CHARS,
  SPEECH_HOST_FRESH_MS
} from '../../../../src/shared/speechRelay'
import { makeTempDir } from '../../harness/tmp'

/** A clock whose timers run only when the test advances it. */
class ManualClock implements SpeechRelayClock {
  time = 1_000_000
  private timers: Array<{ at: number; callback: () => void; live: boolean }> = []
  now(): number {
    return this.time
  }
  setTimeout(callback: () => void, ms: number) {
    const timer = { at: this.time + ms, callback, live: true }
    this.timers.push(timer)
    return { cancel: () => void (timer.live = false) }
  }
  advance(ms: number): void {
    this.time += ms
    for (const timer of this.timers.filter((entry) => entry.live && entry.at <= this.time)) {
      timer.live = false
      timer.callback()
    }
  }
}

const phone = { node: newId('node') as NodeId, user: newId('user') as UserId }
const otherPhone = { node: newId('node') as NodeId, user: phone.user }

function context(
  options: {
    caller?: typeof phone
    signal?: AbortSignal
    progress?: (data: unknown) => void | Promise<void>
  } = {}
): RpcContext {
  return {
    id: newId('rpc'),
    caller: (options.caller ?? phone) as RpcContext['caller'],
    signal: options.signal ?? new AbortController().signal,
    deadlineAt: Date.now() + 60_000,
    progress: options.progress ?? (() => undefined)
  }
}

function call(
  relay: SpeechRelay,
  method: string,
  params: unknown,
  ctx = context()
): Promise<unknown> {
  const entry = phoneSpeechMethods(relay).find((row) => row.method === method)
  if (!entry) throw new Error('unregistered ' + method)
  entry.validate(params)
  return entry.handle(params, ctx)
}

const closers: Array<() => void> = []
afterEach(() => {
  for (const close of closers.splice(0).reverse()) close()
})

/** The speech methods behind the real dispatcher, for a phone whose pairing grants `caps`. */
function dispatcher(caps: NodeCapability[]) {
  const db = new NetDatabase({ profileDir: makeTempDir('speech-methods-').path })
  closers.push(() => db.close())
  const delegation = {
    subject: phone.node, keyEpoch: 1, issuedAt: 0, expiresAt: Number.MAX_SAFE_INTEGER, caps
  } as unknown as NodeDelegation
  const identity = {
    self: () => ({ user: phone.user, node: newId('node') }),
    pinnedRootKey: () => 'root',
    roster: () => ({ nodes: [delegation], revoked: [] }) as unknown as Roster,
    rosterState: () => 'ok',
    verifySigned: (signed: unknown) => signed
  } as unknown as IdentityService
  const rpc = new DurableRpcDispatcher({ db, executions: new SqliteExecutionLedger(db), identity, clock: systemClock })
  const relay = new SpeechRelay(new ManualClock())
  for (const method of phoneSpeechMethods(relay)) rpc.register(method)
  const dispatch = (method: string, params: unknown, idem?: string) =>
    rpc.dispatch(method, params, idem, { ...context(), caller: { ...phone, delegation } })
  return { relay, rpc, dispatch }
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0))

/** A window that waits once and returns the jobs it hears of. */
async function nextJobs(relay: SpeechRelay, connection = 'window-a') {
  return relay.wait(connection)
}

describe('phone speech methods', () => {
  it('lets read nodes list choices and requires chat for everything that runs or changes a model', () => {
    expect(PHONE_SPEECH_CAPABILITIES['speech.options']).toEqual({
      capability: 'read',
      mutating: false
    })
    for (const method of [
      'speech.choose',
      'speech.download',
      'speech.cancelDownload',
      'speech.delete',
      'speech.configure',
      'speech.speak'
    ] as const)
      expect(PHONE_SPEECH_CAPABILITIES[method]).toEqual({ capability: 'chat', mutating: true })
    // Several a second while someone speaks: neither these calls nor what was said is written to disk.
    expect(PHONE_SPEECH_CAPABILITIES['speech.warm']).toEqual({ capability: 'chat', mutating: true, keyOptional: true })
    for (const method of ['speech.listen', 'speech.upload'] as const)
      expect(PHONE_SPEECH_CAPABILITIES[method]).toEqual({ capability: 'chat', mutating: false })
    expect(
      phoneSpeechMethods(new SpeechRelay(new ManualClock()))
        .map((row) => row.method)
        .sort()
    ).toEqual(Object.keys(PHONE_SPEECH_CAPABILITIES).sort())
  })

  it('accepts exact requests and rejects anything else before admission', () => {
    const ok = (method: string, params: unknown) =>
      expect(() => validatePhoneSpeechParams(method, params)).not.toThrow()
    const bad = (method: string, params: unknown) =>
      expect(() => validatePhoneSpeechParams(method, params)).toThrow()
    ok('speech.options', { kind: 'dictation' })
    ok('speech.options', { kind: 'readAloud' })
    bad('speech.options', { kind: 'music' })
    bad('speech.options', { kind: 'dictation', extra: 1 })
    ok('speech.choose', {
      kind: 'dictation',
      selection: { source: 'provider', providerId: 'openai', modelId: 'whisper-1' }
    })
    ok('speech.choose', {
      kind: 'readAloud',
      selection: { source: 'local', modelId: 'kokoro-82m' }
    })
    bad('speech.choose', {
      kind: 'readAloud',
      selection: { source: 'local', modelId: 'kokoro-82m', label: 'x' }
    })
    bad('speech.choose', { kind: 'readAloud', selection: { source: 'file', modelId: 'x' } })
    bad('speech.download', { kind: 'dictation', modelId: '../../etc' })
    ok('speech.cancelDownload', { kind: 'readAloud', modelId: 'kokoro-82m' })
    bad('speech.cancelDownload', { kind: 'readAloud', modelId: '../bad' })
    ok('speech.delete', { kind: 'dictation', modelId: 'moonshine-base' })
    bad('speech.delete', { kind: 'other', modelId: 'moonshine-base' })
    ok('speech.configure', { speed: 1.25 })
    ok('speech.configure', { speed: 3 })
    ok('speech.configure', { reduceNoise: false })
    ok('speech.configure', {
      voice: { selection: { source: 'local', modelId: 'kokoro-82m' }, voice: 'bm_george' }
    })
    bad('speech.configure', {})
    bad('speech.configure', { speed: 9 })
    // Whether a computer serves speech, and its vocabulary, change only on that computer.
    bad('speech.configure', { serveRemoteSpeech: true })
    bad('speech.configure', { speed: 1, serveRemoteSpeech: true })
    bad('speech.configure', { voice: { selection: { source: 'local', modelId: 'kokoro-82m' }, voice: '' } })
    bad('speech.configure', { vocabulary: [{ term: 'Mousse', soundsLike: ['moose'] }] })
    const upload = 'rec_12345678'
    ok('speech.upload', { upload, at: 0, data: 'AAAA' })
    ok('speech.upload', { upload, at: 3, data: '', end: true })
    ok('speech.upload', { upload, at: 0, data: '', cancel: true })
    bad('speech.upload', { upload, at: 0, data: '' })
    bad('speech.upload', { upload, at: 0, data: 'AAAA', end: false })
    bad('speech.upload', { upload, at: 0, data: 'AAA' })
    bad('speech.upload', { upload, at: 0, data: '****' })
    bad('speech.upload', { upload, at: -1, data: 'AAAA' })
    bad('speech.upload', { upload: 'short', at: 0, data: 'AAAA' })
    bad('speech.upload', { upload, at: 0, data: 'A'.repeat(PHONE_SPEECH_UPLOAD_CHUNK_CHARS + 4) })
    ok('speech.listen', { upload, mimeType: 'audio/webm;codecs=opus' })
    ok('speech.listen', { upload, mimeType: 'audio/ogg; codecs=opus' })
    ok('speech.listen', { upload, mimeType: 'audio/pcm;rate=16000', model: { source: 'local', modelId: 'moonshine-base' } })
    ok('speech.listen', { upload, mimeType: 'audio/webm', voice: true })
    bad('speech.listen', { upload, mimeType: 'audio/webm', voice: 'af_heart' })
    bad('speech.listen', { upload, mimeType: 'audio/webm', voice: false })
    bad('speech.listen', { upload, mimeType: 'audio/pcm;rate=48000' })
    bad('speech.listen', { upload, mimeType: 'video/webm' })
    ok('speech.speak', { text: 'Hello there' })
    ok('speech.speak', { text: 'Hello there', speed: 2.5 })
    // A piece of a voice reply with nothing to say is answered with no clips, not refused.
    ok('speech.speak', { text: '\n\n' })
    ok('speech.speak', { text: 'Hello there', speed: 3 })
    bad('speech.speak', { text: 'Hello there', speed: 3.5 })
    bad('speech.speak', { text: 'Hello there', speed: 'fast' })
    bad('speech.speak', { text: '' })
    bad('speech.speak', { text: 'é'.repeat(PHONE_SPEECH_MAX_TEXT_BYTES) })
    ok('speech.warm', { kind: 'dictation' })
    ok('speech.warm', { kind: 'readAloud' })
    bad('speech.warm', {})
    bad('speech.warm', { kind: 'music' })
    bad('speech.warm', { kind: 'readAloud', modelId: 'kokoro-82m' })
  })

  it('hands a warm-up to a window as a job of its kind and answers with what the window said', async () => {
    const relay = new SpeechRelay(new ManualClock())
    const waiting = nextJobs(relay)
    const answer = call(relay, 'speech.warm', { kind: 'dictation' })
    const { jobs } = await waiting
    expect(jobs).toEqual([{ id: expect.stringMatching(/^sj_/), op: 'warm', kind: 'dictation' }])
    expect(relay.take('window-a', jobs[0].id)).toMatchObject({ op: 'warm', kind: 'dictation', params: {} })
    relay.finish('window-a', jobs[0].id, { ok: true })
    expect(await answer).toEqual({ ok: true })
  })

  it.each([
    ['without a key, as phones up to 0.5.2-rc.19 ask', () => undefined],
    ['with a new key each time, as later ones do', () => newId('rpc')]
  ])('loads both kinds of model every time a phone asks %s', async (_name, key) => {
    const { relay, dispatch } = dispatcher(['chat'])
    for (const kind of ['dictation', 'readAloud', 'dictation', 'readAloud']) {
      const waiting = nextJobs(relay)
      const answer = dispatch('speech.warm', { kind }, key())
      const { jobs } = await Promise.race([waiting, answer.then(() => ({ jobs: [] }))])
      expect(jobs).toMatchObject([{ op: 'warm', kind }])
      relay.take('window-a', jobs[0].id)
      relay.finish('window-a', jobs[0].id, { ok: true })
      expect(await answer).toEqual({ ok: true })
    }
  })

  it('takes no other change without a key, nor a warm-up with an empty one', async () => {
    const { dispatch } = dispatcher(['chat'])
    const selection = { source: 'local', modelId: 'kokoro-82m' }
    for (const [method, params, key] of [
      ['speech.speak', { text: 'Hello' }],
      ['speech.choose', { kind: 'readAloud', selection }],
      ['speech.download', { kind: 'readAloud', modelId: 'kokoro-82m' }],
      ['speech.cancelDownload', { kind: 'readAloud', modelId: 'kokoro-82m' }],
      ['speech.delete', { kind: 'readAloud', modelId: 'kokoro-82m' }],
      ['speech.configure', { speed: 1 }],
      ['speech.warm', { kind: 'readAloud' }, '']
    ] as const)
      await expect(dispatch(method, params, key), method).rejects.toMatchObject({ code: 'bad_request' })
  })

  it('loads nothing for a device blocked before a window took its warm-up', async () => {
    const { relay, rpc, dispatch } = dispatcher(['chat'])
    const waiting = nextJobs(relay)
    const answer = dispatch('speech.warm', { kind: 'dictation' })
    const { jobs } = await waiting
    expect(rpc.abortCaller(phone.node)).toBe(1)
    await expect(answer).rejects.toMatchObject({ code: 'outcome_uncertain' })
    expect(relay.take('window-a', jobs[0].id)).toBeNull()
  })

  it('refuses a warm-up from a device that may only read, before any window hears of it', async () => {
    const { relay, dispatch } = dispatcher(['read'])
    const waiting = nextJobs(relay)
    await expect(dispatch('speech.warm', { kind: 'dictation' })).rejects.toMatchObject({ code: 'forbidden' })
    relay.close()
    expect(await waiting).toEqual({ jobs: [], cancelled: [] })
  })

  it('hands a request to a waiting window and carries its progress and answer back', async () => {
    const relay = new SpeechRelay(new ManualClock())
    const waiting = nextJobs(relay)
    const progress: unknown[] = []
    const answer = call(
      relay,
      'speech.speak',
      { text: 'Hello' },
      context({ progress: (data) => void progress.push(data) })
    )
    const { jobs } = await waiting
    expect(jobs).toEqual([{ id: expect.stringMatching(/^sj_/), op: 'speak', kind: 'readAloud' }])
    const job = relay.take('window-a', jobs[0].id)
    expect(job).toMatchObject({ op: 'speak', kind: 'readAloud', params: { text: 'Hello' } })
    expect(relay.take('window-b', jobs[0].id)).toBeNull()
    expect(await relay.progress('window-b', jobs[0].id, { type: 'audio' })).toEqual({
      active: false
    })
    expect(await relay.progress('window-a', jobs[0].id, { type: 'audio', clip: 0 })).toEqual({
      active: true
    })
    relay.finish('window-a', jobs[0].id, { ok: true, clips: 1 })
    expect(await answer).toEqual({ ok: true, clips: 1 })
    expect(progress).toEqual([{ type: 'audio', clip: 0 }])
    expect(await relay.progress('window-a', jobs[0].id, {})).toEqual({ active: false })
  })

  it('tells the window who asked: a phone, another computer, or a computer when it cannot tell', async () => {
    const relay = new SpeechRelay(new ManualClock())
    const computer = { node: newId('node') as NodeId, user: phone.user }
    const methods = phoneSpeechMethods(relay, (node) => node === computer.node)
    const options = methods.find((row) => row.method === 'speech.options')!
    const asked = async (caller: typeof phone, method = options) => {
      const waiting = nextJobs(relay)
      const answer = method.handle({ kind: 'dictation' }, context({ caller }))
      const { jobs } = await waiting
      const job = relay.take('window-a', jobs[0].id)
      relay.finish('window-a', jobs[0].id, { ok: true })
      await answer
      return job?.from
    }
    expect(await asked(phone)).toEqual({ node: phone.node, computer: false })
    expect(await asked(computer)).toEqual({ node: computer.node, computer: true })
    // The owner's own are named so; without a way to tell, nobody is the owner.
    const mine = phoneSpeechMethods(relay, (node) => node === computer.node, (node) => node === phone.node).find((row) => row.method === 'speech.options')!
    expect(await asked(phone, mine)).toEqual({ node: phone.node, computer: false, owner: true })
    expect(await asked(computer, mine)).toEqual({ node: computer.node, computer: true })
    // Without a way to tell, every caller counts as a computer, so the window never sends a request on.
    const unsure = phoneSpeechMethods(relay).find((row) => row.method === 'speech.options')!
    expect(await asked(phone, unsure)).toEqual({ node: phone.node, computer: true })
  })

  it("says a recording is voice chat only for the owner's own devices, so nobody else's words get the owner's learned names", async () => {
    const relay = new SpeechRelay(new ManualClock())
    const guest = { node: newId('node') as NodeId, user: phone.user }
    const taken = async (caller: typeof phone, isOwners?: (node: string) => boolean) => {
      const listen = phoneSpeechMethods(relay, undefined, isOwners).find((row) => row.method === 'speech.listen')!
      const waiting = nextJobs(relay)
      const answer = listen.handle({ upload: `rec_${caller.node.slice(-12)}${isOwners ? 1 : 2}`, mimeType: 'audio/webm', voice: true }, context({ caller }))
      const { jobs } = await waiting
      const job = relay.take('window-a', jobs[0].id)
      relay.finish('window-a', jobs[0].id, { ok: true, text: '' })
      await answer
      return job?.params
    }
    const owners = (node: string) => node === phone.node
    expect(await taken(phone, owners)).toEqual({ mimeType: 'audio/webm', voice: true })
    expect(await taken(guest, owners)).toEqual({ mimeType: 'audio/webm' })
    expect(await taken(phone)).toEqual({ mimeType: 'audio/webm' })
  })

  it("sends nothing more of the owner's recording once its device is somebody else's: not words, not the text, not on asking again", async () => {
    for (const moment of ['words', 'text', 'again', 'again, still theirs'] as const) {
      const relay = new SpeechRelay(new ManualClock())
      let mine = true
      const listen = phoneSpeechMethods(relay, undefined, () => mine).find((row) => row.method === 'speech.listen')!
      const sent: unknown[] = []
      const ask = () => listen.handle({ upload: 'rec_moves1234', mimeType: 'audio/webm' }, context({ progress: (data) => void sent.push(data) }))
      const waiting = nextJobs(relay)
      const answer = ask()
      const { jobs } = await waiting
      expect(relay.take('window-a', jobs[0].id)?.from).toMatchObject({ owner: true })
      const words = { type: 'words', settled: 'Xorblatt', open: '' }
      await relay.progress('window-a', jobs[0].id, words)
      if (moment.startsWith('again')) {
        relay.finish('window-a', jobs[0].id, { ok: true, text: 'Xorblatt' })
        expect(await answer).toEqual({ ok: true, text: 'Xorblatt' })
      }
      if (moment === 'again, still theirs') {
        expect(await ask()).toEqual({ ok: true, text: 'Xorblatt' })
        relay.shutdown()
        continue
      }
      mine = false
      if (moment === 'words') await relay.progress('window-a', jobs[0].id, { ...words, settled: 'Xorblatt again' })
      if (moment === 'text') relay.finish('window-a', jobs[0].id, { ok: true, text: 'Xorblatt' })
      const last = moment === 'again' ? ask() : answer
      let told = false
      void last.then(() => { told = true })
      await new Promise((resolve) => setImmediate(resolve))
      // Not before the device sent all of it: an older one would send it again.
      expect(told, moment).toBe(false)
      await call(relay, 'speech.upload', { upload: 'rec_moves1234', at: 0, data: '', end: true }, context())
      expect(await last, moment).toMatchObject({ ok: false, code: 'failed', stopped: true })
      expect(JSON.stringify(await last), moment).not.toContain('Xorblatt')
      expect(sent, moment).toEqual([words])
      relay.shutdown()
    }
  })

  it('gives a phone that comes back words and a text without a learned name that was taken away meanwhile', async () => {
    const names = [{ term: 'Mousse', soundsLike: ['moose'] }]
    const words = { type: 'words', settled: '', open: 'Ask Mousse', learned: { names, without: { settled: '', open: 'Ask moose' } } }
    const text = { ok: true, text: 'Ask Mousse now', learned: { names, without: { text: 'Ask moose now' } } }
    for (const kept of [true, false]) {
      const relay = new SpeechRelay(new ManualClock())
      let learned: typeof names = names
      const listen = phoneSpeechMethods(relay, undefined, () => true, () => learned).find((row) => row.method === 'speech.listen')!
      const sent: unknown[] = []
      // The first link breaks before anything arrives.
      const ask = (progress: (data: unknown) => void) => listen.handle({ upload: 'rec_learned12', mimeType: 'audio/webm', voice: true }, context({ progress }))
      const waiting = nextJobs(relay)
      const first = ask(async () => { throw new Error('link broke') })
      const { jobs } = await waiting
      relay.take('window-a', jobs[0].id)
      await relay.progress('window-a', jobs[0].id, words)
      // Another word learned meanwhile changes nothing.
      learned = [...(kept ? names : []), { term: 'Sprocket', soundsLike: ['sprock it'] }]
      const open = kept ? 'Ask Mousse' : 'Ask moose'
      const second = ask((data) => void sent.push(data))
      expect(await first).toMatchObject({ ok: false })
      // The window has not heard of the change yet.
      await relay.progress('window-a', jobs[0].id, words)
      relay.finish('window-a', jobs[0].id, text)
      const said = { ok: true, text: `${open} now` }
      expect(await second).toEqual(said)
      expect(sent).toEqual([{ type: 'words', settled: '', open }, { type: 'words', settled: '', open }])
      expect(await ask(() => undefined)).toEqual(said)
      if (kept) { learned = []; expect(await ask(() => undefined)).toEqual({ ok: true, text: 'Ask moose now' }) }
      relay.shutdown()
    }
  })

  it('answers progress only once the phone link took it, so the window paces to the link', async () => {
    const relay = new SpeechRelay(new ManualClock())
    const waiting = nextJobs(relay)
    let release: () => void = () => undefined
    const answer = call(
      relay,
      'speech.speak',
      { text: 'Hello' },
      context({ progress: () => new Promise<void>((resolve) => (release = resolve)) })
    )
    const { jobs } = await waiting
    relay.take('window-a', jobs[0].id)
    let answered = false
    const sent = relay.progress('window-a', jobs[0].id, { type: 'audio' }).then((value) => {
      answered = true
      return value
    })
    await flush()
    expect(answered).toBe(false)
    release()
    expect(await sent).toEqual({ active: true })
    relay.finish('window-a', jobs[0].id, { ok: true, clips: 1 })
    await answer
  })

  it('ends the request and stops the window when the phone link refuses a piece', async () => {
    const relay = new SpeechRelay(new ManualClock())
    const waiting = nextJobs(relay)
    const answer = call(
      relay,
      'speech.speak',
      { text: 'Hello' },
      context({ progress: () => Promise.reject(new Error('rate_limited')) })
    )
    const { jobs } = await waiting
    relay.take('window-a', jobs[0].id)
    expect(await relay.progress('window-a', jobs[0].id, { type: 'audio' })).toEqual({
      active: false
    })
    expect(await answer).toMatchObject({ ok: false, code: 'failed' })
  })

  it('tells each window about a job once', async () => {
    const relay = new SpeechRelay(new ManualClock())
    void nextJobs(relay)
    void call(relay, 'speech.options', { kind: 'dictation' })
    await flush()
    const again = relay.wait('window-a')
    const other = await relay.wait('window-b')
    expect(other.jobs).toHaveLength(1)
    relay.connectionClosed('window-a')
    expect(await again).toEqual({ jobs: [], cancelled: [] })
  })

  it('stops the window when the phone cancels', async () => {
    const relay = new SpeechRelay(new ManualClock())
    const waiting = nextJobs(relay)
    const abort = new AbortController()
    const answer = call(
      relay,
      'speech.speak',
      { text: 'Long text' },
      context({ signal: abort.signal })
    )
    const { jobs } = await waiting
    relay.take('window-a', jobs[0].id)
    const nextWait = relay.wait('window-a')
    abort.abort()
    expect(await answer).toMatchObject({ ok: false, code: 'failed' })
    expect(await nextWait).toEqual({ jobs: [], cancelled: [jobs[0].id] })
    expect(await relay.progress('window-a', jobs[0].id, {})).toEqual({ active: false })
  })

  it('fails the jobs of a window that closes', async () => {
    const relay = new SpeechRelay(new ManualClock())
    const waiting = nextJobs(relay)
    const answer = call(relay, 'speech.options', { kind: 'dictation' })
    const { jobs } = await waiting
    relay.take('window-a', jobs[0].id)
    relay.connectionClosed('window-a')
    expect(await answer).toMatchObject({ ok: false, code: 'failed' })
  })
})

describe('recordings transcribed while they are made', () => {
  const piece = (bytes: number[]) => Buffer.from(bytes).toString('base64')
  const upload = 'rec_12345678'
  const about = { upload, mimeType: 'audio/webm;codecs=opus' }
  const send = (relay: SpeechRelay, at: number, bytes: number[], end?: true) =>
    call(relay, 'speech.upload', { upload, at, data: piece(bytes), ...(end ? { end } : {}) })

  /** The jobs a waiting window hears of before the test moves on; none when nothing was handed to it. */
  const heard = (waiting: ReturnType<typeof nextJobs>) =>
    Promise.race([waiting.then((result) => result.jobs), flush().then(() => [])])

  /** A window waits, the device asks for its words, and the window takes the job. */
  async function listening(clock = new ManualClock()) {
    const relay = new SpeechRelay(clock)
    const waiting = nextJobs(relay)
    const words: unknown[] = []
    const answer = call(relay, 'speech.listen', about, context({ progress: (data) => void words.push(data) }))
    const [job] = await heard(waiting)
    expect(relay.take('window-a', job.id)).toMatchObject({ op: 'listen', kind: 'dictation', params: { mimeType: about.mimeType } })
    return { relay, clock, id: job.id, answer, words }
  }
  const words = (settled: string, open = '') => ({ type: 'words', settled, open })

  it('hands the sound to a window as it comes, and the words back meanwhile', async () => {
    const { relay, id, answer, words: shown } = await listening()
    const first = relay.audio('window-a', id, 0)
    expect(await send(relay, 0, [1, 2, 3])).toEqual({ ok: true, bytes: 3 })
    expect(await first).toEqual({ pieces: [piece([1, 2, 3])], end: false })
    expect(await relay.progress('window-a', id, words('', 'hello'))).toEqual({ active: true })
    const second = relay.audio('window-a', id, 1)
    expect(await send(relay, 3, [4, 5], true)).toEqual({ ok: true, bytes: 5 })
    expect(await second).toEqual({ pieces: [piece([4, 5])], end: true })
    await relay.progress('window-a', id, words('hello', ' world'))
    relay.finish('window-a', id, { ok: true, text: 'hello world' })
    expect(await answer).toEqual({ ok: true, text: 'hello world' })
    expect(shown).toEqual([words('', 'hello'), words('hello', ' world')])
  })

  it('takes sound that comes twice once, and none after a gap', async () => {
    const { relay, id } = await listening()
    await send(relay, 0, [1, 2, 3])
    // The answer was lost: the same sound comes again, with more after it.
    expect(await send(relay, 0, [1, 2, 3, 4])).toEqual({ ok: true, bytes: 4 })
    expect(await send(relay, 9, [9])).toEqual({ ok: true, bytes: 4 })
    expect(await relay.audio('window-a', id, 0)).toEqual({ pieces: [piece([1, 2, 3]), piece([4])], end: false })
    // Another device cannot add to it: the same name is another recording for it.
    expect(await call(relay, 'speech.upload', { upload, at: 4, data: piece([5]) }, context({ caller: otherPhone }))).toEqual({ ok: true, bytes: 0 })
  })

  it('goes on while the link is away, and a device that asks again gets the words so far and the text', async () => {
    const { relay, id, answer } = await listening()
    await send(relay, 0, [1, 2, 3])
    await relay.progress('window-a', id, words('hello'))
    const later = nextJobs(relay)
    const again: unknown[] = []
    const second = call(relay, 'speech.listen', about, context({ progress: (data) => void again.push(data) }))
    // The call before it ends, and no second window job starts.
    expect(await answer).toMatchObject({ ok: false, code: 'failed' })
    expect(await heard(later)).toEqual([])
    expect(again).toEqual([words('hello')])
    await relay.progress('window-a', id, words('hello world'))
    expect(again).toEqual([words('hello'), words('hello world')])
    relay.finish('window-a', id, { ok: true, text: 'hello world' })
    expect(await second).toEqual({ ok: true, text: 'hello world' })
    // The answer itself may be lost with the link.
    expect(await call(relay, 'speech.listen', about)).toEqual({ ok: true, text: 'hello world' })
  })

  it('holds no sound it has never had, so a device whose computer started again sends all of it', async () => {
    const relay = new SpeechRelay(new ManualClock())
    // Each asks under its own name, and none of them takes a place among the recordings sent at once.
    for (let index = 0; index < PHONE_SPEECH_MAX_UPLOADS; index++)
      expect(await call(relay, 'speech.upload', { upload: `rec_1234567${index}`, at: 4000, data: piece([1]) })).toEqual({ ok: true, bytes: 0 })
    expect(await call(relay, 'speech.upload', { upload: 'rec_another1', at: 0, data: piece([1]) })).toEqual({ ok: true, bytes: 1 })
  })

  it('stops the window when no sound comes for a while, when the call is cancelled and when the recording is thrown away', async () => {
    const quiet = await listening()
    await send(quiet.relay, 0, [1])
    quiet.clock.advance(PHONE_SPEECH_IDLE_MS - 1)
    expect(await heard(quiet.relay.wait('window-a'))).toEqual([])
    const stopped = quiet.relay.wait('window-a')
    quiet.clock.advance(1)
    expect(await stopped).toEqual({ jobs: [], cancelled: [quiet.id] })

    const thrown = await listening()
    const cancelled = thrown.relay.wait('window-a')
    expect(await call(thrown.relay, 'speech.upload', { upload, at: 0, data: '', cancel: true })).toEqual({ ok: true, bytes: 0 })
    expect(await cancelled).toEqual({ jobs: [], cancelled: [thrown.id] })
    expect(await thrown.answer).toMatchObject({ ok: false, code: 'failed' })
  })

  it('gives a slow model longer than the quiet time once all of the sound is here', async () => {
    const { relay, clock, id, answer } = await listening()
    await send(relay, 0, [1], true)
    clock.advance(PHONE_SPEECH_WORK_MS - 1)
    relay.finish('window-a', id, { ok: true, text: 'hello' })
    expect(await answer).toEqual({ ok: true, text: 'hello' })
  })

  it('takes no more sound than a window may leave unread, and more once it reads', async () => {
    const { relay, id } = await listening()
    relay.appendUpload(phone.node, upload, 0, Buffer.alloc(PHONE_SPEECH_MAX_UNREAD_BYTES), false, () => 'other')
    let taken = false
    const next = send(relay, PHONE_SPEECH_MAX_UNREAD_BYTES, [1]).then(() => { taken = true })
    await flush()
    expect(taken).toBe(false)
    expect((await relay.audio('window-a', id, 0)).pieces).toHaveLength(2)
    void relay.audio('window-a', id, 2)
    await next
    expect(taken).toBe(true)
  })

  it.each([['in the middle', undefined], ['at the end', true]] as const)('answers a piece %s after a while though the window reads nothing, so the link does not seem broken', async (_name, end) => {
    const { relay, clock, id } = await listening()
    void relay.appendUpload(phone.node, upload, 0, Buffer.alloc(PHONE_SPEECH_MAX_UNREAD_BYTES), false, () => 'other')
    const last = send(relay, PHONE_SPEECH_MAX_UNREAD_BYTES, [1], end)
    // The window reads no more after the end, so it never makes room then.
    if (end) expect(await relay.audio('window-a', id, 0)).toMatchObject({ end: true })
    clock.advance(PHONE_SPEECH_UNREAD_WAIT_MS)
    expect(await Promise.race([last, flush()])).toEqual({ ok: true, bytes: PHONE_SPEECH_MAX_UNREAD_BYTES + 1 })
  })

  it('says when no window is open, and waits for one when the service just started', async () => {
    const clock = new ManualClock()
    const relay = new SpeechRelay(clock)
    const answer = call(relay, 'speech.listen', about)
    const [job] = await heard(nextJobs(relay))
    relay.take('window-a', job.id)
    relay.finish('window-a', job.id, { ok: true, text: 'hello' })
    expect(await answer).toEqual({ ok: true, text: 'hello' })
    clock.advance(SPEECH_HOST_FRESH_MS)
    expect(await call(relay, 'speech.listen', { ...about, upload: 'rec_another1' })).toMatchObject({ ok: false, code: 'no_host' })
  })
})

describe('speech host methods', () => {
  function setup() {
    const registry = new DomainHandlerRegistry()
    const relay = new SpeechRelay(new ManualClock())
    registerSpeechHostMethods(registry, () => relay)
    const ctx = (clientType: 'gui' | 'cli', id = 'conn-1'): HandlerContext =>
      ({
        mms: {} as HandlerContext['mms'],
        globalSequence: () => 0,
        connection: {
          id,
          clientType,
          binding: { profileId: 'default', epoch: 1 },
          capabilities: new Set([NET_LOCAL_CAPABILITY])
        }
      }) as HandlerContext
    return { registry, relay, ctx }
  }

  it('serves only Mousse windows', async () => {
    const { registry, ctx } = setup()
    await expect(registry.dispatch(ctx('cli'), 'speech.host.wait', {})).rejects.toThrow(
      /Mousse window/
    )
    await expect(
      registry.dispatch(ctx('gui'), 'speech.host.take', { id: 'sj_unknown_job' })
    ).resolves.toEqual({ job: null })
  })

  it('bounds what a window sends back', () => {
    expect(() => validateSpeechHostParams('speech.host.take', { id: '../x' })).toThrow()
    expect(() =>
      validateSpeechHostParams('speech.host.progress', {
        id: 'sj_abcdefgh',
        data: { blob: 'x'.repeat(70 * 1024) }
      })
    ).toThrow()
    expect(() =>
      validateSpeechHostParams('speech.host.finish', {
        id: 'sj_abcdefgh',
        result: { ok: false, code: 'weird', error: 'x' }
      })
    ).toThrow()
    expect(() =>
      validateSpeechHostParams('speech.host.finish', {
        id: 'sj_abcdefgh',
        result: { ok: false, code: 'no_model', error: 'Choose one' }
      })
    ).not.toThrow()
    expect(() => validateSpeechHostParams('speech.host.wait', { other: 1 })).toThrow()
  })

  it('fails the work a window took for one profile when the same connection moves to another', async () => {
    const registry = new DomainHandlerRegistry()
    const relays: Record<string, SpeechRelay> = {
      alpha: new SpeechRelay(new ManualClock()),
      beta: new SpeechRelay(new ManualClock())
    }
    registerSpeechHostMethods(registry, (profileId) => relays[profileId])
    const binding = { profileId: 'alpha', epoch: 1 }
    const ctx = {
      mms: {} as HandlerContext['mms'],
      globalSequence: () => 0,
      connection: { id: 'conn-1', clientType: 'gui', binding, capabilities: new Set([NET_LOCAL_CAPABILITY]) }
    } as unknown as HandlerContext
    const waiting = registry.dispatch(ctx, 'speech.host.wait', {}) as Promise<{
      jobs: Array<{ id: string }>
    }>
    await flush()
    const answer = call(relays.alpha, 'speech.options', { kind: 'readAloud' })
    const { jobs } = await waiting
    await registry.dispatch(ctx, 'speech.host.take', { id: jobs[0].id })

    // What the daemon does when profiles.bind moves a connection: it announces the close of the
    // old binding, then swaps in the new one. The window's own stop notice arrives under beta.
    registry.notifyConnectionClosed('conn-1')
    Object.assign(binding, { profileId: 'beta', epoch: 2 })
    await registry.dispatch(ctx, 'speech.host.finish', {
      id: jobs[0].id,
      result: { ok: false, code: 'failed', error: 'stopped' }
    })

    expect(await answer).toMatchObject({
      ok: false,
      code: 'failed',
      error: expect.stringMatching(/stopped before it finished/)
    })
  })
})
