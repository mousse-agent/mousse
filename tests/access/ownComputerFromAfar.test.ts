/**
 * What the owner does on one of their computers from another one, through both routers and over a real pairing: changing
 * the computer they sit at, which that computer can't take back, and letting in a device that was only used there.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { PeopleHost } from '../../src/mms/access/people'
import { ME } from '../../src/shared/accessByPerson'
import type { NodeId } from '../../src/shared/net'
import type { PeopleMethod, PeopleView } from '../../src/shared/people'
import { Fabric, approveAll, codeOf, eventually, rowFor, type Computer } from '../netEngine/checks/harness'
import { give, own, peopleOf, personHere } from './people'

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
beforeEach(() => own(mac, pcThere))

const fromPc = (method: PeopleMethod, params: Record<string, unknown>) => pc.dispatch(method, { node: macHere, ...params }, true) as Promise<PeopleView>
const refusal = (work: Promise<unknown>) =>
  work.then(() => 'done', (error: { details?: { reason?: string } }) => error.details?.reason ?? codeOf(error))
const kim = (level: string) => ({ name: 'Kim', level })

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
  it('works for the owner’s own computers alone, and once somebody said whose it is', async () => {
    const { device, holds } = await onlyUsed('afar-desk', 3)
    peopleOf(mac.mms).forget([device])
    expect(await refusal(fromPc('people.let', { device }))).toBe('bad_request')
    give(mac, device, 'read')

    give(mac, pcThere, 'full')
    // Refused at the gate, before what answers it is asked.
    const answers = vi.spyOn(PeopleHost.prototype, 'handle')
    expect(await refusal(fromPc('people.let', { device }))).toBe('owner_only')
    expect(answers).not.toHaveBeenCalled()
    answers.mockRestore()
    expect(holds()).toBe(false)

    own(mac, pcThere)
    await fromPc('people.let', { device })
    expect(holds()).toBe(true)
    // As the person it belongs to: whose it is and what they may do stay.
    expect(personHere(mac, device)).toMatchObject(kim('read'))
    expect(mac.mms.net.runtime().audit.has(pcThere, 'people.let')).toBe(true)
  }, 60_000)

  it('lets nothing in for a computer that is no longer the owner’s once its turn comes', async () => {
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
    const lets = vi.spyOn(mac.mms.netEngine.access(), 'let')
    // The owner's own press on that computer goes first, and fails; the one from afar waits for it.
    const there = refusal(mac.dispatch('netEngine.access.let', { node: device, whose: ME }, true))
    await asked.promise
    const afar = refusal(fromPc('people.let', { device }))
    await eventually(() => expect(lets).toHaveBeenCalledTimes(2))
    give(mac, pcThere, 'full')
    failing.resolve()
    expect([await there, await afar]).not.toContain('done')
    expect(helper.mock.calls.filter(([op]) => op === 'grant.add_connected')).toHaveLength(1)
    vi.restoreAllMocks()
    expect(holds()).toBe(false)
  }, 60_000)
})

describe('a computer that changes itself on another one', () => {
  const changes: Array<[string, PeopleMethod, Record<string, unknown>]> = [
    ['gives itself to somebody else', 'people.place', { whose: kim('read') }],
    ['gives itself to somebody else with Full', 'people.place', { whose: kim('full') }],
    ['removes itself', 'people.remove', {}]
  ]
  it.each(changes)('is refused until its person confirmed it when it %s', async (_what, method, params) => {
    expect(await refusal(fromPc(method, { device: pcThere, ...params }))).toBe('needs_confirm')
    expect(personHere(mac, pcThere).id).toBe(ME)
    expect(rowFor(mac, pc)?.state).toBe('connected')
  }, 60_000)

  it('is asked nothing about other devices, about staying the owner’s, or on that computer itself', async () => {
    const { device } = await onlyUsed('afar-tablet', 5)
    expect(await refusal(fromPc('people.place', { device: pcThere, whose: ME }))).toBe('done')
    expect(await refusal(fromPc('people.place', { device, whose: kim('read') }))).toBe('done')
    expect(await refusal(fromPc('people.remove', { device }))).toBe('done')
    expect(await refusal(mac.dispatch('people.place', { device: pcThere, whose: kim('read') }, true))).toBe('done')
  }, 60_000)

  it('is given away, and removed, once it was confirmed', async () => {
    await fromPc('people.place', { device: pcThere, whose: kim('full'), confirmed: true })
    expect(personHere(mac, pcThere)).toMatchObject(kim('full'))
    own(mac, pcThere)
    await fromPc('people.remove', { device: pcThere, confirmed: true }).catch(() => undefined)
    await eventually(() => expect(rowFor(mac, pc)).toBeUndefined())
  }, 60_000)
})
