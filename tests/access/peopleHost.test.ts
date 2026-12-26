/**
 * Who may see and change the people of a computer (`docs/plans/access-by-person.md`, rules 2 and 3), between real
 * services: its own windows and command line, its owner's other computers, somebody else with Full, and a phone.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { endsText, executePeopleCommand, preparePeopleCommand } from '../../src/cli/commands/people'
import { parseArgs } from '../../src/cli/parseArgs'
import { ME } from '../../src/shared/accessByPerson'
import { routedNetMethod } from '../../src/shared/bridge/routed'
import { newId, type NodeId, type RpcId } from '../../src/shared/net'
import type { PeopleMethod, PeopleView } from '../../src/shared/people'
import { Fabric, type Computer } from '../netEngine/checks/harness'
import { peersOf } from '../netEngine/linkStateKit'
import { give, letGo, own, peopleOf, personHere } from './people'

const fabric = new Fabric()
let owner: Computer
/** The owner's other computer, and a guest's: what each is here, and what this computer is there. */
let mine: { on: Computer; node: NodeId; host: NodeId }, guest: typeof mine

beforeAll(async () => {
  owner = await fabric.computer('people-owner')
  const pair = async (name: string) => {
    const on = await fabric.computer(name)
    const { callerOnOwner: node, ownerOnCaller: host } = await fabric.pair(owner, on)
    await fabric.connect(on, host)
    return { on, node, host }
  }
  mine = await pair('people-laptop')
  guest = await pair('people-guest')
}, 120_000)
afterAll(() => fabric.close(), 60_000)
beforeEach(async () => {
  own(owner, mine.node)
  give(owner, guest.node, 'full')
  await Promise.all([letGo(owner, mine.node), letGo(owner, guest.node)])
})

const local = (method: PeopleMethod, params: Record<string, unknown> = {}): Promise<any> => owner.dispatch(method, params, true)
/** Another computer asks this one. */
const from = async ({ on, host }: typeof mine, method: PeopleMethod, params: Record<string, unknown> = {}): Promise<any> => {
  const change = method === 'people.list' || method === 'people.ends' ? {} : { clientRequestId: newId('rpc') }
  const reply = (await on.mms.netEngine.client(host).rpc(routedNetMethod(method), { ...params, ...change }, {
    id: newId('rpc') as RpcId,
    ...(change.clientRequestId ? { idem: change.clientRequestId } : {}),
    deadlineMs: 10_000
  })) as { ok: boolean; result: unknown; error: { code: string; details?: { reason?: string } } }
  if (!reply.ok) throw reply.error
  return reply.result
}
const refusal = (work: Promise<unknown>) =>
  work.then(() => 'done', (error: { code?: string; details?: { reason?: string } }) => error.details?.reason ?? error.code)
const levels = (view: PeopleView) => Object.fromEntries(view.people.map((person) => [person.id === ME ? ME : person.name, person.level]))
/** Each change there is, on the guest's computer. */
const changes = (): Array<[PeopleMethod, Record<string, unknown>]> => [
  ['people.place', { device: guest.node, whose: ME }],
  ['people.place', { device: guest.node, whose: { name: 'Sam', level: 'full' } }],
  ['people.change', { person: personHere(owner, guest.node).id, level: 'off' }],
  ['people.ends', { change: { device: guest.node, remove: true } }],
  ['people.remove', { device: mine.node }]
]

describe('the people of a computer', () => {
  it('are seen and changed by its owner, from its own windows and from their other computers', async () => {
    for (const ask of [local, (method: PeopleMethod, params?: Record<string, unknown>) => from(mine, method, params)]) {
      const view: PeopleView = await ask('people.list')
      expect(levels(view)).toEqual({ [ME]: 'full', Kim: 'full' })
      expect(view.mayChange).toBe(true)
      const kim = view.people.find(({ name }) => name === 'Kim')!
      expect(kim.devices.map(({ device }) => device)).toEqual([guest.node])
      expect(levels(await ask('people.change', { person: kim.id, name: 'Kim L', level: 'read', projects: [null] }))).toEqual({ [ME]: 'full', 'Kim L': 'read' })
      expect(personHere(owner, guest.node)).toMatchObject({ name: 'Kim L', level: 'read', projects: [null] })
      // Moved to somebody new: whoever has no computer left is forgotten.
      expect(levels(await ask('people.place', { device: guest.node, whose: { name: 'Kim', level: 'full' } }))).toEqual({ [ME]: 'full', Kim: 'full' })
    }
    expect((await from(mine, 'people.list')).people[0].devices).toEqual([expect.objectContaining({ device: mine.node, caller: true })])
  }, 60_000)

  it('are seen by somebody with Full, who changes none of it, themselves least of all', async () => {
    const view: PeopleView = await from(guest, 'people.list')
    expect([levels(view), view.mayChange]).toEqual([{ [ME]: 'full', Kim: 'full' }, false])
    for (const [method, params] of changes()) expect(await refusal(from(guest, method, params)), method).toBe('owner_only')
    for (const level of ['read', 'off'] as const) {
      give(owner, guest.node, level)
      await letGo(owner, guest.node)
      for (const [method, params] of [['people.list', {}] as const, ...changes()])
        expect(await refusal(from(guest, method, params)), `${level} ${method}`).not.toBe('done')
    }
    expect(personHere(owner, mine.node).id).toBe(ME)
    expect(owner.mms.netEngine.status().devices).toHaveLength(2)
  }, 60_000)

  it('are not shown to somebody who loses Full, nor changed by one who is no longer the owner, while they wait', async () => {
    const { peers } = owner.mms
    const real = peers.nodes.bind(peers)
    /** `meanwhile` happens while the devices are read, which is after the call was let in. */
    const during = (meanwhile: () => void) =>
      vi.spyOn(peers, 'nodes').mockImplementationOnce(async () => {
        meanwhile()
        return real()
      })
    during(() => give(owner, guest.node, 'read'))
    expect(await from(guest, 'people.list').then((view: PeopleView) => view.people, () => [])).toEqual([])
    during(() => give(owner, mine.node, 'full'))
    // Its answer isn't theirs to read any more either, so all they hear is that it is not known what came of it, or, while
    // what the owner had going from there still ends, that they may only read.
    expect(['outcome_uncertain', 'read_only']).toContain(await refusal(from(mine, 'people.place', { device: guest.node, whose: ME })))
    expect(personHere(owner, guest.node).id).not.toBe(ME)
  }, 60_000)

  it('are for computers: a phone sees and changes nobody, the owner’s own too', async () => {
    peersOf(owner).update(mine.node, { deviceKind: 'phone' })
    try {
      for (const [method, params] of [['people.list', {}] as const, ...changes()])
        expect(await refusal(from(mine, method, params)), method).toMatch(/^(not_a_computer|forbidden)$/)
    } finally {
      peersOf(owner).update(mine.node, { deviceKind: undefined })
    }
  }, 60_000)

  it('takes no change that says more or less than it means', async () => {
    const { id } = personHere(owner, guest.node)
    for (const [method, params] of [
      ['people.change', { person: ME, level: 'off' }],
      ['people.change', { person: id }],
      ['people.change', { person: 'person_nobody', level: 'off' }],
      ['people.change', { person: id, level: 'work' }],
      ['people.change', { person: id, level: 'read', projects: 'all' }],
      ['people.change', { person: id, level: 'read', terminal: true }],
      ['people.change', { device: guest.node, whose: ME }],
      ['people.place', { device: guest.node }],
      ['people.place', { device: guest.node, whose: 'person_nobody' }],
      ['people.place', { device: guest.node, whose: { name: ' ', level: 'read' } }],
      ['people.place', { device: 'nod_nothing', whose: ME }],
      ['people.remove', { device: 'nod_nothing' }]
    ] as Array<[PeopleMethod, Record<string, unknown>]>)
      expect(await refusal(local(method, params)), JSON.stringify([method, params])).not.toBe('done')
    expect(personHere(owner, guest.node)).toMatchObject({ id, name: 'Kim', level: 'full', projects: null })
    expect(personHere(owner, mine.node).id).toBe(ME)
  })

  it('lists a device nobody has placed by itself, Off, until somebody says whose it is', async () => {
    peopleOf(owner.mms).forget([guest.node])
    await letGo(owner, guest.node)
    const view: PeopleView = await local('people.list')
    expect([levels(view), view.unplaced]).toEqual([{ [ME]: 'full' }, [expect.objectContaining({ device: guest.node, kind: 'computer', level: 'off' })]])
    expect(await refusal(from(guest, 'people.list'))).toBe('off')
    expect((await local('people.place', { device: guest.node, whose: ME })).unplaced).toEqual([])
    await letGo(owner, guest.node)
    expect((await from(guest, 'people.list')).mayChange).toBe(true)
  }, 60_000)
})

describe('mousse-cli people', () => {
  /** What it prints for one command line, at the owner's computer. */
  const cli = async (line: string): Promise<string> => {
    let said = ''
    const request = preparePeopleCommand(parseArgs(['people', ...line.split(' ').filter(Boolean)]))
    await executePeopleCommand(request, { request: local as never }, (_value, text) => void (said = text))
    return said
  }
  const row = (text: string, start: string) => text.split('\n').find((line) => line.startsWith(start))

  it('lists the people, and changes them by name', async () => {
    const [name] = (await local('people.list')).people.find((person: { name: string }) => person.name === 'Kim').devices.map((device: { name: string }) => device.name)
    expect(name).not.toMatch(/ {2}/)
    expect(row(await cli(''), 'Kim')).toMatch(/Full/)
    expect(row(await cli('change kim --level read --projects none'), 'Kim')).toMatch(/Read-only in threads in no project/)
    expect(await cli(`change Kim --level full --projects all`).then((text) => row(text, 'Kim'))).toMatch(/Full/)
    expect(await cli('change Kim --level off --check')).toBe('Stops nothing.')
    expect(personHere(owner, guest.node).level).toBe('full')
    // Somebody new may read unless more is said.
    expect(row(await cli(`place ${guest.node} --new Sam`), 'Sam')).toMatch(/Read-only/)
    expect(await cli(`mine ${guest.node}`)).not.toMatch(/Sam/)
    expect(personHere(owner, guest.node).id).toBe(ME)
    peopleOf(owner.mms).forget([guest.node])
    expect(await cli('')).toMatch(/^\?.*Off[^]*Whose is a device marked \?/m)
  }, 60_000)

  it('refuses what it can’t read before anything is asked', () => {
    for (const line of ['nobody', 'mine', 'mine a b', 'place a', 'place a b --level read', 'place a --new', 'change', 'change Kim', 'change Kim --level work', 'remove', 'list --check'])
      expect(() => preparePeopleCommand(parseArgs(['people', ...line.split(' ')])), line).toThrow()
  })

  it('says what a change would stop, by kind', () => {
    expect(endsText({ turns: 2, messages: 0, goals: 0, schedules: 1, terminals: 0 })).toBe('Stops 2 turns and 1 schedule.')
    expect(endsText({ turns: 1, messages: 3, goals: 0, schedules: 0, terminals: 1 })).toBe('Stops 1 turn, 3 waiting messages and 1 terminal.')
  })
})
