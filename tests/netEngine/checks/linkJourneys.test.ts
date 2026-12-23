/**
 * What an owner does with two of their computers, start to end, with two services that each run a helper of their own:
 * remove and pair again, remove while the other one is off, end one direction, turn a way off. Each journey ends by
 * reading what BOTH computers list, and what both helpers still let in and dial.
 *
 * `MOUSSE_NET_HELPER=<mousse-helper>` runs it over the real helper; without it the fake one answers.
 */
import { afterAll, describe, expect, it, vi } from 'vitest'
import type { NodeId } from '../../../src/shared/net'
import { linkState } from '../../../src/shared/netEngine/deviceState'
import { approveAll, eventually as waitFor, inviteWay, REAL_HELPER, type Computer } from './harness'
import { computer, fabricOf, sleep } from '../linkStateKit'

vi.hoisted(() => {
  Object.assign(process.env, {
    MOUSSE_NET_ENGINE_ROW_STUCK_MS: '2000',
    MOUSSE_NET_ENGINE_TELL_REMOVED_MS: '500'
  })
})

const eventually = (check: () => void | Promise<void>) => waitFor(check, 20_000)
const endpoints = (list: unknown): string[] =>
  (Array.isArray(list) ? list : []).map((item: { identity: string }) => item.identity)

/** Everything `on` keeps of `other`: what its window lists, and what its helper lets in and knows to dial. */
async function sees(on: Computer, other: Computer) {
  const { devices, ended } = on.mms.netEngine.status()
  const helper = on.mms.netEngine.currentHelper()!
  const [grants, peers] = await Promise.all([helper.request('grants.list'), helper.request('peers.list')])
  return {
    listed: devices.map((row) => `${linkState(row).kind} ${row.direction ?? 'both'}`),
    ended: (ended ?? []).map((row) => [row.name, row.why]),
    letsIn: endpoints(grants.grants).filter((identity) => identity === other.endpoint).length,
    dials: endpoints(peers.peers).filter((identity) => identity === other.endpoint).length
  }
}
const NOTHING = { listed: [], ended: [], letsIn: 0, dials: 0 }
const BOTH_WAYS = { listed: ['connected both'], ended: [], letsIn: 1, dials: 1 }

/** Which side turns the way off (who lets in, or who dials), and how it comes back. */
const WAY_NAMES = ['way-in-on', 'way-in-paired', 'way-out-on', 'way-out-paired']

describe('journeys of two computers', () => {
  const fabric = fabricOf()
  fabric.network.features!.push('grant-ways')
  fabric.network.strict = true
  if (REAL_HELPER) for (const name of WAY_NAMES) fabric.mapClass(name, 'tailnet')
  afterAll(() => fabric.close(), 120_000)

  async function paired(name: string) {
    const [a, b] = await Promise.all([computer(fabric, `${name}-a`), computer(fabric, `${name}-b`)])
    // `b` joins `a`'s invitation, and lets it in too.
    const { callerOnOwner: bOnA, ownerOnCaller: aOnB } = await fabric.pair(a!, b!)
    return { a: a!, b: b!, bOnA, aOnB }
  }
  /** A call from `from` to `node` is served. */
  async function works(from: Computer, node: NodeId): Promise<void> {
    await fabric.connect(from, node)
    expect(await from.dispatch('projects.open', { node, path: fabric.folder() })).toBeTruthy()
  }
  /** Both use each other, on one row on each side, and calls go through both ways. */
  async function bothWork(a: Computer, b: Computer): Promise<void> {
    await eventually(async () => {
      expect(await sees(a, b)).toEqual(BOTH_WAYS)
      expect(await sees(b, a)).toEqual(BOTH_WAYS)
    })
    for (const from of [a, b]) {
      const node = from.mms.netEngine.status().devices[0]!.node as NodeId
      // Two computers just paired dial each other at the same time, and the helpers keep one of the connections: a call
      // on the other one is lost with it. Only that loss is asked again.
      let lost = 0
      await works(from, node).catch(async function again(error: { code?: string }): Promise<void> {
        if (error.code !== 'computer_offline' || (lost += 1) > 3) throw error
        await sleep(500)
        return works(from, node).catch(again)
      })
    }
  }
  const remove = (on: Computer, node: NodeId, direction?: 'in' | 'out') =>
    on.dispatch('netEngine.remove', { node, ...(direction ? { direction } : {}) }, true)

  it('is connected both ways on both computers within moments of Allow', async () => {
    const [a, b] = await Promise.all([computer(fabric, 'allow-a'), computer(fabric, 'allow-b')])
    const invite = await a!.dispatch('netEngine.invite', { way: inviteWay() }, true)
    const joining = b!.dispatch('netEngine.join', { ticket: invite.uri }, true)
    await eventually(() => expect(a!.mms.netEngine.status().approvals).toHaveLength(1))
    await a!.dispatch('netEngine.approve', { request: a!.mms.netEngine.status().approvals[0]!.request, yes: true }, true)
    const allowed = Date.now()
    await joining
    const states = () => [a!, b!].map((on) => on.mms.netEngine.status().devices.map((row) => `${linkState(row).kind} ${row.direction ?? 'both'}`))
    await eventually(() => expect(states()).toEqual([['connected both'], ['connected both']]))
    // Under one `pairingRetryMs` (5 s): a last step that was cut off does not leave it half paired for that long.
    expect(Date.now() - allowed).toBeLessThan(3_000)
    await bothWork(a!, b!)
  }, 60_000)

  it.each(['the one that invited', 'the one that joined'])(
    'removes on one side, and pairs again at once (removed at %s)',
    async (which) => {
      const { a, b, bOnA, aOnB } = await paired(which.endsWith('joined') ? 'once-j' : 'once-i')
      const [remover, node] = which.endsWith('joined') ? [b, aOnB] : [a, bOnA]
      await remove(remover, node)
      expect(await sees(remover, remover === a ? b : a)).toMatchObject({ listed: [], ended: [], letsIn: 0 })
      await fabric.pair(a, b)
      await bothWork(a, b)
      // Nothing of the earlier pairing comes back later either.
      await sleep(1_500)
      await bothWork(a, b)
    },
    90_000
  )

  it.each(['the one that invited', 'the one that joined'])(
    'leaves nothing on either side after a Remove, and says so once (removed at %s)',
    async (which) => {
      const { a, b, bOnA, aOnB } = await paired(which.endsWith('joined') ? 'gone-j' : 'gone-i')
      const [remover, node, other] = which.endsWith('joined') ? ([b, aOnB, a] as const) : ([a, bOnA, b] as const)
      await remove(remover, node)
      await eventually(async () => {
        expect(await sees(remover, other)).toEqual(NOTHING)
        expect(await sees(other, remover)).toEqual({ ...NOTHING, ended: [[`${remover.name} computer`, 'removed_there']] })
      })
    },
    60_000
  )

  it.each(['the one that invited', 'the one that joined'])(
    'removes while the other one is off, brings it back, and pairs again (removed at %s)',
    async (which) => {
      const { a, b, bOnA, aOnB } = await paired(which.endsWith('joined') ? 'off-j' : 'off-i')
      const [remover, node, other] = which.endsWith('joined') ? ([b, aOnB, a] as const) : ([a, bOnA, b] as const)
      await fabric.away(other)
      await remove(remover, node)
      expect(remover.mms.netEngine.status().devices).toEqual([])
      // It still owes the word after a restart of its own.
      await fabric.restartEngine(remover)
      expect(remover.mms.netEngine.status().devices).toEqual([])
      await fabric.back(other)
      await eventually(async () => {
        expect(await sees(other, remover)).toEqual({ ...NOTHING, ended: [[`${remover.name} computer`, 'removed_there']] })
        expect(await sees(remover, other)).toEqual(NOTHING)
      })
      await fabric.pair(a, b)
      await bothWork(a, b)
    },
    90_000
  )

  it.each(['both ways', 'one way'])('pairs again the moment the other one is back, before it heard of the removal (%s)', async (how) => {
    const back = how === 'both ways'
    const { a, b, bOnA } = await paired(back ? 'soon-b' : 'soon-o')
    await fabric.away(b)
    await remove(a, bOnA)
    await fabric.back(b)
    await fabric.pair(a, b, { back })
    const work = back ? bothWork : oneWorks
    await work(a, b)
    await sleep(1_500)
    await work(a, b)
  }, 90_000)

  it.each(['a scanned code', 'a Send link'])(
    'pairs again with a removal heard while the new join waits (%s)',
    async (how) => {
      const link = how === 'a Send link'
      const { a, b, bOnA, aOnB } = await paired(link ? 'late-l' : 'late-s')
      fabric.decide = (row) => (row.from === a.endpoint && row.header.t === 'access.state' ? 'drop' : undefined)
      await remove(a, bOnA)
      const invite = await a.dispatch('netEngine.invite', { way: inviteWay(), ...(link ? { kind: 'link' } : {}) }, true)
      const joining = b.dispatch('netEngine.join', { ticket: invite.uri, ...(link ? { arrival: 'link', back: true } : {}) }, true) as Promise<unknown>
      joining.catch(() => undefined)
      await eventually(() =>
        link
          ? expect(b.mms.netEngine.status().joins?.[0]?.needsCode).toBe(true)
          : expect(a.mms.netEngine.status().approvals).toHaveLength(1)
      )
      b.mms.netEngine.access().receive(aOnB, { t: 'access.state', granted: false, uses: false })
      expect(b.mms.netEngine.status().devices).toEqual([])
      // Long enough for what is left of the old pairing to be cleaned up, tries again included.
      await sleep(600)
      fabric.decide = undefined
      const stop = approveAll(a)
      try {
        if (link) {
          const { code } = a.mms.netEngine.pairing().inviteShare(invite.invitation)
          await b.dispatch('netEngine.join.code', { invitation: invite.invitation, code }, true)
        }
        await joining
      } finally {
        stop()
      }
      await bothWork(a, b)
    },
    90_000
  )

  it.each(['in', 'out'] as const)(
    'ends one direction (%s), restarts both, and the other one still works',
    async (direction) => {
      const { a, b, bOnA } = await paired(`one-${direction}`)
      await remove(a, bOnA, direction)
      // Who is left using the other, and who only lets it in. An owner's own access to give stays when the other
      // computer stops using it.
      const [user, host] = direction === 'in' ? [a, b] : [b, a]
      const settled = async () => {
        const node = user.mms.netEngine.status().devices[0]!.node as NodeId
        await fabric.connect(user, node)
        const gives = direction === 'in' ? { listed: ['connected out'], letsIn: 0 } : { listed: ['connected both'], letsIn: 1 }
        expect(await sees(user, host)).toEqual({ ...gives, ended: [], dials: 1 })
        expect(await sees(host, user)).toEqual({ listed: ['connected in'], ended: [], letsIn: 1, dials: 0 })
        // What each may do on the other: the one left using it, all it had; the other way, nothing until it asks.
        expect(user.mms.netEngine.status().devices[0]?.access.there).toMatchObject({ kind: 'level', level: 'work' })
        expect(host.mms.netEngine.status().devices[0]?.access.there).toMatchObject({ kind: 'level', level: 'none' })
      }
      await eventually(settled)
      await Promise.all([fabric.restartEngine(a), fabric.restartEngine(b)])
      const node = user.mms.netEngine.status().devices[0]!.node as NodeId
      await works(user, node)
      await eventually(settled)
    },
    90_000
  )

  /**
   * `b` uses `a` over Tailscale and nothing else: the same network is a way neither can turn off. With the real helper
   * `a`'s loopback port stands for a Tailscale address.
   */
  async function overTailscale(name: string, again?: { a: Computer; b: Computer }) {
    let pair = again
    if (!pair) {
      const b = await computer(fabric, `${name}-b`)
      const identity = Buffer.from(`endpoint-${name}`).toString('hex')
      fabric.network.routes.set(identity, [`tcp://100.101.8.${WAY_NAMES.indexOf(name) + 1}:47100`])
      fabric.network.ports.set(identity, 47100)
      pair = { a: await fabric.computer(name), b }
    }
    const { a, b } = pair
    const invite = await a.dispatch('netEngine.invite', { way: 'tailnet' }, true)
    const stop = approveAll(a)
    try {
      await b.dispatch('netEngine.join', { ticket: invite.uri, back: false, share: [] }, true)
    } finally {
      stop()
    }
    return pair
  }
  /** `b` uses `a`, on one row on each side, and its calls go through. */
  async function oneWorks(a: Computer, b: Computer): Promise<void> {
    // The helper connects again by itself; the fake one only when asked.
    if (!REAL_HELPER) await fabric.connect(b, b.mms.netEngine.status().devices[0]!.node as NodeId)
    await eventually(async () => {
      expect(await sees(b, a)).toEqual({ listed: ['connected out'], ended: [], letsIn: 0, dials: 1 })
      expect(await sees(a, b)).toEqual({ listed: ['connected in'], ended: [], letsIn: 1, dials: 0 })
    })
    const node = b.mms.netEngine.status().devices[0]!.node as NodeId
    await works(b, node)
  }

  it.each(WAY_NAMES)('turns the only way off, restarts both, does not use it, and works once added again (%s)', async (name) => {
    const { a, b } = await overTailscale(name)
    await oneWorks(a, b)
    const [on, other] = name.startsWith('way-in') ? [a, b] : [b, a]
    const row = () => on.mms.netEngine.status().devices[0]!
    const turn = (state: boolean) =>
      on.dispatch('netEngine.way.set', { node: row().node, way: 'tailnet', on: state, ...(state ? {} : { force: true }) }, true)
    await turn(false)
    await Promise.all([fabric.restartEngine(a), fabric.restartEngine(b)])
    await sleep(1_500)
    expect(row().waysOff).toEqual(['tailnet'])
    for (const side of [on, other]) {
      expect(side.mms.netEngine.status().devices).toHaveLength(1)
      expect(side.mms.netEngine.online(side.mms.netEngine.status().devices[0]!.node as NodeId)).toBe(false)
    }
    if (name.endsWith('paired')) await overTailscale(name, { a, b })
    else await turn(true)
    await oneWorks(a, b)
    expect(row().waysOff).toBeUndefined()
  }, 90_000)
})
