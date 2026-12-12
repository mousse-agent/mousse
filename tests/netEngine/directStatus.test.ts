/**
 * Why a relayed host stays relayed, and round trips (helper feature `direct-status`): what the app keeps from
 * `path.direct` and `conn.up`, and when it measures a connection's round trip again.
 */
import { describe, expect, it, vi } from 'vitest'
import { DirectStatus, RTT_FRESH_MS } from '../../src/mms/netEngine/directStatus'

const HOST = 'AB'.repeat(32)

function tracker(measure: (conn: number) => Promise<number | undefined> = async () => 12) {
  let now = 1_000
  const changed = vi.fn()
  const status = new DirectStatus({ measure: vi.fn(measure), changed, now: () => now })
  return {
    status,
    changed,
    measure: status['options'].measure as ReturnType<typeof vi.fn>,
    tick: (ms: number) => (now += ms)
  }
}

describe('DirectStatus', () => {
  it('keeps the newest reason per kind, newest first, until a direct path comes up', () => {
    const { status, tick } = tracker()
    status.heard({
      ev: 'path.direct',
      identity: HOST,
      conn: 3,
      kind: 'direct',
      why: 'timeout',
      reason: 'timed out'
    })
    tick(10)
    status.heard({ ev: 'path.direct', identity: HOST, conn: 3, kind: 'quic', why: 'no_answer' })
    tick(10)
    status.heard({
      ev: 'path.direct',
      identity: HOST,
      conn: 3,
      kind: 'direct',
      why: 'slower',
      direct_ms: 180.4,
      relay_ms: 40,
      route: { kind: 'tcp', class: 'tailnet' }
    })
    expect(status.missesOf(HOST.toLowerCase())).toEqual([
      {
        kind: 'direct',
        why: 'slower',
        directMs: 180,
        relayMs: 40,
        routeClass: 'tailnet',
        conn: 3,
        at: 1_020
      },
      { kind: 'quic', why: 'no_answer', conn: 3, at: 1_010 }
    ])
    // Another relayed path says nothing about leaving the relay.
    status.heard({
      ev: 'conn.up',
      identity: HOST,
      dir: 'out',
      conn: 4,
      route: { kind: 'relay', class: 'relay' }
    })
    expect(status.missesOf(HOST)).toHaveLength(2)
    // Its own inbound connections neither.
    status.heard({
      ev: 'conn.up',
      identity: HOST,
      dir: 'in',
      conn: 5,
      route: { kind: 'tcp', class: 'lan' }
    })
    expect(status.missesOf(HOST)).toHaveLength(2)
    status.heard({
      ev: 'conn.up',
      identity: HOST,
      dir: 'out',
      conn: 6,
      route: { kind: 'tcp', class: 'lan' }
    })
    expect(status.missesOf(HOST)).toEqual([])
  })

  it('forgets what was said about a relayed connection once it closes', () => {
    const { status } = tracker()
    status.heard({ ev: 'path.direct', identity: HOST, conn: 3, kind: 'direct', why: 'timeout' })
    status.heard({ ev: 'path.direct', identity: HOST, conn: 4, kind: 'quic', why: 'no_answer' })
    status.closed(3)
    expect(status.missesOf(HOST)).toEqual([{ kind: 'quic', why: 'no_answer', conn: 4, at: 1_000 }])
    status.closed(4)
    expect(status.missesOf(HOST)).toEqual([])
  })

  it('ignores a path.direct it cannot read', () => {
    const { status } = tracker()
    status.heard({ ev: 'path.direct', identity: HOST, kind: 'carrier-pigeon', why: 'timeout' })
    status.heard({ ev: 'path.direct', identity: HOST, kind: 'quic' })
    status.heard({ ev: 'path.direct', kind: 'quic', why: 'no_path' })
    expect(status.missesOf(HOST)).toEqual([])
  })

  it('measures a round trip once, then again only when it is stale, and says when it changed', async () => {
    const { status, changed, measure, tick } = tracker()
    expect(status.rtt(7)).toBeUndefined()
    expect(status.rtt(7)).toBeUndefined()
    await vi.waitFor(() => expect(changed).toHaveBeenCalledTimes(1))
    expect(measure).toHaveBeenCalledTimes(1)
    expect(status.rtt(7)).toBe(12)
    tick(RTT_FRESH_MS - 1)
    expect(status.rtt(7)).toBe(12)
    expect(measure).toHaveBeenCalledTimes(1)
    tick(1)
    // Stale: the last value shows while it is measured again; the same value changes nothing.
    expect(status.rtt(7)).toBe(12)
    expect(measure).toHaveBeenCalledTimes(2)
    await Promise.resolve()
    await Promise.resolve()
    expect(changed).toHaveBeenCalledTimes(1)
  })

  it('forgets a closed connection, and everything when the helper goes', async () => {
    const { status, measure } = tracker()
    status.rtt(7)
    status.closed(7)
    status.rtt(7)
    expect(measure).toHaveBeenCalledTimes(2)
    status.heard({ ev: 'path.direct', identity: HOST, kind: 'direct', why: 'timeout' })
    status.clear()
    expect(status.missesOf(HOST)).toEqual([])
  })

  it('shows no round trip when the connection did not answer', async () => {
    const { status } = tracker(async () => undefined)
    status.rtt(9)
    await Promise.resolve()
    expect(status.rtt(9)).toBeUndefined()
  })
})
