/**
 * A call the other computer refuses as busy before running it (one of its own limits, such as the large reads at once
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
import { ROUTED_LARGE_READS_PER_CALLER, ROUTED_METHODS, routedNetMethod } from '../../../../src/shared/bridge/routed'
import { RoutedClient } from '../../../../src/mms/bridge/routed/RoutedClient'
import type { DomainRpcError } from '../../../../src/mms/protocol/domainRegistry'
import { EngineClient } from '../../../../src/mms/netEngine/session/client'
import { EngineHost } from '../../../../src/mms/netEngine/session/host'
import { fakeLink, helloFirst } from '../../../netEngine/fakeLink'

const versions = Object.fromEntries(Object.entries(ROUTED_METHODS).map(([method, row]) => [method, row.version]))

afterEach(() => vi.useRealTimers())

/** A computer whose handler refuses `method` as busy while `busy()` says so, and answers it otherwise. */
function computer(busy: (params: { path?: string }) => boolean) {
  vi.useFakeTimers({ toFake: ['Date'] })
  const caller = newId('node') as NodeId
  const node = newId('node') as NodeId
  const link = fakeLink({ ownerOnCaller: node, callerOnOwner: caller, grant: '1', endpoint: 'e' })
  const ran: string[] = []
  const refused: string[] = []
  new EngineHost(link.inbound, {
    gate: () => undefined,
    allowed: () => ({ level: 'full', isMe: true }),
    check: () => undefined,
    caller: () => ({ node: caller, grant: '1' }),
    revoked: () => new AbortController().signal,
    now: () => Date.now(),
    name: () => 'Owner',
    rpc: {
      dispatch: async (method: string, params: { path?: string }) => {
        if (method === 'net.info') return { routed: versions, bots: {} }
        if (busy(params)) {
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
  const session = new EngineClient(link.outbound, {})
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
  it('sends a write once: a busy refusal of it is not sent again', async () => {
    const c = computer(() => true)
    const error = await failure(c.routed.call(c.node, 'threads.rename', { threadId: 't1', name: 'New name' }))
    expect(error?.code).toBe('rate_limited')
    expect(c.refused).toEqual([routedNetMethod('threads.rename')])
  })

  it('fails alone when it stays busy: the large reads in line behind it are read', async () => {
    const c = computer(({ path }) => path === 'busy')
    const read = (path: string) => c.routed.call(c.node, 'files.read', { threadId: 't1', path })
    const busy = failure(read('busy'))
    const behind = Array.from({ length: ROUTED_LARGE_READS_PER_CALLER * 3 }, (_, n) => read(`file-${n}`))
    expect(await Promise.all(behind)).toEqual(behind.map(() => ({ ran: routedNetMethod('files.read') })))
    expect((await busy)?.code).toBe('rate_limited')
  })
})
