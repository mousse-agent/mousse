/**
 * A paired device is in one clear state on both computers: each side hears how the other one ended a direction or the
 * whole pairing, keeps it across restarts, and nothing it hears ever grants anything.
 */
import { afterAll, describe, expect, it, vi } from 'vitest'
import type { NodeId } from '../../src/shared/net'
import { accessPreset } from '../../src/shared/net/accessPresets'
import { linkState } from '../../src/shared/netEngine/deviceState'
import type { HeardAccess } from '../../src/mms/netEngine/accessHeard'
import type { Channel } from '../../src/mms/netEngine/session/transport'
import type { EngineSessions } from '../../src/mms/netEngine/sessions'
import { type Fabric, eventually, type Computer } from './checks/harness'
import { computer, device, fabricOf, leavesUnused, peersOf, sleep, stopsLettingIn, stored } from './linkStateKit'

vi.hoisted(() => {
  Object.assign(process.env, {
    MOUSSE_NET_ENGINE_PAIRING_RETRY_MS: '150',
    MOUSSE_NET_ENGINE_ROW_STUCK_MS: '300'
  })
})

/** `on` lists nothing of `node` and says once that it was removed there. */
const ended = (on: Computer, node: NodeId) => {
  expect(device(on, node)).toBeUndefined()
  expect(on.mms.netEngine.status().ended).toMatchObject([{ node, why: 'removed_there' }])
}

/** `caller` uses `owner` and does not let it in. */
async function oneWay(fabric: Fabric, owner: Computer, caller: Computer) {
  const { callerOnOwner, ownerOnCaller } = await fabric.pair(owner, caller, { back: false })
  await fabric.connect(caller, ownerOnCaller)
  return { callerOnOwner, ownerOnCaller }
}

/** The `access.*` exchange `on` has with `node`: opened by it (`clients`), or by the other one (`hosts`). */
const exchange = (on: Computer, side: 'clients' | 'hosts', node: NodeId) =>
  (on.mms.netEngine.access() as unknown as Record<typeof side, Map<NodeId, { channel: Channel }>>)[side].get(node)?.channel

/** `on` uses nothing of `node` and may ask its owner for any level. */
const mayAsk = (on: Computer, node: NodeId) =>
  expect(device(on, node)?.access.there).toEqual({
    kind: 'level',
    level: 'none',
    lower: [],
    raise: ['view', 'work', 'full'],
    ask: { state: 'none' }
  })

describe('both sides know how a pairing ended', () => {
  const fabric = fabricOf()
  afterAll(() => fabric.close(), 60_000)

  it('takes a device that removed this computer off the list, and says so across a restart until it is dismissed', async () => {
    const owner = await computer(fabric, 'kept-owner'),
      caller = await computer(fabric, 'kept-caller')
    fabric.network.ways.set(owner.endpoint, [{ way: 'tailnet', state: 'ready', routes: ['tcp://100.101.7.9:47100'] }])
    const { callerOnOwner, ownerOnCaller } = await fabric.pair(owner, caller)
    await eventually(() => expect(stored(caller, ownerOnCaller)?.reach?.addresses).toEqual(['tcp://100.101.7.9:47100']))
    await owner.dispatch('netEngine.remove', { node: callerOnOwner }, true)
    await eventually(() => ended(caller, ownerOnCaller))
    // Where it could be reached goes with the pairing: the next one hears it again.
    await eventually(() => expect(stored(caller, ownerOnCaller)).toMatchObject({ state: 'ended' }))
    expect(stored(caller, ownerOnCaller)).not.toHaveProperty('reach')
    expect(stored(caller, ownerOnCaller)).not.toHaveProperty('addresses')
    await fabric.away(owner)
    await fabric.restartEngine(caller)
    ended(caller, ownerOnCaller)
    expect(caller.mms.netEngine.status().ended![0]).toMatchObject({ name: 'kept-owner computer', at: expect.any(Number) })
    await caller.dispatch('netEngine.ended.dismiss', { node: ownerOnCaller }, true)
    expect(caller.mms.netEngine.status().ended ?? []).toEqual([])
    await fabric.restartEngine(caller)
    expect(caller.mms.netEngine.status().ended ?? []).toEqual([])
  }, 60_000)

  it('brings the same row back once paired again, with its access and nickname, and one row on each side', async () => {
    const owner = await computer(fabric, 'again-owner'),
      caller = await computer(fabric, 'again-caller')
    const first = await fabric.pair(owner, caller)
    caller.mms.net.runtime().policy.set(first.ownerOnCaller, { terminal: true, maxPermissionMode: 'full' })
    await owner.dispatch('netEngine.remove', { node: first.callerOnOwner }, true)
    await eventually(() => ended(caller, first.ownerOnCaller))
    const again = await fabric.pair(owner, caller)
    expect(again.ownerOnCaller).toBe(first.ownerOnCaller)
    expect(caller.mms.netEngine.status().ended ?? []).toEqual([])
    expect(caller.mms.net.runtime().policy.get(again.ownerOnCaller)).toMatchObject({ terminal: true, maxPermissionMode: 'full' })
    expect(device(caller, again.ownerOnCaller)).toMatchObject({ state: 'connected' })
    expect(device(caller, again.ownerOnCaller)?.notAccepted).toBeUndefined()
    expect(caller.mms.netEngine.status().devices).toHaveLength(1)
    expect(owner.mms.netEngine.status().devices).toHaveLength(1)
  }, 60_000)

  it('drops the direction the other computer ended, on each side, and can ask for it again', async () => {
    const owner = await computer(fabric, 'in-owner'),
      caller = await computer(fabric, 'in-caller')
    const { callerOnOwner, ownerOnCaller } = await fabric.pair(owner, caller)
    // The owner stops letting the caller in, and still uses it.
    await stopsLettingIn(owner, callerOnOwner)
    await eventually(() => expect(device(caller, ownerOnCaller)?.direction).toBe('in'))
    await fabric.connect(owner, callerOnOwner)
    await eventually(() => {
      expect(linkState(device(caller, ownerOnCaller)!).kind).toBe('connected')
      expect(linkState(device(owner, callerOnOwner)!).kind).toBe('connected')
      mayAsk(caller, ownerOnCaller)
      expect(device(owner, callerOnOwner)?.access.here).toEqual({ level: 'none', change: 'now' })
    })
    expect(device(caller, ownerOnCaller)?.notAccepted).toBeUndefined()
    // Its helper no longer holds a peer it would dial.
    await eventually(() => expect(fabric.network.peersOf(caller.endpoint)).not.toContain(owner.endpoint))
    await fabric.restartEngine(caller)
    expect(device(caller, ownerOnCaller)?.direction).toBe('in')
  }, 60_000)

  it('reads a device that does not use this computer as healthy, and says so on its access here', async () => {
    const owner = await computer(fabric, 'out-owner'),
      caller = await computer(fabric, 'out-caller')
    const { callerOnOwner, ownerOnCaller } = await fabric.pair(owner, caller)
    leavesUnused(owner, callerOnOwner)
    await eventually(() => expect(stored(caller, ownerOnCaller)?.inUnused).toBe(true))
    // Said once it lasts: a computer just let in is about to use this one.
    expect(device(caller, ownerOnCaller)?.access.here).toEqual({ level: 'work', change: 'now' })
    // Its access here is kept, and the missing connection is nothing wrong, however long it lasts.
    expect(stored(caller, ownerOnCaller)?.grant).not.toBe('')
    await sleep(600)
    expect(device(caller, ownerOnCaller)?.access.here).toEqual({ level: 'work', change: 'now', unused: true })
    expect(device(caller, ownerOnCaller)?.unreachable).toBeUndefined()
    expect(linkState(device(caller, ownerOnCaller)!).kind).toBe('connected')
    await fabric.restartEngine(caller)
    expect(stored(caller, ownerOnCaller)?.inUnused).toBe(true)
  }, 60_000)

  it('uses a computer that lets it in by itself, also one it was left not using, with nobody asked on either', async () => {
    const owner = await computer(fabric, 'reuse-owner'),
      caller = await computer(fabric, 'reuse-caller')
    const { callerOnOwner, ownerOnCaller } = await fabric.pair(owner, caller)
    leavesUnused(owner, callerOnOwner)
    await eventually(() => {
      expect(stored(caller, ownerOnCaller)?.inUnused).toBe(true)
      mayAsk(owner, callerOnOwner)
    })
    await fabric.restartEngine(owner)
    await fabric.connect(caller, ownerOnCaller)
    await eventually(() => {
      expect(device(owner, callerOnOwner)?.direction).toBeUndefined()
      expect(device(owner, callerOnOwner)?.access.there).toMatchObject({ level: 'work', ask: { state: 'none' } })
      expect(stored(caller, ownerOnCaller)?.inUnused).toBeUndefined()
      expect(device(caller, ownerOnCaller)?.access.here).toEqual({ level: 'work', change: 'now' })
    })
    expect(caller.mms.netEngine.status().accessAsks).toBeUndefined()
  }, 60_000)

  it('uses the other one again where each owner had stopped that in an earlier version, though neither called', async () => {
    const one = await computer(fabric, 'both-stopped-one'),
      two = await computer(fabric, 'both-stopped-two')
    const { callerOnOwner: twoOnOne, ownerOnCaller: oneOnTwo } = await fabric.pair(one, two)
    for (const [on, node, other] of [[one, twoOnOne, two], [two, oneOnTwo, one]] as const) {
      leavesUnused(on, node)
      peersOf(on).update(node, { stoppedUsing: true })
      fabric.network.forget(on.endpoint, other.endpoint)
    }
    await fabric.away(two)
    await fabric.restartEngine(one)
    await eventually(() => expect(stored(one, twoOnOne)).not.toHaveProperty('ways'))
    expect(stored(one, twoOnOne)).not.toHaveProperty('stoppedUsing')
    expect(fabric.network.peersOf(one.endpoint)).toContain(two.endpoint)
    await fabric.back(two)
    await eventually(() => expect(stored(two, oneOnTwo)).not.toHaveProperty('ways'))
    await fabric.connect(two, oneOnTwo)
    await fabric.connect(one, twoOnOne)
    await eventually(() => {
      for (const [on, node] of [[one, twoOnOne], [two, oneOnTwo]] as const) {
        expect(device(on, node)?.direction).toBeUndefined()
        expect(device(on, node)?.access).toMatchObject({ there: { level: 'work' }, here: { level: 'work' } })
      }
    })
    expect([one, two].flatMap((on) => on.mms.netEngine.status().accessAsks ?? [])).toEqual([])
  }, 60_000)

  it('tells a computer that is only let in that the pairing ended', async () => {
    const owner = await computer(fabric, 'told-owner'),
      caller = await computer(fabric, 'told-caller')
    const { callerOnOwner, ownerOnCaller } = await oneWay(fabric, owner, caller)
    await eventually(() => mayAsk(owner, callerOnOwner))
    // The caller only uses the owner: with its Remove, nothing on the owner's side would ever fail.
    await caller.dispatch('netEngine.remove', { node: ownerOnCaller }, true)
    await eventually(() => ended(owner, callerOnOwner))
  }, 60_000)

  it('tells a computer it was removed also after their exchange was cut on a connection that stayed up', async () => {
    const owner = await computer(fabric, 'cut-owner'),
      caller = await computer(fabric, 'cut-caller')
    const { callerOnOwner, ownerOnCaller } = await oneWay(fabric, owner, caller)
    // Which of the open connections is in use may still change (the one that paired them joins a second later): none is
    // opened for a cut.
    const before = [...fabric.network.conns]
    // More than once: each cut is recovered from.
    for (let cut = 0; cut < 2; cut++) {
      const now = () => [exchange(caller, 'clients', ownerOnCaller), exchange(owner, 'hosts', callerOnOwner)]
      const were = now()
      fabric.network.cutCalls(owner.endpoint, caller.endpoint)
      // Its caller opens the exchange again a moment later.
      await eventually(() => now().forEach((one, i) => expect(one !== were[i] && one?.isOpen()).toBe(true)))
    }
    expect([...fabric.network.conns].filter((conn) => !before.includes(conn))).toHaveLength(0)
    expect(caller.mms.netEngine.online(ownerOnCaller)).toBe(true)
    await owner.dispatch('netEngine.remove', { node: callerOnOwner }, true)
    await eventually(() => ended(caller, ownerOnCaller))
  }, 60_000)

  it('removes a device that only uses this computer whole when it is let in no more', async () => {
    const owner = await computer(fabric, 'whole-owner')
    const caller = await computer(fabric, 'whole-caller')
    const { callerOnOwner, ownerOnCaller } = await oneWay(fabric, owner, caller)
    // It is told over its own connection: this computer has none to it.
    await eventually(() => mayAsk(owner, callerOnOwner))
    await stopsLettingIn(owner, callerOnOwner)
    expect(device(owner, callerOnOwner)).toBeUndefined()
    expect(owner.mms.netEngine.status().ended ?? []).toEqual([])
    await eventually(() => ended(caller, ownerOnCaller))
  }, 60_000)

  it('removes a device of the networking before this one with the same Remove', async () => {
    const owner = await computer(fabric, 'old-owner')
    const net = (owner.mms.netEngine as unknown as { options: { net: { request(method: string, params: unknown): Promise<unknown> } } }).options.net
    const asked = vi.spyOn(net, 'request').mockResolvedValue({})
    try {
      await owner.dispatch('netEngine.remove', { node: 'nod_' + '2'.repeat(26) }, true)
      expect(asked).toHaveBeenCalledWith('bridge.revoke', { node: 'nod_' + '2'.repeat(26) })
    } finally {
      asked.mockRestore()
    }
  }, 60_000)

  it.each(['pairing_failed', 'a_code_nobody_knows'])('says what went wrong in a sentence, not as "%s"', async (code) => {
    const owner = await computer(fabric, `says-${code.length}`)
    owner.fake!.refuse('invite.create', code)
    const error = await owner.dispatch('netEngine.invite', { way: 'lan' }, true).then(() => undefined, (e: Error) => e)
    expect(error?.message).toMatch(/^\S+ \S+/)
    expect(error?.message).not.toContain('_')
  }, 60_000)

  it('reads what it may do there again when the connection it was said over gives way to another', async () => {
    const owner = await computer(fabric, 'standby-owner'),
      caller = await computer(fabric, 'standby-caller')
    const { callerOnOwner, ownerOnCaller } = await oneWay(fabric, owner, caller)
    const level = () => (device(caller, ownerOnCaller)?.access.there as { level?: string } | undefined)?.level
    await eventually(() => expect(level()).toBe('work'))
    const { started, accessHeard } = caller.mms.netEngine as unknown as {
      started: { sessions: EngineSessions }
      accessHeard: HeardAccess
    }
    const inUse = () => Number(started.sessions.client(ownerOnCaller).connection.id)
    // The caller moves to a new connection, and the one before stays to fall back on. From here on it hears nothing of
    // a change, so only the move back can make it read again.
    vi.spyOn(accessHeard, 'changedThere').mockResolvedValue({ state: 'not_connected' })
    const before = inUse()
    fabric.network.dial(caller.fake!, owner.endpoint)
    await eventually(() => {
      expect(inUse()).not.toBe(before)
      expect(accessHeard.of(ownerOnCaller)?.fresh).toBe(true)
    })
    // Both in one turn: a move or a read in between would show the new level before the cut.
    owner.mms.net.runtime().policy.set(callerOnOwner, accessPreset('view').fields)
    expect(level()).toBe('work')
    fabric.network.cutOne(caller.endpoint, inUse())
    await eventually(() => expect(level()).toBe('view'))
    expect(caller.mms.netEngine.online(ownerOnCaller)).toBe(true)
  }, 60_000)

  it('never grants or starts using anything on what a message says', async () => {
    const owner = await computer(fabric, 'lie-owner'),
      caller = await computer(fabric, 'lie-caller')
    const { callerOnOwner, ownerOnCaller } = await oneWay(fabric, owner, caller)
    const access = caller.mms.netEngine.access()
    for (const header of [
      { t: 'access.state', granted: true, uses: true },
      { t: 'access.state', granted: true, uses: false },
      // Not exactly the message: it changes nothing.
      { t: 'access.state', granted: false },
      { t: 'access.state', granted: false, uses: true, role: 'owner' },
      { t: 'access.state', granted: 'no', uses: true }
    ])
      access.receive(ownerOnCaller, header)
    await sleep(200)
    expect(fabric.network.holds(caller.endpoint, owner.endpoint)).toBe(false)
    expect(stored(caller, ownerOnCaller)).toMatchObject({ ways: 'out', grant: '' })
    expect(device(caller, ownerOnCaller)?.notAccepted).toBeUndefined()
    // The owner never used the caller, and a claim that it may does not start it.
    owner.mms.netEngine.access().receive(callerOnOwner, { t: 'access.state', granted: true, uses: true })
    await sleep(200)
    expect(stored(owner, callerOnOwner)?.ways).toBe('in')
  }, 60_000)
})
