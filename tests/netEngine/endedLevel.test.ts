/**
 * A computer whose pairing ended without its owner here removing it (it removed this one, or this Mousse was updated)
 * is paired again with the level it had: Allow shows it, and keeps it when nothing else is picked.
 */
import { afterAll, expect, it } from 'vitest'
import type { NetDatabase } from '../../src/mms/net/store/database'
import { accessPreset } from '../../src/shared/net/accessPresets'
import { eventually, rowFor, type Computer } from './checks/harness'
import { computer, fabricOf, stored } from './linkStateKit'
const FULL = accessPreset('full').fields
const fabric = fabricOf()
fabric.network.features.push('pair-with-ip')
afterAll(() => fabric.close(), 60_000)
const db = (on: Computer) => (on.mms.netEngine as any).started.rt.db.database as NetDatabase['database']
for (const why of ['removed_there', 'updated'])
  for (const how of ['ticket', 'address', 'link'])
    for (const source of ['hand', 'ssh', 'account'])
      // One of the Mousse ID that is removed there is in `linkTable`.
      if (why === 'updated' || source !== 'account') it(`${why} ${how} ${source}`, async () => {
        const n = `${why}-${how}-${source}`.replaceAll('_', '-')
        const [owner, caller] = [await computer(fabric, `${n}-o`), await computer(fabric, `${n}-c`)]
        const { callerOnOwner: node, ownerOnCaller } = await fabric.pair(owner, caller)
        await owner.dispatch('bridge.policy', { node, ...FULL }, true)
        if (source === 'ssh') db(owner).prepare("UPDATE net_engine_peers SET source='ssh' WHERE local_id=?").run(node)
        if (source === 'account') db(owner).prepare("UPDATE net_engine_peers SET source='account',computer_binding=? WHERE local_id=?").run('c'.repeat(64), node)
        if (why === 'removed_there') {
          await caller.dispatch('netEngine.remove', { node: ownerOnCaller }, true)
          await eventually(() => expect(stored(owner, node)?.state).toBe('ended'))
        } else {
          db(owner).exec('ALTER TABLE net_engine_peers ADD COLUMN addresses TEXT')
          await owner.mms.netEngine.stop()
          fabric.network.startWithNone(owner.endpoint)
          ;(owner.mms.netEngine as any).storedPeers = undefined
          await fabric.back(owner)
          await caller.dispatch('netEngine.remove', { node: ownerOnCaller }, true).catch(() => undefined)
        }
        const before = stored(owner, node)
        let joined: Promise<unknown> = Promise.resolve()
        if (how === 'address') {
          const s: any = await owner.dispatch('netEngine.invite', { kind: 'direct', way: 'lan' }, true)
          await caller.dispatch('netEngine.join.direct', { address: s.address, code: s.code }, true)
        } else if (how === 'ticket') {
          const invite: any = await owner.dispatch('netEngine.invite', { way: 'lan' }, true)
          joined = caller.dispatch('netEngine.join', { ticket: invite.uri }, true)
        } else {
          const link: any = await owner.dispatch('netEngine.invite', { kind: 'link', way: 'lan' }, true)
          joined = caller.dispatch('netEngine.join', { ticket: link.uri, arrival: 'link' }, true)
          await eventually(() => expect(caller.mms.netEngine.status().joins?.find((i) => i.invitation === link.invitation)?.needsCode).toBe(true))
          const { code } = owner.mms.netEngine.pairing().inviteShare(link.invitation)
          await caller.dispatch('netEngine.join.code', { invitation: link.invitation, code }, true)
        }
        let shown: unknown = 'none asked'
        if (how !== 'link') {
          await eventually(() => expect(owner.mms.netEngine.status().approvals).toHaveLength(1))
          const [a] = owner.mms.netEngine.status().approvals as any[]
          shown = a.access
          await owner.dispatch('netEngine.approve', { request: a.request, yes: true }, true)
        }
        await joined
        await eventually(() => expect(rowFor(owner, caller)?.state).toBe('connected'))
        const now = rowFor(owner, caller)!
        const p = owner.mms.net.runtime().policy.saved(now.localId)
        expect({ was: [before?.state, before?.ended?.why], sameId: now.localId === node, shown, saved: p }).toMatchObject({ was: ['ended', why], sameId: true, shown: how === 'link' ? 'none asked' : FULL, saved: FULL })
      }, 60_000)
