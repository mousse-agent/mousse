import { describe, expect, it, vi } from 'vitest'
import { DomainHandlerRegistry, DomainRpcError } from '../../src/mms/protocol/domainRegistry'
import type { HandlerContext } from '../../src/mms/protocol/handlers'
import {
  registerSpeechRemoteMethods,
  validateSpeechRemoteParams,
  type SpeechRemotePeersPort
} from '../../src/mms/speech/registerSpeechRemoteMethods'
import { NetError, newId, type NodeId } from '../../src/shared/net'
import { NET_LOCAL_CAPABILITY } from '../../src/shared/net/local'
import { LOCAL_STT_MODELS } from '../../src/shared/dictation'
import { LOCAL_TTS_MODELS } from '../../src/shared/readAloud'
import type { BridgeClient } from '../../src/mms/bridge/peers'
import { EngineClient } from '../../src/mms/netEngine/session/client'
import { EngineHost } from '../../src/mms/netEngine/session/host'
import { fakeLink, helloFirst } from '../netEngine/fakeLink'

function makeContext(
  options: {
    id?: string
    clientType?: 'gui' | 'cli' | 'bridge'
    emitConnectionEvent?: (type: string, data: unknown) => Promise<void>
    lifetime?: AbortSignal
  } = {}
): HandlerContext {
  return {
    connection: {
      id: options.id ?? 'win-1',
      clientType: options.clientType ?? 'gui',
      binding: { profileId: 'default', epoch: 1 },
      capabilities: new Set([NET_LOCAL_CAPABILITY]),
      lifetime: options.lifetime,
      emitConnectionEvent: options.emitConnectionEvent as NonNullable<
        HandlerContext['connection']
      >['emitConnectionEvent']
    }
  }
}

function makeClient(overrides: Partial<BridgeClient> = {}): BridgeClient {
  return {
    rpc: vi.fn(async () => ({ ok: true })),
    rpcResult: vi.fn(async () => null),
    rpcCancel: vi.fn(async () => undefined),
    getBlob: vi.fn(async () => new Uint8Array()),
    append: vi.fn(async () => ({ epoch: 1, seq: 1, recvTs: 0 })),
    putBlob: vi.fn(async () => undefined),
    state: vi.fn(() => 'open' as const),
    onClosed: vi.fn(() => () => undefined),
    ...overrides
  }
}

describe('registerSpeechRemoteMethods', () => {
  it('validates speech.remote.call and speech.remote.cancel parameters strictly', () => {
    const node = newId('node')
    expect(() =>
      validateSpeechRemoteParams('speech.remote.call', {
        node,
        method: 'speech.options',
        params: { kind: 'readAloud' },
        requestId: 'sr_1234'
      })
    ).not.toThrow()
    expect(() =>
      validateSpeechRemoteParams('speech.remote.call', {
        node,
        method: 'speech.configure',
        params: { speed: 1.5, reduceNoise: false }
      })
    ).not.toThrow()
    expect(() =>
      validateSpeechRemoteParams('speech.remote.call', {
        node,
        method: 'threads.list',
        params: {}
      })
    ).toThrow()
    expect(() =>
      validateSpeechRemoteParams('speech.remote.call', {
        node,
        method: 'speech.configure',
        params: {}
      })
    ).toThrow()
    expect(() => validateSpeechRemoteParams('speech.remote.cancel', { requestId: 'sr_1234' })).not.toThrow()
    expect(() => validateSpeechRemoteParams('speech.remote.cancel', { requestId: 'x' })).toThrow()
  })

  it('accepts every local speech model in the catalog, including ids with a dot like parakeet-tdt-0.6b-v3', () => {
    const node = newId('node')
    const catalog = [
      ...LOCAL_STT_MODELS.map((model) => ({ kind: 'dictation', modelId: model.id })),
      ...LOCAL_TTS_MODELS.map((model) => ({ kind: 'readAloud', modelId: model.id }))
    ]
    for (const { kind, modelId } of catalog) {
      for (const method of ['speech.download', 'speech.cancelDownload', 'speech.delete'])
        expect(() =>
          validateSpeechRemoteParams('speech.remote.call', { node, method, params: { kind, modelId } }),
          `${method} ${modelId}`
        ).not.toThrow()
      expect(() =>
        validateSpeechRemoteParams('speech.remote.call', {
          node,
          method: 'speech.choose',
          params: { kind, selection: { source: 'local', modelId } }
        }),
        `speech.choose ${modelId}`
      ).not.toThrow()
    }
    for (const modelId of ['../bad', '.hidden', 'a/b', 'A-b'])
      expect(() =>
        validateSpeechRemoteParams('speech.remote.call', {
          node,
          method: 'speech.download',
          params: { kind: 'dictation', modelId }
        }),
        modelId
      ).toThrow()
  })

  /**
   * A window like the real server's: it takes 8 events at a time, each written a moment later, and refuses more.
   * `taken` slots start in use by other features (a bot's browser view) and free up after `freeAfterMs`.
   */
  function busyWindow(slots = 8, taken = 0, freeAfterMs = 0) {
    const received: unknown[] = []
    let pending = taken
    let refused = 0
    if (taken > 0) setTimeout(() => { pending -= taken }, freeAfterMs)
    const emitConnectionEvent = (_type: string, data: unknown): Promise<void> => {
      if (pending >= slots) {
        refused++
        return Promise.reject(new DomainRpcError('resource_limit', 'Too many pending display frames'))
      }
      pending++
      return new Promise((resolve) =>
        setTimeout(() => {
          pending--
          received.push((data as { data: unknown }).data)
          resolve()
        }, 1)
      )
    }
    return { received, emitConnectionEvent, refused: () => refused }
  }

  function speakingPeer(parts: number, answer: () => unknown, onDone?: (received: number) => void) {
    return (window: { received: unknown[] }): SpeechRemotePeersPort => {
      const client = makeClient({
        rpc: vi.fn(async (_method: string, _params: unknown, opts: { onProgress?: (d: unknown) => void }) => {
          // The other computer's parts arrive together, as a burst off the network.
          for (let part = 0; part < parts; part++) opts.onProgress?.({ type: 'audio', clip: 0, part, last: part === parts - 1 })
          onDone?.(window.received.length)
          return answer()
        })
      })
      return { client: () => client, name: () => 'PC', cutOff: () => undefined, whereNow: (node) => ({ now: node }) }
    }
  }

  it('sends every read aloud part to the window, in order, before the answer, though the window takes only 8 at once', async () => {
    const window = busyWindow()
    const registry = new DomainHandlerRegistry()
    registerSpeechRemoteMethods(registry, () => speakingPeer(30, () => ({ ok: true, clips: 1 }))(window))
    const answer = await registry.dispatch(makeContext({ emitConnectionEvent: window.emitConnectionEvent }), 'speech.remote.call', {
      node: newId('node'),
      method: 'speech.speak',
      params: { text: 'A long sentence.' },
      requestId: 'sr_burst_1'
    })
    expect(answer).toEqual({ ok: true, clips: 1 })
    expect(window.received.map((part) => (part as { part: number }).part)).toEqual(Array.from({ length: 30 }, (_, index) => index))
  })

  it('fails a read aloud call whose audio could not reach the window, instead of answering ok', async () => {
    const registry = new DomainHandlerRegistry()
    registerSpeechRemoteMethods(registry, () => speakingPeer(3, () => ({ ok: true, clips: 1 }))({ received: [] }))
    const emitConnectionEvent = vi.fn(async () => {
      throw new DomainRpcError('connection_closed', 'Display profile binding changed')
    })
    await expect(
      registry.dispatch(makeContext({ emitConnectionEvent }), 'speech.remote.call', {
        node: newId('node'),
        method: 'speech.speak',
        params: { text: 'Hello.' },
        requestId: 'sr_lost_1'
      })
    ).rejects.toMatchObject({ code: 'failed' })
    // After the first loss the rest are not sent: the reading cannot go on without that part.
    expect(emitConnectionEvent).toHaveBeenCalledTimes(1)
  })

  it('keeps only the newest waiting download status, and never fails the download for a lost one', async () => {
    const window = busyWindow(1)
    const statuses = Array.from({ length: 20 }, (_, index) => ({ type: 'status', state: { status: 'downloading', receivedBytes: index, totalBytes: 20 } }))
    const client = makeClient({
      rpc: vi.fn(async (_method: string, _params: unknown, opts: { onProgress?: (d: unknown) => void }) => {
        for (const status of statuses) opts.onProgress?.(status)
        return { ok: true, state: { status: 'downloaded' } }
      })
    })
    const registry = new DomainHandlerRegistry()
    registerSpeechRemoteMethods(registry, () => ({ client: () => client, name: () => 'PC', cutOff: () => undefined, whereNow: (node) => ({ now: node }) }))
    const answer = await registry.dispatch(makeContext({ emitConnectionEvent: window.emitConnectionEvent }), 'speech.remote.call', {
      node: newId('node'),
      method: 'speech.download',
      params: { kind: 'readAloud', modelId: 'kokoro-82m' },
      requestId: 'sr_dl_2'
    })
    expect(answer).toEqual({ ok: true, state: { status: 'downloaded' } })
    expect(window.received).toEqual([statuses[19]])
  })

  it('cancels an active remote speech call via speech.remote.cancel and on connection close', async () => {
    const node = newId('node') as NodeId
    let capturedSignal: AbortSignal | undefined
    const rpcCancel = vi.fn(async () => undefined)
    const rpc = vi.fn(
      (_method: string, _params: unknown, opts: { signal?: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          capturedSignal = opts.signal
          opts.signal?.addEventListener('abort', () => reject(new NetError('cancelled')), { once: true })
        })
    )
    const client = makeClient({ rpc, rpcCancel })
    const peers: SpeechRemotePeersPort = {
      client: () => client,
      name: () => 'Studio',
      cutOff: () => undefined, whereNow: (node) => ({ now: node })
    }
    const registry = new DomainHandlerRegistry()
    registerSpeechRemoteMethods(registry, () => peers)
    const ctx = makeContext({ id: 'win-cancel' })

    const pending = registry.dispatch(ctx, 'speech.remote.call', {
      node,
      method: 'speech.speak',
      params: { text: 'Hello remote' },
      requestId: 'sr_speak_1'
    })
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(capturedSignal?.aborted).toBe(false)

    const cancelRes = await registry.dispatch(ctx, 'speech.remote.cancel', { requestId: 'sr_speak_1' })
    expect(cancelRes).toEqual({ ok: true, cancelled: true })
    expect(capturedSignal?.aborted).toBe(true)
    expect(rpcCancel).toHaveBeenCalledTimes(1)
    await expect(pending).rejects.toMatchObject({ code: 'cancelled' })

    // Connection close aborts active calls too.
    const pending2 = registry.dispatch(ctx, 'speech.remote.call', {
      node,
      method: 'speech.speak',
      params: { text: 'Second call' },
      requestId: 'sr_speak_2'
    })
    await new Promise((resolve) => setTimeout(resolve, 0))
    registry.notifyConnectionClosed('win-cancel')
    await expect(pending2).rejects.toMatchObject({ code: 'cancelled' })
  })

  it('reports offline, cut-off, and non-GUI callers cleanly', async () => {
    const node = newId('node') as NodeId
    let offline = true
    let cutOff: 'there' | 'here' | undefined
    const peers: SpeechRemotePeersPort = {
      client: () => {
        if (offline) throw new NetError('peer_offline')
        return makeClient({ state: () => 'closed' })
      },
      name: () => 'LabBox',
      cutOff: () => cutOff,
      whereNow: (at) => ({ now: at })
    }
    const registry = new DomainHandlerRegistry()
    registerSpeechRemoteMethods(registry, () => peers)

    await expect(
      registry.dispatch(makeContext({ clientType: 'cli' }), 'speech.remote.call', {
        node,
        method: 'speech.options',
        params: { kind: 'dictation' }
      })
    ).rejects.toMatchObject({ code: 'forbidden' })

    await expect(
      registry.dispatch(makeContext(), 'speech.remote.call', {
        node,
        method: 'speech.options',
        params: { kind: 'dictation' }
      })
    ).rejects.toMatchObject({ code: 'computer_offline', message: expect.stringMatching(/^LabBox is offline\. .*Settings, Speech/) })

    offline = false
    await expect(
      registry.dispatch(makeContext(), 'speech.remote.call', {
        node,
        method: 'speech.options',
        params: { kind: 'dictation' }
      })
    ).rejects.toMatchObject({ code: 'computer_offline', message: expect.stringMatching(/^LabBox is offline\. .*Settings, Speech/) })

    cutOff = 'there'
    await expect(
      registry.dispatch(makeContext(), 'speech.remote.call', {
        node,
        method: 'speech.options',
        params: { kind: 'dictation' }
      })
    ).rejects.toMatchObject({ code: 'computer_needs_update', message: 'LabBox needs a Mousse update.' })
  })

  describe('a dictation warm-up, which stops a running dictation on an older Mousse', () => {
    const SAFE = { ok: true, kind: 'dictation', warmKeepsListening: true }
    type Rpc = BridgeClient['rpc']

    /** Asks for a warm-up on a computer that answers its options with `options`; gives the answer and what was sent. */
    async function warm(options: unknown, change: { client?: Partial<BridgeClient>; then?: (client: BridgeClient, context: AbortController) => void; kind?: string } = {}) {
      const sent: string[] = []
      const lifetime = new AbortController()
      const client: BridgeClient = makeClient({
        rpc: (async (method: string) => {
          sent.push(method)
          if (method !== 'speech.options') return { ok: true }
          const answer = typeof options === 'function' ? options() : options
          change.then?.(client, lifetime)
          return answer
        }) as Rpc,
        ...change.client
      })
      const registry = new DomainHandlerRegistry()
      registerSpeechRemoteMethods(registry, () => ({ client: () => client, name: () => 'LabBox', cutOff: () => undefined, whereNow: () => ({}) }))
      const params = { node: newId('node'), method: 'speech.warm', params: { kind: change.kind ?? 'dictation' } }
      const answer = await registry.dispatch(makeContext({ lifetime: lifetime.signal }), 'speech.remote.call', params).catch((error: { code: string }) => ({ ok: false, code: error.code }))
      return { answer, sent }
    }
    const refuse = (error: NetError) => () => { throw error }

    it('goes out once that computer said its dictation goes on, and asks nothing for reading aloud', async () => {
      expect(await warm(SAFE)).toEqual({ answer: { ok: true }, sent: ['speech.options', 'speech.warm'] })
      expect(await warm(SAFE, { kind: 'readAloud' })).toEqual({ answer: { ok: true }, sent: ['speech.warm'] })
    })

    it.each([
      ['an older one, which does not say', { ok: true, kind: 'dictation' }],
      ['an answer about reading aloud', { ...SAFE, kind: 'readAloud' }],
      ['an answer about nothing', { ok: true, warmKeepsListening: true }],
      ['something else than yes', { ...SAFE, warmKeepsListening: 'yes' }],
      ['a refusal, whatever else it says', { ...SAFE, ok: false, code: 'no_host', error: 'Mousse is not open.' }],
      ['no answer', null],
      ['permission taken away', refuse(new NetError('forbidden'))],
      ['an ended session', refuse(new NetError('stale_generation'))],
      ['a lost link', refuse(new NetError('peer_offline'))],
      ['no answer in time', refuse(new NetError('deadline_exceeded'))]
    ])('is not sent after %s', async (_name, options) => {
      const { answer, sent } = await warm(options)
      expect(sent).toEqual(['speech.options'])
      expect(answer).toMatchObject({ ok: false, code: expect.any(String) })
    })

    it('is not sent when the link closed, or the window left, right after the yes', async () => {
      let open = true
      const closed = await warm(SAFE, { client: { state: () => (open ? 'open' : 'closed') }, then: () => { open = false } })
      const left = await warm(SAFE, { then: (_client, lifetime) => lifetime.abort() })
      expect([closed.sent, left.sent]).toEqual([['speech.options'], ['speech.options']])
    })

    it('is not sent over another connection than the one the yes came on, also when the link never seemed down', async () => {
      const names = { ownerOnCaller: newId('node') as NodeId, callerOnOwner: newId('node') as NodeId, grant: '1', endpoint: 'e' }
      /** A connection to that computer, on which it notes what it was asked. */
      const link = (asked: string[], answer: () => Promise<unknown>) => {
        const made = fakeLink(names)
        new EngineHost(made.inbound, {
          gate: () => undefined, check: () => undefined, allowed: () => ({ level: 'full', isMe: true }), caller: () => ({ node: names.callerOnOwner, grant: '1' }), revoked: () => new AbortController().signal, now: () => Date.now(), name: () => 'LabBox',
          rpc: { dispatch: async (method: string) => { asked.push(method); return method === 'speech.options' ? answer() : { ok: true } }, result: async () => null, cancel: async () => undefined }
        } as never)
        helloFirst(made.outbound)
        return made.outbound
      }
      const first: string[] = []
      const second: string[] = []
      const next = link(second, async () => ({ ok: true, kind: 'dictation' }))
      const client: EngineClient = new EngineClient(link(first, async () => { await client.switchTo(next, 5_000); return SAFE }), {})
      const registry = new DomainHandlerRegistry()
      registerSpeechRemoteMethods(registry, () => ({ client: () => client, name: () => 'LabBox', cutOff: () => undefined, whereNow: () => ({}) }))
      const call = () => registry.dispatch(makeContext(), 'speech.remote.call', { node: names.ownerOnCaller, method: 'speech.warm', params: { kind: 'dictation' } })
      expect(await call()).toMatchObject({ ok: false, code: 'unavailable' })
      expect(client.state()).toBe('open')
      expect([first, second]).toEqual([['speech.options'], []])
      // The next one asks what is there now.
      expect(await call()).toMatchObject({ ok: false, code: 'unavailable' })
      expect(second).toEqual(['speech.options'])
    })
  })

  // A chosen computer whose connection, access or networking is off: what the person reads is about speech.
  it.each([
    ['networking is off here', 'client', new NetError('disabled')],
    ['that computer turned it off', 'rpc', new NetError('disabled')],
    ['it gives this one no access', 'rpc', new NetError('forbidden', undefined, { details: { reason: 'off' } })],
    ['it lets this one only read', 'rpc', new NetError('forbidden', undefined, { details: { reason: 'read_only' } })],
    ['its pairing was revoked', 'rpc', new NetError('revoked')]
  ])('says what is wrong with speech and where to change it, never about threads: %s', async (_name, at, error) => {
    const registry = new DomainHandlerRegistry()
    const fail = () => { throw error }
    registerSpeechRemoteMethods(registry, () => ({
      client: at === 'client' ? fail : () => makeClient({ rpc: vi.fn(async () => fail()) }),
      name: () => 'LabBox',
      cutOff: () => undefined,
      whereNow: () => ({})
    }))
    const said = await registry
      .dispatch(makeContext(), 'speech.remote.call', { node: newId('node'), method: 'speech.warm', params: { kind: 'dictation' } })
      .then(() => '', (failure: Error) => failure.message)
    expect(said).toMatch(/speech.*Settings, Speech/)
    expect(said).not.toMatch(/thread/i)
  })
})
