/**
 * The other direction of a one-way pairing, asked for later over the connection the pairing already has (pairing
 * flow §7): the computer only let in asks, the other computer's owner answers with Allow (at a level) or Not now,
 * and only that Allow grants anything. Its owner may also let it in from its own row.
 */
import { afterAll, describe, expect, it, vi } from 'vitest'
import type { Channel } from '../../src/mms/netEngine/session/transport'
import { newId, type NodeId } from '../../src/shared/net'
import { accessPreset } from '../../src/shared/net/accessPresets'
import { Fabric, REAL_HELPER, approveAll, eventually, rowFor, type Computer } from './checks/harness'

const limits = vi.hoisted(() => {
  const set = {
    MOUSSE_NET_ENGINE_ACCESS_ASK_MS: '2500',
    MOUSSE_NET_ENGINE_ACCESS_ASK_GAP_MS: '600',
    MOUSSE_NET_ENGINE_ACCESS_PROMPT_GAP_MS: '600',
    MOUSSE_NET_ENGINE_ACCESS_SEEN_MS: '4000',
    MOUSSE_NET_ENGINE_ACCESS_SEEN_IDS: '8'
  }
  Object.assign(process.env, set)
  return { askMs: 2500, gapMs: 600, seenMs: 4000, seenIds: 8 }
})

const ALL_FEATURES = ['invite-way', 'route-readiness', 'join-probe', 'grant-revoke-local', 'grant-roles', 'grant-add-connected']

let made = 0

function computer(fabric: Fabric, name: string): Promise<Computer> {
  const identity = Buffer.from(`endpoint-${name}`).toString('hex')
  fabric.network.routes.set(identity, [`tcp://192.168.63.${++made}:47100`])
  fabric.network.ports.set(identity, 47100)
  return fabric.computer(name)
}

const device = (on: Computer, node: NodeId) => on.mms.netEngine.status().devices.find((row) => row.node === node)

const sent = (on: Computer, op: string): Array<Record<string, unknown>> =>
  (on.fake?.requests ?? []).filter((message) => message.op === op)

const accessThere = (caller: Computer, node: NodeId) =>
  caller.mms.netEngine.client(node).rpc('bridge.access.mine', {}, { id: newId('rpc'), deadlineMs: 10_000 }) as Promise<
    Record<string, unknown>
  >

const policyOf = (on: Computer, node: NodeId): Record<string, unknown> | undefined =>
  (on.mms.netEngine as unknown as { started: { rt: { policy: { list(): Array<Record<string, unknown>> } } } }).started.rt.policy
    .list()
    .find((policy) => policy.node === node)

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

function openExchange(on: Computer, node: NodeId): Channel {
  const link = [accessLinks(on).clients.get(node), accessLinks(on).hosts.get(node)].find((one) => one?.channel.isOpen())
  if (!link) throw new Error('no exchange')
  return link.channel
}

const accessLinks = (on: Computer) =>
  on.mms.netEngine.access() as unknown as {
    clients: Map<NodeId, { channel: Channel; connection: unknown }>
    hosts: Map<NodeId, { channel: Channel }>
  }

function crashOnce(on: Computer, step: string): () => boolean {
  let hit = false
  on.mms.netEngine.pairingCrash = (at) => at === step && !hit && (hit = true)
  return () => hit
}

/**
 * `owner` shows a code and `caller` joins one way: `owner` lets `caller` in and does not use it. Answers each one's
 * id for the other once the exchange is up (the owner's row offers "Use <caller> from here…").
 */
async function oneWay(fabric: Fabric, owner: Computer, caller: Computer, options: { exchange?: boolean } = {}) {
  const invite = await owner.dispatch('netEngine.invite', { way: 'lan' }, true)
  const stop = approveAll(owner)
  let joined: { node: NodeId }
  try {
    joined = await caller.dispatch('netEngine.join', { ticket: invite.uri, back: false }, true)
  } finally {
    stop()
  }
  const callerOnOwner = await eventually(() => {
    const row = rowFor(owner, caller)
    expect(row?.state).toBe('connected')
    return row!.localId
  })
  await fabric.connect(caller, joined.node)
  // The caller's exchange is on its client's current connection, and the owner holds it open: one opened on the
  // pairing's first connection is replaced once the caller's client moves. An app without the feature opens none.
  if (options.exchange !== false) await eventually(() => {
    const link = accessLinks(caller).clients.get(joined.node)
    expect(link?.channel.isOpen() && link.connection === caller.mms.netEngine.client(joined.node).connection).toBe(true)
    expect(accessLinks(owner).hosts.get(callerOnOwner)?.channel.isOpen()).toBe(true)
  })
  return { callerOnOwner, ownerOnCaller: joined.node }
}

describe('asking for the other direction of a one-way pairing', () => {
  const fabric = new Fabric()
  fabric.network.minor = 2
  fabric.network.features = [...ALL_FEATURES]
  fabric.network.bothWays = true
  afterAll(() => fabric.close(), 60_000)

  it('asks, and Allow at a level lets the asker in over the live connection', async () => {
    const owner = await computer(fabric, 'ask-owner'),
      caller = await computer(fabric, 'ask-caller')
    const { callerOnOwner, ownerOnCaller } = await oneWay(fabric, owner, caller)
    const there = () => device(owner, callerOnOwner)?.access.there
    await eventually(() => expect(there()).toEqual({ kind: 'level', level: 'none', lower: [], raise: ['view', 'work', 'full'], ask: { state: 'none' } }))
    expect(device(caller, ownerOnCaller)?.access.here).toEqual({ level: 'none', change: 'now' })

    await owner.dispatch('netEngine.access.ask', { node: callerOnOwner, level: 'work' }, true)
    expect(there()?.ask).toEqual({ state: 'waiting', level: 'work' })
    const ask = await eventually(() => {
      const asks = caller.mms.netEngine.status().accessAsks ?? []
      expect(asks).toHaveLength(1)
      return asks[0]!
    })
    const ownerName = rowFor(caller, owner)!.name
    expect(ask).toMatchObject({ node: ownerOnCaller, name: ownerName, level: 'work' })
    // Nothing is granted by the request itself.
    if (!REAL_HELPER) expect(fabric.network.holds(caller.endpoint, owner.endpoint)).toBe(false)

    // What the policy table held when the helper was asked to grant.
    let atGrant: Record<string, unknown> | undefined
    const request = caller.engine.request.bind(caller.engine)
    caller.engine.request = ((op: string, ...rest: unknown[]) => {
      if (op === 'grant.add_connected') atGrant = policyOf(caller, ownerOnCaller)
      return (request as (...args: unknown[]) => Promise<Record<string, unknown>>)(op, ...rest)
    }) as typeof caller.engine.request
    // Every connection the owner asks its helper to dial from here on.
    const dials: unknown[] = []
    const channel = (owner.engine as unknown as { channel: { request(op: string, ...rest: unknown[]): Promise<unknown> } })
      .channel
    const toHelper = channel.request.bind(channel)
    channel.request = (op, ...rest) => (op === 'dial' && dials.push(rest[0]), toHelper(op, ...rest))
    const view = accessPreset('view').fields
    await caller.dispatch(
      'netEngine.access.answer',
      { node: ownerOnCaller, request: ask.request, yes: true, access: view },
      true
    )
    expect(atGrant).toMatchObject(view)
    if (!REAL_HELPER) {
      const [granted] = sent(caller, 'grant.add_connected')
      expect(Object.keys(granted!).sort()).toEqual(['conn', 'id', 'name', 'op', 'role'])
      // View and chat: not an owner here, so no device list and no removals.
      expect(granted).toMatchObject({ name: ownerName, role: 'view' })
      expect(fabric.network.holds(caller.endpoint, owner.endpoint)).toBe(true)
    }
    expect(rowFor(caller, owner)?.state).toBe('connected')
    expect(rowFor(caller, owner)?.ways).toBeUndefined()
    expect(caller.mms.netEngine.status().accessAsks).toBeUndefined()

    // Both lists on both computers, and the owner works on the caller at the level picked there.
    await eventually(() => {
      expect(rowFor(owner, caller)?.ways).toBeUndefined()
      expect(device(owner, callerOnOwner)?.direction).toBeUndefined()
      expect(device(caller, ownerOnCaller)?.direction).toBeUndefined()
      expect(owner.mms.netEngine.online(callerOnOwner)).toBe(true)
      // It asked for more than it got: that is answered, and it can ask again.
      expect(there()).toEqual({ kind: 'level', level: 'view', lower: ['none'], raise: ['work', 'full'], ask: { state: 'none' } })
      expect(device(caller, ownerOnCaller)?.access.here).toEqual({ level: 'view', change: 'now' })
    })
    expect(await accessThere(owner, callerOnOwner)).toMatchObject({ work: false })
    expect(await accessThere(caller, ownerOnCaller)).toMatchObject({ blocked: false })
    // The owner works on the caller over the caller's own connection: it dials nothing.
    expect(dials).toEqual([])
    // Its helper knows the caller as a device to reach from now on, so a way to it can be added here too.
    if (!REAL_HELPER) {
      const address = 'tcp://100.101.7.9:47100'
      expect(fabric.network.peersOf(owner.endpoint)).toContain(caller.endpoint)
      await owner.dispatch('netEngine.address.add', { node: callerOnOwner, address }, true)
      expect(device(owner, callerOnOwner)?.addresses).toEqual([address])
    }

    // Either direction is still removed on its own: the owner stops using the caller, the caller still uses it.
    await owner.dispatch('netEngine.remove', { node: callerOnOwner, direction: 'out' }, true)
    expect(rowFor(owner, caller)).toMatchObject({ ways: 'in' })
    if (!REAL_HELPER) expect(fabric.network.holds(owner.endpoint, caller.endpoint)).toBe(true)
    expect(await accessThere(caller, ownerOnCaller)).toMatchObject({ blocked: false })
  }, 60_000)

  /** `owner` asks to use `caller`; answers the request as `caller`'s owner sees it. */
  async function asked(owner: Computer, caller: Computer, callerOnOwner: NodeId) {
    await eventually(() => expect(device(owner, callerOnOwner)?.access.there).toMatchObject({ kind: 'level', raise: ['view', 'work', 'full'] }))
    await owner.dispatch('netEngine.access.ask', { node: callerOnOwner, level: 'work' }, true)
    return eventually(() => {
      const [ask] = caller.mms.netEngine.status().accessAsks ?? []
      expect(ask).toBeTruthy()
      return ask!
    })
  }

  const allow = (on: Computer, ask: { node: NodeId; request: string }) =>
    on.dispatch('netEngine.access.answer', { node: ask.node, request: ask.request, yes: true, access: accessPreset('work').fields }, true)

  it('asks again on the next exchange when the request went with the one it was sent on', async () => {
    const owner = await computer(fabric, 'lost-owner'),
      caller = await computer(fabric, 'lost-caller')
    const { callerOnOwner } = await oneWay(fabric, owner, caller)
    // The two move to another connection just then: what was being said on this one never gets there.
    const channel = accessLinks(owner).hosts.get(callerOnOwner)!.channel
    const send = channel.send.bind(channel)
    let lost: unknown
    channel.send = (header, ...rest) => {
      if (header.t !== 'access.asks' || !header.level) return send(header, ...rest)
      lost = `${String(header.run)}.${String(header.n)}`
      channel.end()
    }
    const ask = await asked(owner, caller, callerOnOwner)
    expect(ask.request).toBe(lost)
    await allow(caller, ask)
    await eventually(() => expect(owner.mms.netEngine.online(callerOnOwner)).toBe(true))
  }, 60_000)

  it('opens the ways of the new grant before the other computer hears of it and calls', async () => {
    const owner = await computer(fabric, 'order-owner'),
      caller = await computer(fabric, 'order-caller')
    const { callerOnOwner } = await oneWay(fabric, owner, caller)
    const ask = await asked(owner, caller, callerOnOwner)
    // Opening them ends what the helper serves the device at that moment: its first call would go with it.
    let open = (): void => undefined
    const held = new Promise<void>((resolve) => (open = resolve))
    const request = caller.engine.request.bind(caller.engine)
    let opening = false
    caller.engine.request = (async (op: string, ...rest: unknown[]) => {
      if (op === 'grant.set_ways') {
        opening = true
        await held
      }
      return (request as (...args: unknown[]) => Promise<Record<string, unknown>>)(op, ...rest)
    }) as typeof caller.engine.request
    const answered = allow(caller, ask)
    await eventually(() => expect(opening).toBe(true))
    await sleep(200)
    expect(rowFor(owner, caller)?.ways).toBe('in')
    open()
    await answered
    await eventually(() => expect(owner.mms.netEngine.online(callerOnOwner)).toBe(true))
  }, 60_000)

  it('saves the level before the grant and writes the row after a stop in between', async () => {
    const owner = await computer(fabric, 'stop-owner'),
      caller = await computer(fabric, 'stop-caller')
    const { callerOnOwner, ownerOnCaller } = await oneWay(fabric, owner, caller)
    await eventually(() => expect(device(caller, ownerOnCaller)?.access.here).toEqual({ level: 'none', change: 'now' }))
    const view = accessPreset('view').fields
    // The helper's first save fails: the grant is in effect and the repeat saves it.
    fabric.network.storeFailing.set(caller.endpoint, 1)
    const stopped = crashOnce(caller, 'let-in')
    await expect(caller.dispatch('netEngine.access.let', { node: ownerOnCaller, access: view }, true)).rejects.toBeDefined()
    expect(stopped()).toBe(true)
    expect(sent(caller, 'grant.add_connected')).toHaveLength(2)
    expect(fabric.network.holds(caller.endpoint, owner.endpoint)).toBe(true)
    // The grant is not served without its row: nothing is written past the stop.
    expect(rowFor(caller, owner)).toMatchObject({ grant: '', ways: 'out' })
    caller.mms.netEngine.pairingCrash = undefined
    await fabric.restartEngine(caller)
    await eventually(() => expect(rowFor(caller, owner)?.grant).not.toBe(''))
    expect(rowFor(caller, owner)?.ways).toBeUndefined()
    expect(policyOf(caller, ownerOnCaller)).toMatchObject(view)
    await fabric.connect(caller, ownerOnCaller)
    await eventually(() => expect(owner.mms.netEngine.status().devices.find((row) => row.node === callerOnOwner)).toBeDefined())
    // The owner hears it was let in, and is served under the level saved first.
    await eventually(() => expect(rowFor(owner, caller)?.ways).toBeUndefined())
    await eventually(() => expect(owner.mms.netEngine.online(callerOnOwner)).toBe(true))
    expect(await accessThere(owner, callerOnOwner)).toMatchObject({ work: false })
  }, 60_000)

  it('offers nothing to, and sends nothing to, an app without the feature', async () => {
    const owner = await computer(fabric, 'old-owner'),
      caller = await computer(fabric, 'old-caller')
    // The owner's app is older: it says only one-way pairing.
    const ownerAccess = owner.mms.netEngine.access() as unknown as { features(): string[] }
    ownerAccess.features = () => ['one-way']
    const { callerOnOwner, ownerOnCaller } = await oneWay(fabric, owner, caller, { exchange: false })
    await sleep(300)
    expect(device(caller, ownerOnCaller)?.access.here).toEqual({ level: 'none', change: 'offline' })
    expect(() => openExchange(caller, ownerOnCaller)).toThrow()
    expect(() => openExchange(owner, callerOnOwner)).toThrow()
    await expect(
      caller.dispatch('netEngine.access.let', { node: ownerOnCaller, access: accessPreset('work').fields }, true)
    ).rejects.toThrow()
    expect(sent(caller, 'grant.add_connected')).toEqual([])

    // The other way round: the caller's app is older, so the owner's row offers no ask.
    const owner2 = await computer(fabric, 'old-owner2'),
      caller2 = await computer(fabric, 'old-caller2')
    const callerAccess = caller2.mms.netEngine.access() as unknown as { features(): string[]; ensure(node: NodeId): void }
    callerAccess.features = () => ['one-way']
    // It opens no exchange either.
    callerAccess.ensure = () => undefined
    const pair = await oneWay(fabric, owner2, caller2, { exchange: false })
    await sleep(300)
    expect(device(owner2, pair.callerOnOwner)?.access.there).toEqual({ kind: 'offline', last: 'none', ask: { state: 'none' } })
    await expect(owner2.dispatch('netEngine.access.ask', { node: pair.callerOnOwner, level: 'work' }, true)).rejects.toThrow()
  }, 60_000)
})
