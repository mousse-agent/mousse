/**
 * What is done on one computer from another one with Full there, through both routers and over a real pairing: changing
 * what the computer you sit at may do, which that computer can't take back, letting in a device that was only used
 * there, and reading what was done there from a device.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { DeviceAccessHost } from '../../src/mms/access/DeviceAccessHost'
import type { AccessMethod, AccessView } from '../../src/shared/access'
import type { DeviceActivity, DeviceRulesCleared } from '../../src/shared/bridge/deviceActivity'
import type { NodeId } from '../../src/shared/net'
import { qualifyId } from '../../src/shared/threadRef'
import { alwaysRule } from '../net/bridge/routed/routerFixture'
import { Fabric, approveAll, codeOf, eventually, rowFor, type Computer } from '../netEngine/checks/harness'
import { give, modeHere } from './modes'

const fabric = new Fabric()
fabric.network.minor = 2
fabric.network.features = ['invite-way', 'route-readiness', 'join-probe', 'grant-revoke-local', 'grant-roles', 'grant-add-connected']
let mac: Computer, pc: Computer
/** What each is on the other: `pc` on `mac`, and `mac` on `pc`. */
let pcThere: NodeId, macHere: NodeId

const reachable = async (name: string, at: number) => {
  const identity = Buffer.from(`endpoint-${name}`).toString('hex')
  fabric.network.routes.set(identity, [`tcp://192.168.63.${at}:47100`])
  fabric.network.ports.set(identity, 47100)
  return fabric.computer(name)
}
beforeAll(async () => {
  ;[mac, pc] = await Promise.all([reachable('afar-mac', 1), reachable('afar-pc', 2)])
  ;({ callerOnOwner: pcThere, ownerOnCaller: macHere } = await fabric.pair(mac, pc))
  await fabric.connect(pc, macHere)
}, 60_000)
afterAll(() => fabric.close(), 60_000)
beforeEach(() => give(mac, pcThere, 'full'))
afterEach(() => void vi.restoreAllMocks())

const fromPc = <T = AccessView>(method: AccessMethod, params: Record<string, unknown>) => pc.dispatch(method, { node: macHere, ...params }, true) as Promise<T>
const refusal = (work: Promise<unknown>) =>
  work.then(() => 'done', (error: { details?: { reason?: string } }) => error.details?.reason ?? codeOf(error))

/** `mac` joined `name` one way: it uses that device, which may do nothing on `mac` yet. */
async function onlyUsed(name: string, at: number) {
  const other = await reachable(name, at)
  const invite = await other.dispatch('netEngine.invite', { way: 'lan' }, true)
  const stop = approveAll(other)
  const { node: device } = (await mac.dispatch('netEngine.join', { ticket: invite.uri, back: false }, true).finally(stop)) as { node: NodeId }
  await fabric.connect(mac, device)
  await eventually(() => expect(mac.mms.netEngine.status().devices.find((row) => row.node === device)?.access.here.change).toBe('now'))
  return { device, holds: () => fabric.network.holds(mac.endpoint, other.endpoint) }
}

describe('letting in a device that was only used there', () => {
  it('is picking a mode for it, from a device with Full alone', async () => {
    const { device, holds } = await onlyUsed('afar-desk', 3)
    const row = async () => (await fromPc('deviceAccess.list', {})).devices.find((each) => each.device === device)
    expect(await row()).toMatchObject({ direction: 'out', level: 'off', fresh: true })

    give(mac, pcThere, 'read')
    // Refused at the gate, before what answers it is asked.
    const answers = vi.spyOn(DeviceAccessHost.prototype, 'handle')
    expect(await refusal(fromPc('deviceAccess.set', { device, level: 'read' }))).toBe('read_only')
    expect(answers).not.toHaveBeenCalled()
    answers.mockRestore()

    give(mac, pcThere, 'full')
    // Off is what it is already: nothing is let in for it.
    await fromPc('deviceAccess.set', { device, level: 'off' })
    expect(holds()).toBe(false)
    await fromPc('deviceAccess.set', { device, level: 'read', projects: [null] })
    expect([holds(), modeHere(mac, device)]).toEqual([true, { level: 'read', projects: [null] }])
    expect(mac.mms.net.runtime().audit.has(pcThere, 'deviceAccess.set')).toBe(true)
  }, 60_000)

  it('lets nothing in for a computer that lost Full before its turn came', async () => {
    const { device, holds } = await onlyUsed('afar-server', 4)
    const asked = Promise.withResolvers<void>()
    const failing = Promise.withResolvers<void>()
    const request = mac.engine.request.bind(mac.engine)
    const helper = vi.spyOn(mac.engine, 'request').mockImplementation(async (op, ...rest) => {
      if (op !== 'grant.add_connected') return request(op, ...rest)
      asked.resolve()
      await failing.promise
      throw new Error('the helper went')
    })
    const answers = vi.spyOn(DeviceAccessHost.prototype, 'handle')
    // A press on that computer itself goes first, and fails; the one from afar waits for it.
    const there = refusal(mac.dispatch('deviceAccess.set', { device, level: 'full' }, true))
    await asked.promise
    const afar = refusal(fromPc('deviceAccess.set', { device, level: 'read' }))
    await eventually(() => expect(answers).toHaveBeenCalledTimes(2))
    give(mac, pcThere, 'read')
    failing.resolve()
    expect([await there, await afar]).not.toContain('done')
    expect(helper.mock.calls.filter(([op]) => op === 'grant.add_connected')).toHaveLength(1)
    vi.restoreAllMocks()
    expect(holds()).toBe(false)
    expect(modeHere(mac, device).level).not.toBe('read')
  }, 60_000)

  it('lets nothing in for a computer that loses Full while its device is looked up', async () => {
    const { device, holds } = await onlyUsed('afar-studio', 5)
    const { peers } = mac.mms
    const nodes = peers.nodes.bind(peers)
    const answers = vi.spyOn(DeviceAccessHost.prototype, 'handle')
    vi.spyOn(peers, 'nodes').mockImplementation(async () => {
      if (answers.mock.calls.length) give(mac, pcThere, 'read')
      return nodes()
    })
    expect(await refusal(fromPc('deviceAccess.set', { device, level: 'read' }))).not.toBe('done')
    // The PC is answered as soon as it is lowered: what the Mac was doing for it ends after that.
    expect(await refusal(answers.mock.results[0]!.value as Promise<unknown>)).not.toBe('done')
    expect([holds(), modeHere(mac, device).level]).toEqual([false, 'off'])
  }, 60_000)
})

describe('a computer that changes itself on another one', () => {
  const changes: Array<[string, AccessMethod, Record<string, unknown>]> = [
    ['makes itself Read-only', 'deviceAccess.set', { level: 'read' }],
    ['turns itself off', 'deviceAccess.set', { level: 'off' }],
    ['removes itself', 'deviceAccess.remove', {}]
  ]
  it.each(changes)('is refused until somebody confirmed it when it %s', async (_what, method, params) => {
    expect(await refusal(fromPc(method, { device: pcThere, ...params }))).toBe('needs_confirm')
    expect(modeHere(mac, pcThere).level).toBe('full')
    expect(rowFor(mac, pc)?.state).toBe('connected')
  }, 60_000)

  it('is asked nothing about other devices, about staying at Full, or on that computer itself', async () => {
    const { device } = await onlyUsed('afar-tablet', 5)
    expect(await refusal(fromPc('deviceAccess.set', { device: pcThere, level: 'full' }))).toBe('done')
    expect(await refusal(fromPc('deviceAccess.set', { device, level: 'read' }))).toBe('done')
    expect(await refusal(fromPc('deviceAccess.remove', { device }))).toBe('done')
    expect(await refusal(mac.dispatch('deviceAccess.set', { device: pcThere, level: 'read' }, true))).toBe('done')
  }, 60_000)

  it('has its answer though it may read no more, once it was confirmed', async () => {
    // What it may read there is nothing now, and the change went through.
    expect(await fromPc('deviceAccess.set', { device: pcThere, level: 'read', confirmed: true })).toEqual({ devices: [], tickable: [] })
    expect(modeHere(mac, pcThere).level).toBe('read')
  }, 60_000)
})

describe('what was done on a computer from a device, read on another one', () => {
  it('names nothing of a private thread, and Clear takes only the rules made on that device', async () => {
    const { device } = await onlyUsed('afar-guest', 6)
    give(mac, device, 'full')
    const { threads, orchestrator } = mac.mms
    const { audit } = mac.mms.net.runtime()
    const shared = threads.createThread('Release notes', undefined, undefined, { started: true })
    const secret = threads.createThread('Gift ideas', undefined, undefined, { started: true, localOnly: true })
    const below = threads.createThread('Under the gifts', undefined, undefined, { started: true, lineage: { rootThreadId: secret.id, parentThreadId: secret.id } } as never)
    for (const { id } of [shared, secret, below]) {
      audit.record({ node: device, method: 'threads.rename', thread: id, outcome: 'ok', kind: 'change' })
      alwaysRule(mac.mms, id, `made-in-${id}`, { kind: 'user', via: 'bridge', node: device })
    }
    alwaysRule(mac.mms, shared.id, 'on-the-mac', { kind: 'user', via: 'gui' })
    alwaysRule(mac.mms, shared.id, 'on-the-pc', { kind: 'user', via: 'bridge', node: pcThere })
    const rules = (id: string) => orchestrator.listApprovalRules(id).map((rule) => rule.id).sort()

    const told = await fromPc<DeviceActivity>('deviceAccess.activity', { device })
    const there = qualifyId(macHere, shared.id)
    expect(told.entries.filter(({ method }) => method === 'threads.rename')).toEqual([
      { at: expect.any(Number), method: 'threads.rename', kind: 'change', outcome: 'ok', thread: { id: there, name: 'Release notes' } }
    ])
    expect(told.rules.map((row) => [row.threadId, row.threadName, row.rule.id])).toEqual([[there, 'Release notes', `fp-made-in-${shared.id}`]])
    for (const hidden of ['Gift ideas', 'Under the gifts', secret.id, below.id]) expect(JSON.stringify(told)).not.toContain(hidden)
    // Its own page tells all of it.
    const near = (await mac.dispatch('deviceAccess.activity', { device }, true)) as DeviceActivity
    for (const shown of ['Release notes', 'Gift ideas', 'Under the gifts']) expect(JSON.stringify(near)).toContain(shown)

    // A private thread, named anyway, is answered as one that isn't there.
    const clear = (rule: { threadId?: string; ruleId?: string } = {}) => fromPc<DeviceRulesCleared>('deviceAccess.clearRules', { device, ...rule })
    const named = (id: string) => clear({ threadId: qualifyId(macHere, id), ruleId: `fp-made-in-${id}` }).then(({ removed }) => removed, codeOf)
    expect(await named(secret.id)).toBe(await named('thread-nowhere'))
    expect(rules(secret.id)).toHaveLength(1)

    expect(await clear({ threadId: there, ruleId: 'fp-on-the-mac' })).toMatchObject({ removed: 0 })
    expect(await clear()).toMatchObject({ rules: [] })
    expect(rules(shared.id)).toEqual(['fp-on-the-mac', 'fp-on-the-pc'])
  }, 60_000)
})
