/**
 * The network database's step 3 (`net/store/database.ts`): a database of step 2, with every kind of switch a device could
 * have and devices of both networks, becomes one of step 3 in one transaction, and nobody may do more after it than
 * before. `fixtures/net-step-2.sql` is the old layout, kept as it was.
 */
import { generateKeyPairSync } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, expect, it } from 'vitest'
import { ME } from '../../src/shared/accessByPerson'
import { systemClock } from '../../src/mms/net/clock'
import { SqliteBridgeAudit } from '../../src/mms/net/store/audit'
import { NetDatabase } from '../../src/mms/net/store/database'
import { isUnplaced, SqlitePeople } from '../../src/mms/net/store/people'
import { fullDevices } from '../../src/mms/netEngine/fullDevices'
import { DeviceRegistry } from '../../src/mms/netEngine/store'
import { newId, type NodeId } from '../../src/shared/net'

const cleanups: Array<() => void> = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup()
})

type Fields = { blocked?: 0 | 1; mode?: string; terminal?: 0 | 1; editor?: 0 | 1; bots?: string; reach?: string; work?: 0 | 1 }
/** Every combination of the old switches. */
const EVERY: Fields[] = [0, 1].flatMap((blocked) =>
  ['ask', 'accept_edits', 'auto', 'full'].flatMap((mode) =>
    [0, 1].flatMap((terminal) =>
      [0, 1].flatMap((editor) =>
        ['off', 'use', 'full'].flatMap((bots) =>
          ['none', 'launched', 'all'].flatMap((reach) => [0, 1].map((work) => ({ blocked, mode, terminal, editor, bots, reach, work }) as Fields))
        )
      )
    )
  )
)

function old({ workOnThreads }: { workOnThreads?: boolean } = {}) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'net-step-')))
  cleanups.push(() => rmSync(home, { recursive: true, force: true }))
  mkdirSync(join(home, 'net'))
  const path = join(home, 'net', 'net.db')
  const db = new DatabaseSync(path)
  db.exec(readFileSync(new URL('../fixtures/net-step-2.sql', import.meta.url), 'utf8'))
  if (workOnThreads !== undefined) db.prepare('INSERT INTO net_service_config VALUES(1,?)').run(JSON.stringify({ version: 1, workOnThreads }))
  return {
    home,
    path,
    db,
    /** A pairing over the engine, or a connection of the older networking. */
    pair(network: 'engine' | 'net', { phone = false, state }: { phone?: boolean; state?: string } = {}): NodeId {
      const node = newId('node') as NodeId
      if (network === 'engine')
        db.prepare("INSERT INTO net_engine_peers(local_id,endpoint,fingerprint,grant,name,state,paired_at,device_kind) VALUES(?,?,'f','1','A device',?,1,?)").run(node, `endpoint-${node}`, state ?? 'connected', phone ? 'phone' : null)
      else {
        db.prepare("INSERT INTO net_connections VALUES(?,?,'user',1)").run(node, state ?? 'connected')
        if (phone) db.prepare("INSERT INTO net_authority_node_kinds VALUES(?,'phone','node',1)").run(node)
      }
      return node
    },
    switches: (node: NodeId, { blocked = 0, mode = 'accept_edits', terminal = 0, editor = 0, bots = 'use', reach = 'launched', work = 1 }: Fields) =>
      void db.prepare('INSERT INTO net_node_policy VALUES(?,?,?,?,?,?,?,?,1)').run(node, blocked, mode, terminal, editor, bots, reach, work),
    update(options: { fault?: (point: string) => void } = {}) {
      db.close()
      const net = new NetDatabase({ profileDir: home, ...options })
      cleanups.push(() => net.close())
      return { net, people: new SqlitePeople(net) }
    }
  }
}

it.each(['engine', 'net'] as const)('gives each device of the %s networking what it had, at most: Full only where it could run anything', (network) => {
  const before = old()
  const devices = EVERY.map((fields) => {
    const node = before.pair(network)
    before.switches(node, fields)
    return { node, fields }
  })
  const { net, people } = before.update()
  for (const { node, fields } of devices) {
    const person = people.personOf(node)
    expect(person.level, JSON.stringify(fields)).toBe(fields.blocked ? 'off' : fields.work && fields.mode === 'full' ? 'full' : 'read')
    // Nobody was asked whose it is, so it is nobody's, and nobody is me.
    expect([isUnplaced(person, node), person.id === ME, person.projects]).toEqual([true, false, null])
  }
  expect(people.list().map(({ id }) => id)).toEqual([ME])
  expect(net.database.prepare('PRAGMA user_version').get()).toEqual({ user_version: 3 })
  // The old switches are gone, and the result is the layout a new database has.
  net.close()
  expect(() => new NetDatabase({ profileDir: before.home }).close()).not.toThrow()
})

it('goes by the kind of a device without switches of its own, and turns all off where no other device could work here', () => {
  for (const workOnThreads of [undefined, true, false]) {
    const before = old({ workOnThreads })
    const nodes = {
      phone: before.pair('engine', { phone: true }),
      computer: before.pair('engine'),
      oldPhone: before.pair('net', { phone: true }),
      oldComputer: before.pair('net'),
      full: before.pair('engine')
    }
    before.switches(nodes.full, { mode: 'full' })
    const { people } = before.update()
    const levels = Object.fromEntries(Object.entries(nodes).map(([name, node]) => [name, people.personOf(node).level]))
    expect(levels, String(workOnThreads)).toEqual(
      workOnThreads === false
        ? { phone: 'off', computer: 'off', oldPhone: 'off', oldComputer: 'off', full: 'off' }
        : { phone: 'full', computer: 'read', oldPhone: 'full', oldComputer: 'read', full: 'full' }
    )
  }
})

it('says which devices have Full, before the update and after it, by the ids the lists of devices know them by', () => {
  const before = old()
  const [laptop, phone, noBots, reader, gone] = [before.pair('engine'), before.pair('net', { phone: true }), before.pair('engine'), before.pair('engine'), before.pair('engine', { state: 'removed' })]
  for (const node of [laptop, gone]) before.switches(node, { mode: 'full' })
  before.switches(noBots, { mode: 'full', bots: 'off' })
  before.switches(reader, { mode: 'auto' })
  const endpoint = generateKeyPairSync('ed25519').publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('hex')
  before.db.prepare('UPDATE net_engine_peers SET endpoint=? WHERE local_id=?').run(endpoint, laptop)
  const known = [[laptop, DeviceRegistry.keyOf(endpoint)], [phone]]
  expect(new Set(fullDevices(before.home))).toEqual(new Set([...known, []]))
  // Read only: the update is still to come, and finds everything.
  const { net, people } = before.update()
  expect(people.personOf(laptop).level).toBe('full')
  net.close()
  // Nothing says any more whose bots were switched off.
  expect(new Set(fullDevices(before.home))).toEqual(new Set([...known, [noBots]]))
  expect(fullDevices(join(before.home, 'nowhere'))).toEqual([])
})

it('knows nobody of a device that is not paired: back, it is asked about anew', () => {
  const before = old()
  const left = [...['removing', 'removed', 'key_replaced', 'replaced', 'ended'].map((state) => before.pair('engine', { state })), before.pair('net', { state: 'disconnected' }), newId('node') as NodeId]
  for (const node of left) before.switches(node, { mode: 'full', terminal: 1 })
  const { net, people } = before.update()
  for (const node of left) expect([people.known(node), people.personOf(node).level]).toEqual([false, 'off'])
  // The engine's own table opens on it, and forgets what it kept of the old switches.
  new DeviceRegistry(net)
  expect(net.database.prepare("SELECT name FROM pragma_table_info('net_engine_pending_access')").all().map(({ name }) => name)).not.toContain('had_access')
})

it('keeps the log: each row counts once and names nobody, and a refusal that comes again writes nothing', () => {
  const before = old()
  const node = before.pair('engine')
  before.switches(node, { mode: 'full' })
  before.db.prepare("INSERT INTO bridge_audit(at,node,kind,method,outcome) VALUES(1,?,'change','threads.rename','ok')").run(node)
  const { net, people } = before.update()
  const audit = new SqliteBridgeAudit(net, systemClock, (of) => people.personOf(of))
  for (let asked = 0; asked < 3; asked++) audit.refused(node, 'git.log', 'off')
  expect(audit.recent(10, node)).toMatchObject([{ method: 'git.log' }, { method: 'threads.rename', outcome: 'ok' }])
  expect(audit.reads(node)).toEqual([])
  const me = people.place([node], ME)
  audit.record({ node, method: 'threads.pin', outcome: 'ok', kind: 'change' })
  expect(audit.ofPerson(me.id, people.nodesOf(me.id)).map(({ method, person }) => [method, person])).toEqual([['threads.pin', ME], ['git.log', undefined], ['threads.rename', undefined]])
})

it.each([
  ['stopped half way', undefined],
  ['with a column nobody knows', 'ALTER TABLE net_node_policy ADD COLUMN restrict_to TEXT'],
  ['without its switches', 'DROP TABLE net_node_policy']
])('leaves a database %s as it was', (_name, change) => {
  const before = old()
  before.switches(before.pair('engine'), { mode: 'full' })
  if (change) before.db.exec(change)
  const fault = (point: string): void => {
    if (point === 'database.update.beforeCommit') throw new Error('stopped')
  }
  expect(() => before.update({ fault })).toThrow(change ? expect.objectContaining({ code: 'unsupported_version' }) : 'stopped')
  const db = new DatabaseSync(before.path)
  expect(db.prepare('PRAGMA user_version').get()).toEqual({ user_version: 2 })
  expect(db.prepare("SELECT name FROM sqlite_schema WHERE name='net_person'").get()).toBeUndefined()
  if (!change?.startsWith('DROP')) expect(db.prepare('SELECT max_permission_mode AS mode FROM net_node_policy').all()).toEqual([{ mode: 'full' }])
  db.close()
})
