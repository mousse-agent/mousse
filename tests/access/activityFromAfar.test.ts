/**
 * What a person did on a computer and the "Always" rules they made there, read and cleared from another computer
 * (`people.activity`, `people.clearRules`), through both routers and over real pairings.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { PeopleHost } from '../../src/mms/access/people'
import { ME } from '../../src/shared/accessByPerson'
import type { DeviceActivity, DeviceRulesCleared } from '../../src/shared/bridge/deviceActivity'
import { qualifyId } from '../../src/shared/threadRef'
import type { NodeId } from '../../src/shared/net'
import { alwaysRule } from '../net/bridge/routed/routerFixture'
import { Fabric, codeOf, type Computer } from '../netEngine/checks/harness'
import { give, own, personHere } from './people'

const fabric = new Fabric()
let mac: Computer
/** The owner's other computer and a guest's: what each is on `mac`, and `mac` on it. */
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
  own(mac, laptop.node)
  give(mac, guest.node, 'full')
})

const activity = (from: typeof laptop, person: string) => from.on.dispatch('people.activity', { node: from.mac, person }, true) as Promise<DeviceActivity>
const clear = (from: typeof laptop, person: string, rule: { threadId?: string; ruleId?: string } = {}) =>
  from.on.dispatch('people.clearRules', { node: from.mac, person, ...rule }, true) as Promise<DeviceRulesCleared>
const refusal = (work: Promise<unknown>) =>
  work.then(() => 'done', (error: { details?: { reason?: string } }) => error.details?.reason ?? codeOf(error))

describe('what a person did on a computer, from another one', () => {
  it('names nothing of a private thread, and Clear takes only that person’s rules', async () => {
    const { threads, orchestrator } = mac.mms
    const { audit } = mac.mms.net.runtime()
    const kim = personHere(mac, guest.node).id
    const shared = threads.createThread('Release notes', undefined, undefined, { started: true })
    const secret = threads.createThread('Gift ideas', undefined, undefined, { started: true, localOnly: true })
    const below = threads.createThread('Under the gifts', undefined, undefined, { started: true, lineage: { rootThreadId: secret.id, parentThreadId: secret.id } } as never)
    for (const { id } of [shared, secret, below]) {
      audit.record({ node: guest.node, method: 'threads.rename', thread: id, outcome: 'ok', kind: 'change' })
      alwaysRule(mac.mms, id, `made-in-${id}`, { kind: 'user', via: 'bridge', node: guest.node })
    }
    alwaysRule(mac.mms, shared.id, 'on-the-mac', { kind: 'user', via: 'gui' })
    alwaysRule(mac.mms, shared.id, 'on-the-laptop', { kind: 'user', via: 'bridge', node: laptop.node })
    mac.mms.deviceNicknames.set(guest.node, 'The noisy one')
    const rules = (id: string) => orchestrator.listApprovalRules(id).map((rule) => rule.id).sort()

    const told = await activity(laptop, kim)
    const there = qualifyId(laptop.mac, shared.id)
    expect(told.entries.filter(({ method }) => method === 'threads.rename')).toEqual([
      { at: expect.any(Number), device: expect.any(String), method: 'threads.rename', kind: 'change', outcome: 'ok', thread: { id: there, name: 'Release notes' } }
    ])
    expect(told.rules.map((row) => [row.threadId, row.threadName, row.rule.id])).toEqual([[there, 'Release notes', `fp-made-in-${shared.id}`]])
    for (const hidden of ['Gift ideas', 'Under the gifts', secret.id, below.id, 'The noisy one']) expect(JSON.stringify(told)).not.toContain(hidden)
    // Its own page tells the owner all of it.
    const near = (await mac.dispatch('people.activity', { person: kim }, true)) as DeviceActivity
    for (const shown of ['Gift ideas', 'Under the gifts', 'The noisy one']) expect(JSON.stringify(near)).toContain(shown)

    // A private thread, named anyway, is answered as one that isn't there.
    for (const { id } of [secret, below])
      expect(await refusal(clear(laptop, kim, { threadId: qualifyId(laptop.mac, id), ruleId: `fp-made-in-${id}` }))).toBe('thread_not_found')
    // Somebody else's rules stay, named or not.
    for (const ruleId of ['fp-on-the-mac', 'fp-on-the-laptop']) await clear(laptop, kim, { threadId: there, ruleId })
    expect(rules(shared.id)).toHaveLength(3)
    expect(rules(secret.id)).toHaveLength(1)
    expect((await clear(laptop, kim, { threadId: there, ruleId: `fp-made-in-${shared.id}` })).rules).toEqual([])
    expect(rules(shared.id)).toEqual(['fp-on-the-laptop', 'fp-on-the-mac'])

    // All of them: a private thread's too, and nothing of what is on record.
    await clear(laptop, kim)
    expect([...rules(secret.id), ...rules(below.id)]).toEqual([])
    expect(rules(shared.id)).toEqual(['fp-on-the-laptop', 'fp-on-the-mac'])
    expect(audit.recent(20, guest.node).filter(({ method }) => method === 'threads.rename')).toHaveLength(3)
    expect(audit.has(laptop.node, 'people.clearRules')).toBe(true)
  }, 60_000)

  it('is read with Full and cleared by the owner alone, refused at the gate', async () => {
    const answers = vi.spyOn(PeopleHost.prototype, 'handle')
    expect(await refusal(activity(guest, ME))).toBe('done')
    expect(answers).toHaveBeenCalledTimes(1)
    expect(await refusal(clear(guest, ME))).toBe('owner_only')
    give(mac, guest.node, 'read')
    expect(await refusal(activity(guest, ME))).toBe('read_only')
    give(mac, guest.node, 'off')
    expect(await refusal(activity(guest, ME))).not.toBe('done')
    expect(answers).toHaveBeenCalledTimes(1)
    answers.mockRestore()
  }, 60_000)

  it('takes exactly a person, and a rule by its thread and its id together', async () => {
    const ask = (method: string, params: object) => refusal(mac.dispatch(method, params, true))
    for (const params of [{}, { person: '' }, { person: ME, device: guest.node }]) expect(await ask('people.activity', params)).toBe('bad_request')
    for (const params of [{ person: ME, ruleId: 'r' }, { person: ME, threadId: 't' }, { person: ME, level: 'off' }]) expect(await ask('people.clearRules', params)).toBe('bad_request')
  })
})
