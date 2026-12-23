/**
 * The first start of a profile the helper before this one wrote (one device record per device came with this one):
 * two computers whose endpoints and device lists the old helper itself made, paired with each other there. Each starts,
 * says once that the other needs pairing once more, shows nothing of what was kept, and they pair, with neither side's
 * old grants in the way.
 *
 * `MOUSSE_NET_HELPER=<mousse-helper>` is the helper of this build, `MOUSSE_NET_ENGINE_OLD_HELPER=<mousse-helper>` one
 * from before it (mousse-net protocol 1.2). Skipped without both.
 */
import { cpSync, existsSync, renameSync } from 'node:fs'
import { afterAll, describe, expect, it } from 'vitest'
import { AppChannel } from '../../../src/mms/netEngine/helper/appChannel'
import { helperProfileId, initEndpoint, launchHelper } from '../../../src/mms/netEngine/helper/process'
import type { NetEngineService } from '../../../src/mms/netEngine/NetEngineService'
import { fingerprintOf } from '../../../src/mms/netEngine/pairing'
import type { NetDatabase } from '../../../src/mms/net/store/database'
import { newId } from '../../../src/shared/net'
import { device, fabricOf } from '../linkStateKit'
import { eventually, REAL_HELPER, type Computer } from './harness'

const OLD = process.env.MOUSSE_NET_ENGINE_OLD_HELPER?.trim()
const ADDRESS = 'tcp://100.101.7.9:47100'
/** What the app before kept of a device beside the helper. */
const OLD_COLUMNS = ['addresses', 'offered', 'ways_off', 'not_accepted', 'telling', 'kept_out', 'account_grant']

type Inside = { endpointPath: string; started: { rt: { db: NetDatabase } }; storedPeers?: unknown }
const inside = (on: { mms: { netEngine: NetEngineService } }) => on.mms.netEngine as unknown as Inside
const database = (on: Computer) => inside(on).started.rt.db.database

describe.runIf(REAL_HELPER && OLD)('a profile the helper before this one wrote', () => {
  const fabric = fabricOf()
  afterAll(() => fabric.close(), 60_000)

  /** A computer whose endpoint the old helper made; a copy of it as that helper left it stays beside it. */
  const made = (name: string) =>
    fabric.computer(name, (mms) => {
      const launch = mms.netEngine.launcher!
      mms.netEngine.launcher = async () => {
        const path = inside({ mms }).endpointPath
        if (!existsSync(path)) {
          await initEndpoint(OLD!, path, helperProfileId(mms.profileId), true)
          cpSync(path, `${path}.old`, { recursive: true })
        }
        return launch()
      }
    })

  /**
   * Puts `on` back to what the app and the helper before this one kept, with `other` paired and connected, and the
   * removal of `leaving` cut short: its grant is still there.
   */
  async function before(on: Computer, other: Computer, leaving: Computer): Promise<string> {
    const db = database(on)
    const node = newId('node')
    for (const column of OLD_COLUMNS) db.exec(`ALTER TABLE net_engine_peers ADD COLUMN ${column} TEXT`)
    const row = db.prepare(
      `INSERT INTO net_engine_peers(local_id,endpoint,fingerprint,grant,name,state,paired_at,own_enrollment,addresses,ways_off)
       VALUES(?,?,?,?,?,?,1,'x',?,?)`
    )
    // A helper numbers its grants from 0.
    for (const [grant, id, peer, state] of [['0', node, other, 'connected'], ['1', newId('node'), leaving, 'removing']] as const)
      row.run(id, peer.endpoint, fingerprintOf(peer.endpoint), grant, `${peer.name} computer`, state, `["${ADDRESS}"]`, '["relay"]')
    await on.mms.netEngine.stop()
    const path = inside(on).endpointPath
    renameSync(path, `${path}.new`)
    renameSync(`${path}.old`, path)

    const helper = launchHelper(OLD!, path, true)
    const app = new AppChannel(helper.pipe)
    const said = await app.request('hello', { proto: [1, 2], features: [], name: on.name, profile: helperProfileId(on.mms.profileId) })
    expect(said.identity).toBe(on.endpoint)
    for (const [index, { endpoint: identity, name }] of [other, leaving].entries()) {
      await app.request('peer.add', { identity, name })
      await app.request('peer.addresses.set', { identity, routes: [ADDRESS] })
      expect((await app.request('grant.add', { identity, name, role: 'full', ways: ['lan', 'tailnet'] })).grant).toBe(index)
    }
    const { peers } = (await app.request('peers.list')) as { peers: unknown[] }
    expect(peers).toHaveLength(2)
    helper.pipe.close()
    await helper.exited
    // The updated app is a new process: it opens its table itself.
    inside(on).storedPeers = undefined
    return node
  }

  it('starts on both computers, says once what to do, and pairs them again', async () => {
    const [desk, studio, laptop] = [await made('before-desk'), await made('before-studio'), await made('before-laptop')]
    const node = await before(desk, studio, laptop)
    await before(studio, desk, laptop)
    await fabric.back(desk)
    await fabric.back(studio)

    for (const [on, other] of [[desk, studio], [studio, desk]] as const) {
      const status = on.mms.netEngine.status()
      expect(on.endpoint).toBe(String(on.engine.info.identity))
      expect(status.devices).toEqual([])
      expect((status.ended ?? []).map(({ name, why }) => [name, why])).toEqual([[`${other.name} computer`, 'updated']])
      // Nor does the helper still let one of them in.
      expect(await on.engine.request('peers.list')).toMatchObject({ peers: [] })
      expect(await on.engine.request('grants.list')).toMatchObject({ grants: [] })
      const columns = database(on).prepare('PRAGMA table_info(net_engine_peers)').all().map(({ name }) => String(name))
      expect(columns.filter((name) => OLD_COLUMNS.includes(name))).toEqual([])
    }

    const { callerOnOwner, ownerOnCaller } = await fabric.pair(desk, studio)
    expect(callerOnOwner).toBe(node)
    await eventually(() => {
      expect(device(desk, callerOnOwner)?.state).toBe('connected')
      expect(device(studio, ownerOnCaller)?.state).toBe('connected')
    })
    for (const on of [desk, studio]) {
      const status = on.mms.netEngine.status()
      expect(status.devices).toHaveLength(1)
      expect(JSON.stringify(status.devices)).not.toContain('100.101.7.9')
      expect(status.devices[0]!.waysOff).toBeUndefined()
      expect(status.ended ?? []).toEqual([])
    }
  }, 90_000)
})
