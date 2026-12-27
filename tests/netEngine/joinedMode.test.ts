/**
 * Whoever joins another computer picks what it may do here, in every way of joining, and what follows from it: one that
 * may do something here is let in as well, and one that is Off, or that nothing was picked for, is only used.
 */
import { afterAll, describe, expect, it } from 'vitest'
import type { GivenAccess } from '../../src/shared/access'
import { give, modeHere, modesOf } from '../access/modes'
import { approveAll, eventually, rowFor, type Computer } from './checks/harness'
import { computer, fabricOf, sshAdd } from './linkStateKit'

const READ = { level: 'read', projects: [null] } as const
const OFF = { level: 'off' } as const

const fabric = fabricOf()
fabric.network.features!.push('pair-with-ip')
afterAll(() => fabric.close(), 60_000)
let made = 0

const two = async () => {
  made += 1
  const [host, joiner] = await Promise.all([computer(fabric, `joined-host-${made}`), computer(fabric, `joined-joiner-${made}`)])
  return { host: host!, joiner: joiner! }
}
const picking = (access?: GivenAccess) => (access === undefined ? {} : { access })

/** `joiner` joins `host`, whose owner says yes, in each of the ways there are. */
const WAYS: Record<string, (host: Computer, joiner: Computer, access?: GivenAccess) => Promise<unknown>> = {
  'a code on its screen': async (host, joiner, access) => {
    const { uri } = await host.dispatch('netEngine.invite', { way: 'lan' }, true)
    return joiner.dispatch('netEngine.join', { ticket: uri, ...picking(access) }, true)
  },
  'a link': async (host, joiner, access) => {
    const { uri, invitation } = await host.dispatch('netEngine.invite', { kind: 'link', way: 'lan', access: { level: 'full' } }, true)
    const joined = joiner.dispatch('netEngine.join', { ticket: uri, arrival: 'link', ...picking(access) }, true)
    await eventually(() => expect(joiner.mms.netEngine.status().joins?.[0]?.needsCode).toBe(true))
    await joiner.dispatch('netEngine.join.code', { invitation, code: host.mms.netEngine.pairing().inviteShare(invitation).code }, true)
    return joined
  },
  'its address and code': async (host, joiner, access) => {
    const { address, code } = await host.dispatch('netEngine.invite', { kind: 'direct', way: 'lan' }, true)
    const { join } = await joiner.dispatch('netEngine.join.direct', { address, code, ...picking(access) }, true)
    return eventually(() => expect(joiner.mms.netEngine.status().directJoins?.find((item) => item.join === join)?.done).toBeDefined())
  }
}
async function joins(how: string, host: Computer, joiner: Computer, access?: GivenAccess) {
  const stop = approveAll(host)
  try {
    await WAYS[how]!(host, joiner, access)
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
const modeOf = (on: Computer, other: Computer) => modeHere(on, rowFor(on, other)!.localId)

it('keeps the mode picked for a computer that is let in while this one is still starting', async () => {
  const { host, joiner } = await two()
  const lists = host.fake!.hold('grants.list')
  const starting = host.mms.netEngine.pairing().recover()
  // Its owner has said Allow and picked a mode; the helper has not let it in yet.
  const answers = host.fake!.hold('approval.answer')
  const joined = joins('a code on its screen', host, joiner, { level: 'full' })
  await eventually(() => expect(host.fake!.held('approval.answer')).toBe(1))
  lists()
  await starting
  answers()
  await joined
  await settled(host, joiner, true)
  expect(modeOf(host, joiner)).toMatchObject({ level: 'full' })
}, 60_000)

describe.each(Object.keys(WAYS))('joining a computer by %s', (how) => {
  it.each([
    ['with Full', { level: 'full' }, true, { level: 'full' }],
    ['with Read-only', READ, true, READ],
    ['with Off', OFF, false, OFF],
    ['with nothing picked', undefined, false, OFF]
  ] as const)('%s', async (_, access, both, mode) => {
    const { host, joiner } = await two()
    await joins(how, host, joiner, access as GivenAccess | undefined)
    await settled(host, joiner, both)
    expect(modeOf(joiner, host)).toMatchObject(mode)
    expect(modeOf(host, joiner).level).toBe('full')
  }, 60_000)

  // A link says of one that lets this computer in already that it wasn't used, and changes nothing.
  it.skipIf(how === 'a link')('sets it anew for one that is here already, and leaves its mode when nothing is picked', async () => {
    const { host, joiner } = await two()
    await fabric.pair(host, joiner)
    give(joiner, rowFor(joiner, host)!.localId, 'read')
    await joins(how, host, joiner)
    await settled(host, joiner, true)
    expect(modeOf(joiner, host)).toMatchObject({ level: 'read' })
    await joins(how, host, joiner, OFF)
    await eventually(() => expect(modeOf(joiner, host)).toMatchObject(OFF))
    // Nothing is kept of the pairing it took the place of.
    await eventually(() => expect(modesOf(joiner.mms).nodes()).toEqual([rowFor(joiner, host)!.localId]))
  }, 60_000)
})

describe('the mode picked for a computer', () => {
  it('is checked before anything is sent', async () => {
    const { host, joiner } = await two()
    const { uri } = await host.dispatch('netEngine.invite', { way: 'lan' }, true)
    for (const [method, params] of [
      ['netEngine.join', { ticket: uri }],
      ['netEngine.join.direct', { address: '192.168.64.9:47100', code: 'K7QM-2XPA-9RTE' }]
    ] as const) {
      for (const access of ['full', {}, { level: 'work' }, { level: 'full', projects: [null] }, { level: 'read', projects: 'all' }])
        await expect(joiner.dispatch(method, { ...params, access }, true)).rejects.toThrow(/takes access/)
    }
    expect(host.mms.netEngine.status().approvals).toEqual([])
    expect(joiner.mms.netEngine.status().devices).toEqual([])
  }, 60_000)

  it('is not changed by a join that comes to nothing', async () => {
    const { host, joiner } = await two()
    await fabric.pair(host, joiner)
    const node = rowFor(joiner, host)!.localId
    give(joiner, node, 'read')
    const read = modeHere(joiner, node)
    // Removed there, and not heard here: the row still serves, and the join is a new ceremony beside it.
    fabric.decide = (row) => (row.from === host.endpoint && row.header.t === 'access.state' ? 'drop' : undefined)
    await host.dispatch('netEngine.remove', { node: rowFor(host, joiner)!.localId }, true)
    fabric.decide = undefined
    const { uri } = await host.dispatch('netEngine.invite', { way: 'lan' }, true)
    const joined = joiner.dispatch('netEngine.join', { ticket: uri, access: { level: 'full' } }, true)
    await eventually(() => expect(host.mms.netEngine.status().approvals).toHaveLength(1))
    expect(modeHere(joiner, node)).toEqual(read)
    await host.dispatch('netEngine.approve', { request: host.mms.netEngine.status().approvals[0]!.request, yes: false }, true)
    await expect(joined).rejects.toBeDefined()
    expect(modeHere(joiner, node)).toEqual(read)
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
    const { uri, invitation } = await host.dispatch('netEngine.invite', { way: 'lan', ...(link ? { kind: 'link', access: { level: 'full' } } : {}) }, true)
    const release = joiner.fake!.hold('join')
    const joined = joiner.dispatch('netEngine.join', { ticket: uri, access: READ, ...(link ? { arrival: 'link' } : {}) }, true).catch(() => undefined)
    await eventually(() => expect(joiner.fake!.held('join')).toBe(1))
    await fabric.restartEngine(joiner)
    release()
    await joined
    if (link) {
      // "Pairing didn't finish": Retry, with the mode picked the first time.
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
      await host.dispatch('netEngine.approve', { request, yes: true, access: { level: 'full' } }, true)
    }
    await eventually(() => expect(modeOf(joiner, host)).toMatchObject(READ))
    await settled(host, joiner, true)
  }, 60_000)

  it('is not part of an add over SSH: the one added never uses this computer', async () => {
    const { host, joiner } = await two()
    await sshAdd(fabric, joiner, host, 'joined-host.test')
    await eventually(() => expect(rowFor(joiner, host)).toMatchObject({ state: 'connected' }))
    expect([modesOf(joiner.mms).has(rowFor(joiner, host)!.localId), modeOf(host, joiner).level]).toEqual([false, 'off'])
  }, 60_000)
})

describe('a computer asks for more', () => {
  /** `joiner` may do nothing on `host`, and asks for `level`. Answers how `host` answers. */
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

  it('and gets the mode picked in the answer itself', async () => {
    const { host, node, answer } = await asks('full')
    for (const access of [{ level: 'work' }, { projects: [null] }, { level: 'read', projects: 'all' }, 'read'])
      await expect(answer({ access })).rejects.toThrow(/takes access/)
    expect(modeHere(host, node).level).toBe('off')
    await answer({ access: { level: 'read', projects: [null] } })
    expect(modeHere(host, node)).toMatchObject({ level: 'read', projects: [null] })
    expect(host.mms.netEngine.status().accessAsks ?? []).toEqual([])
  }, 60_000)

  it('and gets nothing while no mode is picked', async () => {
    const { host, node, answer } = await asks('full')
    await expect(answer({})).rejects.toThrow('Pick what it may do first.')
    expect(modeHere(host, node).level).toBe('off')
  }, 60_000)
})

describe('a change of mode', () => {
  it('is told to every window, and moves what other computers read the page again on, whatever changed', async () => {
    const { host, joiner } = await two()
    await fabric.pair(host, joiner)
    const node = rowFor(host, joiner)!.localId
    give(host, node, 'read', [null])
    let told = 0
    const services = host.mms
    services.events.on('protocol:event', (event: unknown) => {
      const { type, data } = event as { type?: string; data?: { kind?: string; profileId?: string } }
      if (type === 'ui.notify' && data?.kind === 'net-engine' && data.profileId === services.profileId) told += 1
    })
    for (const change of [{ level: 'full' }, { level: 'read', projects: [null] }, { projects: [] }, { level: 'read' }, { level: 'off' }]) {
      const before = told
      const digest = await services.deviceAccess.digest()
      await host.dispatch('deviceAccess.set', { device: node, ...change }, true)
      expect(told, JSON.stringify(change)).toBeGreaterThan(before)
      expect(await services.deviceAccess.digest(), JSON.stringify(change)).not.toBe(digest)
    }
    // Not by its page alone: an answer to a request, or anything else that sets a mode, says so too.
    const before = told
    give(host, node, 'full')
    expect(told).toBeGreaterThan(before)
  }, 60_000)
})
