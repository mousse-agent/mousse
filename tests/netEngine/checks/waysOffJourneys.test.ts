/**
 * What an owner does with two of their computers, as in `linkJourneys.test.ts`, when one of the ways between them is
 * turned off: let the other one in no more, turn the only way off and add it again.
 */
import { afterAll, describe, expect, it, vi } from 'vitest'
import type { NodeId } from '../../../src/shared/net'
import { computer, sleep, stopsLettingIn } from '../linkStateKit'
import { approveAll, REAL_HELPER, type Computer } from './harness'
import { eventually, journeys, sees } from './journeys'

vi.hoisted(() => {
  Object.assign(process.env, {
    MOUSSE_NET_ENGINE_ROW_STUCK_MS: '2000',
    MOUSSE_NET_ENGINE_TELL_REMOVED_MS: '500'
  })
})

/** Which side turns the way off (who lets in, or who dials), and how it comes back. */
const WAY_NAMES = ['way-in-on', 'way-in-paired', 'way-out-on', 'way-out-paired']

describe('journeys of two computers with a way turned off', () => {
  const { fabric, paired, works, oneWorks } = journeys()
  if (REAL_HELPER) for (const name of WAY_NAMES) fabric.mapClass(name, 'tailnet')
  afterAll(() => fabric.close(), 120_000)

  it('lets the other one in no more, restarts both, and still uses it', async () => {
    const { a, b, bOnA } = await paired('one-in')
    await stopsLettingIn(a, bOnA)
    const settled = async () => {
      const node = a.mms.netEngine.status().devices[0]!.node as NodeId
      await fabric.connect(a, node)
      expect(await sees(a, b)).toEqual({ listed: ['connected out'], ended: [], letsIn: 0, dials: 1 })
      expect(await sees(b, a)).toEqual({ listed: ['connected in'], ended: [], letsIn: 1, dials: 0 })
      // What each may do on the other: the one left using it, all it had; the other way, nothing until it asks.
      expect(a.mms.netEngine.status().devices[0]?.access.there).toMatchObject({ kind: 'level', level: 'full' })
      expect(b.mms.netEngine.status().devices[0]?.access.there).toMatchObject({ kind: 'level', level: 'off' })
    }
    await eventually(settled)
    await Promise.all([fabric.restartEngine(a), fabric.restartEngine(b)])
    await works(a, a.mms.netEngine.status().devices[0]!.node as NodeId)
    await eventually(settled)
  }, 90_000)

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
      await b.dispatch('netEngine.join', { ticket: invite.uri, access: { level: 'off' } }, true)
    } finally {
      stop()
    }
    return pair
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
