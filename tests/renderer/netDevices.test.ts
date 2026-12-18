import { describe, expect, it } from 'vitest'
import { accessHere, deviceLine, isIncompatible, passLapsed, routeDetails, type Device } from '../../src/renderer/lib/netDevices'

const NOW = Date.UTC(2026, 9, 27, 12, 0, 0)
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

describe('deviceLine', () => {
  it('reads a daemon without the new fields as before, never as an error', () => {
    const old = device({ state: 'closed' })
    expect(deviceLine(old, NOW)).toBe('Offline · can read, chat, write')
    expect(deviceLine(device(), NOW)).toBe('Online · can read, chat, write')
    expect(routeDetails(old)).toBe('')
    expect(isIncompatible(old)).toBe(false)
  })

  it('names an incompatible version, but only for a device that is not connected', () => {
    const refused = device({ state: 'closed', error: 'incompatible_peer' })
    expect(isIncompatible(refused)).toBe(true)
    expect(deviceLine(refused, NOW)).toContain('incompatible version')
    expect(isIncompatible(device({ state: 'closed', error: 'unsupported_version' }))).toBe(true)
    expect(isIncompatible(device({ state: 'closed', error: 'route_unreachable' }))).toBe(false)
    expect(isIncompatible(device({ state: 'open', error: 'incompatible_peer' }))).toBe(false)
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

describe('the bot level shown under Access here', () => {
  const policy = { blocked: false, maxPermissionMode: 'accept_edits', terminal: false, editor: false, work: true, agentReach: 'launched', bots: 'full' } as const
  const bots = (caps: Device['caps'], kind?: Device['kind']) => {
    const access = accessHere(device({ caps, kind, policy }), { workOnThreads: true })
    return typeof access === 'object' ? access.bots : access
  }
  it('is what the gate lets through: Full needs write in the grant, any level needs read', () => {
    for (const kind of [undefined, 'phone'] as const) {
      expect(bots(['read', 'chat', 'write', 'settings'], kind)).toBe('full')
      expect(bots(['read', 'chat'], kind)).toBe('use')
      expect(bots(['read'], kind)).toBe('use')
      expect(bots(['chat', 'write'], kind)).toBe('off')
    }
  })
})
