/**
 * The first start of a profile from before the helper kept one record per device: the helper has none of the old ones,
 * so every device pairs once more. The app starts, says so once for all of them, shows nothing of the old records, and
 * a device paired again has the name and the level it had. Over the fake helper; the real one's own update of an old
 * endpoint is in `checks/oldProfile.test.ts`.
 */
import { afterAll, describe, expect, it } from 'vitest'
import type { NetDatabase } from '../../src/mms/net/store/database'
import type { NodeId } from '../../src/shared/net'
import { eventually, type Computer } from './checks/harness'
import { computer, device, fabricOf, stored } from './linkStateKit'

const database = (on: Computer) =>
  (on.mms.netEngine as unknown as { started: { rt: { db: NetDatabase } } }).started.rt.db.database

/** What the desktop kept of its own beside the helper's records, and no longer has. */
const OLD_COLUMNS = ['addresses', 'offered', 'reach', 'typed', 'ways_off', 'not_accepted', 'telling', 'kept_out', 'regrant', 'account_grant']

describe('a profile from before the helper’s device records', () => {
  const fabric = fabricOf()
  afterAll(() => fabric.close(), 60_000)

  it('starts, says once that its devices need pairing once more, and pairs them as they were', async () => {
    const desk = await computer(fabric, 'was-desk'),
      studio = await computer(fabric, 'was-studio'),
      laptop = await computer(fabric, 'was-laptop'),
      account = await computer(fabric, 'was-account')
    const { callerOnOwner: node } = await fabric.pair(desk, studio)
    await fabric.pair(desk, laptop)
    const { callerOnOwner: linked } = await fabric.pair(desk, account)
    desk.mms.net.runtime().policy.set(node, { terminal: true, maxPermissionMode: 'full' })
    // One removed there earlier stays said as it was.
    const gone = await computer(fabric, 'was-gone')
    const { callerOnOwner: goneOnDesk, ownerOnCaller: deskOnGone } = await fabric.pair(desk, gone)
    await gone.dispatch('netEngine.remove', { node: deskOnGone }, true)
    await eventually(() => expect(stored(desk, goneOnDesk)?.state).toBe('ended'))

    // Another is removed there while this computer is still finishing that.
    const late = await computer(fabric, 'was-late')
    const { callerOnOwner: lateOnDesk } = await fabric.pair(desk, late)
    desk.mms.net.runtime().policy.set(lateOnDesk, { terminal: true, maxPermissionMode: 'full' })

    // The table as the app before kept it, one device linked by the Mousse ID, one pairing never finished.
    const db = database(desk)
    for (const column of OLD_COLUMNS) db.exec(`ALTER TABLE net_engine_peers ADD COLUMN ${column} TEXT`)
    db.prepare('UPDATE net_engine_peers SET addresses=?,ways_off=?,not_accepted=? WHERE local_id=?')
      .run('["tcp://100.101.7.9:47100"]', '["relay"]', '{"at":1}', node)
    db.prepare("UPDATE net_engine_peers SET source='account',computer_binding=? WHERE local_id=?").run('c'.repeat(64), linked)
    db.exec(`INSERT INTO net_engine_peers(local_id,endpoint,fingerprint,grant,name,state,paired_at,own_enrollment)
      VALUES('nod_0000000000000000000000000a','${'9'.repeat(64)}','f','','Half','consented',1,'x')`)
    db.prepare("UPDATE net_engine_peers SET state='removing',ended=? WHERE local_id=?").run(JSON.stringify({ at: 7, why: 'removed_there' }), lateOnDesk)
    await desk.mms.netEngine.stop()
    // The new helper starts with no devices.
    fabric.network.startWithNone(desk.endpoint)
    // The updated app is a new process: it opens the table itself.
    ;(desk.mms.netEngine as unknown as { storedPeers?: unknown }).storedPeers = undefined
    await fabric.back(desk)

    const status = () => desk.mms.netEngine.status()
    const updated = () => (status().ended ?? []).filter(({ why }) => why === 'updated')
    expect(status().devices).toEqual([])
    expect(updated().map(({ name }) => name).sort()).toEqual(['was-laptop computer', 'was-studio computer'])
    // The one the Mousse ID linked comes back with it: nothing is said of it.
    expect((status().ended ?? []).map((item) => item.node)).not.toContain(linked)
    expect((status().ended ?? []).find((item) => item.node === lateOnDesk)).toMatchObject({ why: 'removed_there', at: 7 })
    expect(desk.mms.net.runtime().policy.get(lateOnDesk)).toMatchObject({ terminal: true, maxPermissionMode: 'full' })
    const columns = database(desk).prepare('PRAGMA table_info(net_engine_peers)').all().map(({ name }) => String(name))
    expect(columns.filter((name) => OLD_COLUMNS.includes(name))).toEqual([])
    expect(stored(desk, 'nod_0000000000000000000000000a' as NodeId)).toBeUndefined()

    // It pairs as any new device does, with what was kept for it, and no route of the old record.
    const again = await fabric.pair(desk, studio)
    expect(again.callerOnOwner).toBe(node)
    expect(device(desk, node)).toMatchObject({ state: 'connected', name: 'was-studio computer' })
    expect(device(desk, node)?.waysOff).toBeUndefined()
    expect(device(desk, node)?.notAccepted).toBeUndefined()
    expect(JSON.stringify(device(desk, node)?.routes ?? [])).not.toContain('100.101.7.9')
    expect(desk.mms.net.runtime().policy.get(node)).toMatchObject({ terminal: true, maxPermissionMode: 'full' })
    expect(updated().map(({ name }) => name)).toEqual(['was-laptop computer'])

    // Read once, it is said no more, also after a restart, and the start after it ends nothing.
    await desk.dispatch('netEngine.ended.dismiss', { node: updated()[0]!.node }, true)
    await fabric.restartEngine(desk)
    expect(updated()).toEqual([])
    await eventually(() => expect(device(desk, node)?.state).toBe('connected'))
  }, 60_000)
})
