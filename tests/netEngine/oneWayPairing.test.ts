/**
 * The pairing flow over a 1.2 helper: Connect with "Also let" unticked pairs one way, the level picked in Allow is
 * saved before the device is let in, each new operation is sent only when the helper lists its feature, and Remove
 * on one of a pairing's two rows ends only that direction.
 */
import { afterAll, describe, expect, it, vi } from 'vitest'
import { Channel } from '../../src/mms/netEngine/session/transport'
import { EngineClient } from '../../src/mms/netEngine/session/client'
import { newId, type NodeId } from '../../src/shared/net'
import { accessPreset } from '../../src/shared/net/accessPresets'
import { Fabric, approveAll, eventually, rowFor, type Computer } from './checks/harness'

const ALL_FEATURES = ['invite-way', 'route-readiness', 'join-probe', 'grant-revoke-local', 'grant-roles', 'grant-add-connected']

let made = 0

/** A computer with a LAN address of its own, as a 1.1 or later helper needs to be dialled. */
function computer(fabric: Fabric, name: string): Promise<Computer> {
  const identity = Buffer.from(`endpoint-${name}`).toString('hex')
  fabric.network.routes.set(identity, [`tcp://192.168.62.${++made}:47100`])
  fabric.network.ports.set(identity, 47100)
  return fabric.computer(name)
}

function device(on: Computer, node: NodeId) {
  return on.mms.netEngine.status().devices.find((row) => row.node === node)
}

/** What `caller` may do on the computer it knows as `node`, as that computer answers it. */
function accessThere(caller: Computer, node: NodeId) {
  return caller.mms.netEngine.client(node).rpc('bridge.access.mine', {}, { id: newId('rpc'), deadlineMs: 10_000 }) as Promise<
    Record<string, unknown>
  >
}

/** The helper requests an app sent, by operation. */
function sent(computer: Computer, op: string): Array<Record<string, unknown>> {
  return (computer.fake?.requests ?? []).filter((message) => message.op === op)
}

async function joinOneWay(owner: Computer, caller: Computer, approve?: (request: string) => Promise<void>) {
  const invite = await owner.dispatch('netEngine.invite', {}, true)
  let stop = (): void => undefined
  if (approve) {
    const answered = new Set<string>()
    const timer = setInterval(() => {
      for (const { request } of owner.mms.netEngine.status().approvals)
        if (!answered.has(request)) {
          answered.add(request)
          void approve(request).catch(() => undefined)
        }
    }, 10)
    stop = () => clearInterval(timer)
  } else stop = approveAll(owner)
  try {
    return (await caller.dispatch('netEngine.join', { ticket: invite.uri, back: false }, true)) as { node: NodeId }
  } finally {
    stop()
  }
}

/** The access `on` saved for `node`, if it saved one. */
function policyOf(on: Computer, node: NodeId): Record<string, unknown> | undefined {
  return (
    on.mms.netEngine as unknown as { started: { rt: { policy: { list(): Array<Record<string, unknown>> } } } }
  ).started.rt.policy
    .list()
    .find((policy) => policy.node === node)
}

/** `caller` opens `owner`'s Send link and types the code `owner` shows; `back` is Connect's "Also let". */
async function joinLink(
  owner: Computer,
  caller: Computer,
  link: { invitation: string; uri: string },
  back: boolean
): Promise<{ node: NodeId }> {
  const joined = caller.dispatch('netEngine.join', { ticket: link.uri, arrival: 'link', back }, true)
  await eventually(() =>
    expect(caller.mms.netEngine.status().joins?.find((join) => join.invitation === link.invitation)?.needsCode).toBe(
      true
    )
  )
  const code = owner.mms.netEngine.pairing().inviteShare(link.invitation).code
  await caller.dispatch('netEngine.join.code', { invitation: link.invitation, code }, true)
  return joined
}

/** Stops `on` once at `step`, as a crash would; answers whether it stopped there. */
function crashOnce(on: Computer, step: string): () => boolean {
  let hit = false
  on.mms.netEngine.pairingCrash = (at) => at === step && !hit && (hit = true)
  return () => hit
}

describe('pairing one way', () => {
  const fabric = new Fabric()
  fabric.network.minor = 2
  fabric.network.features = [...ALL_FEATURES]
  afterAll(() => fabric.close(), 60_000)

  it.each([true, false])('recognizes a phone hello and applies the bot choice %s only once', async (enabled) => {
    const owner = await computer(fabric, `phone-owner-${enabled}`)
    const caller = await computer(fabric, `phone-caller-${enabled}`)
    const bots = owner.mms.personalBots!
    vi.spyOn(bots, 'enqueueChat').mockResolvedValue(undefined as never)
    for (const name of ['One', 'Two']) {
      await bots.service.create({
        look: { colour: 'teal', accessory: 'cap' },
        name,
        description: name,
        clientRequestId: `phone-bot-${name}`
      })
    }
    const ids = bots.botIds()
    expect(ids.length).toBeGreaterThanOrEqual(2)
    const hello = vi.spyOn(EngineClient.prototype, 'hello').mockImplementation(async function (this: EngineClient, name) {
      const reply = await (this as unknown as { exchange: (...args: unknown[]) => Promise<{ header: Record<string, unknown> }> }).exchange(
        'mousse.hello',
        { t: 'hello', proto: 1, name, deviceKind: 'phone', features: ['one-way', 'access-ask'] },
        [],
        { deadlineMs: 10_000, until: 'hello', keepOpen: true }
      )
      return { name: String(reply.header.name ?? ''), features: [] }
    })
    try {
      const { node: host } = await joinOneWay(owner, caller)
      await fabric.connect(caller, host)
      const node = rowFor(owner, caller)!.localId
      const client = caller.mms.netEngine.client(host)
      const call = (method: string, params: unknown) => client.rpc(method, params, { id: newId('rpc'), deadlineMs: 10_000 })
      expect(device(owner, node)).toMatchObject({ direction: 'in', deviceKind: 'phone', phoneBotsPending: true })
      expect(device(owner, node)?.other).toBeUndefined()
      // The phone descriptor leaves the saved Work policy intact.
      const limit = () => owner.mms.net.runtime().policy.get(node)
      expect(limit()).toMatchObject({ maxPermissionMode: 'accept_edits', terminal: false, editor: false, agentReach: 'launched' })
      expect(owner.mms.peers.computers()?.map((computer) => computer.node)).not.toContain(node)
      expect((await owner.mms.peers.nodes()).nodes.find((row) => row.node === node)?.kind).toBe('phone')
      await expect(client.pairback({ routes: [] }, 5_000)).rejects.toMatchObject({ code: 'bad_request' })
      await expect(call('bridge.bots.open', {})).rejects.toMatchObject({ details: { reason: 'bots_off' } })
      await owner.dispatch('netEngine.phoneBots.set', { node, yes: enabled }, true)
      for (const id of ids) {
        const access = owner.mms.botDeviceAccess.get(id).access
        expect(access.mode === 'chosen' && access.nodes.includes(node)).toBe(enabled)
      }
      if (enabled) {
        await expect(call('bridge.bot.open', { botId: ids[0] })).resolves.toMatchObject({ kind: 'bot' })
        const watch = new Channel(client.connection.open('mousse.hello'))
        const changes: string[] = []
        watch.onMessage(({ header }) => changes.push(header.t))
        watch.send({ t: 'access.watch' })
        await eventually(() => expect(changes).toEqual(['access.changed']))
        owner.mms.botDeviceAccess.set(ids[0]!, { mode: 'this_computer' })
        await eventually(() => expect(changes).toEqual(['access.changed', 'access.changed']))
        await owner.dispatch('bridge.policy', { node, maxPermissionMode: 'ask' }, true)
        await eventually(() => expect(changes).toEqual(['access.changed', 'access.changed', 'access.changed']))
        watch.end()
      }
      await expect(call('bridge.bot.open', { botId: ids[0] })).rejects.toMatchObject({
        code: 'stream_unknown',
        details: { reason: 'bot_unavailable' }
      })
      await expect(owner.dispatch('netEngine.phoneBots.set', { node, yes: true }, true)).rejects.toThrow()
      // The saved limit still applies when the phone says hello after restart.
      await owner.dispatch('bridge.policy', { node, maxPermissionMode: 'accept_edits' }, true)
      await fabric.restartEngine(owner)
      await fabric.connect(caller, host)
      expect(limit().maxPermissionMode).toBe('accept_edits')
      expect(device(owner, node)).toMatchObject({ direction: 'in', deviceKind: 'phone' })
      expect(device(owner, node)?.phoneBotsPending).toBeUndefined()
      expect(owner.mms.botDeviceAccess.get(ids[0]!).access).toEqual({ mode: 'this_computer' })
      expect(sent(owner, 'peer.add')).toEqual([])
    } finally {
      hello.mockRestore()
    }
  }, 60_000)

  /** The caller's app says it is a phone in its hello. */
  const phoneHello = () =>
    vi.spyOn(EngineClient.prototype, 'hello').mockImplementation(async function (this: EngineClient, name) {
      const reply = await (this as unknown as { exchange: (...args: unknown[]) => Promise<{ header: Record<string, unknown> }> }).exchange(
        'mousse.hello',
        { t: 'hello', proto: 1, name, deviceKind: 'phone', features: ['one-way', 'access-ask'] },
        [],
        { deadlineMs: 10_000, until: 'hello', keepOpen: true }
      )
      return { name: String(reply.header.name ?? ''), features: [] }
    })

  it('saves the level picked in Allow before the grant, under the id the row takes', async () => {
    const owner = await computer(fabric, 'level-owner'),
      caller = await computer(fabric, 'level-caller')
    const view = accessPreset('view').fields
    const policies = () =>
      (
        owner.mms.netEngine as unknown as { started: { rt: { policy: { list(): Array<Record<string, unknown>> } } } }
      ).started.rt.policy.list()
    // What the policy table held when the helper was told Yes.
    let atAnswer: Array<Record<string, unknown>> | undefined
    const request = owner.engine.request.bind(owner.engine)
    owner.engine.request = ((op: string, ...rest: unknown[]) => {
      if (op === 'approval.answer') atAnswer = policies()
      return (request as (...args: unknown[]) => Promise<Record<string, unknown>>)(op, ...rest)
    }) as typeof owner.engine.request
    const { node: ownerOnCaller } = await joinOneWay(owner, caller, (answer) =>
      owner.dispatch('netEngine.approve', { request: answer, yes: true, access: view }, true)
    )
    const onOwner = await eventually(() => {
      const row = rowFor(owner, caller)
      expect(row?.state).toBe('connected')
      return row!
    })
    const saved = atAnswer?.find((policy) => policy.node === onOwner.localId)
    expect(saved).toMatchObject(view)
    // The joiner is served under that level from its first call.
    await eventually(() => expect(caller.mms.netEngine.online(ownerOnCaller)).toBe(true))
    expect(await accessThere(caller, ownerOnCaller)).toMatchObject({ work: false })
  }, 60_000)

  it('removes one direction of a two-way pairing and keeps the other', async () => {
    const owner = await computer(fabric, 'split-owner'),
      caller = await computer(fabric, 'split-caller')
    const { callerOnOwner, ownerOnCaller } = await fabric.pair(owner, caller)

    // On the owner, the caller stops using it: the caller's grant goes; the owner still uses the caller.
    await owner.dispatch('netEngine.remove', { node: callerOnOwner, direction: 'in' }, true)
    expect(fabric.network.holds(owner.endpoint, caller.endpoint)).toBe(false)
    expect(sent(owner, 'grant.revoke_local')).toHaveLength(1)
    expect(sent(owner, 'grant.remove')).toEqual([])
    expect(rowFor(owner, caller)).toMatchObject({ state: 'connected', grant: '', ways: 'out' })
    expect(device(owner, callerOnOwner)?.direction).toBe('out')
    await fabric.connect(owner, callerOnOwner)
    expect(await accessThere(owner, callerOnOwner)).toMatchObject({ blocked: false })

    // On the caller, it stops using the owner: its peer record goes; the owner still uses it.
    await caller.dispatch('netEngine.remove', { node: ownerOnCaller, direction: 'out' }, true)
    expect(fabric.network.peersOf(caller.endpoint)).not.toContain(owner.endpoint)
    expect(fabric.network.holds(caller.endpoint, owner.endpoint)).toBe(true)
    expect(rowFor(caller, owner)).toMatchObject({ state: 'connected', ways: 'in' })
    expect(device(caller, ownerOnCaller)?.direction).toBe('in')
  }, 60_000)

  it('keeps a Send link joined one way one way when the joiner restarts mid-join', async () => {
    const owner = await computer(fabric, 'link-stop-owner'),
      caller = await computer(fabric, 'link-stop-caller')
    const link = await owner.dispatch('netEngine.invite', { kind: 'link' }, true)
    // The join answered PAIRED and the app stopped before writing it: the restart reads the saved link back.
    const stopped = crashOnce(caller, 'join-replied')
    await joinLink(owner, caller, link, false).catch(() => undefined)
    expect(stopped()).toBe(true)
    caller.mms.netEngine.pairingCrash = undefined
    await fabric.restartEngine(caller)
    await eventually(() => expect(rowFor(caller, owner)).toMatchObject({ state: 'connected', grant: '', ways: 'out' }))
    expect(fabric.network.holds(caller.endpoint, owner.endpoint)).toBe(false)
    expect(sent(caller, 'grant.add')).toEqual([])
  }, 60_000)

  it('keeps the level picked at Allow when writing the row fails, for the next start to use', async () => {
    const owner = await computer(fabric, 'insert-owner'),
      caller = await computer(fabric, 'insert-caller')
    const view = accessPreset('view').fields
    const peers = (owner.mms.netEngine as unknown as { started: { peers: { add: (...args: any[]) => unknown } } })
      .started.peers
    const add = peers.add.bind(peers)
    let failed = false
    peers.add = (row: { ways?: string }, ...rest: unknown[]) => {
      if (!failed && row.ways === 'in') {
        failed = true
        throw new Error('disk full')
      }
      return add(row, ...rest)
    }
    const { node: ownerOnCaller } = await joinOneWay(owner, caller, (request) =>
      owner.dispatch('netEngine.approve', { request, yes: true, access: view }, true)
    )
    await eventually(() => expect(failed).toBe(true))
    expect(rowFor(owner, caller)).toBeUndefined()
    await fabric.restartEngine(owner)
    const onOwner = await eventually(() => {
      const row = rowFor(owner, caller)
      expect(row?.state).toBe('connected')
      return row!
    })
    expect(policyOf(owner, onOwner.localId)).toMatchObject(view)
    await fabric.connect(caller, ownerOnCaller)
    expect(await accessThere(caller, ownerOnCaller)).toMatchObject({ work: false })
  }, 60_000)

  it('answers an older Mousse’s pairback without using it from here', async () => {
    const owner = await computer(fabric, 'older-owner'),
      caller = await computer(fabric, 'older-caller')
    // An app from before one-way pairing: its hello says no features, and it always pairs back.
    const hello = vi.spyOn(EngineClient.prototype, 'hello').mockImplementation(async function (
      this: EngineClient,
      name: string
    ) {
      const reply = await (this as unknown as { exchange: (...args: unknown[]) => Promise<{ header: { name?: unknown } }> }).exchange(
        'mousse.hello',
        { t: 'hello', proto: 1, name, deviceKind: 'tablet' },
        [],
        { deadlineMs: 10_000, until: 'hello', keepOpen: true }
      )
      return { name: String(reply.header.name ?? ''), features: [] }
    })
    try {
      const invite = await owner.dispatch('netEngine.invite', {}, true)
      const stop = approveAll(owner)
      try {
        await caller.dispatch('netEngine.join', { ticket: invite.uri, back: true }, true)
      } finally {
        stop()
      }
      // Its pairback was answered: its ceremony ends.
      await eventually(() => expect(rowFor(caller, owner)?.state).toBe('connected'))
      const onOwner = rowFor(owner, caller)!
      expect(onOwner).toMatchObject({ state: 'connected', ways: 'in' })
      expect(sent(owner, 'peer.add')).toEqual([])
      expect(sent(owner, 'dial').filter((message) => message.identity === caller.endpoint)).toEqual([])
      expect(device(owner, onOwner.localId)).toMatchObject({ direction: 'in', olderApp: true })
      expect(device(owner, onOwner.localId)?.deviceKind).toBeUndefined()
      // A device that does not say it is a phone stays at the default for computers.
      expect(owner.mms.net.runtime().policy.get(onOwner.localId).maxPermissionMode).toBe('accept_edits')
    } finally {
      hello.mockRestore()
    }
  }, 60_000)
})

describe('a 1.2 operation is sent only when the helper lists its feature', () => {
  const fabric = new Fabric()
  fabric.network.minor = 2
  // Roles only, so its devices can be let in below Full control.
  fabric.network.features = ['grant-roles']
  afterAll(() => fabric.close(), 60_000)

  it('refuses the way picker, the link check and removing one direction, and sends the helper nothing new', async () => {
    const owner = await computer(fabric, 'old-owner'),
      caller = await computer(fabric, 'old-caller')
    expect(owner.mms.netEngine.status().features).toEqual(['grant-roles'])
    await expect(owner.dispatch('netEngine.routes.available', {}, true)).rejects.toMatchObject({
      details: { reason: 'not_supported' }
    })
    await expect(owner.dispatch('netEngine.invite', { way: 'lan' }, true)).rejects.toMatchObject({
      details: { reason: 'not_supported' }
    })
    const invite = await owner.dispatch('netEngine.invite', {}, true)
    await expect(caller.dispatch('netEngine.join.check', { ticket: invite.uri }, true)).rejects.toMatchObject({
      details: { reason: 'not_supported' }
    })
    await expect(caller.dispatch('netEngine.join.probe', { ticket: invite.uri }, true)).rejects.toMatchObject({
      details: { reason: 'not_supported' }
    })
    expect(sent(owner, 'invite.create').some((message) => 'way' in message)).toBe(false)
    for (const op of ['routes.available', 'join.check', 'join.probe'])
      expect([...sent(owner, op), ...sent(caller, op)]).toEqual([])

    const { callerOnOwner } = await fabric.pair(owner, caller)
    await expect(owner.dispatch('netEngine.remove', { node: callerOnOwner, direction: 'in' }, true)).rejects.toMatchObject({
      details: { reason: 'not_supported' }
    })
    expect(sent(owner, 'grant.revoke_local')).toEqual([])
    // Nothing changed: still both ways.
    expect(rowFor(owner, caller)?.ways).toBeUndefined()
    expect(fabric.network.holds(owner.endpoint, caller.endpoint)).toBe(true)
  }, 60_000)
})
