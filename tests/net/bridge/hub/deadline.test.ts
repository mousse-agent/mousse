import { afterEach, describe, expect, it, vi } from 'vitest'
import { NetError, newId, type NodeId } from '../../../../src/shared/net'
import { ROUTED_REPLY_BLOB_VERSION, type RoutedPage } from '../../../../src/shared/bridge/routed'
import { ReplyPages } from '../../../../src/mms/bridge/routed/pages'
import { routedResult } from '../../../../src/mms/bridge/hub/engine'
import { EngineClient } from '../../../../src/mms/netEngine/session/client'
import type { BridgeClient } from '../../../../src/mms/bridge/peers'
import { fakeLink, helloFirst } from '../../../netEngine/fakeLink'
import { Channel } from '../../../../src/mms/netEngine/session/transport'
import { cleanup, fixture } from './fixture'

afterEach(async () => {
  vi.restoreAllMocks()
  await cleanup()
})

function makePaged(pages: ReplyPages, caller: NodeId, size = 560_000) {
  return pages.hold(caller, { ok: true, result: 'a'.repeat(size) })
}

function makeFakeClient(overrides: Partial<BridgeClient>): BridgeClient {
  return {
    rpc: vi.fn(),
    rpcResult: vi.fn(),
    rpcCancel: vi.fn(),
    subscribe: vi.fn(),
    getBlob: vi.fn(),
    append: vi.fn(),
    putBlob: vi.fn(),
    state: () => 'open',
    onClosed: () => () => undefined,
    onEphemeral: () => () => undefined,
    ...overrides
  }
}

describe('BridgeHub single call deadline and routed reply reads', () => {
  it('aborts a stalled getHeldReply at the single outer deadline with deadline_exceeded', async () => {
    const pages = new ReplyPages({ now: () => Date.now() })
    const peer = newId('node') as NodeId
    const paged = makePaged(pages, peer, 100_000)
    let blobOptions: { signal?: AbortSignal; deadlineMs?: number; idle?: boolean } | undefined
    let blobAborted = false

    const client = makeFakeClient({
      rpc: vi.fn(async (method: string) => {
        if (method === 'net.info') return { replyBlob: ROUTED_REPLY_BLOB_VERSION }
        if (method === 'routed.threads.list') return { ok: true, paged }
        throw new Error(`unexpected rpc ${method}`)
      }),
      getHeldReply: vi.fn((_id: string, _bytes: number, options?: { signal?: AbortSignal; deadlineMs?: number; idle?: boolean }) => {
        blobOptions = options
        return new Promise<Uint8Array>((_resolve, reject) => {
          options?.signal?.addEventListener('abort', () => {
            blobAborted = true
            reject(new NetError('cancelled'))
          }, { once: true })
        })
      })
    })

    const f = await fixture(['read'], undefined, {
      engine: {
        isEngine: (node) => node === peer,
        reach: async () => client
      }
    })
    const started = Date.now()
    await expect(f.hub().call(peer, 'threads.list', {}, { deadlineMs: 120 })).rejects.toMatchObject({
      code: 'deadline_exceeded'
    })
    expect(Date.now() - started).toBeLessThan(2_000)
    expect(blobAborted).toBe(true)
    expect(blobOptions?.idle).toBe(false)
    expect(blobOptions?.deadlineMs).toBeGreaterThan(0)
    expect(blobOptions?.deadlineMs).toBeLessThanOrEqual(120)
  })

  it('bounds fallback routed.page calls to the remaining call deadline instead of resetting per page', async () => {
    const pages = new ReplyPages({ now: () => Date.now() })
    const peer = newId('node') as NodeId
    const paged = makePaged(pages, peer, 560_000)
    expect(paged.pages).toBeGreaterThanOrEqual(12)
    let pageCalls = 0
    let pageAborted = false
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)

    const client = makeFakeClient({
      rpc: vi.fn(async (method: string, _params: unknown, options?: { signal?: AbortSignal; deadlineMs?: number }) => {
        if (method === 'net.info') return { replyBlob: ROUTED_REPLY_BLOB_VERSION }
        if (method === 'routed.threads.list') return { ok: true, paged }
        if (method === 'routed.page') {
          pageCalls += 1
          return new Promise<unknown>((_resolve, reject) => {
            options?.signal?.addEventListener('abort', () => {
              pageAborted = true
              reject(new NetError('cancelled'))
            }, { once: true })
          })
        }
        throw new Error(`unexpected rpc ${method}`)
      }),
      getHeldReply: vi.fn(async () => {
        throw new NetError('stream_unknown', 'bulk unavailable')
      })
    })

    const f = await fixture(['read'], undefined, {
      engine: {
        isEngine: (node) => node === peer,
        reach: async () => client
      }
    })
    const started = Date.now()
    await expect(f.hub().call(peer, 'threads.list', {}, { deadlineMs: 150 })).rejects.toMatchObject({
      code: 'deadline_exceeded'
    })
    expect(Date.now() - started).toBeLessThan(2_000)
    expect(pageCalls).toBeGreaterThan(0)
    expect(pageAborted).toBe(true)
    expect(warn).toHaveBeenCalled()
  })

  it('fails with deadline_exceeded if link() stalls past the call deadline', async () => {
    const peer = newId('node') as NodeId
    let linkAborted = false
    const f = await fixture(['read'], undefined, {
      engine: {
        isEngine: (node) => node === peer,
        reach: (_target, signal) =>
          new Promise<BridgeClient>((_resolve, reject) => {
            signal?.addEventListener('abort', () => {
              linkAborted = true
              reject(new NetError('cancelled'))
            }, { once: true })
          })
      }
    })
    const started = Date.now()
    await expect(f.hub().call(peer, 'threads.list', {}, { deadlineMs: 100 })).rejects.toMatchObject({
      code: 'deadline_exceeded'
    })
    expect(Date.now() - started).toBeLessThan(2_000)
    expect(linkAborted).toBe(true)
  })

  it('skips getHeldReply when net.info omits replyBlob and fetches pages with bounded concurrency', async () => {
    const pages = new ReplyPages({ now: () => Date.now() })
    const peer = newId('node') as NodeId
    const paged = makePaged(pages, peer, 560_000)
    expect(paged.pages).toBeGreaterThanOrEqual(12)
    let inFlight = 0
    let maxInFlight = 0
    const getHeldReply = vi.fn()

    const client = makeFakeClient({
      rpc: vi.fn(async (method: string, params: unknown) => {
        if (method === 'net.info') return { routed: {} }
        if (method === 'routed.page') {
          const { id, index } = params as { id: string; index: number }
          inFlight += 1
          maxInFlight = Math.max(maxInFlight, inFlight)
          await new Promise((resolve) => setTimeout(resolve, 15))
          inFlight -= 1
          return { ok: true, result: pages.page(peer, id, index) as RoutedPage }
        }
        throw new Error(`unexpected rpc ${method}`)
      }),
      getHeldReply
    })

    const result = await routedResult({ ok: true, paged }, client)
    expect(result).toBe('a'.repeat(560_000))
    expect(getHeldReply).not.toHaveBeenCalled()
    expect(maxInFlight).toBeGreaterThan(1)
    expect(maxInFlight).toBeLessThanOrEqual(4)
  })

  it('does not reset a non-idle getHeldReply deadline when bytes trickle in', async () => {
    const caller = newId('node') as NodeId
    const link = fakeLink({ ownerOnCaller: newId('node') as NodeId, callerOnOwner: caller, grant: '1', endpoint: 'e' })
    const timers: Array<ReturnType<typeof setInterval>> = []
    link.inbound.onStream((stream) => {
      const channel = new Channel(stream)
      channel.onMessage(() => {
        channel.send({ t: 'blob', bytes: 1000 })
        const timer = setInterval(() => {
          if (!channel.isOpen()) {
            clearInterval(timer)
            return
          }
          channel.send({ t: 'bytes' }, [new Uint8Array([1])])
        }, 40)
        timers.push(timer)
      })
    })
    helloFirst(link.outbound)
    const session = new EngineClient(link.outbound, { store: {} as never, verify: () => undefined })
    const started = Date.now()
    try {
      await expect(session.getHeldReply('trickle', 1000, { deadlineMs: 130, idle: false })).rejects.toMatchObject({
        code: 'deadline_exceeded'
      })
      expect(Date.now() - started).toBeLessThan(1_000)
    } finally {
      for (const timer of timers) clearInterval(timer)
    }
  })

  it('logs when getHeldReply fails and falls back to bounded-concurrency pages', async () => {
    const pages = new ReplyPages({ now: () => Date.now() })
    const peer = newId('node') as NodeId
    const paged = makePaged(pages, peer, 560_000)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    let inFlight = 0
    let maxInFlight = 0
    const client = makeFakeClient({
      rpc: vi.fn(async (method: string, params: unknown) => {
        if (method === 'net.info') return { replyBlob: ROUTED_REPLY_BLOB_VERSION }
        if (method === 'routed.page') {
          const { id, index } = params as { id: string; index: number }
          inFlight += 1
          maxInFlight = Math.max(maxInFlight, inFlight)
          await new Promise((resolve) => setTimeout(resolve, 15))
          inFlight -= 1
          return { ok: true, result: pages.page(peer, id, index) as RoutedPage }
        }
        throw new Error(`unexpected rpc ${method}`)
      }),
      getHeldReply: vi.fn(async () => {
        throw new NetError('bad_request', 'blob broken')
      })
    })

    const result = await routedResult({ ok: true, paged }, client)
    expect(result).toBe('a'.repeat(560_000))
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('falling back to pages'), expect.stringContaining('blob broken'))
    expect(maxInFlight).toBeGreaterThan(1)
    expect(maxInFlight).toBeLessThanOrEqual(4)
  })

  it('isolates cancellation and deadline between concurrent paged calls sharing the net.info probe', async () => {
    const pages = new ReplyPages({ now: () => Date.now() })
    const peer = newId('node') as NodeId
    const paged = makePaged(pages, peer, 100_000)
    let releaseInfo!: () => void
    const infoGate = new Promise<void>((resolve) => {
      releaseInfo = resolve
    })
    let infoCalls = 0
    const client = makeFakeClient({
      rpc: vi.fn(async (method: string, params: unknown) => {
        if (method === 'net.info') {
          infoCalls += 1
          await infoGate
          return { routed: {} }
        }
        if (method === 'routed.page') {
          const { id, index } = params as { id: string; index: number }
          return { ok: true, result: pages.page(peer, id, index) as RoutedPage }
        }
        throw new Error(`unexpected rpc ${method}`)
      }),
      getHeldReply: vi.fn()
    })

    // First call cancels while net.info is still pending; second call stays live and completes.
    const firstAbort = new AbortController()
    const first = routedResult({ ok: true, paged }, client, { signal: firstAbort.signal, remainingMs: () => 5_000 })
    const second = routedResult({ ok: true, paged }, client, { remainingMs: () => 5_000 })
    // Third call has a short deadline and must time out before net.info resolves.
    const short = routedResult({ ok: true, paged }, client, { remainingMs: () => 40 })

    firstAbort.abort()
    await expect(first).rejects.toMatchObject({ code: 'cancelled' })
    const shortStarted = Date.now()
    await expect(short).rejects.toMatchObject({ code: 'deadline_exceeded' })
    expect(Date.now() - shortStarted).toBeLessThan(1_000)

    releaseInfo()
    await expect(second).resolves.toBe('a'.repeat(100_000))
    expect(infoCalls).toBe(1)
  })

  it('aborts sibling pages and surfaces page_expired immediately when one page fails', async () => {
    const pages = new ReplyPages({ now: () => Date.now() })
    const peer = newId('node') as NodeId
    const paged = makePaged(pages, peer, 560_000)
    expect(paged.pages).toBeGreaterThanOrEqual(4)
    let siblingAborted = false
    const client = makeFakeClient({
      rpc: vi.fn(async (method: string, params: unknown, options?: { signal?: AbortSignal }) => {
        if (method === 'net.info') return { routed: {} }
        if (method === 'routed.page') {
          const { index } = params as { index: number }
          if (index === 0) return { ok: false, error: { code: 'page_expired', message: 'gone' } }
          return new Promise<unknown>((_resolve, reject) => {
            options?.signal?.addEventListener('abort', () => {
              siblingAborted = true
              reject(new NetError('cancelled'))
            }, { once: true })
          })
        }
        throw new Error(`unexpected rpc ${method}`)
      }),
      getHeldReply: vi.fn()
    })

    const started = Date.now()
    await expect(
      routedResult({ ok: true, paged }, client, { remainingMs: () => 5_000 })
    ).rejects.toMatchObject({ code: 'bad_request', message: 'gone', details: { reason: 'page_expired' } })
    expect(Date.now() - started).toBeLessThan(1_000)
    expect(siblingAborted).toBe(true)
  })
})
