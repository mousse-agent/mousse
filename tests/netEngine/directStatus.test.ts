/**
 * Why a relayed host stays relayed, and round trips (helper feature `direct-status`): what the app keeps from
 * `path.direct` and `conn.up`, and when it measures a connection's round trip again.
 */
import { describe, expect, it, vi } from 'vitest'
import {
  DirectStatus,
  MISS_CONNS_PER_HOST,
  MISS_FRESH_MS,
  MISS_HOSTS,
  RTT_FRESH_MS
} from '../../src/mms/netEngine/directStatus'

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
      route: { kind: 'tcp', class: 'tailnet', address: 'tcp://100.101.7.9:47100' }
    })
    expect(status.missesOf(HOST.toLowerCase(), 3)).toEqual([
      {
        kind: 'direct',
        why: 'slower',
        directMs: 180,
        relayMs: 40,
        routeClass: 'tailnet',
        routeAddress: 'tcp://100.101.7.9:47100',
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
    expect(status.missesOf(HOST, 3)).toHaveLength(2)
    // Its own inbound connections neither.
    status.heard({
      ev: 'conn.up',
      identity: HOST,
      dir: 'in',
      conn: 5,
      route: { kind: 'tcp', class: 'lan' }
    })
    expect(status.missesOf(HOST, 3)).toHaveLength(2)
    status.heard({
      ev: 'conn.up',
      identity: HOST,
      dir: 'out',
      conn: 6,
      route: { kind: 'tcp', class: 'lan' }
    })
    expect(status.missesOf(HOST, 3)).toEqual([])
  })

  it('forgets what was said about a relayed connection once it closes', () => {
    const { status } = tracker()
    status.heard({ ev: 'path.direct', identity: HOST, conn: 3, kind: 'direct', why: 'timeout' })
    status.heard({ ev: 'path.direct', identity: HOST, conn: 4, kind: 'quic', why: 'no_answer' })
    status.closed(3)
    expect(status.missesOf(HOST, 3)).toEqual([])
    expect(status.missesOf(HOST, 4)).toEqual([
      { kind: 'quic', why: 'no_answer', conn: 4, at: 1_000 }
    ])
    status.closed(4)
    expect(status.missesOf(HOST, 4)).toEqual([])
  })

  it('shows only what was said about the relayed connection in use, not a late result about an earlier one', () => {
    const { status } = tracker()
    // The relay reconnected as conn 8; a try on the old conn 3 reports late.
    status.heard({ ev: 'path.direct', identity: HOST, conn: 3, kind: 'direct', why: 'timeout' })
    expect(status.missesOf(HOST, 8)).toEqual([])
    status.heard({ ev: 'path.direct', identity: HOST, conn: 8, kind: 'quic', why: 'no_answer' })
    expect(status.missesOf(HOST, 8)).toEqual([
      { kind: 'quic', why: 'no_answer', conn: 8, at: 1_000 }
    ])
  })

  it('keeps what was said about the connection in use when a late result about an earlier one arrives', () => {
    const { status, tick } = tracker()
    status.heard({
      ev: 'path.direct',
      identity: HOST,
      conn: 8,
      kind: 'direct',
      why: 'slower',
      direct_ms: 90,
      relay_ms: 30
    })
    tick(5)
    // Conn 3 was the relay before it reconnected as 8; its try reports only now, of the same kind.
    status.heard({ ev: 'path.direct', identity: HOST, conn: 3, kind: 'direct', why: 'timeout' })
    expect(status.missesOf(HOST, 8)).toEqual([
      { kind: 'direct', why: 'slower', directMs: 90, relayMs: 30, conn: 8, at: 1_000 }
    ])
  })

  it('drops a result about a connection that already closed, or about no connection, before storing it', () => {
    const { status } = tracker()
    status.closed(3)
    status.heard({ ev: 'path.direct', identity: HOST, conn: 3, kind: 'direct', why: 'timeout' })
    status.heard({ ev: 'path.direct', identity: HOST, kind: 'direct', why: 'timeout' })
    expect(status['misses'].size).toBe(0)
  })

  it('keeps at most MISS_CONNS_PER_HOST connections per host and MISS_HOSTS hosts, dropping the oldest', () => {
    const { status, tick } = tracker()
    for (let conn = 1; conn <= MISS_CONNS_PER_HOST + 2; conn++) {
      status.heard({ ev: 'path.direct', identity: HOST, conn, kind: 'direct', why: 'timeout' })
      tick(1)
    }
    expect(status['misses'].get(HOST.toLowerCase())?.size).toBe(MISS_CONNS_PER_HOST)
    expect(status.missesOf(HOST, 1)).toEqual([])
    expect(status.missesOf(HOST, MISS_CONNS_PER_HOST + 2)).toHaveLength(1)
    for (let i = 0; i < MISS_HOSTS + 5; i++) {
      status.heard({
        ev: 'path.direct',
        identity: i.toString(16).padStart(64, '0'),
        conn: 100 + i,
        kind: 'quic',
        why: 'no_answer'
      })
      tick(1)
    }
    expect(status['misses'].size).toBe(MISS_HOSTS)
    expect(status.missesOf(HOST, MISS_CONNS_PER_HOST + 2)).toEqual([])
  })

  it('forgets every result when the network changes, though the relay stays up', () => {
    const { status } = tracker()
    status.heard({ ev: 'path.direct', identity: HOST, conn: 3, kind: 'direct', why: 'timeout' })
    status.heard({ ev: 'net.changed' })
    expect(status.missesOf(HOST, 3)).toEqual([])
  })

  it('stops showing a result once it is older than MISS_FRESH_MS', () => {
    const { status, tick } = tracker()
    status.heard({ ev: 'path.direct', identity: HOST, conn: 3, kind: 'direct', why: 'timeout' })
    tick(MISS_FRESH_MS - 1)
    expect(status.missesOf(HOST, 3)).toHaveLength(1)
    tick(1)
    expect(status.missesOf(HOST, 3)).toEqual([])
  })

  it('ignores a path.direct it cannot read', () => {
    const { status } = tracker()
    status.heard({ ev: 'path.direct', identity: HOST, kind: 'carrier-pigeon', why: 'timeout' })
    status.heard({ ev: 'path.direct', identity: HOST, kind: 'quic' })
    status.heard({ ev: 'path.direct', kind: 'quic', why: 'no_path' })
    expect(status.missesOf(HOST, 3)).toEqual([])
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
    status.heard({ ev: 'path.direct', identity: HOST, conn: 3, kind: 'direct', why: 'timeout' })
    status.clear()
    expect(status.missesOf(HOST, 3)).toEqual([])
  })

  it('shows no round trip when the connection did not answer', async () => {
    const { status } = tracker(async () => undefined)
    status.rtt(9)
    await Promise.resolve()
    expect(status.rtt(9)).toBeUndefined()
  })
})
