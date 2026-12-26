import { describe, expect, it } from 'vitest'
import { isIncompatible, passLapsed, type Device } from '../../src/renderer/lib/netDevices'

const device = (patch: Partial<Device> = {}): Device => ({
  node: 'nod_vps' as Device['node'],
  name: 'Linux VPS',
  caps: ['read', 'chat', 'write'],
  keyEpoch: 1,
  expiresAt: 0,
  self: false,
  revoked: false,
  state: 'open',
  ...patch
})

describe('isIncompatible', () => {
  it.each<[string, Partial<Device>, boolean]>([
    ['refused for its version', { state: 'closed', error: 'incompatible_peer' }, true],
    ['too old to talk to', { state: 'closed', error: 'unsupported_version' }, true],
    ['out of reach', { state: 'closed', error: 'route_unreachable' }, false],
    ['connected all the same', { state: 'open', error: 'incompatible_peer' }, false],
    ['offline without a reason', { state: 'closed' }, false]
  ])('a device %s', (_what, patch, incompatible) => {
    expect(isIncompatible(device(patch))).toBe(incompatible)
  })
})

describe('passLapsed', () => {
  const status = (patch: Record<string, unknown> = {}) => ({ peers: [], ...patch }) as Parameters<typeof passLapsed>[0]
  it('reads a bad_delegation on this computer or from a peer as a lapsed device pass', () => {
    expect(passLapsed(undefined)).toBe(false)
    expect(passLapsed(status())).toBe(false)
    expect(passLapsed(status({ error: 'bad_delegation' }))).toBe(true)
    expect(passLapsed(status({ peers: [{ node: 'nod_a', state: 'closed', error: 'bad_delegation' }] }))).toBe(true)
    expect(passLapsed(status({ peers: [{ node: 'nod_a', state: 'closed', error: 'route_unreachable' }] }))).toBe(false)
  })
})
