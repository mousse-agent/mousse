import { afterEach, describe, expect, it, vi } from 'vitest'
import { PhoneGroupRoutes, type PhoneGroupPeer } from '../../../../src/mms/bridge/routed/phoneGroups'
import { DomainRpcError } from '../../../../src/mms/protocol/domainRegistry'
import { PHONE_GROUP_METHODS } from '../../../../src/shared/bridge/phoneGroups'
import { ROUTED_METHODS, routedNetMethod, routedVersions, type RoutedReply } from '../../../../src/shared/bridge/routed'
import { GROUP_PERMISSION_METHODS } from '../../../../src/shared/groupPermissions'
import { newId, type NodeId } from '../../../../src/shared/net'
import { REACHABLE, READS } from '../../../../src/mms/access/reachable'
import { allow } from '../../../access/modes'
import { cleanup, fixture } from '../hub/fixture'
import { cleanupAll, linked } from './routerFixture'
import { peersOf } from '../../../netEngine/linkStateKit'

/**
 * The owner's phone asks its own computer for one of their bots. What is lost here is a request of another device taken
 * for the owner's, one that outlives the access it was made under, or an answer given again to somebody who lost it.
 */
afterEach(cleanup)
afterEach(cleanupAll)
const LIST = 'groups.phone.personal.list', ADD = 'groups.phone.personal.add', STATUS = 'groups.phone.personal.status'

async function setup() {
  const f = await fixture()
  const phones = new Map<NodeId, { device: string; pairing: string }>([[f.callerNode, { device: 'phone-1', pairing: 'pairing-1' }]])
  const listeners = new Set<() => void>()
  const peers: PhoneGroupPeer[] = []
  const groups = {
    phoneAvailable: vi.fn(async () => true),
    phoneRequest: vi.fn(async (method: string, _raw: unknown, peer: PhoneGroupPeer): Promise<unknown> => (peers.push(peer), { method }))
  }
  const routes = new PhoneGroupRoutes({
    groups: () => groups, rpc: f.targetRpc, access: f.access, devices: f.devices,
    phone: (node) => phones.get(node), computer: () => 'computer-1', name: () => 'My phone',
    onPairings: (listener) => (listeners.add(listener), () => listeners.delete(listener)), track: (work) => work
  })
  routes.register()
  const call = (method: string, params: Record<string, unknown> = { memberId: 'm' }) =>
    f.caller().rpc(routedNetMethod(method), params, { id: newId('rpc'), deadlineMs: 20_000 }) as Promise<RoutedReply>
  const caller = { source: 'engine', node: f.callerNode, user: f.targetIdentity.self()!.user, grant: 'grant-1', endpoint: 'e' } as never
  return { f, phones, peers, groups, routes, call, caller, pairingsChanged: () => listeners.forEach((tell) => tell()) }
}
const NOT = { ok: false, error: { code: 'not_available', message: 'This request is unavailable.' } }

describe("the phone's calls for a bot of its owner", () => {
  it('suspends an outstanding confirmation while removal is pending without revoking a refused removal', async () => {
    const t = await setup()
    await t.call(ADD)
    const peer = t.peers[0]!
    const binding = peer.evidence()
    t.f.access.held = node => node === t.f.callerNode
    t.pairingsChanged()
    expect(await t.routes.versions(t.caller)).toEqual({})
    expect(peer.evidence()).toBeUndefined()
    expect(peer.lifetime.aborted).toBe(false)
    t.f.access.held = () => false
    t.pairingsChanged()
    expect(peer.evidence()).toEqual(binding)
    t.f.access.held = () => true
    t.phones.delete(t.f.callerNode)
    t.pairingsChanged()
    expect(peer.lifetime.aborted).toBe(true)
  })

  it('reach the Group service with what this computer knows of the phone, and nothing the request says of it', async () => {
    const t = await setup()
    expect(await t.call(ADD, { memberId: 'm', phone: 'Somebody else', device: 'other' })).toEqual({ ok: true, result: { method: ADD } })
    const [peer] = t.peers
    expect(peer).toMatchObject({ agent: false, phone: 'My phone', caller: { node: t.f.callerNode, starter: t.f.callerNode, fullControl: true } })
    expect(peer!.evidence()).toEqual({ device: 'phone-1', pairing: 'pairing-1', computer: 'computer-1', period: t.f.devices.fullAccessPeriod(t.f.callerNode) })
    expect(peer!.lifetime.aborted).toBe(false)
  })

  it('are offered to such a phone only, all at version 2 or none, and never in the table every device gets', async () => {
    const t = await setup()
    const all = Object.fromEntries(PHONE_GROUP_METHODS.map((m) => [m, 2]))
    expect(await t.routes.versions(t.caller)).toEqual(all)
    t.groups.phoneAvailable.mockResolvedValue(false)
    expect(await t.routes.versions(t.caller)).toEqual({})
    t.groups.phoneAvailable.mockRejectedValueOnce(new Error('closed'))
    expect(await t.routes.versions(t.caller)).toEqual({})
    t.groups.phoneAvailable.mockResolvedValue(true)
    allow(t.f.devices, t.f.callerNode, 'read')
    expect(await t.routes.versions(t.caller)).toEqual({})
    for (const method of PHONE_GROUP_METHODS) {
      expect(ROUTED_METHODS[method]).toBeUndefined()
      expect(routedVersions()[method]).toBeUndefined()
      expect(REACHABLE.engine.has(routedNetMethod(method))).toBe(true)
      expect(REACHABLE.net.has(routedNetMethod(method))).toBe(false)
      expect(READS.has(routedNetMethod(method))).toBe(false)
    }
    // What a window answers is never reachable, by any name.
    for (const method of GROUP_PERMISSION_METHODS) expect(REACHABLE.engine.has(routedNetMethod(method)), method).toBe(false)
  })

  it('are refused to a computer, to a phone that is not paired here, and to one asking for another device', async () => {
    const t = await setup()
    t.phones.clear()
    for (const method of PHONE_GROUP_METHODS) expect(await t.call(method)).toEqual(NOT)
    t.phones.set(t.f.callerNode, { device: 'phone-1', pairing: 'pairing-1' })
    expect(await t.routes.versions({ ...(t.caller as object), startedFrom: [newId('node')] } as never)).toEqual({})
    t.groups.phoneAvailable.mockResolvedValue(false)
    expect(await t.call(LIST)).toEqual(NOT)
    expect(t.groups.phoneRequest).not.toHaveBeenCalled()
  })

  it.each(['read', 'off'] as const)('are refused by the gate, and not offered, at %s', async (level) => {
    const t = await setup()
    allow(t.f.devices, t.f.callerNode, level)
    expect(await t.routes.versions(t.caller)).toEqual({})
    for (const method of PHONE_GROUP_METHODS) await expect(t.call(method)).rejects.toMatchObject({ code: 'forbidden' })
    expect(t.groups.phoneRequest).not.toHaveBeenCalled()
  })

  it('end for good what was asked for when Full access is taken away, also when it is given back', async () => {
    const t = await setup()
    await t.call(ADD)
    const [first] = t.peers
    allow(t.f.devices, t.f.callerNode, 'read')
    expect([first!.lifetime.aborted, first!.evidence()]).toEqual([true, undefined])
    allow(t.f.devices, t.f.callerNode, 'full')
    expect([first!.lifetime.aborted, first!.evidence()]).toEqual([true, undefined])
    await t.call(STATUS)
    const [, again] = t.peers
    expect(again!.lifetime.aborted).toBe(false)
    expect(again!.evidence()!.period).not.toBe(t.f.devices.fullAccessPeriod(newId('node') as NodeId))
  })

  it('end with the pairing: the same phone paired again asks anew', async () => {
    const t = await setup()
    await t.call(ADD)
    t.phones.set(t.f.callerNode, { device: 'phone-1', pairing: 'pairing-2' })
    expect(t.peers[0]!.evidence()).toBeUndefined()
    t.pairingsChanged()
    expect(t.peers[0]!.lifetime.aborted).toBe(true)
    t.routes.close()
    expect(await t.call(LIST)).toEqual(NOT)
  })

  it('give no answer that comes after the access ended', async () => {
    const t = await setup()
    const { promise, resolve } = Promise.withResolvers<unknown>()
    t.groups.phoneRequest.mockImplementationOnce(() => promise)
    const answer = t.call(LIST)
    await vi.waitFor(() => expect(t.groups.phoneRequest).toHaveBeenCalled())
    t.phones.delete(t.f.callerNode)
    resolve({ bots: ['secret'] })
    expect(await answer).toEqual(NOT)
  })

  it('keep no answer: the same request is asked of the Group service each time, and nothing of it is in the ledger', async () => {
    const t = await setup()
    const rows = () => (t.f.targetDb.database.prepare('SELECT count(*) AS n FROM net_executions').get() as { n: number }).n
    const before = rows()
    await t.call(ADD, { memberId: 'm', opId: 'one' })
    await t.call(ADD, { memberId: 'm', opId: 'one' })
    expect(t.groups.phoneRequest).toHaveBeenCalledTimes(2)
    expect(rows()).toBe(before)
  })

  it('say only the few reasons a phone can do something about', async () => {
    const t = await setup()
    const say = async (error: unknown) => {
      t.groups.phoneRequest.mockRejectedValueOnce(error)
      const reply = await t.call(ADD)
      return reply.ok ? 'ok' : reply.error.code
    }
    expect(await say(new DomainRpcError('id_conflict', 'Kim’s request'))).toBe('id_conflict')
    expect(await say(new DomainRpcError('limit', ''))).toBe('limit')
    // It then offers no adding through this computer.
    expect(await say(new DomainRpcError('not_in_group', ''))).toBe('not_in_group')
    expect(await say(new DomainRpcError('earlier_access', ''))).toBe('not_available')
    t.groups.phoneRequest.mockRejectedValueOnce(new DomainRpcError('earlier_access', 'private details'))
    expect(await t.call(STATUS)).toEqual({ ok: false, error: {
      code: 'earlier_access', message: 'This request belongs to an earlier period of access.'
    } })
    expect(await say(new DomainRpcError('access_denied', 'Kim is not here'))).toBe('not_available')
    expect(await say(new Error('C:\\secret'))).toBe('not_available')
  })
})

describe('two linked daemons', () => {
  it('offer it to the caller once it is a phone, and end what it asked for when its access or its pairing goes', async () => {
    const t = await linked()
    const peers: PhoneGroupPeer[] = []
    Object.assign(t.owner.groups, { phoneAvailable: async () => true, phoneRequest: async (_method: string, _raw: unknown, peer: PhoneGroupPeer) => (peers.push(peer), { state: 'unknown' }) })
    const info = async () => ((await t.session().rpc('net.info', {}, { id: newId('rpc'), deadlineMs: 15_000 })) as { routed: Record<string, number> }).routed
    const ask = () => t.session().rpc(routedNetMethod(ADD), {}, { id: newId('rpc'), deadlineMs: 15_000 })
    // A computer with Full is no phone.
    expect((await info())[ADD]).toBeUndefined()
    expect(await ask()).toEqual(NOT)
    peersOf(t.ownerComputer).update(t.callerNode, { deviceKind: 'phone' })
    expect(await info()).toMatchObject({ [LIST]: 2, [ADD]: 2, [STATUS]: 2 })
    expect(await ask()).toEqual({ ok: true, result: { state: 'unknown' } })
    const [peer] = peers
    const { device, pairing, period, computer } = peer!.evidence()!
    expect(period).toMatch(/^[a-f0-9]{32}$/)
    expect(computer).toBe(t.owner.computer.id())
    expect(device).not.toBe(pairing)
    const { devices } = t.owner.net.runtime()
    devices.set([t.callerNode], { level: 'read' })
    devices.set([t.callerNode], { level: 'full' })
    expect([peer!.lifetime.aborted, peer!.evidence()]).toEqual([true, undefined])
    expect(await ask()).toEqual({ ok: true, result: { state: 'unknown' } })
    expect(peers[1]!.evidence()).toMatchObject({ device, pairing, computer })
    expect(peers[1]!.evidence()!.period).not.toBe(period)
  }, 60_000)
})
