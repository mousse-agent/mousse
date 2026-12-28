/**
 * The network database's steps 3 through 5 (`net/store/database.ts`): a database of step 2, with every kind of switch a device
 * could have and devices of both networks, or one of step 3, where a mode was a person's, becomes one with a mode for
 * each device in one transaction, and no device may do more after it than before. `fixtures/net-step-2.sql` is the
 * oldest layout, kept as it was.
 */
import { generateKeyPairSync } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { systemClock } from '../../src/mms/net/clock'
import { SqliteBridgeAudit } from '../../src/mms/net/store/audit'
import { NetDatabase } from '../../src/mms/net/store/database'
import { SqliteDeviceAccess } from '../../src/mms/net/store/deviceAccess'
import { fullDevices } from '../../src/mms/netEngine/fullDevices'
import { DeviceRegistry } from '../../src/mms/netEngine/store'
import { newId, type NodeId } from '../../src/shared/net'

/** What the build with people added to the layout of step 2, kept as it was. */
const STEP_3 = `
CREATE TABLE net_person(id TEXT PRIMARY KEY, name TEXT NOT NULL, level TEXT NOT NULL CHECK(level IN ('off','read','full')), projects TEXT CHECK(projects IS NULL OR (level='read' AND json_valid(projects) AND json_type(projects)='array')), CHECK(id!='me' OR level='full')) STRICT;
CREATE TABLE net_node_person(node TEXT PRIMARY KEY, person TEXT NOT NULL REFERENCES net_person(id)) STRICT;
INSERT INTO net_person(id,name,level) VALUES('me','Me','full');
ALTER TABLE bridge_audit ADD COLUMN person TEXT;
DROP TABLE net_node_policy;
PRAGMA user_version=3;
`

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
      return { net, devices: new SqliteDeviceAccess(net) }
    }
  }
}

it('upgrades step 4 atomically and assigns a period only to existing Full grants', () => {
  const before = old()
  const phone = before.pair('engine', { phone: true })
  const reader = before.pair('net', { phone: true })
  const { net, devices } = before.update()
  devices.set([phone], { level: 'full' })
  devices.set([reader], { level: 'read' })
  net.database.exec('ALTER TABLE net_device_access DROP COLUMN full_period; PRAGMA user_version=4')
  net.close()
  expect(() => new NetDatabase({ profileDir: before.home, fault: (point) => {
    if (point === 'database.update.beforeCommit') throw new Error('stopped')
  } })).toThrow('stopped')
  const db = new DatabaseSync(before.path)
  try {
    expect(db.prepare('PRAGMA user_version').get()).toEqual({ user_version: 4 })
    expect(db.prepare('PRAGMA table_info(net_device_access)').all().map(row => row.name)).not.toContain('full_period')
  } finally {
    db.close()
  }
  const reopened = new NetDatabase({ profileDir: before.home })
  cleanups.push(() => reopened.close())
  const live = new SqliteDeviceAccess(reopened)
  expect(live.fullAccessPeriod(phone)).toMatch(/^[a-f0-9]{32}$/)
  expect(live.fullAccessPeriod(reader)).toBeUndefined()
  expect(live.of(reader).level).toBe('read')
})

it('preserves a phone approval period across restart but never across losing Full access', () => {
  const before = old()
  const node = before.pair('engine', { phone: true })
  const { devices } = before.update()
  devices.set([node], { level: 'full' })
  const first = devices.fullAccessPeriod(node)
  expect(first).toMatch(/^[a-f0-9]{32}$/)
  devices.set([node], { level: 'full' })
  expect(devices.fullAccessPeriod(node)).toBe(first)
  const reopened = new NetDatabase({ profileDir: before.home })
  cleanups.push(() => reopened.close())
  const live = new SqliteDeviceAccess(reopened)
  expect(live.fullAccessPeriod(node)).toBe(first)
  devices.set([node], { level: 'read' })
  expect(live.fullAccessPeriod(node)).toBeUndefined()
  devices.set([node], { level: 'full' })
  const second = live.fullAccessPeriod(node)
  expect(second).toBeTruthy()
  expect(second).not.toBe(first)
  devices.forget([node])
  expect(live.fullAccessPeriod(node)).toBeUndefined()
  devices.set([node], { level: 'full' })
  expect(live.fullAccessPeriod(node)).not.toBe(second)
})

it.each(['engine', 'net'] as const)('gives each device of the %s networking what it had, at most: Full only where it could run anything', (network) => {
  const before = old()
  const pairs = EVERY.map((fields) => {
    const node = before.pair(network)
    before.switches(node, fields)
    return { node, fields }
  })
  const { net, devices } = before.update()
  for (const { node, fields } of pairs)
    expect(devices.of(node), JSON.stringify(fields)).toEqual({ level: fields.blocked ? 'off' : fields.work && fields.mode === 'full' ? 'full' : 'read', projects: null })
  expect(devices.nodes()).toHaveLength(pairs.length)
  expect(net.database.prepare('PRAGMA user_version').get()).toEqual({ user_version: 5 })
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
    const { devices } = before.update()
    const levels = Object.fromEntries(Object.entries(nodes).map(([name, node]) => [name, devices.of(node).level]))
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
  const { net, devices } = before.update()
  expect(devices.of(laptop).level).toBe('full')
  net.close()
  // Nothing says any more whose bots were switched off.
  expect(new Set(fullDevices(before.home))).toEqual(new Set([...known, [noBots]]))
  expect(fullDevices(join(before.home, 'nowhere'))).toEqual([])
})

it('keeps no mode of a device that is not paired: back, it starts at Off', () => {
  const before = old()
  const left = [...['removing', 'removed', 'key_replaced', 'replaced', 'ended'].map((state) => before.pair('engine', { state })), before.pair('net', { state: 'disconnected' }), newId('node') as NodeId]
  for (const node of left) before.switches(node, { mode: 'full', terminal: 1 })
  const { net, devices } = before.update()
  for (const node of left) expect([devices.has(node), devices.of(node).level]).toEqual([false, 'off'])
  // The engine's own table opens on it, and forgets what it kept of the old switches.
  new DeviceRegistry(net)
  expect(net.database.prepare("SELECT name FROM pragma_table_info('net_engine_pending_access')").all().map(({ name }) => name)).not.toContain('had_access')
})

it('keeps the log: each row counts once, and a refusal that comes again writes nothing', () => {
  const before = old()
  const node = before.pair('engine')
  before.switches(node, { mode: 'full' })
  before.db.prepare("INSERT INTO bridge_audit(at,node,kind,method,outcome) VALUES(1,?,'change','threads.rename','ok')").run(node)
  const { net, devices } = before.update()
  const audit = new SqliteBridgeAudit(net, systemClock)
  for (let asked = 0; asked < 3; asked++) audit.refused(node, 'git.log', 'off')
  expect(audit.recent(10, [node])).toMatchObject([{ method: 'git.log' }, { method: 'threads.rename', outcome: 'ok' }])
  expect(audit.reads(node)).toEqual([])
  expect(devices.of(node).level).toBe('full')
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
  expect(db.prepare("SELECT name FROM sqlite_schema WHERE name IN ('net_person','net_device_access')").all()).toEqual([])
  if (!change?.startsWith('DROP')) expect(db.prepare('SELECT max_permission_mode AS mode FROM net_node_policy').all()).toEqual([{ mode: 'full' }])
  db.close()
})

describe('from modes of people to modes of devices', () => {
  /** A database of step 3 with `people`, each with its devices. */
  function ofPeople(people: ReadonlyArray<{ id: string; level: string; projects?: string; nodes: NodeId[] }>) {
    const before = old()
    const { db } = before
    db.exec(STEP_3)
    for (const { id, level, projects, nodes } of people) {
      if (id !== 'me') db.prepare('INSERT INTO net_person VALUES(?,?,?,?)').run(id, `Name of ${id}`, level, projects ?? null)
      for (const node of nodes) db.prepare('INSERT INTO net_node_person VALUES(?,?)').run(node, id)
    }
    return before
  }

  it('gives each device what its person had, projects too, and forgets the people', () => {
    const [laptop, desk, kims, kimsPhone, off, all, three] = Array.from({ length: 7 }, () => newId('node'))
    const unplaced = newId('node')
    const before = ofPeople([
      { id: 'me', level: 'full', nodes: [laptop!, desk!] },
      { id: 'person_kim', level: 'read', projects: '["one",null]', nodes: [kims!, kimsPhone!] },
      { id: 'person_lee', level: 'off', nodes: [off!] },
      { id: 'person_sam', level: 'read', nodes: [all!] },
      { id: 'person_ana', level: 'read', projects: '["site","notes","shop"]', nodes: [three!] },
      // A device paired before there were people was one by itself.
      { id: unplaced, level: 'full', nodes: [unplaced] }
    ])
    before.db.prepare("INSERT INTO bridge_audit(at,node,kind,method,outcome,person) VALUES(1,?,'change','threads.rename','ok','person_kim')").run(kims!)
    const { net, devices } = before.update()
    expect(Object.fromEntries(devices.nodes().map((node) => [node, devices.of(node)]))).toEqual({
      [laptop!]: { level: 'full', projects: null },
      [desk!]: { level: 'full', projects: null },
      [kims!]: { level: 'read', projects: ['one', null] },
      [kimsPhone!]: { level: 'read', projects: ['one', null] },
      [off!]: { level: 'off', projects: null },
      [all!]: { level: 'read', projects: null },
      [three!]: { level: 'read', projects: ['site', 'notes', 'shop'] },
      [unplaced]: { level: 'full', projects: null }
    })
    // One that isn't in it may do nothing, and nobody has picked a mode for it.
    expect([devices.of(newId('node')).level, devices.has(newId('node'))]).toEqual(['off', false])
    const text = JSON.stringify([...net.database.prepare("SELECT sql FROM sqlite_schema WHERE sql IS NOT NULL").all(), ...net.database.prepare('SELECT * FROM bridge_audit').all()])
    expect(text).toContain('threads.rename')
    expect(text).not.toMatch(/person/)
    net.close()
    // It is the layout a new database has, and stays as it is.
    expect(() => new NetDatabase({ profileDir: before.home }).close()).not.toThrow()
  })

  it('says which devices have Full before it and after it', () => {
    const [mine, reader] = [newId('node'), newId('node')]
    const before = ofPeople([{ id: 'me', level: 'full', nodes: [mine] }, { id: 'person_kim', level: 'read', nodes: [reader] }])
    expect(fullDevices(before.home)).toEqual([[mine]])
    before.update().net.close()
    expect(fullDevices(before.home)).toEqual([[mine]])
  })

  it('leaves a database it stopped in as it was', () => {
    const node = newId('node')
    const before = ofPeople([{ id: 'person_kim', level: 'read', nodes: [node] }])
    expect(() => before.update({ fault: (point) => { if (point === 'database.update.beforeCommit') throw new Error('stopped') } })).toThrow('stopped')
    const db = new DatabaseSync(before.path)
    expect(db.prepare('PRAGMA user_version').get()).toEqual({ user_version: 3 })
    expect(db.prepare('SELECT node,person FROM net_node_person').all()).toEqual([{ node, person: 'person_kim' }])
    db.close()
  })
})
