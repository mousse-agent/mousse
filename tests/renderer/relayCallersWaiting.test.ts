// @vitest-environment jsdom
/**
 * A relay's callers since mousse-net de787d3: `callers` counts the devices it lets through, and `callers_waiting` the
 * phones on the Mousse ID account it lists while they wait for Allow, which count toward the most it lists. Reach shows
 * both. Read from `relay.list` as the helper sends it.
 */
import { describe, expect, it } from 'vitest'
import { readRelayList } from '../../src/mms/netEngine/relays'

const { relayCallersLine } = await import('../../src/renderer/components/netEngine/ReachSection')

const read = (fields: Record<string, unknown>) =>
  [...readRelayList({ relays: [{ id: 'r1', endpoint: 'relay.test:443', state: 'registered', ...fields }] }, 0).values()][0]!

describe('a relay with phones waiting for Allow', () => {
  it('reads callers_waiting, and shows it with the count toward the most', () => {
    const relay = read({ callers: 3, callers_waiting: 2, callers_max: 20 })
    expect(relay).toMatchObject({ callers: 3, callersWaiting: 2, callersMax: 20 })
    expect(relayCallersLine(relay)).toBe('5 of 20 devices · 2 waiting for Allow')
  })

  it('an older helper (no callers_waiting) reads as before', () => {
    const relay = read({ callers: 3, callers_max: 20 })
    expect(relay).not.toHaveProperty('callersWaiting')
    expect(relayCallersLine(relay)).toBe('3 of 20 devices')
    expect(relayCallersLine(read({ callers: 4 }))).toBe('4 devices')
  })
})
