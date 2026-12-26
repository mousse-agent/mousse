/**
 * What was done on a computer from a device and the "Always" rules made on it, read and cleared from another computer
 * (`deviceAccess.activity`, `deviceAccess.clearRules`), through both routers and over real pairings.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { DeviceAccessHost } from '../../src/mms/access/DeviceAccessHost'
import type { DeviceActivity, DeviceRulesCleared } from '../../src/shared/bridge/deviceActivity'
import { qualifyId } from '../../src/shared/threadRef'
import type { NodeId } from '../../src/shared/net'
import { alwaysRule } from '../net/bridge/routed/routerFixture'
import { Fabric, codeOf, type Computer } from '../netEngine/checks/harness'
import { give } from './modes'

const fabric = new Fabric()
let mac: Computer
/** Two computers paired with `mac`: what each is on `mac`, and `mac` on it. */
let laptop: { on: Computer; node: NodeId; mac: NodeId }, guest: typeof laptop

beforeAll(async () => {
  mac = await fabric.computer('activity-mac')
  const pair = async (name: string) => {
    const on = await fabric.computer(name)
    const { callerOnOwner: node, ownerOnCaller } = await fabric.pair(mac, on)
    await fabric.connect(on, ownerOnCaller)
    return { on, node, mac: ownerOnCaller }
  }
  laptop = await pair('activity-laptop')
  guest = await pair('activity-guest')
}, 120_000)
afterAll(() => fabric.close(), 60_000)
beforeEach(() => {
  for (const { node } of [laptop, guest]) give(mac, node, 'full')
})
afterEach(() => void vi.restoreAllMocks())

const activity = (from: typeof laptop, device: string) => from.on.dispatch('deviceAccess.activity', { node: from.mac, device }, true) as Promise<DeviceActivity>
const clear = (from: typeof laptop, device: string, rule: { threadId?: string; ruleId?: string } = {}) =>
  from.on.dispatch('deviceAccess.clearRules', { node: from.mac, device, ...rule }, true) as Promise<DeviceRulesCleared>
const refusal = (work: Promise<unknown>) =>
  work.then(() => 'done', (error: { details?: { reason?: string } }) => error.details?.reason ?? codeOf(error))

describe('what was done on a computer from a device, from another one', () => {
  it('names nothing of a private thread, and Clear takes only the rules made on that device', async () => {
    const { threads, orchestrator } = mac.mms
    const { audit } = mac.mms.net.runtime()
    const shared = threads.createThread('Release notes', undefined, undefined, { started: true })
    const secret = threads.createThread('Gift ideas', undefined, undefined, { started: true, localOnly: true })
    const below = threads.createThread('Under the gifts', undefined, undefined, { started: true, lineage: { rootThreadId: secret.id, parentThreadId: secret.id } } as never)
    for (const { id } of [shared, secret, below]) {
      audit.record({ node: guest.node, method: 'threads.rename', thread: id, outcome: 'ok', kind: 'change' })
      alwaysRule(mac.mms, id, `made-in-${id}`, { kind: 'user', via: 'bridge', node: guest.node })
    }
    alwaysRule(mac.mms, shared.id, 'on-the-mac', { kind: 'user', via: 'gui' })
    alwaysRule(mac.mms, shared.id, 'on-the-laptop', { kind: 'user', via: 'bridge', node: laptop.node })
    const rules = (id: string) => orchestrator.listApprovalRules(id).map((rule) => rule.id).sort()

    const told = await activity(laptop, guest.node)
    const there = qualifyId(laptop.mac, shared.id)
    expect(told.entries.filter(({ method }) => method === 'threads.rename')).toEqual([
      { at: expect.any(Number), method: 'threads.rename', kind: 'change', outcome: 'ok', thread: { id: there, name: 'Release notes' } }
    ])
    expect(told.rules.map((row) => [row.threadId, row.threadName, row.rule.id])).toEqual([[there, 'Release notes', `fp-made-in-${shared.id}`]])
    for (const hidden of ['Gift ideas', 'Under the gifts', secret.id, below.id]) expect(JSON.stringify(told)).not.toContain(hidden)
    // Its own page tells all of it.
    const near = (await mac.dispatch('deviceAccess.activity', { device: guest.node }, true)) as DeviceActivity
    for (const shown of ['Release notes', 'Gift ideas', 'Under the gifts']) expect(JSON.stringify(near)).toContain(shown)

    // A private thread, named anyway, is answered as one that isn't there.
    for (const id of [secret.id, below.id, 'thread-nowhere'])
      expect(await refusal(clear(laptop, guest.node, { threadId: qualifyId(laptop.mac, id), ruleId: `fp-made-in-${id}` }))).toBe('thread_not_found')
    // The rules of other devices stay, named or not.
    for (const ruleId of ['fp-on-the-mac', 'fp-on-the-laptop']) await clear(laptop, guest.node, { threadId: there, ruleId })
    expect(rules(shared.id)).toHaveLength(3)
    expect(rules(secret.id)).toHaveLength(1)
    expect((await clear(laptop, guest.node, { threadId: there, ruleId: `fp-made-in-${shared.id}` })).rules).toEqual([])
    expect(rules(shared.id)).toEqual(['fp-on-the-laptop', 'fp-on-the-mac'])

    // All of them: a private thread's too, and nothing of what is on record.
    await clear(laptop, guest.node)
    expect([...rules(secret.id), ...rules(below.id)]).toEqual([])
    expect(rules(shared.id)).toEqual(['fp-on-the-laptop', 'fp-on-the-mac'])
    expect(audit.recent(20, guest.node).filter(({ method }) => method === 'threads.rename')).toHaveLength(3)
    expect(audit.has(laptop.node, 'deviceAccess.clearRules')).toBe(true)
  }, 60_000)

  it('is read and cleared with Full alone, refused at the gate', async () => {
    const answers = vi.spyOn(DeviceAccessHost.prototype, 'handle')
    const both = async () => [await refusal(activity(guest, laptop.node)), await refusal(clear(guest, laptop.node))]
    expect(await both()).toEqual(['done', 'done'])
    expect(answers).toHaveBeenCalledTimes(2)
    give(mac, guest.node, 'read')
    expect(await both()).toEqual(['read_only', 'read_only'])
    give(mac, guest.node, 'off')
    expect(await both()).not.toContain('done')
    expect(answers).toHaveBeenCalledTimes(2)
  }, 60_000)

  it('takes exactly a device, and a rule by its thread and its id together', async () => {
    const device = guest.node
    const ask = (method: string, params: object) => refusal(mac.dispatch(method, params, true))
    for (const params of [{}, { device: '' }, { device, person: 'me' }]) expect(await ask('deviceAccess.activity', params)).toBe('bad_request')
    for (const params of [{ device, ruleId: 'r' }, { device, threadId: 't' }, { device, level: 'off' }]) expect(await ask('deviceAccess.clearRules', params)).toBe('bad_request')
  })
})
