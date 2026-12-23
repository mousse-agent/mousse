/**
 * Why a relayed host stays relayed, and round trips (helper feature `direct-status`): what the app keeps from
 * `path.direct` and `conn.up`, and when it measures a connection's round trip again.
 */
import { describe, expect, it, vi } from 'vitest'
import { DirectStatus } from '../../src/mms/netEngine/directStatus'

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
  it('ignores a path.direct it cannot read', () => {
    const { status } = tracker()
    status.heard({ ev: 'path.direct', identity: HOST, kind: 'carrier-pigeon', why: 'timeout' })
    status.heard({ ev: 'path.direct', identity: HOST, kind: 'quic' })
    status.heard({ ev: 'path.direct', kind: 'quic', why: 'no_path' })
    expect(status.missesOf(HOST, 3)).toEqual([])
  })
})
