import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { NetService } from '../../../src/mms/net/NetService'
import { newId } from '../../../src/shared/net'
import { DEFAULT_NET_FEATURE_FLAGS } from '../../../src/shared/featureFlags'
const cleanup: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close()
})
function service() {
  const path = realpathSync(mkdtempSync(join(tmpdir(), 'net-rollback-'))),
    net = new NetService({ profileDir: path })
  cleanup.push(
    () => rmSync(path, { recursive: true, force: true }),
    () => net.shutdown()
  )
  return { path, net }
}
async function linked() {
  const a = service(),
    b = service()
  await a.net.request('net.init', { listen: true })
  await a.net.request('net.protect', { passphrase: 'owned-rollback-profile' })
  const { invite } = (await a.net.request('bridge.invite', {})) as { invite: string }
  await b.net.request('bridge.join', { invite })
  const self = a.net.runtime().identity.self()!
  await vi.waitFor(() => expect(b.net.session(self.node).state()).toBe('open'))
  return { a, b, self }
}
it('retains actual late RPC ownership and open SQL after bounded uncertain drain', async () => {
  const { a, b, self } = await linked(),
    rt = a.net.runtime()
  let release!: () => void, entered!: () => void
  const hold = new Promise<void>((resolve) => {
      release = resolve
    }),
    admitted = new Promise<void>((resolve) => {
      entered = resolve
    })
  let sawAbort = false
  rt.db.database.exec('CREATE TABLE rollback_late_effect(value TEXT NOT NULL)')
  rt.rpc.register({
    method: 'fixture.rollback.delayed',
    capability: 'read',
    mutating: false,
    handle: async (_params, context) => {
      context.signal.addEventListener(
        'abort',
        () => {
          sawAbort = true
        },
        { once: true }
      )
      entered()
      await hold
      rt.db.transaction(() => {
        rt.db.charge(1)
        rt.db.database
          .prepare('INSERT INTO rollback_late_effect VALUES(?)')
          .run('settled after deadline')
      })
      return { settled: true }
    }
  })
  const rpc = b.net
    .session(self.node)
    .rpc('fixture.rollback.delayed', {}, { id: newId('rpc'), deadlineMs: 20000 })
    .catch((error) => error)
  await admitted
  try {
    await expect(a.net.request('net.disable', {})).rejects.toMatchObject({
      code: 'outcome_uncertain'
    })
    expect(sawAbort).toBe(true)
    expect(a.net.getActiveCount()).toBeGreaterThan(0)
    expect(a.net.status()).toMatchObject({
      enabled: false,
      restartRequired: true,
      error: 'outcome_uncertain',
      self
    })
    expect(rt.db.database.prepare('SELECT count(*) AS n FROM rollback_late_effect').get()!.n).toBe(
      0
    )
    expect(
      JSON.parse(
        rt.db.database.prepare('SELECT value FROM net_service_config').get()!.value as string
      )
    ).toMatchObject({ enabled: false, features: { netBridge: false, netSpaces: false } })
  } finally {
    release()
    await rpc
  }
  await vi.waitFor(() =>
    expect(rt.db.database.prepare('SELECT count(*) AS n FROM rollback_late_effect').get()!.n).toBe(
      1
    )
  )
  await vi.waitFor(() => expect(a.net.getActiveCount()).toBe(0))
  expect(rt.db.database.prepare('SELECT value FROM rollback_late_effect').get()!.value).toBe(
    'settled after deadline'
  )
}, 15000)
it('does not silently grandfather previously enabled profiles lacking explicit rollout flags', async () => {
  const { path, net } = service()
  await net.request('net.init', { listen: true })
  const rt = net.runtime(),
    prior = JSON.parse(
      rt.db.database.prepare('SELECT value FROM net_service_config').get()!.value as string
    )
  delete prior.features
  rt.db.database.prepare('UPDATE net_service_config SET value=?').run(JSON.stringify(prior))
  await net.shutdown()
  const restarted = new NetService({ profileDir: path })
  cleanup.push(() => restarted.shutdown())
  await restarted.start()
  expect(restarted.status()).toMatchObject({
    enabled: false,
    features: DEFAULT_NET_FEATURE_FLAGS,
    routes: []
  })
  await restarted.request('net.init', {})
  expect(restarted.status()).toMatchObject({
    enabled: true,
    features: { netBridge: true, netSpaces: true, netBridgeThreads: true }
  })
})
