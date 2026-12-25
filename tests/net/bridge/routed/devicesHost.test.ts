/**
 * The target's side of Settings → Devices from another computer, around the waits a real save has: the rules run again
 * inside the owner operation at the save (a row changed there meanwhile is `changed_there`, a caller that lost Full
 * control meanwhile is refused, and nothing is saved); only a paired computer in the target's own records is let in;
 * an engine Remove that started and stopped stays on the page, `removing`, until Remove again finishes it; the revision
 * the lists carry moves with every fact the page shows, and with nothing that moves by itself; and what is told says
 * how a device is connected, never where it is, and that only to Full control. The ports are the owner functions, stubbed; the
 * routed path over two daemons is `remoteDevices.test.ts`.
 */
import { describe, expect, it } from 'vitest'
import type { NodeId } from '../../../../src/shared/net'
import type { BridgeNodePolicy } from '../../../../src/shared/net/local'
import { accessPreset } from '../../../../src/shared/net/accessPresets'
import { DevicesHost, type DevicesHostPorts } from '../../../../src/mms/bridge/routed/devicesHost'
import type { BotsForDeviceSource } from '../../../../src/mms/bots/deviceMethods'
import type { PeerRow } from '../../../../src/mms/bridge/peers'
import type { NetEngineDevice, NetEngineStatus } from '../../../../src/shared/netEngine/local'

const CALLER = 'nod_pc' as NodeId
const LAPTOP = 'nod_laptop' as NodeId
const PHONE = 'nod_phone' as NodeId
const LAN = 'tcp://192.168.1.20:47100'
const TAILNET = 'tcp://100.101.7.2:47100'
const RELAY = 'relay://secret-relay.example:443'
/** Bots of the target: which of them each device can use is `botsOf` in `setup`. */
const [OURS, HIDDEN, THIRD] = ['1', '2', '3'].map((n) => `bot-${n.repeat(12)}`) as [string, string, string]
const FULL: BridgeNodePolicy = { blocked: false, ...accessPreset('full').fields, bots: 'full' }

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
  ({ node, name: node, caps: [], kind, policy: FULL, self: false, keeper: false, connection: 'connected', routeHeld: false, revoked: false, state: 'open' }) as PeerRow

function setup() {
  const policies = new Map<string, BridgeNodePolicy>([
    [CALLER, { ...FULL }],
    [LAPTOP, { ...FULL }],
    [PHONE, { ...FULL }]
  ])
  let rows = [peer(CALLER), peer(LAPTOP), peer(PHONE, 'phone')]
  let engine: NetEngineDevice[] = []
  let status: Partial<NetEngineStatus> = {}
  let gate: Promise<void> | undefined
  let reading: Promise<void> | undefined
  let siblings: NodeId[] = []
  /** Per device, the bots it can use. */
  const botsOf = new Map<string, Set<string>>([[CALLER, new Set([OURS, THIRD])], [LAPTOP, new Set([HIDDEN])]])
  const bots: BotsForDeviceSource = {
    devices: async () => [],
    bots: () => [OURS, HIDDEN, THIRD].map((id) => ({ id, name: id === HIDDEN ? 'Secret bot' : 'Bot', look: { colour: 'teal', accessory: 'cap' } })),
    access: {
      get: (id) => ({ access: id === THIRD ? { mode: 'every_device' } : { mode: 'chosen', nodes: [] }, unreadable: false }),
      settled: () => true,
      setForDevice: (node, ids, on) => {
        const has = botsOf.get(node) ?? new Set()
        for (const id of ids) if (on.has(id)) has.add(id); else has.delete(id)
        botsOf.set(node, has)
      }
    },
    reach: () => ({ deviceReaches: (id, node) => !!botsOf.get(node)?.has(id), deviceBlocked: () => false, botsPicked: () => undefined })
  }
  const saves: Array<{ device: NodeId; change: unknown }> = []
  const ports: DevicesHostPorts = {
    policy: { get: (node) => ({ node, ...policies.get(node)! }) as never, list: () => [] },
    workOnThreads: () => true,
    rows: async () => {
      await reading
      return rows
    },
    engine: () => (engine.length ? ({ on: true, devices: engine, ...status } as NetEngineStatus) : undefined),
    about: () => ({ version: '0.4.0', platform: 'linux' }),
    isComputer: (node) => node !== PHONE && policies.has(node),
    // As the owner operation does: wait (for the helper, for an earlier change), then the check, then the save.
    setPolicy: async (device, change, check) => {
      await gate
      check()
      saves.push({ device, change })
      policies.set(device, { ...policies.get(device)!, ...(change as object) })
    },
    letIn: async () => undefined,
    pairings: (node) => (siblings.includes(node) ? siblings : [node]),
    remove: async (device) => {
      engine = [pairing(device, { state: 'removing', online: false })]
      rows = rows.filter((row) => row.node !== device)
      return { finished: false }
    },
    setWorkOnThreads: () => undefined,
    bots: () => bots,
    changed: () => undefined
  }
  let open!: () => void
  return {
    host: new DevicesHost(ports),
    policies,
    saves,
    botsOf: (node: NodeId) => [...(botsOf.get(node) ?? [])].sort(),
    giveBots: (node: NodeId, ids: string[]) => void botsOf.set(node, new Set(ids)),
    hold: () => (gate = new Promise<void>((resolve) => (open = resolve))),
    release: () => open(),
    holdReads: () => (reading = new Promise<void>((resolve) => (open = resolve))),
    setRows: (next: PeerRow[]) => (rows = next),
    pairedTwice: (nodes: NodeId[]) => (siblings = nodes),
    setEngine: (next: NetEngineDevice[], more: Partial<NetEngineStatus> = {}) => {
      engine = next
      status = more
    }
  }
}

const laptopOf = async (t: ReturnType<typeof setup>) => (await t.host.read(CALLER)).devices.find((row) => row.device === LAPTOP)!

describe('Settings → Devices from another computer, on the target', () => {
  it('refuses a row changed there while the save waited, and saves nothing', async () => {
    const t = setup()
    const row = await laptopOf(t)
    t.hold()
    const write = t.host.write(CALLER, 'devices.policy', { device: LAPTOP, change: { terminal: false }, revision: row.revision })
    // The owner's own page changes the same row during the wait.
    await new Promise((resolve) => setTimeout(resolve, 0))
    t.policies.set(LAPTOP, { ...t.policies.get(LAPTOP)!, editor: false })
    t.release()
    await expect(write).rejects.toMatchObject({ code: 'changed_there' })
    expect(t.saves).toEqual([])
    expect(t.policies.get(LAPTOP)).toMatchObject({ editor: false, terminal: true })
  })

  it('refuses a caller that lost Full control while the save waited', async () => {
    const t = setup()
    const row = await laptopOf(t)
    t.hold()
    const write = t.host.write(CALLER, 'devices.policy', { device: LAPTOP, change: { terminal: false }, revision: row.revision })
    await new Promise((resolve) => setTimeout(resolve, 0))
    t.policies.set(CALLER, { ...FULL, ...accessPreset('work').fields })
    t.release()
    await expect(write).rejects.toMatchObject({ details: { reason: 'full_control_needed' } })
    expect(t.saves).toEqual([])
  })

  it("asks before another pairing with the caller's own computer takes its Full control away", async () => {
    const t = setup()
    t.pairedTwice([CALLER, LAPTOP])
    const lower = { device: LAPTOP, change: { terminal: false }, revision: (await laptopOf(t)).revision }
    await expect(t.host.write(CALLER, 'devices.policy', lower)).rejects.toMatchObject({ code: 'needs_confirm' })
    expect(t.saves).toEqual([])
    await expect(t.host.write(CALLER, 'devices.policy', { ...lower, confirmed: true })).resolves.toMatchObject({ cut: true })
  })

  it('lets in only a paired computer of its own records: a phone gets neither the list nor a change', async () => {
    const t = setup()
    expect(t.host.level(PHONE)).toBe('none')
    expect(() => t.host.admit(PHONE)).toThrow(expect.objectContaining({ details: { reason: 'not_a_computer' } }))
    await expect(t.host.read(PHONE)).rejects.toMatchObject({ details: { reason: 'not_a_computer' } })
    const row = await laptopOf(t)
    await expect(t.host.write(PHONE, 'devices.policy', { device: LAPTOP, change: { terminal: false }, revision: row.revision })).rejects.toMatchObject({
      details: { reason: 'not_a_computer' }
    })
    expect(t.saves).toEqual([])
  })

  it('keeps a Remove that started and stopped on the page, removing, and Remove again names that row', async () => {
    const t = setup()
    const row = await laptopOf(t)
    const receipt = await t.host.write(CALLER, 'devices.remove', { device: LAPTOP, revision: row.revision })
    expect(receipt).toMatchObject({ applied: false, removing: true, device: { device: LAPTOP, link: { state: 'removing' } } })
    const after = await laptopOf(t)
    expect(after).toMatchObject({ link: { state: 'removing' } })
    // Another change of it waits for the removal; Remove again reaches the removal itself.
    await expect(t.host.write(CALLER, 'devices.block', { device: LAPTOP, blocked: true, revision: after.revision })).rejects.toMatchObject({
      code: 'removing'
    })
    await expect(t.host.write(CALLER, 'devices.remove', { device: LAPTOP, revision: after.revision })).resolves.toMatchObject({ removing: true })
  })

  it('moves the revision the lists carry with every fact the page shows', async () => {
    const t = setup()
    const revisions = [await t.host.digest()]
    const moved = async () => {
      revisions.push(await t.host.digest())
      expect(revisions.at(-1)).not.toBe(revisions.at(-2))
    }
    // A device of the older networking removed here (no policy change).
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
    // Someone who may only look reads in between, and is told no ways.
    t.policies.set(CALLER, { ...FULL, ...accessPreset('work').fields })
    expect((await laptopOf(t)).ways).toBeUndefined()
    expect(await t.host.digest()).toBe(revision)
    // The answer is another one: that is told.
    at(62_000, 47, { failed: true })
    expect(await t.host.digest()).not.toBe(revision)
  })

  it('tells how a device is connected and never where it is, and only how to Full control', async () => {
    const t = setup()
    const everything = pairing(LAPTOP, {
      realName: 'Secret nickname',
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
    const nowhere = (said: unknown) => expect(JSON.stringify(said)).not.toMatch(/secret|192\.168|100\.(?:101|99)|203\.0|47100/i)

    const full = await laptopOf(t)
    nowhere(full)
    expect(full.ways!.map(({ way, state }) => [way, state])).toEqual(expect.arrayContaining([['relay', 'live'], ['tailnet', 'ready'], ['ssh', 'idle']]))
    expect(full.link).toMatchObject({ route: 'relay', shortId: 'a1b2c3d4', directMisses: [{ kind: 'direct', why: 'unreachable', at: 1 }] })

    t.policies.set(CALLER, { ...FULL, ...accessPreset('work').fields })
    const looking = await laptopOf(t)
    nowhere(looking)
    // One lowered while its read waited is told no more than that.
    t.policies.set(CALLER, { ...FULL })
    t.holdReads()
    const waiting = laptopOf(t)
    t.policies.set(CALLER, { ...FULL, ...accessPreset('work').fields })
    t.release()
    expect(await waiting).toEqual(looking)
    expect(Object.keys(looking).sort()).toEqual(['device', 'kind', 'link', 'name', 'online', 'others', 'policy', 'revision', 'update'])
    expect(Object.keys(looking.link!).sort()).toEqual(['access', 'online', 'state'])
  })

  it('lists a device once however many pairings with it there are, and changes it by any of them', async () => {
    const t = setup()
    const again = 'nod_laptop_before' as NodeId
    t.policies.set(again, { ...FULL })
    t.setRows([peer(CALLER), { ...peer(LAPTOP), source: 'engine' }, { ...peer(again), source: 'engine' }])
    t.setEngine([pairing(again, { deviceId: 'one', state: 'offline', online: false }), pairing(LAPTOP, { deviceId: 'one' })])
    const { devices } = await t.host.read(CALLER)
    expect(devices.map((row) => [row.device, row.others])).toEqual([[LAPTOP, [again]], [CALLER, []]])
    await t.host.write(CALLER, 'devices.policy', { device: again, change: { terminal: false }, revision: devices[0]!.revision })
    expect(t.saves).toEqual([{ device: LAPTOP, change: { terminal: false } }])
  })

  it("tells Full control only of the bots it reaches itself, and leaves every other one as it was until all are turned off", async () => {
    const t = setup()
    const { bots } = await t.host.read(CALLER)
    expect(bots?.map(({ botId, every }) => [botId, every])).toEqual([[OURS, undefined], [THIRD, true]])
    const row = await laptopOf(t)
    expect(row.bots?.on).toEqual([])
    expect(JSON.stringify(await t.host.read(CALLER))).not.toMatch(new RegExp(`Secret bot|${HIDDEN}`))

    const set = (botIds: string[], revision = row.bots!.revision) => t.host.write(CALLER, 'devices.bots', { device: LAPTOP, botIds, revision })
    // One it can't see, named anyway, is answered as one that isn't there.
    await expect(set([OURS, HIDDEN])).rejects.toMatchObject({ code: 'bot_not_found' })
    await expect(set(['bot-999999999999'])).rejects.toMatchObject({ code: 'bot_not_found' })
    expect(t.botsOf(LAPTOP)).toEqual([HIDDEN])
    const { device } = await set([OURS])
    expect(device?.bots?.on).toEqual([OURS])
    expect(t.botsOf(LAPTOP)).toEqual([OURS, HIDDEN])
    // Someone else changed them since they were read.
    await expect(set([])).rejects.toMatchObject({ code: 'changed_there' })
    const both = await set([OURS, THIRD], device!.bots!.revision)
    const one = await set([THIRD], both.device!.bots!.revision)
    expect(t.botsOf(LAPTOP)).toEqual([HIDDEN, THIRD])
    // None is none: also not the one it was never told of, and still isn't.
    const none = await set([], one.device!.bots!.revision)
    expect(t.botsOf(LAPTOP)).toEqual([])
    expect(JSON.stringify([both, one, none])).not.toMatch(new RegExp(`Secret bot|${HIDDEN}`))
  })

  it('sets no bots for someone who may only look, nor the bots of the computer that asks', async () => {
    const t = setup()
    const { devices } = await t.host.read(CALLER)
    const own = devices.find((row) => row.caller)!
    await expect(t.host.write(CALLER, 'devices.bots', { device: CALLER, botIds: [], revision: own.bots!.revision })).rejects.toMatchObject({ code: 'bad_request' })
    expect(t.botsOf(CALLER)).toEqual([OURS, THIRD])
    const row = await laptopOf(t)
    // Lowered while the write waited its turn: nothing is saved.
    t.holdReads()
    const write = t.host.write(CALLER, 'devices.bots', { device: LAPTOP, botIds: [OURS], revision: row.bots!.revision })
    await new Promise((resolve) => setTimeout(resolve, 0))
    t.policies.set(CALLER, { ...FULL, ...accessPreset('work').fields })
    t.release()
    await expect(write).rejects.toMatchObject({ details: { reason: 'full_control_needed' } })
    expect(t.botsOf(LAPTOP)).toEqual([HIDDEN])
    const looking = await t.host.read(CALLER)
    expect(looking.bots ?? looking.devices.find((each) => each.bots)).toBeUndefined()
  })

  it('moves the revision the lists carry when a device is given a bot', async () => {
    const t = setup()
    const before = await t.host.digest()
    t.giveBots(LAPTOP, [HIDDEN, OURS])
    expect(await t.host.digest()).not.toBe(before)
  })
})
