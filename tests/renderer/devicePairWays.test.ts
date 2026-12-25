/**
 * What Settings → Devices makes of the facts the daemon gives about a device: which ways it says connect the two and
 * how each does, what can still be added, which entry is what is left of a device from before, and what a typed
 * address is. A wrong answer here tells the owner something works that doesn't, or asks them to remove the wrong one.
 */
import { describe, expect, it } from 'vitest'
import type { DeviceWay, NetEngineDevice, NetEngineStatus } from '../../src/shared/netEngine/local'
import { accessPreset } from '../../src/shared/net/accessPresets'
import type { BridgeAccessMine, BridgeNodePolicy } from '../../src/shared/net/local'
import { accessChoice, accessOptions, accessThereWords } from '../../src/renderer/components/netEngine/page/accessWords'
import { connectionReport } from '../../src/renderer/components/netEngine/page/diagnostics'
import { deviceIssues, oldCopies } from '../../src/renderer/components/netEngine/page/deviceIssues'
import { engineView, type DeviceView } from '../../src/renderer/components/netEngine/page/deviceView'
import { pairLine } from '../../src/renderer/components/netEngine/page/pairState'
import { HERE } from '../../src/renderer/components/netEngine/page/place'
import { pairWays, waysToAdd } from '../../src/shared/netEngine/pairWays'
import { readTyped } from '../../src/renderer/components/netEngine/page/typedAddress'

const LAN = 'tcp://192.168.1.20:47100'
const TAILNET = 'tcp://100.101.7.2:47100'
const MOUSSE = `mousse-relay:${'ab'.repeat(32)}`
const OWN = 'relay://r1.example:443'

const device = (fields: Partial<NetEngineDevice> = {}): NetEngineDevice => ({
  node: 'n1',
  name: 'Studio',
  shortId: 'a1b2c3d4',
  state: 'connected',
  online: true,
  access: { there: { kind: 'level', level: 'work', lower: ['none', 'view'], raise: ['full'], ask: { state: 'none' } }, here: { level: 'work', change: 'now' } },
  ...fields
})
const status = (fields: Partial<NetEngineStatus> = {}): NetEngineStatus =>
  ({
    enabled: true,
    on: true,
    helper: { state: 'running' },
    approvals: [],
    devices: [],
    reach: { lan: true, tailnet: true, public: [], tunnels: [], port: 47100 },
    ...fields
  }) as NetEngineStatus
const signedIn = status({ plus: { configured: true, state: 'connected' } })
const relay = (destination: string, kind: 'mousse' | 'own' | 'other', extra = {}) => ({ allowed: [destination], offered: [], kinds: { [destination]: kind }, ...extra }) as NetEngineDevice['relay']
const ownRelay = (state: 'registered' | 'retrying') => status({ relays: { available: true, list: [{ id: 'r', endpoint: 'r1.example:443', state, callers: 1 }] } })
const states = (item: NetEngineDevice, on = signedIn) => Object.fromEntries(pairWays(item, on).map((way) => [way.way, way.state]))

describe('what this computer may do on the other one', () => {
  const says = (fields: Partial<BridgeAccessMine>) =>
    accessThereWords({ state: 'known', access: { v: 1, blocked: false, threads: true, bots: 'use', ...accessPreset('full').fields, ...fields } as BridgeAccessMine })

  it.each<[string, Partial<BridgeAccessMine>]>([
    ['Full control', {}],
    ['Custom', { maxPermissionMode: 'default' }],
    ['Custom', { agentReach: 'launched' }],
    ['Custom', { terminal: false }],
    ['Work on threads', accessPreset('work').fields],
    ['View and chat', accessPreset('view').fields],
    // Its owner lets no other computer work there, whatever this one's own limits are.
    ['View and chat', { work: false, terminal: false, editor: false }],
    ['Nothing', { threads: false }]
  ])('says %s only when the device’s own limits do', (words, fields) => {
    expect(says(fields)).toBe(words)
  })
})

describe('the ways between this computer and a device', () => {
  it('says when macOS keeps this computer off its own network, and only on a way that doesn’t work', () => {
    const blocked = status({ lanAccess: { state: 'blocked', reason: 'local_network_denied', interfaces: ['en1'], errno: 'EHOSTUNREACH' } })
    const why = (item: NetEngineDevice, on: NetEngineStatus) => pairWays(item, on).find(({ way }) => way === 'lan')?.why
    const failed = device({ route: 'tailnet', routeAddress: TAILNET, addresses: [LAN, TAILNET], routeChoice: { checks: [{ key: LAN, failed: true }] } })
    expect(why(failed, blocked)).toBe('macOS may be blocking it')
    // Another device connected over this network shows that macOS lets connections through.
    expect(why(failed, { ...blocked, devices: [device({ node: 'n2', route: 'lan' })] })).toBe('Couldn’t connect')
    expect(why(failed, status())).toBe('Couldn’t connect')
    expect(why(device({ route: 'lan', routeAddress: LAN, addresses: [LAN] }), blocked)).toBeUndefined()
  })

  it.each<[string, string, Partial<NetEngineDevice>, NetEngineStatus?]>([
    ['answers over Tailscale too', 'Connected', { route: 'lan', routeAddress: LAN, addresses: [LAN, TAILNET], routeChoice: { checks: [{ key: TAILNET, ms: 12 }] } }],
    ['has only the same network', 'Only on this network', { route: 'lan', routeAddress: LAN, addresses: [LAN] }],
    ['is let in here and could come over the Mousse relay', 'Connected', { direction: 'in', inbound: { ways: ['lan', 'relay'], route: 'lan' } }, signedIn],
    ['is let in here while the Mousse relay can’t be reached', 'Only on this network', { direction: 'in', inbound: { ways: ['lan', 'relay'], route: 'lan' } }, status({ plus: { configured: true, state: 'degraded' } })],
    ['has the Mousse relay while Mousse’s servers are away', 'Only on this network', { route: 'lan', routeAddress: LAN, addresses: [LAN], relay: relay(MOUSSE, 'mousse') }, status({ plus: { configured: true, state: 'offline', since: 1 } })],
    ['runs over the Mousse relay all the same', 'Connected', { route: 'relay', viaKind: 'mousse', viaDestination: MOUSSE, relay: relay(MOUSSE, 'mousse') }, status({ plus: { configured: true, state: 'degraded' } })],
    ['is let in over an own relay this computer is at', 'Connected', { direction: 'in', inbound: { ways: ['lan', 'relay'], route: 'lan' } }, ownRelay('registered')],
    ['is let in over an own relay this computer can’t reach', 'Only on this network', { direction: 'in', inbound: { ways: ['lan', 'relay'], route: 'lan' } }, ownRelay('retrying')],
    ['has an own relay of its own, whatever this computer’s does', 'Connected', { route: 'lan', routeAddress: LAN, addresses: [LAN], relay: relay(OWN, 'own') }, ownRelay('retrying')],
    ['is let in here over Tailscale, which only it can try', 'Connected', { direction: 'in', inbound: { ways: ['lan', 'tailnet'], route: 'lan' } }],
    ['gave a Tailscale address that can’t be reached from here', 'Only on this network', { route: 'lan', routeAddress: LAN, addresses: [LAN, TAILNET], reach: { addresses: [TAILNET], off: [] }, routeChoice: { checks: [{ key: TAILNET, failed: true }] } }]
  ])('a device that %s: %s', (_what, text, fields, here = status()) => {
    const item = device(fields)
    expect(pairLine(item, { kind: 'connected' }, pairWays(item, here), { now: 0, place: HERE }).text).toBe(text)
  })

  it.each<[string, Partial<NetEngineDevice>, Record<string, string>]>([
    [
      'the connection in use is live; an address nothing checked is not called ready',
      { route: 'lan', routeAddress: LAN, addresses: [LAN, TAILNET] },
      { lan: 'live', tailnet: 'idle' }
    ],
    [
      'a way that answered a check stands by; one that didn’t is failed',
      { route: 'relay', viaKind: 'mousse', viaDestination: MOUSSE, addresses: [LAN, TAILNET], relay: relay(MOUSSE, 'mousse'), routeChoice: { checks: [{ key: LAN, failed: true }, { key: TAILNET, ms: 12 }] } },
      { lan: 'failed', tailnet: 'ready', relay: 'live' }
    ],
    [
      'while nothing connects, no way is blamed for it',
      { state: 'offline', online: false, addresses: [LAN, TAILNET], routeChoice: { checks: [{ key: LAN, failed: true }] } },
      { lan: 'idle', tailnet: 'idle' }
    ],
    [
      'the same network is one way, whether listed or looked for',
      { route: 'lan', addresses: [], approvedAddresses: [LAN], routeAddress: LAN },
      { lan: 'live' }
    ],
    [
      'the direct path a relay set up is that relay, never a way of its own',
      { route: 'quic', relay: relay(MOUSSE, 'mousse'), addresses: ['quic', LAN] },
      { lan: 'idle', relay: 'live' }
    ],
    [
      'a direct path that didn’t come up says nothing: the relay still works',
      { route: 'relay', viaDestination: MOUSSE, relay: relay(MOUSSE, 'mousse'), addresses: ['quic'], directMisses: [{ kind: 'quic', why: 'timeout' }] },
      { lan: 'idle', relay: 'live' }
    ],
    ['a relay past its limit doesn’t work, whatever it answered', { route: 'lan', relay: relay(MOUSSE, 'mousse', { limit: 5 }) }, { lan: 'live', relay: 'failed' }],
    ['a way turned off is gone from both directions', { route: 'lan', addresses: [LAN, TAILNET], waysOff: ['tailnet'], inbound: { ways: ['tailnet', 'lan'] } }, { lan: 'live' }],
    [
      'a phone’s ways count only where this computer has them set up',
      { direction: 'in', deviceKind: 'phone', inbound: { ways: ['lan', 'tailnet', 'public', 'tunnel', 'relay'], route: 'relay' } },
      { lan: 'idle', tailnet: 'idle', relay: 'live' }
    ],
    ['an SSH sign-in only the owner can fix is failed even with nothing connected', { state: 'offline', online: false, ssh: 'me@box', source: 'ssh', sshParked: 'auth_denied' }, { lan: 'idle', ssh: 'failed' }]
  ])('%s', (_name, fields, expected) => {
    expect(states(device(fields as never))).toEqual(expected)
  })

  it('takes a connection over a second address of the same kind for that one, not for the first', () => {
    const [first, second] = ['wss://t.example/a/mousse-net/1', 'wss://t.example/b/mousse-net/1']
    const [way] = pairWays(device({ direction: 'out', route: 'tunnel', routeAddress: second, addresses: [first, second] }), status()).filter(({ way }) => way === 'tunnel')
    expect(way).toMatchObject({ state: 'live' })
    expect(way!.address).toBe('https://t.example/b')
  })

  it('never shows or copies the address of a relay, and says when one isn’t Mousse’s', () => {
    for (const [destination, kind, own] of [[MOUSSE, 'mousse', undefined], [OWN, 'own', true]] as const) {
      const way = pairWays(device({ route: 'relay', viaKind: kind, viaDestination: destination, relay: relay(destination, kind) }), signedIn).find(({ way }) => way === 'relay')!
      expect(way.address).toBeUndefined()
      expect(way.ownRelay).toBe(own)
    }
  })
})

describe('what can be added', () => {
  const how = (item: NetEngineDevice, on = signedIn) => Object.fromEntries(waysToAdd(item, on).map((way) => [way.way, way.how]))

  it('a way turned off comes back with one click, and what it needs is asked for only where something is missing', () => {
    expect(how(device({ route: 'lan', waysOff: ['relay'], offered: [TAILNET] } as never))).toEqual({
      relay: 'on',
      tailnet: 'offered',
      public: 'form',
      tunnel: 'form',
      ssh: 'form'
    })
  })

  it('without a Mousse ID the own relay is what can be added, and a relay the device named is one click', () => {
    expect(how(device({ route: 'lan' }), status())).toMatchObject({ relay: 'here' })
    const offered = device({ route: 'lan', relay: { allowed: [], offered: [OWN], kinds: { [OWN]: 'other' } } as never })
    expect(waysToAdd(offered, status()).find(({ way }) => way === 'relay')).toMatchObject({ how: 'offered', relay: OWN, ownRelay: true })
  })

  it('asks nobody to type an address for a way that is off on the device', () => {
    const add = (off: DeviceWay[]) =>
      Object.fromEntries(waysToAdd(device({ route: 'lan', reach: { addresses: [], off } }), signedIn).map((way) => [way.way, way]))
    expect(add([])).toMatchObject({ tailnet: { how: 'none', note: 'Off on Studio' }, public: { how: 'form' } })
    expect(add(['tunnel']).tunnel).toMatchObject({ how: 'none', note: 'Turned off on Studio' })
  })

  it('says nothing of the relay of a device that dials this computer, only what this computer lets it use', () => {
    const relayOf = (inbound: NetEngineDevice['inbound'], on = signedIn) => {
      const item = device({ direction: 'in', ...(inbound ? { inbound } : {}) })
      return [pairWays(item, on).some(({ way }) => way === 'relay'), waysToAdd(item, on).find(({ way }) => way === 'relay')?.how]
    }
    expect(relayOf({ ways: ['lan', 'relay'], route: 'lan' })).toEqual([true, undefined])
    expect(relayOf({ ways: ['lan'], route: 'lan' })).toEqual([false, 'on'])
    // The helper hasn't listed them yet.
    expect(relayOf(undefined)).toEqual([false, undefined])
    expect(relayOf({ ways: ['lan', 'relay'], route: 'lan' }, status())).toEqual([false, 'here'])
  })

  it('a phone never gets SSH', () => {
    expect(how(device({ direction: 'in', deviceKind: 'phone' })).ssh).toBe('none')
  })
})

describe('the report to hand to an agent', () => {
  it('names no address unless asked to, wherever one can stand', () => {
    const item = device({
      route: 'relay',
      transport: 'tcp',
      rttMs: 220,
      viaKind: 'own',
      viaDestination: OWN,
      relay: relay(OWN, 'own'),
      addresses: [LAN, TAILNET, 'tcp://203.0.113.7:47100', 'wss://t.example/a/mousse-net/1'],
      routeAddress: 'relay-address.example',
      routeChoice: { checks: [{ key: LAN, failed: true }] },
      ssh: 'me@box.example',
      directMisses: [{ kind: 'quic', why: 'timeout', at: 1_000, routeAddress: '198.51.100.4:9', reason: 'dial 198.51.100.4: no answer' }]
    } as never)
    const on = status({ devices: [item] })
    const view = engineView({ device: item, others: [], ways: pairWays(item, on) }, undefined, { now: 61_000, place: HERE })
    const report = (addresses: boolean) => connectionReport(view, { place: HERE, platform: 'Linux', current: '1.2.3', status: on }, { addresses, now: 61_000 })
    const named = /192\.168|100\.101|203\.0|198\.51|\.example|me@box/
    expect(report(false)).toMatch(/Connection: relay, over tcp, 220 ms.*\n[^]*QUIC: failed \(timeout\), 60 s ago/)
    expect(report(false)).not.toMatch(named)
    expect(report(true)).toMatch(/192\.168\.1\.20[^]*dial 198\.51\.100\.4/)
  })
})

describe('the same device twice', () => {
  const NOW = 1_800_000_000_000
  const DAY = 86_400_000
  const view = (node: string, name: string, seen: number | 'now', phone = false): DeviceView => {
    const online = seen === 'now'
    const item = device({ node, name, online, state: online ? 'connected' : 'offline', ...(phone ? { deviceKind: 'phone', direction: 'in' } : {}) })
    return engineView({ device: item, others: [], ways: pairWays(item, signedIn) }, { lastSeenAt: online ? NOW : NOW - seen }, { now: NOW, place: HERE })
  }

  it.each<[string, DeviceView[], string[]]>([
    ['the one that has been away since the other came is the old one', [view('new', 'Pixel', 'now', true), view('old', 'Pixel', 3 * DAY, true)], ['old']],
    ['never the one in use, however often the name repeats', [view('a', 'Pixel', 'now', true), view('b', 'Pixel', 'now', true)], []],
    ['nothing while both are away: neither is known to be the newer', [view('a', 'Pixel', 3 * DAY, true), view('b', 'Pixel', 9 * DAY, true)], []],
    ['a phone and a computer of one name are two devices', [view('a', 'Pixel', 'now', true), view('b', 'Pixel', 3 * DAY)], []],
    ['a device that is only away overnight is not old', [view('a', 'Pixel', 'now', true), view('b', 'Pixel', DAY / 2, true)], []]
  ])('%s', (_name, views, old) => {
    expect([...oldCopies(views, NOW)]).toEqual(old)
  })

  it('asks about the old one only that, and nothing about a device that is just offline', () => {
    const away = view('old', 'Pixel', 100 * DAY, true)
    expect(deviceIssues(away, { isNew: true, kept: false, oldCopy: true })).toEqual([{ kind: 'old_copy' }])
    expect(deviceIssues(view('x', 'Pixel', 3 * DAY), { isNew: false, kept: false })).toEqual([])
  })
})

describe('what someone types to add a computer', () => {
  it.each<[string, ReturnType<typeof readTyped>]>([
    ['  mousse://pair?n=Studio#AAAAAAAAAAAAAAAAAAAAAAAA ', { kind: 'link', ticket: 'mousse://pair?n=Studio#AAAAAAAAAAAAAAAAAAAAAAAA', host: 'Studio' }],
    ['mousse://pair', undefined],
    ['me@box.example', { kind: 'ssh' }],
    ['192.168.1.20', { kind: 'address', way: 'lan' }],
    ['100.101.7.2:47100', { kind: 'address', way: 'tailnet' }],
    ['8.8.4.4', { kind: 'address', way: 'public' }],
    // A name could be any of them.
    ['studio-pc', { kind: 'address' }],
    ['two words', undefined],
    ['', undefined]
  ])('%j', (typed, read) => {
    expect(readTyped(typed)).toEqual(read)
  })
})

describe('what a device may do, as its card shows it', () => {
  const at = (fields: Partial<BridgeNodePolicy>): BridgeNodePolicy => ({ blocked: false, ...accessPreset('work').fields, bots: 'use', ...fields })
  it.each([
    ['a phone let in with Work on threads', at({}), true, 'work'],
    ['a phone with Full access, whatever its other switches', at({ maxPermissionMode: 'full' }), true, 'full'],
    ['a phone that only reads', at({ work: false, maxPermissionMode: 'full' }), true, 'view'],
    ['a computer with switches that match none', at({ maxPermissionMode: 'full' }), false, 'custom'],
    ['a computer with Full control', at(accessPreset('full').fields), false, 'full']
  ] as const)('%s', (_name, policy, phone, choice) => {
    expect(accessChoice(policy, phone)).toBe(choice)
    // What is shown can always be picked.
    expect(accessOptions(phone, choice).map((option) => option.value)).toContain(choice)
  })
})
