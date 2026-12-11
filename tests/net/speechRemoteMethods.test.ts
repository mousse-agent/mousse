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
import { SPEECH_REMOTE_PROGRESS_EVENT } from '../../src/shared/speechRelay'
import { LOCAL_STT_MODELS } from '../../src/shared/dictation'
import { LOCAL_TTS_MODELS } from '../../src/shared/readAloud'
import type { BridgeClient } from '../../src/mms/bridge/peers'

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
    subscribe: vi.fn(() => ({ close: () => undefined })),
    getBlob: vi.fn(async () => new Uint8Array()),
    append: vi.fn(async () => ({ epoch: 1, seq: 1, recvTs: 0 })),
    putBlob: vi.fn(async () => undefined),
    state: vi.fn(() => 'open' as const),
    onClosed: vi.fn(() => () => undefined),
    onEphemeral: vi.fn(() => () => undefined),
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

  it('forwards read and mutating speech RPCs, passing idem only for mutations and streaming progress back', async () => {
    const node = newId('node') as NodeId
    const emitted: Array<{ type: string; data: unknown }> = []
    const rpc = vi.fn(async (method: string, params: unknown, opts: { idem?: string; onProgress?: (d: unknown) => void }) => {
      if (method === 'speech.download') {
        opts.onProgress?.({ type: 'status', state: { status: 'downloading', receivedBytes: 50, totalBytes: 100 } })
        return { ok: true, state: { status: 'downloaded' } }
      }
      return { ok: true, method, params }
    })
    const client = makeClient({ rpc })
    const peers: SpeechRemotePeersPort = {
      client: () => client,
      name: () => 'Workstation',
      cutOff: () => undefined
    }
    const registry = new DomainHandlerRegistry()
    registerSpeechRemoteMethods(registry, () => peers)
    const ctx = makeContext({
      emitConnectionEvent: async (type, data) => {
        emitted.push({ type, data })
      }
    })

    // Read-only options call omits idem.
    await registry.dispatch(ctx, 'speech.remote.call', {
      node,
      method: 'speech.options',
      params: { kind: 'readAloud' }
    })
    expect(rpc.mock.calls[0][2].idem).toBeUndefined()

    // Mutating download call includes idem and streams progress events.
    const downloadRes = await registry.dispatch(ctx, 'speech.remote.call', {
      node,
      method: 'speech.download',
      params: { kind: 'readAloud', modelId: 'kokoro-82m' },
      requestId: 'sr_dl_01'
    })
    expect(downloadRes).toEqual({ ok: true, state: { status: 'downloaded' } })
    expect(typeof rpc.mock.calls[1][2].idem).toBe('string')
    expect(emitted).toEqual([
      {
        type: SPEECH_REMOTE_PROGRESS_EVENT,
        data: {
          requestId: 'sr_dl_01',
          node,
          data: { type: 'status', state: { status: 'downloading', receivedBytes: 50, totalBytes: 100 } }
        }
      }
    ])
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
      return { client: () => client, name: () => 'PC', cutOff: () => undefined }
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

  it("waits for the window's slots when other features hold them all, then sends every part", async () => {
    // A bot's browser view holds all 8 slots for 60 ms.
    const window = busyWindow(8, 8, 60)
    const registry = new DomainHandlerRegistry()
    registerSpeechRemoteMethods(registry, () => speakingPeer(12, () => ({ ok: true, clips: 1 }))(window))
    const answer = await registry.dispatch(makeContext({ emitConnectionEvent: window.emitConnectionEvent }), 'speech.remote.call', {
      node: newId('node'),
      method: 'speech.speak',
      params: { text: 'A long sentence.' },
      requestId: 'sr_full_1'
    })
    expect(answer).toEqual({ ok: true, clips: 1 })
    expect(window.refused()).toBeGreaterThan(0)
    expect(window.received).toHaveLength(12)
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
    registerSpeechRemoteMethods(registry, () => ({ client: () => client, name: () => 'PC', cutOff: () => undefined }))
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
      cutOff: () => undefined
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
      cutOff: () => cutOff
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
    ).rejects.toMatchObject({ code: 'computer_offline', message: 'LabBox is offline.' })

    offline = false
    await expect(
      registry.dispatch(makeContext(), 'speech.remote.call', {
        node,
        method: 'speech.options',
        params: { kind: 'dictation' }
      })
    ).rejects.toMatchObject({ code: 'computer_offline', message: 'LabBox is offline.' })

    cutOff = 'there'
    await expect(
      registry.dispatch(makeContext(), 'speech.remote.call', {
        node,
        method: 'speech.options',
        params: { kind: 'dictation' }
      })
    ).rejects.toMatchObject({ code: 'computer_needs_update', message: 'LabBox needs a Mousse update.' })
  })
})
