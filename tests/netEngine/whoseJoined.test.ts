/**
 * Whoever joins another computer says whose it is, in every way of joining, and what follows from it: somebody who may
 * do something here is let in as well, and somebody with Off, or nobody, is only used.
 */
import { afterAll, describe, expect, it } from 'vitest'
import { ME } from '../../src/shared/accessByPerson'
import type { Whose } from '../../src/shared/people'
import { give, own, peopleOf, personHere } from '../access/people'
import { approveAll, eventually, rowFor, type Computer } from './checks/harness'
import { computer, fabricOf, sshAdd } from './linkStateKit'

const KIM = { name: 'Kim', level: 'read', projects: [null] } as const
const LEE = { name: 'Lee', level: 'off' } as const
const NOBODY = { name: '', level: 'off' }

const fabric = fabricOf()
fabric.network.features!.push('pair-with-ip')
afterAll(() => fabric.close(), 60_000)
let made = 0

const two = async () => {
  made += 1
  const [host, joiner] = await Promise.all([computer(fabric, `whose-host-${made}`), computer(fabric, `whose-joiner-${made}`)])
  return { host: host!, joiner: joiner! }
}
const saying = (whose?: Whose) => (whose === undefined ? {} : { whose })
const names = (on: Computer) => peopleOf(on.mms).list().map(({ name }) => name).sort()

/** `joiner` joins `host`, whose owner says yes, in each of the ways there are. */
const WAYS: Record<string, (host: Computer, joiner: Computer, whose?: Whose) => Promise<unknown>> = {
  'a code on its screen': async (host, joiner, whose) => {
    const { uri } = await host.dispatch('netEngine.invite', { way: 'lan' }, true)
    return joiner.dispatch('netEngine.join', { ticket: uri, ...saying(whose) }, true)
  },
  'a link': async (host, joiner, whose) => {
    const { uri, invitation } = await host.dispatch('netEngine.invite', { kind: 'link', way: 'lan', whose: ME }, true)
    const joined = joiner.dispatch('netEngine.join', { ticket: uri, arrival: 'link', ...saying(whose) }, true)
    await eventually(() => expect(joiner.mms.netEngine.status().joins?.[0]?.needsCode).toBe(true))
    await joiner.dispatch('netEngine.join.code', { invitation, code: host.mms.netEngine.pairing().inviteShare(invitation).code }, true)
    return joined
  },
  'its address and code': async (host, joiner, whose) => {
    const { address, code } = await host.dispatch('netEngine.invite', { kind: 'direct', way: 'lan' }, true)
    const { join } = await joiner.dispatch('netEngine.join.direct', { address, code, ...saying(whose) }, true)
    return eventually(() => expect(joiner.mms.netEngine.status().directJoins?.find((item) => item.join === join)?.done).toBeDefined())
  }
}
async function joins(how: string, host: Computer, joiner: Computer, whose?: Whose) {
  const stop = approveAll(host)
  try {
    await WAYS[how]!(host, joiner, whose)
  } finally {
    stop()
  }
}
/** The joiner uses the host, and is used by it as well when `both`. */
const settled = (host: Computer, joiner: Computer, both: boolean) =>
  eventually(() => {
    const row = rowFor(joiner, host)
    expect(row).toMatchObject({ state: 'connected' })
    expect({ ways: row!.ways, granted: row!.grant !== '' }).toEqual(both ? { ways: undefined, granted: true } : { ways: 'out', granted: false })
    expect(rowFor(host, joiner)).toMatchObject({ state: 'connected', ...(both ? {} : { ways: 'in' }) })
  })
const whoIs = (on: Computer, other: Computer) => personHere(on, rowFor(on, other)!.localId)

it('keeps whose a computer is that is let in while this one is still starting', async () => {
  const { host, joiner } = await two()
  const lists = host.fake!.hold('grants.list')
  const starting = host.mms.netEngine.pairing().recover()
  // Its owner has said Allow, and whose it is; the helper has not let it in yet.
  const answers = host.fake!.hold('approval.answer')
  const joined = joins('a code on its screen', host, joiner, ME)
  await eventually(() => expect(host.fake!.held('approval.answer')).toBe(1))
  lists()
  await starting
  answers()
  await joined
  await settled(host, joiner, true)
  expect(whoIs(host, joiner)).toMatchObject({ id: ME, level: 'full' })
}, 60_000)

describe.each(Object.keys(WAYS))('joining a computer by %s', (how) => {
  it.each([
    ['mine', ME, true, { id: ME, level: 'full' }],
    ['somebody’s who may read', KIM, true, KIM],
    ['somebody’s with Off', LEE, false, LEE],
    ['nobody’s, as nobody said', undefined, false, NOBODY]
  ] as const)('that is %s', async (_, whose, both, person) => {
    const { host, joiner } = await two()
    await joins(how, host, joiner, whose as Whose | undefined)
    await settled(host, joiner, both)
    expect(whoIs(joiner, host)).toMatchObject(person)
    expect(whoIs(host, joiner).id).toBe(ME)
  }, 60_000)

  // A link says of one that lets this computer in already that it wasn't used, and changes nothing.
  it.skipIf(how === 'a link')('says it anew for one that is here already, and leaves it whose it is when nothing is said', async () => {
    const { host, joiner } = await two()
    await fabric.pair(host, joiner)
    give(joiner, rowFor(joiner, host)!.localId, 'read')
    await joins(how, host, joiner)
    await settled(host, joiner, true)
    expect(whoIs(joiner, host)).toMatchObject({ name: 'Kim', level: 'read' })
    await joins(how, host, joiner, LEE)
    await eventually(() => expect(whoIs(joiner, host)).toMatchObject(LEE))
    // Nobody is left who has no computer.
    await eventually(() => expect(names(joiner)).toEqual(['Lee', 'Me']))
  }, 60_000)
})

describe('whose a computer is', () => {
  it('is said of somebody there is, before anything is sent', async () => {
    const { host, joiner } = await two()
    const { uri } = await host.dispatch('netEngine.invite', { way: 'lan' }, true)
    for (const [method, params] of [
      ['netEngine.join', { ticket: uri }],
      ['netEngine.join.direct', { address: '192.168.64.9:47100', code: 'K7QM-2XPA-9RTE' }],
      ['netEngine.ssh.connect', { routeId: 'r', target: 'box', host: 'box', user: 'me', newLabel: 'Work' }]
    ] as const) {
      await expect(joiner.dispatch(method, { ...params, whose: 'person_gone' }, true)).rejects.toThrow('There is no such person here.')
      await expect(joiner.dispatch(method, { ...params, whose: { name: 'Kim' } }, true)).rejects.toThrow(/takes whose/)
    }
    expect(host.mms.netEngine.status().approvals).toEqual([])
    expect(joiner.mms.netEngine.status().devices).toEqual([])
  }, 60_000)

  it('is not changed by a join that comes to nothing', async () => {
    const { host, joiner } = await two()
    await fabric.pair(host, joiner)
    const node = rowFor(joiner, host)!.localId
    give(joiner, node, 'read')
    const kim = personHere(joiner, node)
    // Removed there, and not heard here: the row still serves, and the join is a new ceremony beside it.
    fabric.decide = (row) => (row.from === host.endpoint && row.header.t === 'access.state' ? 'drop' : undefined)
    await host.dispatch('netEngine.remove', { node: rowFor(host, joiner)!.localId }, true)
    fabric.decide = undefined
    const { uri } = await host.dispatch('netEngine.invite', { way: 'lan' }, true)
    const joined = joiner.dispatch('netEngine.join', { ticket: uri, whose: ME }, true)
    await eventually(() => expect(host.mms.netEngine.status().approvals).toHaveLength(1))
    expect(personHere(joiner, node)).toEqual(kim)
    await host.dispatch('netEngine.approve', { request: host.mms.netEngine.status().approvals[0]!.request, yes: false }, true)
    await expect(joined).rejects.toBeDefined()
    expect(personHere(joiner, node)).toEqual(kim)
  }, 60_000)

  it.each([['its code', false], ['its link', true]] as const)('is kept through a restart while the other owner has not answered (%s)', async (_, link) => {
    const { host, joiner } = await two()
    if (!link) {
      await fabric.pair(host, joiner)
      // Removed there, and not heard here: the join is kept beside the row that still serves.
      fabric.decide = (row) => (row.from === host.endpoint && row.header.t === 'access.state' ? 'drop' : undefined)
      await host.dispatch('netEngine.remove', { node: rowFor(host, joiner)!.localId }, true)
      fabric.decide = undefined
    }
    const { uri, invitation } = await host.dispatch('netEngine.invite', { way: 'lan', ...(link ? { kind: 'link', whose: ME } : {}) }, true)
    const release = joiner.fake!.hold('join')
    const joined = joiner.dispatch('netEngine.join', { ticket: uri, whose: KIM, ...(link ? { arrival: 'link' } : {}) }, true).catch(() => undefined)
    await eventually(() => expect(joiner.fake!.held('join')).toBe(1))
    await fabric.restartEngine(joiner)
    release()
    await joined
    if (link) {
      // "Pairing didn't finish": Retry, with what was said the first time.
      const node = rowFor(joiner, host)!.localId
      await eventually(() => expect(joiner.mms.netEngine.pairing().linkUnfinished(node)).toBe(true))
      void joiner.dispatch('netEngine.retry', { node }, true).catch(() => undefined)
      await eventually(() => expect(joiner.mms.netEngine.status().joins?.[0]?.needsCode).toBe(true))
      await joiner.dispatch('netEngine.join.code', { invitation, code: host.mms.netEngine.pairing().inviteShare(invitation).code }, true)
    } else {
      const { request } = await eventually(() => {
        expect(host.mms.netEngine.status().approvals).toHaveLength(1)
        return host.mms.netEngine.status().approvals[0]!
      })
      await host.dispatch('netEngine.approve', { request, yes: true, whose: ME }, true)
    }
    await eventually(() => expect(whoIs(joiner, host)).toMatchObject(KIM))
    await settled(host, joiner, true)
  }, 60_000)

  it('goes with an add over SSH, new or of a computer paired already', async () => {
    const { host, joiner } = await two()
    await sshAdd(fabric, joiner, host, 'whose-host.test', KIM)
    await eventually(() => expect(rowFor(joiner, host)).toMatchObject({ state: 'connected' }))
    expect(whoIs(joiner, host)).toMatchObject(KIM)
    expect(whoIs(host, joiner)).toMatchObject(NOBODY)
    expect(JSON.stringify(rowFor(joiner, host)!.ssh)).not.toContain('Kim')

    const other = await two()
    await fabric.pair(other.host, other.joiner)
    await sshAdd(fabric, other.joiner, other.host, 'whose-paired.test', KIM)
    expect(whoIs(other.joiner, other.host)).toMatchObject(KIM)
  }, 60_000)
})

describe('somebody asks for more', () => {
  /** `joiner` may do nothing on `host`, and asks for `level`. Answers how the owner answers. */
  async function asks(level: 'read' | 'full') {
    const { host, joiner } = await two()
    await fabric.pair(host, joiner)
    const node = rowFor(host, joiner)!.localId, there = rowFor(joiner, host)!.localId
    give(host, node, 'off')
    await eventually(() => expect(joiner.mms.netEngine.status().devices[0]?.access.there).toMatchObject({ kind: 'level', raise: expect.arrayContaining([level]) }))
    await joiner.dispatch('netEngine.access.ask', { node: there, level }, true)
    const { request } = await eventually(() => {
      const ask = host.mms.netEngine.status().accessAsks?.[0]
      expect(ask).toMatchObject({ node, level })
      return ask!
    })
    const answer = (more: Record<string, unknown>) => host.dispatch('netEngine.access.answer', { node, request, yes: true, ...more }, true)
    return { host, node, answer }
  }

  it('and gets the level its owner picks, in the answer itself', async () => {
    const { host, node, answer } = await asks('full')
    for (const wrong of [{ level: 'work' }, { projects: [null] }, { level: 'read', projects: 'all' }, { level: 'read', whose: ME }, { level: 'read', yes: false }])
      await expect(answer(wrong)).rejects.toThrow(/takes/)
    expect(personHere(host, node).level).toBe('off')
    await answer({ level: 'read', projects: [null] })
    expect(personHere(host, node)).toMatchObject({ name: 'Kim', level: 'read', projects: [null] })
    expect(host.mms.netEngine.status().accessAsks ?? []).toEqual([])
  }, 60_000)

  it('and gets the level asked for when its owner picks none', async () => {
    const { host, node, answer } = await asks('full')
    await answer({})
    expect(personHere(host, node)).toMatchObject({ name: 'Kim', level: 'full' })
  }, 60_000)
})

describe('a change of people', () => {
  it('is told to every window, and moves what other computers read the page again on, whatever changed', async () => {
    const { host, joiner } = await two()
    await fabric.pair(host, joiner)
    const node = rowFor(host, joiner)!.localId
    give(host, node, 'read', [null])
    const { id: person } = personHere(host, node)
    let told = 0
    const services = host.mms
    services.events.on('protocol:event', ({ type, data }: { type?: string; data?: any }) => {
      if (type === 'ui.notify' && data?.kind === 'net-engine' && data.profileId === services.profileId) told += 1
    })
    for (const [method, change] of [
      ['people.change', { person, level: 'full' }],
      ['people.change', { person, name: 'Kim L' }],
      ['people.change', { person, level: 'read', projects: [null] }],
      ['people.change', { person, projects: null }],
      ['people.place', { device: node, whose: ME }],
      ['people.place', { device: node, whose: { name: 'Sam', level: 'off' } }]
    ] as const) {
      const before = told
      const digest = await services.people.digest()
      await host.dispatch(method, change, true)
      expect(told, JSON.stringify(change)).toBeGreaterThan(before)
      expect(await services.people.digest(), JSON.stringify(change)).not.toBe(digest)
    }
    // Not by its page alone: an answer to a request, or anything else that places a device, says so too.
    const before = told
    own(host, node)
    expect(told).toBeGreaterThan(before)
  }, 60_000)
})
