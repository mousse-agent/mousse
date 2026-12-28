/**
 * How this computer is connected to its devices, as another computer that shows its Devices page is told (`devices.read`):
 * how, and never where a device is; nothing to somebody who lost Full while it was read; a device once however many
 * pairings with it there are; and a revision that moves with every fact the page shows, and with nothing that moves by
 * itself. Its services are stubbed; the routed path over two daemons is `tests/renderer/modesOnServices.test.ts`.
 */
import { describe, expect, it } from 'vitest'
import { DevicesHost } from '../../../../src/mms/bridge/routed/devicesHost'
import type { PeerRow } from '../../../../src/mms/bridge/peers'
import type { NodeId } from '../../../../src/shared/net'
import type { NetEngineDevice, NetEngineStatus } from '../../../../src/shared/netEngine/local'

const CALLER = 'nod_pc' as NodeId
const LAPTOP = 'nod_laptop' as NodeId
const PHONE = 'nod_phone' as NodeId
const LAN = 'tcp://192.168.1.20:47100'
const TAILNET = 'tcp://100.101.7.2:47100'
const RELAY = 'relay://secret-relay.example:443'

/** A pairing, as the engine's status has it. */
const pairing = (node: string, extra: Partial<NetEngineDevice> = {}): NetEngineDevice => ({
  node,
  name: 'Laptop',
  shortId: 'a1b2c3d4',
  state: 'connected',
  online: true,
  access: { here: { level: 'full', change: 'now' } },
  ...extra
})

const peer = (node: NodeId, kind = 'computer'): PeerRow =>
  ({ node, name: node, caps: [], kind, self: false, keeper: false, connection: 'connected', routeHeld: false, revoked: false, state: 'open' }) as unknown as PeerRow

function setup() {
  let rows = [peer(CALLER), peer(LAPTOP), peer(PHONE, 'phone')]
  let status: Partial<NetEngineStatus> | undefined
  let reading: Promise<void> | undefined
  const now = { level: 'full' }
  const host = new DevicesHost({
    peers: { nodes: async () => (await reading, { nodes: rows }) },
    netEngine: { on: () => !!status, status: () => status, endpointOf: (node: NodeId) => `key of ${node}`, isEngine: () => false },
    deviceAccess: { mayChange: () => now.level === 'full' }
  } as never)
  return {
    host,
    now,
    hold: () => {
      let open!: () => void
      reading = new Promise<void>((resolve) => (open = resolve))
      return open
    },
    setRows: (next: PeerRow[]) => (rows = next),
    setEngine: (devices: NetEngineDevice[], more: Partial<NetEngineStatus> = {}) => (status = { on: true, approvals: [], devices, ...more })
  }
}

const laptopOf = async (t: ReturnType<typeof setup>) => (await t.host.read(CALLER)).devices.find((row) => row.device === LAPTOP)!

describe('how a computer is connected to its devices, told to another one', () => {
  it('is told to nobody who lost Full while it was read', async () => {
    const t = setup()
    expect((await t.host.read(CALLER)).devices).toHaveLength(3)
    const release = t.hold()
    const waiting = t.host.read(CALLER)
    t.now.level = 'read'
    release()
    expect((await waiting).devices).toEqual([])
  })

  it('moves the revision the lists carry with every fact the page shows', async () => {
    const t = setup()
    const revisions = [await t.host.digest()]
    const moved = async () => {
      revisions.push(await t.host.digest())
      expect(revisions.at(-1)).not.toBe(revisions.at(-2))
    }
    // A device of the older networking removed here.
    t.setRows([peer(CALLER), peer(LAPTOP)])
    await moved()
    // An engine pairing's direction, then its removal.
    t.setEngine([pairing(LAPTOP, { direction: 'in' })])
    await moved()
    t.setEngine([pairing(LAPTOP, { state: 'removing', direction: 'in' })])
    await moved()
    // How it is reached: the way it runs over, and one that stopped working.
    t.setEngine([pairing(LAPTOP, { route: 'lan', addresses: [LAN, TAILNET], routeChoice: { checks: [{ key: TAILNET, ms: 12 }] } })])
    await moved()
    t.setEngine([pairing(LAPTOP, { route: 'lan', addresses: [LAN, TAILNET], routeChoice: { checks: [{ key: TAILNET, failed: true }] } })])
    await moved()
  })

  it('moves that revision with each request that comes, and tells none to somebody who lost Full', async () => {
    const t = setup()
    t.setEngine([pairing(LAPTOP)], { approvals: [] })
    const before = await t.host.digest()
    t.setEngine([pairing(LAPTOP)], { approvals: [], accessAsks: [{ node: LAPTOP, request: 'run.1', name: 'Laptop', level: 'full' }] })
    expect(await t.host.digest()).not.toBe(before)
    expect((await t.host.read(CALLER)).asks).toMatchObject([{ kind: 'access', node: LAPTOP, wants: 'full' }])
    t.now.level = 'read'
    expect((await t.host.read(CALLER)).asks).toEqual([])
  })

  it('leaves that revision alone while only times and round trips change, or a way that stands by is tried again', async () => {
    const t = setup()
    const at = (now: number, ms: number, check: object) => {
      t.setRows([{ ...peer(LAPTOP), source: 'engine', lastSeenAt: now }])
      t.setEngine([
        pairing(LAPTOP, {
          route: 'relay',
          rttMs: ms,
          viaDestination: RELAY,
          relay: { allowed: [RELAY] },
          addresses: [TAILNET],
          directMisses: [{ kind: 'quic', why: 'timeout', at: now }],
          routeChoice: { checks: [{ key: TAILNET, ...check }] }
        })
      ])
    }
    const tailscale = async () => (await laptopOf(t)).ways!.find(({ way }) => way === 'tailnet')
    at(1_000, 40, { ms: 12 })
    const revision = await t.host.digest()
    at(31_000, 55, { ms: 18 })
    expect(await t.host.digest()).toBe(revision)
    // Asked again now, and no answer yet: it says what the last answer was.
    at(61_000, 47, {})
    expect(await t.host.digest()).toBe(revision)
    expect(await tailscale()).toMatchObject({ state: 'ready', ms: 18 })
    // The answer is another one: that is told.
    at(62_000, 47, { failed: true })
    expect(await t.host.digest()).not.toBe(revision)
  })

  it('tells how a device is connected and never where it is', async () => {
    const t = setup()
    const everything = pairing(LAPTOP, {
      realName: 'Laptop',
      name: 'Secret nickname',
      deviceId: 'secret-device-key',
      route: 'relay',
      transport: 'relay',
      rttMs: 40,
      viaKind: 'own',
      via: 'secret-relay.example:443',
      viaDestination: RELAY,
      routeAddress: 'tcp://100.99.9.9:47100',
      addresses: [LAN, TAILNET, 'wss://secret-tunnel.example/mousse-net/1'],
      approvedAddresses: ['tcp://203.0.113.9:47100'],
      offered: ['tcp://203.0.113.10:47100'],
      reach: { addresses: [LAN], off: [] },
      ssh: 'secret-user@secret-host',
      sshRoute: 'ssh://mousse-secret',
      relay: { allowed: [RELAY], offered: ['relay://secret-offer.example:443'], kinds: { [RELAY]: 'own' } },
      directMisses: [{ kind: 'direct', why: 'unreachable', reason: 'secret reason', routeAddress: LAN, at: 1 }],
      routeChoice: { preferred: TAILNET, checks: [{ key: TAILNET, ms: 12 }, { key: LAN, failed: true }] },
      inbound: { ways: ['lan', 'relay'], route: 'lan' },
      listsError: 'secret_error'
    })
    t.setEngine([everything], {
      identity: 'secret-identity',
      reach: { lan: true, tailnet: true, public: ['tcp://203.0.113.11:47100'], tunnels: ['wss://secret-own.example/mousse-net/1'], port: 47100 },
      relays: { available: true, list: [{ id: 'r', endpoint: 'secret-relay.example:443', state: 'registered', callers: 1 }] }
    } as Partial<NetEngineStatus>)
    t.setRows([{ ...peer(LAPTOP), source: 'engine', update: { channel: 'stable', self: false, reason: 'secret reason' } }])

    const told = await laptopOf(t)
    expect(JSON.stringify(told)).not.toMatch(/secret|192\.168|100\.(?:101|99)|203\.0|47100/i)
    expect(told.name).toBe('Laptop')
    expect(told.ways!.map(({ way, state }) => [way, state])).toEqual(expect.arrayContaining([['relay', 'live'], ['tailnet', 'ready'], ['ssh', 'idle']]))
    expect(told.link).toMatchObject({ route: 'relay', shortId: 'a1b2c3d4', directMisses: [{ kind: 'direct', why: 'unreachable', at: 1 }] })
  })

  it('offers Remove only for a device that is not on its Mousse ID, paired by hand too or not', async () => {
    const t = setup()
    const removable = async (extra: Partial<NetEngineDevice>) => {
      t.setEngine([pairing(LAPTOP, extra)])
      return !!(await laptopOf(t)).removable
    }
    expect(await removable({})).toBe(true)
    for (const extra of [{ fromAccount: true }, { automaticComputer: true }, { onAccount: true }] as const) expect(await removable(extra)).toBe(false)
  })

  it('lists a device once however many pairings with it there are', async () => {
    const t = setup()
    const again = 'nod_laptop_before' as NodeId
    t.setRows([peer(CALLER), { ...peer(LAPTOP), source: 'engine' }, { ...peer(again), source: 'engine' }])
    t.setEngine([pairing(again, { deviceId: 'one', state: 'offline', online: false }), pairing(LAPTOP, { deviceId: 'one' })])
    const { devices } = await t.host.read(CALLER)
    expect(devices.map((row) => [row.device, row.others])).toEqual([[LAPTOP, [again]], [CALLER, []]])
  })
})
