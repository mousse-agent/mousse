/**
 * What an owner does with two of their computers, start to end, with two services that each run a helper of their own:
 * remove and pair again, remove while the other one is off. `waysOffJourneys.test.ts` has those that turn a way off. Each
 * journey ends by reading what BOTH computers list, and what both helpers still let in and dial.
 *
 * `MOUSSE_NET_HELPER=<mousse-helper>` runs it over the real helper; without it the fake one answers.
 */
import { afterAll, describe, expect, it, vi } from 'vitest'
import type { NodeId } from '../../../src/shared/net'
import { linkState } from '../../../src/shared/netEngine/deviceState'
import { give } from '../../access/modes'
import { computer, sleep } from '../linkStateKit'
import { approveAll, inviteWay } from './harness'
import { eventually, journeys, NOTHING, sees } from './journeys'

vi.hoisted(() => {
  Object.assign(process.env, {
    MOUSSE_NET_ENGINE_ROW_STUCK_MS: '2000',
    MOUSSE_NET_ENGINE_TELL_REMOVED_MS: '500'
  })
})

describe('journeys of two computers', () => {
  const { fabric, paired, bothWork, oneWorks, remove } = journeys()
  afterAll(() => fabric.close(), 120_000)

  it('is connected both ways on both computers within moments of Allow', async () => {
    const [a, b] = await Promise.all([computer(fabric, 'allow-a'), computer(fabric, 'allow-b')])
    const invite = await a!.dispatch('netEngine.invite', { way: inviteWay() }, true)
    const joining = b!.dispatch('netEngine.join', { ticket: invite.uri, access: { level: 'full' } }, true)
    await eventually(() => expect(a!.mms.netEngine.status().approvals).toHaveLength(1))
    await a!.dispatch('netEngine.approve', { request: a!.mms.netEngine.status().approvals[0]!.request, yes: true, access: { level: 'full' } }, true)
    const allowed = Date.now()
    give(b!, ((await joining) as { node: NodeId }).node, 'full')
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
      const invite = await a.dispatch('netEngine.invite', { way: inviteWay(), ...(link ? { kind: 'link', access: { level: 'full' } } : {}) }, true)
      const joining = b.dispatch('netEngine.join', { ticket: invite.uri, ...(link ? { arrival: 'link' } : {}), access: { level: 'full' } }, true) as Promise<unknown>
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
        give(b, ((await joining) as { node: NodeId }).node, 'full')
      } finally {
        stop()
      }
      await bothWork(a, b)
    },
    90_000
  )
})
