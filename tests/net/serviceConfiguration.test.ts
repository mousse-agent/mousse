import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, expect, it } from 'vitest'
import { NetService } from '../../src/mms/net/NetService'
import { newId } from '../../src/shared/net'
import { letThem, mine } from '../access/people'

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

function service(path: string): NetService {
  const net = new NetService({ profileDir: path })
  cleanups.push(() => net.shutdown())
  return net
}

async function profile(settings: Record<string, unknown> = {}) {
  const path = mkdtempSync(join(tmpdir(), 'net-configuration-'))
  cleanups.push(() => rmSync(path, { recursive: true, force: true }))
  const net = service(path)
  await net.request('net.init', { listen: true, port: 0 })
  const { db, people } = net.runtime()
  const reader = newId('node')
  const own = newId('node')
  letThem(people, reader, 'read', ['p1'])
  mine(people, own)
  if (Object.keys(settings).length) {
    const row = db.database.prepare('SELECT value FROM net_service_config').get()!
    const config = { ...JSON.parse(String(row.value)), ...settings }
    db.database.prepare('UPDATE net_service_config SET value=?').run(JSON.stringify(config))
  }
  await net.shutdown()
  return { path, reader, own }
}

function persisted(path: string) {
  const database = new DatabaseSync(join(path, 'net', 'net.db'), { readOnly: true })
  try {
    return {
      settings: database.prepare('SELECT value FROM net_service_config').get(),
      people: database.prepare('SELECT * FROM net_node_person JOIN net_person ON id=person ORDER BY node').all()
    }
  } finally {
    database.close()
  }
}

it.each([
  ['global bot access', { shareBots: false }],
  ['an unknown setting', { unknownAccessFlag: true }],
  ['global bot access alongside rollout flags', { shareBots: false, features: { netBridge: true, netSpaces: true } }]
] as const)('refuses %s before activating the network', async (_name, settings) => {
  const { path } = await profile(settings)
  const before = persisted(path)
  const net = service(path)

  await net.start()
  expect(net.status()).toMatchObject({ enabled: false, error: 'storage_corrupt', peers: [], routes: [] })
  expect(net.openedRuntime()).toBeUndefined()
  await expect(net.ensureEngineRuntime()).rejects.toMatchObject({ code: 'storage_corrupt' })
  await expect(net.request('net.init', {})).rejects.toMatchObject({ code: 'storage_corrupt' })
  expect(persisted(path)).toEqual(before)
})

it.each([
  ['network rollout flags', { features: { netBridge: true, netSpaces: true } }],
  ['partial network rollout flags', { features: { netBridge: false, netSpaces: true, netBridgeThreads: false } }],
  ['prepared join flag', { preparedForJoin: true }]
] as const)('drops retired %s on load and keeps whose each device is', async (_name, settings) => {
  const { path, reader, own } = await profile(settings)
  const net = service(path)
  await net.start()

  expect(net.status().enabled).toBe(true)
  expect(net.status().error).toBeUndefined()
  expect(net.runtime().people.personOf(reader)).toMatchObject({ name: 'Kim', level: 'read', projects: ['p1'] })
  expect(net.runtime().people.personOf(own)).toMatchObject({ id: 'me', level: 'full' })
  const saved = JSON.parse(String(persisted(path).settings?.value)) as Record<string, unknown>
  expect(saved).not.toHaveProperty('features')
  expect(saved).not.toHaveProperty('preparedForJoin')
})

it('restarts with whose each device is', async () => {
  const { path, reader, own } = await profile()
  const net = service(path)
  await net.start()

  expect(net.status().enabled).toBe(true)
  expect(net.runtime().people.personOf(reader)).toMatchObject({ name: 'Kim', level: 'read', projects: ['p1'] })
  expect(net.runtime().people.personOf(own)).toMatchObject({ id: 'me', level: 'full' })
})

it('refuses a layout it does not know before either network runtime opens', async () => {
  const { path } = await profile()
  const database = new DatabaseSync(join(path, 'net', 'net.db'))
  database.exec('ALTER TABLE net_person DROP COLUMN name')
  database.close()
  const before = persisted(path)
  const net = service(path)

  await net.start()
  expect(net.status()).toMatchObject({ enabled: false, error: 'unsupported_version', peers: [], routes: [] })
  expect(net.openedRuntime()).toBeUndefined()
  await expect(net.ensureEngineRuntime()).rejects.toMatchObject({ code: 'unsupported_version' })
  await expect(net.request('net.init', {})).rejects.toMatchObject({ code: 'unsupported_version' })
  expect(persisted(path)).toEqual(before)
})
