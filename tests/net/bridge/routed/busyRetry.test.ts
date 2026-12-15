/**
 * A call the other computer refuses as busy before running it (one of its own limits, such as two large reads at once
 * per caller) is asked again quietly, with a growing wait, for `busyRetryMs` from the first refusal: a person sees
 * nothing of a busy spell that passes. A refusal that lasts longer ends as "busy", naming the limit, its value and that
 * the other computer refused. A write is never sent again for it.
 *
 * The calls go through a real `RoutedClient` and `EngineClient` over a fake link to a real `EngineHost`, so the refusal
 * crosses as the wire carries it.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { newId, type NodeId } from '../../../../src/shared/net'
import { busyError } from '../../../../src/shared/net/busy'
import { ROUTED_METHODS, routedNetMethod } from '../../../../src/shared/bridge/routed'
import { RoutedClient } from '../../../../src/mms/bridge/routed/RoutedClient'
import type { DomainRpcError } from '../../../../src/mms/protocol/domainRegistry'
import { EngineClient } from '../../../../src/mms/netEngine/session/client'
import { EngineHost } from '../../../../src/mms/netEngine/session/host'
import { engineLimits } from '../../../../src/mms/netEngine/limits'
import { fakeLink, helloFirst } from '../../../netEngine/fakeLink'

const versions = Object.fromEntries(Object.entries(ROUTED_METHODS).map(([method, row]) => [method, row.version]))

afterEach(() => vi.useRealTimers())

/** A computer whose handler refuses `method` as busy while `busy()` says so, and answers it otherwise. */
function computer(busy: () => boolean) {
  vi.useFakeTimers({ toFake: ['Date'] })
  const caller = newId('node') as NodeId
  const node = newId('node') as NodeId
  const link = fakeLink({ ownerOnCaller: node, callerOnOwner: caller, grant: '1', endpoint: 'e' })
  const ran: string[] = []
  const refused: string[] = []
  new EngineHost(link.inbound, {
    caller: () => ({ node: caller, grant: '1' }),
    revoked: () => new AbortController().signal,
    now: () => Date.now(),
    name: () => 'Owner',
    assertReadable: () => undefined,
    store: {},
    rpc: {
      dispatch: async (method: string) => {
        if (method === 'net.info') return { routed: versions, bots: {} }
        if (busy()) {
          refused.push(method)
          throw busyError({ limit: 'routedLargeReadsPerCaller', value: 2, side: 'this_computer' })
        }
        ran.push(method)
        return { ok: true, result: { ran: method } }
      },
      result: async () => null,
      cancel: async () => undefined
    }
  } as never)
  helloFirst(link.outbound)
  const session = new EngineClient(link.outbound, { store: {} as never, verify: () => undefined })
  const waits: number[] = []
  const routed = new RoutedClient({
    session: () => session,
    changed: () => new Promise(() => undefined),
    computer: () => ({ node, name: 'ANIMATRIX' }),
    signal: new AbortController().signal,
    // A wait passes on the clock at once.
    delay: async (ms) => {
      waits.push(ms)
      vi.setSystemTime(Date.now() + ms)
    }
  })
  return { node, routed, ran, refused, waits }
}

const failure = (promise: Promise<unknown>) => promise.then(() => undefined, (caught: unknown) => caught as DomainRpcError)

describe('a call the other computer refuses as busy', () => {
  it('is asked again quietly, with a growing wait, and answers once the computer has room', async () => {
    let left = 3
    const c = computer(() => left-- > 0)
    await expect(c.routed.call(c.node, 'thread.snapshot', { threadId: 't1' })).resolves.toEqual({ ran: routedNetMethod('thread.snapshot') })
    expect(c.refused).toHaveLength(3)
    expect(c.ran).toEqual([routedNetMethod('thread.snapshot')])
    expect(c.waits).toEqual([250, 500, 1_000])
  })

  it('ends as busy after busyRetryMs, naming the limit, its value and the other computer', async () => {
    const c = computer(() => true)
    const error = await failure(c.routed.call(c.node, 'pullRequests.list', { projectId: 'p1' }))
    expect(error).toMatchObject({
      code: 'rate_limited',
      message: 'ANIMATRIX is busy. Try again in a moment.',
      details: { limit: 'routedLargeReadsPerCaller', value: 2, side: 'other_computer' }
    })
    // It kept trying for the whole quiet time, never past it.
    const waited = c.waits.reduce((sum, ms) => sum + ms, 0)
    expect(waited).toBe(engineLimits().busyRetryMs)
    expect(c.refused.length).toBeGreaterThan(3)
  })

  it('never asks again past the call\'s own deadline: a key press waits at most its 15 s', async () => {
    const c = computer(() => true)
    const error = await failure(c.routed.call(c.node, 'pty.write', { threadId: 't1', ptyId: 'p1', seq: 1, data: 'x' }))
    expect(error?.code).toBe('rate_limited')
    const waited = c.waits.reduce((sum, ms) => sum + ms, 0)
    expect(waited).toBeGreaterThan(0)
    expect(waited).toBeLessThanOrEqual(15_000)
  })

  it('sends a write once: a busy refusal of it is not sent again', async () => {
    const c = computer(() => true)
    const error = await failure(c.routed.call(c.node, 'threads.rename', { threadId: 't1', name: 'New name' }))
    expect(error?.code).toBe('rate_limited')
    expect(c.refused).toEqual([routedNetMethod('threads.rename')])
  })
})
