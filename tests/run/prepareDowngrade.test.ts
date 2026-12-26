import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { build } from 'esbuild'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { getCliBuildOptions } from '../../scripts/build-cli.mjs'
import { acquireMmsOwnerLease, MMS_LOCK_FILENAME, MmsOwnerBusyError, readOwnerRecord } from '../../src/mms/ownership/MmsOwnerLease'
import { OsLock } from '../../src/mms/platform/osLock'
import { createInstallationPaths } from '../../src/mms/profiles/paths'
import { ProfileManager } from '../../src/mms/profiles/ProfileManager'
import { END_CAUSE_FILE } from '../../src/mms/run/DaemonEpoch'
import { RUN_MIGRATIONS } from '../../src/mms/run/db/migrations'
import { ProfileDatabase } from '../../src/mms/run/db/ProfileDatabase'
import { packedTextBytes } from '../../src/mms/run/eventPayload'
import { prepareDowngrade, spaceNeeded } from '../../src/mms/run/prepareDowngrade'
import { RunStore } from '../../src/mms/run/RunStore'

/**
 * What it can meet: a service that runs, no database, one that went back already, one from a newer build, a failure or a
 * kill before the commit, a damaged event, and a person who starts this version again afterwards.
 */
const events = [{ text: 'first words 字 '.repeat(300) }, { text: 'short' }, { text: 'second words '.repeat(300) }]
const run = (more: { fault?: (point: string) => void; freeBytes?: () => number } = {}) => prepareDowngrade({ homeDir: home, waitMs: 0, ...more })
const file = (): string => join(root, 'run', 'run.db')
const marker = (): string => join(root, 'run', 'run.clean-shutdown')
let home: string
let root: string

const withDb = <T>(work: (db: ProfileDatabase) => T): T => {
  const db = new ProfileDatabase({ profileHome: root, checkpointIntervalMs: 0 })
  try { return work(db) } finally { db.close() }
}
const state = () => withDb((db) => ({ schema: db.userVersion(), rows: db.database.prepare('SELECT * FROM thread_events ORDER BY seq').all() }))
const read = () => withDb((db) => new RunStore(db).listEvents('t').map((event) => event.payload))
/** As a build that knows only the schemas up to 40. */
const readBefore = () => withDb((db) => {
  db.migrate(RUN_MIGRATIONS.filter((migration) => migration.version <= 40))
  return db.database.prepare('SELECT payload FROM thread_events ORDER BY seq').all().map((row) => JSON.parse(String(row.payload)))
})

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'mousse-downgrade-'))
  const profiles = ProfileManager.open(createInstallationPaths(home))
  profiles.initializeFresh()
  root = profiles.getPaths(profiles.getDefaultProfileId()).root
  withDb((db) => { const store = new RunStore(db); for (const payload of events) store.appendEvent({ threadId: 't', type: 'effect.status', payload }) })
})
afterEach(() => rmSync(home, { recursive: true, force: true }))

it('the version from before opens the database with every event whole, and this one upgrades it again', async () => {
  expect(readBefore).toThrow(expect.objectContaining({ code: 'downgrade_unsupported' }))
  expect(await run()).toEqual({ schema: 40, restored: 2 })
  expect(readOwnerRecord(home)).toBeNull()
  expect(await run()).toEqual({ schema: 40, restored: 0 })
  expect(readBefore()).toEqual(events)
  expect(read()).toEqual(events)
})

it('refuses while a service holds the home, touching nothing, and goes through once it is gone', async () => {
  const service = await acquireMmsOwnerLease(home, { kind: 'daemon', waitMs: 0 })
  const before = readFileSync(file())
  await expect(run()).rejects.toBeInstanceOf(MmsOwnerBusyError)
  expect(readFileSync(file()).equals(before)).toBe(true)
  expect(readOwnerRecord(home)?.token).toBe(service.owner.token)
  service.release()
  expect(await run()).toMatchObject({ restored: 2 })
})

describe('locks the home the service of that profile locks', () => {
  const refusesOthers = async (others: string[]) => {
    const service = await acquireMmsOwnerLease(home, { kind: 'daemon', waitMs: 0 })
    try {
      const before = readFileSync(file())
      await expect(run()).rejects.toBeInstanceOf(MmsOwnerBusyError)
      for (const homeDir of others) await expect(prepareDowngrade({ homeDir, waitMs: 0 }), homeDir).rejects.toThrow(/no profiles|outside|escape|owned/i)
      expect(readFileSync(file()).equals(before)).toBe(true)
    } finally {
      service.release()
    }
    expect(await run()).toMatchObject({ restored: 2 })
  }
  const link = (target: string, name: string): string => { symlinkSync(target, join(home, name), 'junction'); return join(home, name) }

  it('never the profile’s own folder, a link to it, or another installation it is linked into', async () => {
    const elsewhere = join(home, 'elsewhere')
    mkdirSync(elsewhere)
    cpSync(join(home, 'installation.json'), join(elsewhere, 'installation.json'))
    symlinkSync(join(home, 'profiles'), join(elsewhere, 'profiles'), 'junction')
    await refusesOthers([root, link(root, 'alias'), elsewhere])
  })

  it('also when the installation keeps its profiles folder behind a link of its own', async () => {
    renameSync(join(home, 'profiles'), join(home, 'data'))
    link(join(home, 'data'), 'profiles')
    await refusesOthers([root, join(home, 'data', basename(root))])
  })

  it.runIf(process.platform === 'win32')('also when that folder is spelled in other letter case', async () => {
    renameSync(join(home, 'profiles'), join(home, 'Profiles'))
    await refusesOthers([root, join(home, 'Profiles', basename(root))])
  })
})

it('a mistyped home is refused, not made', async () => {
  const typo = join(home, 'typo')
  await expect(prepareDowngrade({ homeDir: typo, waitMs: 0 })).rejects.toMatchObject({ code: 'bad_request' })
  expect(existsSync(typo)).toBe(false)
})

it('asks for the space the text needs, not what it takes compressed, and changes nothing without it', async () => {
  withDb((db) => { const store = new RunStore(db); for (let i = 0; i < 10; i++) store.appendEvent({ threadId: 't', type: 'effect.status', payload: { text: 'z'.repeat(650_000) } }) })
  const before = state()
  const needed = withDb((db) => spaceNeeded(statSync(file()).size, packedTextBytes(db)))
  await expect(run({ freeBytes: () => needed - 1 })).rejects.toMatchObject({ code: 'storage_full' })
  expect(state()).toEqual(before)
  let wal = 0
  await run({ freeBytes: () => needed, fault: (point) => { if (point === 'transaction.beforeCommit') wal = statSync(`${file()}-wal`).size } })
  // What it asked for covers the log and the larger file together.
  expect(wal).toBeGreaterThan(6_500_000)
  expect(wal + statSync(file()).size).toBeLessThan(needed)
})

it('no service can take the home while it runs', async () => {
  const taken: boolean[] = []
  await run({ fault: (point) => {
    if (point !== 'transaction.beforeCommit') return
    const lock = new OsLock(join(home, MMS_LOCK_FILENAME))
    taken.push(lock.tryLock())
    lock.release()
  } })
  expect(taken).toEqual([false])
  const next = await acquireMmsOwnerLease(home, { kind: 'daemon', waitMs: 0 })
  next.release()
})

it('a failure before the commit leaves the database as it was and lets go of the home', async () => {
  const before = state()
  await expect(run({ fault: (point) => { if (point === 'transaction.beforeCommit') throw new Error('disk gone') } })).rejects.toThrow('disk gone')
  expect(state()).toEqual(before)
  expect(await run()).toMatchObject({ restored: 2 })
})

it('a damaged event stops it with nothing changed', async () => {
  withDb((db) => db.database.prepare('UPDATE thread_events SET packed = substr(packed, 1, 40) WHERE seq = 3').run())
  const before = state()
  await expect(run()).rejects.toThrow()
  expect(state()).toEqual(before)
})

it('leaves a newer database and a profile without one alone', async () => {
  withDb((db) => db.database.exec('PRAGMA user_version=45'))
  await expect(run()).rejects.toMatchObject({ code: 'downgrade_unsupported' })
  expect(state().schema).toBe(45)
  rmSync(join(root, 'run'), { recursive: true })
  expect(await run()).toEqual({ schema: null, restored: 0 })
  expect(existsSync(join(root, 'run'))).toBe(false)
})

it('killed before the commit: the next start checks the database, nothing is lost, and it can run again', async () => {
  const repo = resolve(__dirname, '..', '..')
  // Beside the checkout, so the child resolves its packages from node_modules.
  const builds = join(repo, 'out', 'test-builds', `prepare-downgrade-${process.pid}`)
  mkdirSync(builds, { recursive: true })
  try {
    const bundle = join(builds, 'child.mjs')
    await build({ ...getCliBuildOptions(repo), entryPoints: [join(repo, 'tests', 'support', 'prepareDowngradeChild.ts')], outfile: bundle, sourcemap: false, logLevel: 'silent', plugins: [] })
    const before = state()
    // The last service ended on purpose, so a start would not check the database but for the kill.
    writeFileSync(join(root, 'run', END_CAUSE_FILE), '1 requested')
    expect(withDb((db) => db.ranQuickCheck)).toBe(false)
    const child = spawnSync(process.execPath, [bundle, home], { encoding: 'utf-8', timeout: 60_000 })
    expect(child.stdout, child.stderr).toContain('converted')
    expect(existsSync(marker())).toBe(false)
    expect(withDb((db) => db.ranQuickCheck)).toBe(true)
    expect(state()).toEqual(before)
    expect(read()).toEqual(events)
    // The killed one's record is still there; its lock is not.
    expect(await run()).toEqual({ schema: 40, restored: 2 })
    expect(readBefore()).toEqual(events)
  } finally {
    rmSync(builds, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }
}, 120_000)
