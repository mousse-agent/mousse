/**
 * The computer's status is the only gate of a call to it. Connecting, the call waits for the status to change (never
 * asking again on a timer), at most `connectWaitMs`, and goes on once it is online, or is "connecting" if it still is.
 * Offline, cut off for its version, no longer letting this computer in, or paired one way so this computer never calls
 * it, it fails at once with that kind and nothing is sent. Bot calls and version reads go through the same gate. A computer without a status (a v1 device) is asked
 * for its session as it is.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { RoutedClient } from '../../../../src/mms/bridge/routed/RoutedClient'
import { DomainRpcError } from '../../../../src/mms/protocol/domainRegistry'
import { ROUTED_METHODS } from '../../../../src/shared/bridge/routed'
import { NetError, type NodeId } from '../../../../src/shared/net'
import type { ComputerStatus, ComputerStatusKind } from '../../../../src/shared/netEngine/computerStatus'

const node = 'nod_0123456789abcdefghjkmnpqrs' as NodeId
const versions = Object.fromEntries(Object.entries(ROUTED_METHODS).map(([method, row]) => [method, row.version]))

afterEach(() => vi.useRealTimers())

const statusOf = (kind: ComputerStatusKind): ComputerStatus =>
  ({
    kind,
    since: 0,
    revision: 1,
    lastSeenAt: undefined,
    links: { out: kind === 'online' ? 'ready' : 'down', in: false },
    facts: { calls: kind !== 'not_used', accepted: kind !== 'denied' },
    ...(kind === 'update' ? { side: 'here' } : {})
  }) as ComputerStatus

/**
 * A client of a computer whose status is `kind` (undefined: no status, a v1 device). Its session is there only while
 * the status is online (or, without a status, when `v1Open`). `change()` is a change of the status; the connect wait's
 * own deadline moves the clock on at once, so it runs out without real time passing.
 */
function client(kind: ComputerStatusKind | undefined, v1Open = false) {
  let current = kind
  let lookups = 0
  let sent = 0
  const waits: number[] = []
  let heard: Array<() => void> = []
  let deadlines = true
  vi.useFakeTimers({ toFake: ['Date'] })
  const session = {
    state: () => 'open',
    rpc: async (method: string) => {
      sent += 1
      return method === 'net.info' ? { routed: versions, bots: { 'bots.list': 1 } } : { ok: true, result: { pullRequests: [] } }
    }
  }
  const routed = new RoutedClient({
    session: () => {
      lookups += 1
      if (current === 'online' || (current === undefined && v1Open)) return session as never
      throw new NetError('peer_offline')
    },
    status: () => (current === undefined ? undefined : statusOf(current)),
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
  return {
    routed,
    lookups: () => lookups,
    sent: () => sent,
    waits,
    /** The status becomes `next`, and every wait hears it. */
    becomes: (next: ComputerStatusKind) => {
      current = next
      for (const resolve of heard.splice(0)) resolve()
    },
    /** From now on only a change ends a wait. */
    onlyChanges: () => {
      deadlines = false
    },
    heardCount: () => heard.length
  }
}

const failure = (promise: Promise<unknown>) => promise.then(() => undefined, (caught: unknown) => caught as DomainRpcError)

describe('a call to a computer whose status is not callable', () => {
  it.each([
    ['offline', 'computer_offline', 'ANIMATRIX is offline.'],
    ['update', 'computer_needs_update', 'Update Mousse here to use ANIMATRIX.'],
    ['denied', 'computer_forbidden', 'ANIMATRIX refused this device.'],
    // It uses this computer, which has no access to it: not offline, and never retried as if it were.
    ['not_used', 'computer_not_used', expect.stringContaining("Ask for it on ANIMATRIX's card in Settings → Devices")]
  ] as const)('fails at once when %s, with its kind, and sends nothing', async (kind, code, message) => {
    const c = client(kind)
    for (const attempt of [
      c.routed.call(node, 'pullRequests.list', { projectId: 'p1' }),
      c.routed.callBot(node, 'bots.list', {}, { write: false }),
      c.routed.versions(node)
    ]) {
      const error = await failure(attempt)
      expect(error).toMatchObject({ code, message })
    }
    expect(c.lookups()).toBe(0)
    expect(c.sent()).toBe(0)
    expect(c.waits).toEqual([])
  })
})

describe('a computer without a status (a v1 device)', () => {
  it('is asked for its session as it is, and a missing one reads as offline', async () => {
    await expect(client(undefined, true).routed.call(node, 'pullRequests.list', { projectId: 'p1' })).resolves.toEqual({ pullRequests: [] })
    const error = await failure(client(undefined, false).routed.call(node, 'pullRequests.list', { projectId: 'p1' }))
    expect(error?.code).toBe('computer_offline')
  })
})

describe('the versions a caller reads before its calls', () => {
  it('a caller giving up ends only its own wait for a computer connecting', async () => {
    const c = client('connecting')
    c.onlyChanges()
    const gaveUp = new AbortController()
    const mine = failure(c.routed.versionsOrRefusal(node, gaveUp.signal))
    const other = c.routed.versionsOrRefusal(node)
    await vi.waitFor(() => expect(c.heardCount()).toBe(2))
    gaveUp.abort()
    expect((await mine)?.code).toBe('cancelled')
    c.becomes('online')
    await expect(other).resolves.toMatchObject({ 'pullRequests.list': expect.any(Number) })
  })
})

describe('a call on its way to a pairing that is gone', () => {
  it.each([
    ['a read, paired again', 'paired_again', 'pullRequests.list', 'computer_offline', 'ANIMATRIX was paired again before it answered. Try again.'],
    ['a write, paired again', 'paired_again', 'pullRequests.create', 'outcome_uncertain', 'ANIMATRIX was paired again before it confirmed this. It may have happened; check it there.'],
    ['a read, ended', 'ended', 'pullRequests.list', 'computer_offline', 'The pairing with ANIMATRIX ended before it answered.'],
    ['a write, ended', 'ended', 'pullRequests.create', 'outcome_uncertain', 'The pairing with ANIMATRIX ended before it confirmed this. It may have happened; check it there.']
  ] as const)('ends at once and never waits for its link: %s', async (_what, why, method, code, message) => {
    let gone = false
    const changed = vi.fn(() => new Promise<void>(() => undefined))
    const routed = new RoutedClient({
      session: () => {
        if (gone) throw new NetError('peer_offline')
        return {
          state: () => (gone ? 'closed' : 'open'),
          rpc: async (net: string) => {
            if (net === 'net.info') return { routed: versions }
            gone = true
            throw new NetError('peer_offline')
          }
        } as never
      },
      gone: () => (gone ? why : undefined),
      changed,
      computer: () => ({ node, name: 'ANIMATRIX' }),
      signal: new AbortController().signal
    })
    expect(await failure(routed.call(node, method, { projectId: 'p1' }))).toMatchObject({ code, message })
    expect(changed).not.toHaveBeenCalled()
  })

  it('says so too when it had sent nothing yet', async () => {
    let gone = false
    const routed = new RoutedClient({
      session: () =>
        ({
          state: () => 'closed',
          rpc: async () => {
            gone = true
            throw new NetError('peer_offline')
          }
        }) as never,
      gone: () => (gone ? 'paired_again' : undefined),
      changed: () => new Promise<void>(() => undefined),
      computer: () => ({ node, name: 'ANIMATRIX' }),
      signal: new AbortController().signal
    })
    expect(await failure(routed.versionsOrRefusal(node))).toMatchObject({
      code: 'computer_offline',
      message: 'ANIMATRIX was paired again before it answered. Try again.'
    })
  })
})

/** What this computer asks the other one first, over connections of which each may go before it answers. */
function replaced(goes: readonly (boolean | 'refuses')[], after: ComputerStatusKind = 'online', pairingEnded = false) {
  const asked: string[] = []
  const sessions = goes.map((gone, n) => {
    let state = 'open'
    return {
      state: () => state,
      rpc: async (method: string) => {
        asked.push(`${n}:${method}`)
        if (method !== 'net.info') return { ok: true, result: { pullRequests: [] } }
        if (!gone) return { routed: versions }
        if (gone === 'refuses') throw new NetError('rate_limited')
        state = 'closed'
        current++
        if (after !== 'online') kind = after
        throw new NetError('peer_offline')
      }
    }
  })
  let current = 0
  let waits = 0
  let kind: ComputerStatusKind = 'online'
  const routed = new RoutedClient({
    session: () => sessions[Math.min(current, sessions.length - 1)] as never,
    status: () => statusOf(kind),
    changed: () => {
      waits++
      return new Promise<void>(() => {})
    },
    ...(pairingEnded ? { gone: () => 'ended' as const } : {}),
    computer: () => ({ node, name: 'ANIMATRIX' }),
    signal: new AbortController().signal
  })
  return { asked, waits: () => waits, call: (signal?: AbortSignal) => routed.call(node, 'pullRequests.list', { projectId: 'p1' }, signal ? { signal } : {}) }
}

describe('a connection that is replaced before anything of the call was sent', () => {
  it('goes on over the one that stays, and sends the call once', async () => {
    const c = replaced([true, false])
    await expect(c.call()).resolves.toMatchObject({ pullRequests: [] })
    expect(c.asked.map((one) => one.split(':')[0])).toEqual(['0', '1', '1'])
    expect(c.asked.filter((one) => !one.endsWith('net.info'))).toHaveLength(1)
  })

  it('is offline when the computer is really away, and sends nothing', async () => {
    const c = replaced([true, false], 'offline')
    expect(await failure(c.call())).toMatchObject({ code: 'computer_offline' })
    expect(c.asked).toEqual(['0:net.info'])
  })

  it('says what the connection that stays answered, not that the computer is offline', async () => {
    expect(await failure(replaced([true, 'refuses']).call())).toMatchObject({ code: 'rate_limited' })
  })

  it('says that the pairing ended when that is why, and does not ask again', async () => {
    const c = replaced([true, false], 'online', true)
    expect(await failure(c.call())).toMatchObject({ code: 'computer_offline', message: expect.stringContaining('The pairing with ANIMATRIX ended') })
    expect(c.asked).toEqual(['0:net.info'])
  })

  it('sends nothing once the caller gave up while the computers connect again', async () => {
    const c = replaced([true, false], 'connecting')
    const gaveUp = new AbortController()
    const call = failure(c.call(gaveUp.signal))
    await vi.waitFor(() => expect(c.waits()).toBe(1))
    gaveUp.abort()
    expect(await call).toMatchObject({ code: 'cancelled' })
    expect(c.asked).toEqual(['0:net.info'])
  })

  it('ends at once when the caller gives up during the second question, and sends nothing when its answer comes late', async () => {
    const asked: string[] = []
    let answer = (_info: object) => {}
    const late = new Promise<object>((resolve) => { answer = resolve })
    let lookups = 0
    let first = 'open'
    const lost = {
      state: () => first,
      rpc: async (method: string) => {
        asked.push(`lost:${method}`)
        first = 'closed'
        throw new NetError('peer_offline')
      }
    }
    const kept = {
      state: () => 'open',
      rpc: (method: string) => {
        asked.push(`kept:${method}`)
        return method === 'net.info' ? late : Promise.resolve({ ok: true, result: { pullRequests: [] } })
      }
    }
    const routed = new RoutedClient({
      session: () => (++lookups === 1 ? lost : kept) as never,
      // Once the call has the connection that stays, any other look for one would wait here for good.
      status: () => statusOf(lookups < 2 ? 'online' : 'connecting'),
      changed: () => new Promise<void>(() => {}),
      delay: () => new Promise<void>(() => {}),
      computer: () => ({ node, name: 'ANIMATRIX' }),
      signal: new AbortController().signal
    })
    const gaveUp = new AbortController()
    let ended: DomainRpcError | undefined
    const call = failure(routed.call(node, 'pullRequests.list', { projectId: 'p1' }, { signal: gaveUp.signal })).then((error) => { ended = error })
    await vi.waitFor(() => expect(asked).toEqual(['lost:net.info', 'kept:net.info']))
    expect(lookups).toBe(2)
    gaveUp.abort()
    // The question still has no answer.
    await vi.waitFor(() => expect(ended).toMatchObject({ code: 'cancelled' }))
    answer({ routed: versions })
    await call
    await new Promise((resolve) => setImmediate(resolve))
    expect(asked).toEqual(['lost:net.info', 'kept:net.info'])
    expect(kept.state()).toBe('open')
  })

  it('lets one of two callers that wait for the same answer give up, and the other goes on over the same connection', async () => {
    const asked: string[] = []
    let answer = (_info: object) => {}
    const late = new Promise<object>((resolve) => { answer = resolve })
    const session = {
      state: () => 'open',
      rpc: (method: string) => {
        asked.push(method)
        return method === 'net.info' ? late : Promise.resolve({ ok: true, result: { pullRequests: [] } })
      }
    }
    const routed = new RoutedClient({
      session: () => session as never,
      status: () => statusOf('online'),
      changed: () => new Promise<void>(() => {}),
      computer: () => ({ node, name: 'ANIMATRIX' }),
      signal: new AbortController().signal
    })
    const gaveUp = new AbortController()
    let ended: DomainRpcError | undefined
    const first = failure(routed.call(node, 'pullRequests.list', { projectId: 'p1' }, { signal: gaveUp.signal })).then((error) => { ended = error })
    const second = routed.call(node, 'pullRequests.list', { projectId: 'p2' }, { signal: new AbortController().signal })
    await vi.waitFor(() => expect(asked).toEqual(['net.info']))
    gaveUp.abort()
    await vi.waitFor(() => expect(ended).toMatchObject({ code: 'cancelled' }))
    // One question for both, still waiting for its answer.
    expect(asked).toEqual(['net.info'])
    answer({ routed: versions })
    await expect(second).resolves.toMatchObject({ pullRequests: [] })
    await first
    expect(asked.filter((method) => method === 'net.info')).toHaveLength(1)
    expect(asked).toHaveLength(2)
  })

  it('tries once only', async () => {
    const c = replaced([true, true, false])
    expect(await failure(c.call())).toMatchObject({ code: 'computer_offline' })
    expect(c.asked).toEqual(['0:net.info', '1:net.info'])
  })
})
