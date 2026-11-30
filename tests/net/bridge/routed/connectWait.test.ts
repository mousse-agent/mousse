/**
 * The first call to another computer whose connection is still coming up (it is connected here, or this computer's
 * connection is saying hello) waits a moment for it instead of failing at once as offline. A computer with no
 * connection coming fails at once, and one that does not connect within the wait is offline.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { RoutedClient } from '../../../../src/mms/bridge/routed/RoutedClient'
import { DomainRpcError } from '../../../../src/mms/protocol/domainRegistry'
import { engineLimits } from '../../../../src/mms/netEngine/limits'
import { EngineSessions } from '../../../../src/mms/netEngine/sessions'
import { ROUTED_METHODS } from '../../../../src/shared/bridge/routed'
import { NetError, newId, type NodeId } from '../../../../src/shared/net'
import { fakeLink } from '../../../netEngine/fakeLink'
import { computerFailureKind } from '../../../../src/shared/bridge/computerErrors'

const node = 'nod_0123456789abcdefghjkmnpqrs' as NodeId
const versions = Object.fromEntries(Object.entries(ROUTED_METHODS).map(([method, row]) => [method, row.version]))
const session = {
  state: () => 'open',
  rpc: async (method: string) => (method === 'net.info' ? { routed: versions } : { ok: true, result: { pullRequests: [] } })
}

afterEach(() => vi.useRealTimers())

/** A client whose session is ready after `missing` lookups; `connecting` says whether one is coming meanwhile. */
function client(missing: number, connecting: boolean) {
  let lookups = 0
  vi.useFakeTimers({ toFake: ['Date'] })
  const routed = new RoutedClient({
    session: () => {
      lookups += 1
      if (lookups <= missing) throw new NetError('peer_offline')
      return session as never
    },
    connecting: () => connecting,
    computer: () => ({ node, name: 'ANIMATRIX' }),
    signal: new AbortController().signal,
    // Each wait moves the clock on, so the connect wait runs out without real time passing.
    delay: async (ms) => void vi.setSystemTime(Date.now() + ms)
  })
  return { routed, lookups: () => lookups }
}

describe('a call to a computer whose connection is coming up', () => {
  it('waits for the connection, then runs', async () => {
    const { routed } = client(3, true)
    await expect(routed.call(node, 'pullRequests.list', { projectId: 'p1' })).resolves.toEqual({ pullRequests: [] })
  })

  it('fails at once as offline when no connection is coming', async () => {
    const { routed, lookups } = client(Number.POSITIVE_INFINITY, false)
    const error = await routed.call(node, 'pullRequests.list', { projectId: 'p1' }).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(DomainRpcError)
    expect((error as DomainRpcError).message).toBe('ANIMATRIX is offline.')
    expect(lookups()).toBe(1)
  })

  it('is connecting, not offline, when the connection is still coming up after the wait', async () => {
    const { routed } = client(Number.POSITIVE_INFINITY, true)
    const started = Date.now()
    const error = await routed.call(node, 'pullRequests.list', { projectId: 'p1' }).catch((caught: unknown) => caught)
    expect((error as DomainRpcError).code).toBe('computer_connecting')
    expect(computerFailureKind(error)).toBe('connecting')
    expect(Date.now() - started).toBeGreaterThanOrEqual(engineLimits().connectWaitMs)
  })
})

describe('a connection coming up', () => {
  it('is the other computer connected here while this computer has no client of it yet', async () => {
    const caller = newId('node') as NodeId
    const link = fakeLink({ ownerOnCaller: newId('node') as NodeId, callerOnOwner: caller, grant: '1', endpoint: 'e' })
    const sessions = new EngineSessions({ host: {} as never, client: {} as never, name: () => 'Here', hooks: { onClientReady: () => undefined, onClientClosed: () => undefined } })
    expect(sessions.connecting(caller)).toBe(false)
    await sessions.attach(link.inbound)
    expect(sessions.online(caller)).toBe(false)
    expect(sessions.connecting(caller)).toBe(true)
    link.cut()
    await new Promise((resolve) => setImmediate(resolve))
    expect(sessions.connecting(caller)).toBe(false)
  })
})
