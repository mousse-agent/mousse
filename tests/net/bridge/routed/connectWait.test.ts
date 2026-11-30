/**
 * The first call to another computer whose status is `connecting` waits for the status to change (never asking again on
 * a timer), at most `connectWaitMs`, instead of failing at once as offline. It goes on once the computer is online and
 * fails at once when the status turns to anything else. A computer with no connection coming fails at once, and one
 * that does not connect within the wait is offline.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { RoutedClient } from '../../../../src/mms/bridge/routed/RoutedClient'
import { DomainRpcError } from '../../../../src/mms/protocol/domainRegistry'
import { engineLimits } from '../../../../src/mms/netEngine/limits'
import { ROUTED_METHODS } from '../../../../src/shared/bridge/routed'
import { NetError, type NodeId } from '../../../../src/shared/net'
import { computerFailureKind } from '../../../../src/shared/bridge/computerErrors'

const node = 'nod_0123456789abcdefghjkmnpqrs' as NodeId
const versions = Object.fromEntries(Object.entries(ROUTED_METHODS).map(([method, row]) => [method, row.version]))
const session = {
  state: () => 'open',
  rpc: async (method: string) => (method === 'net.info' ? { routed: versions } : { ok: true, result: { pullRequests: [] } })
}

afterEach(() => vi.useRealTimers())

/**
 * A client whose session is ready after `missing` lookups; `connecting` says whether one is coming meanwhile. Each
 * change of the computer's status is `change()`; the connect wait's own deadline moves the clock on at once, so it runs
 * out without real time passing.
 */
function client(missing: number, connecting: boolean) {
  let lookups = 0
  const waits: number[] = []
  let heard: Array<() => void> = []
  vi.useFakeTimers({ toFake: ['Date'] })
  const routed = new RoutedClient({
    session: () => {
      lookups += 1
      if (lookups <= missing) throw new NetError('peer_offline')
      return session as never
    },
    connecting: () => connecting,
    changed: (_node, signal) =>
      new Promise<void>((resolve) => {
        heard.push(resolve)
        signal.addEventListener('abort', () => resolve(), { once: true })
      }),
    computer: () => ({ node, name: 'ANIMATRIX' }),
    signal: new AbortController().signal,
    delay: (ms, signal) =>
      new Promise<void>((resolve) => {
        waits.push(ms)
        // The deadline passes only when nothing else settles the wait first.
        setImmediate(() => {
          if (signal.aborted) return resolve()
          if (deadlines) vi.setSystemTime(Date.now() + ms)
          resolve()
        })
      })
  })
  let deadlines = true
  return {
    routed,
    lookups: () => lookups,
    waits,
    /** The computer's status changed: every wait hears it. */
    change: () => {
      for (const resolve of heard.splice(0)) resolve()
    },
    /** From now on only a change ends a wait. */
    onlyChanges: () => {
      deadlines = false
    },
    becomes: (now: boolean) => {
      connecting = now
    },
    heardCount: () => heard.length
  }
}

describe('a call to a computer whose connection is coming up', () => {
  it('waits for its status to change, not on a timer, then runs once it is online', async () => {
    const c = client(1, true)
    c.onlyChanges()
    const call = c.routed.call(node, 'pullRequests.list', { projectId: 'p1' })
    await vi.waitFor(() => expect(c.heardCount()).toBe(1))
    // One wait, for the whole connect deadline: nothing asks again meanwhile.
    expect(c.waits).toEqual([engineLimits().connectWaitMs])
    expect(c.lookups()).toBe(1)
    c.change()
    await expect(call).resolves.toEqual({ pullRequests: [] })
  })

  it('fails at once with its reason when the status turns to something other than online', async () => {
    const c = client(Number.POSITIVE_INFINITY, true)
    c.onlyChanges()
    const call = c.routed.call(node, 'pullRequests.list', { projectId: 'p1' }).catch((caught: unknown) => caught)
    await vi.waitFor(() => expect(c.heardCount()).toBe(1))
    c.becomes(false)
    c.change()
    const error = await call
    expect((error as DomainRpcError).code).toBe('computer_offline')
    expect(c.lookups()).toBe(2)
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
