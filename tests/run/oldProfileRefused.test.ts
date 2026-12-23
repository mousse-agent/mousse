/**
 * A profile whose run.db or bots.db is below the oldest schema this build upgrades is refused before anything opens it
 * (start, restore, `engine fsck`): its files stay byte for byte as they were. One whose run.db does not open is refused
 * with that reason, and opens once the cause is gone. Neither stops the service or another profile. A bots.db that does
 * not open only turns the bots off.
 *
 * Inputs: each database one version below its oldest, at it, and without a version but with tables; an empty file; the
 * version in the file itself or only in the WAL a crash left; a locked file, one with a damaged table page, and one that
 * is no database. Real SQLite; the last tests start the service.
 */
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { BOTS_MIGRATIONS } from '../../src/mms/bots/store/BotStore'
import { MousseMainService } from '../../src/mms/MousseMainService'
import { LocalMmsClient } from '../../src/mms/protocol/client'
import { MmsProtocolServer } from '../../src/mms/protocol/server'
import { OLDEST_SCHEMA, ProfileDatabase, refuseOldProfile } from '../../src/mms/run/db/ProfileDatabase'
import { RUN_MIGRATIONS } from '../../src/mms/run/db/migrations'
import { openRunStore } from '../../src/mms/run/RunStore'
import { RunFsck } from '../../src/mms/run/fsck/RunFsck'
import { PROFILES_V1_CAPABILITY } from '../../src/shared/profiles/types'

let root: string
beforeEach(() => { root = realpathSync(mkdtempSync(join(tmpdir(), 'mousse-old-profile-'))) })
afterEach(() => {
  vi.restoreAllMocks()
  rmSync(root, { recursive: true, force: true })
})

/** Every file under `directory` and a hash of its bytes, without the `-shm` SQLite rebuilds from the WAL. */
function bytesOf(directory: string): Record<string, string> {
  const files = readdirSync(directory, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile() && !entry.name.endsWith('-shm'))
  return Object.fromEntries(files.map((entry) => join(entry.parentPath, entry.name)).sort().map((path) => [path, createHash('sha256').update(readFileSync(path)).digest('hex')]))
}

/** `<profile>/<name>/<name>.db` at `version` with one table and a row; `crashed`: all of it still in the WAL. */
function writeDatabase(profile: string, name: string, version: number, crashed = false): void {
  const source = join(root, `${name}-${version}-source.db`)
  const target = join(profile, name, `${name}.db`)
  mkdirSync(join(profile, name), { recursive: true })
  const db = new DatabaseSync(source)
  db.exec(`PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE kept(text TEXT); INSERT INTO kept VALUES('still here'); PRAGMA user_version=${version}`)
  if (crashed) copyFileSync(`${source}-wal`, `${target}-wal`)
  else db.close()
  copyFileSync(source, target)
  if (crashed) db.close()
}

/** `<profile>/<name>/<name>.db` as bytes SQLite cannot read. */
function writeDamaged(profile: string, name: string): void {
  mkdirSync(join(profile, name), { recursive: true })
  writeFileSync(join(profile, name, `${name}.db`), 'not a database '.repeat(400))
}

const refused = expect.objectContaining({ code: 'data_too_old' })

describe('a database too old to upgrade', () => {
  it('the oldest version of each database is its starting schema', () => {
    expect(OLDEST_SCHEMA).toEqual({ run: RUN_MIGRATIONS[0]!.version, bots: BOTS_MIGRATIONS[0]!.version })
  })

  it.each([
    { name: 'run', version: OLDEST_SCHEMA.run! - 1, crashed: false },
    { name: 'run', version: OLDEST_SCHEMA.run! - 1, crashed: true },
    { name: 'run', version: 1, crashed: false },
    { name: 'run', version: 0, crashed: false },
    { name: 'run', version: 0, crashed: true },
    { name: 'bots', version: OLDEST_SCHEMA.bots! - 1, crashed: false },
    { name: 'bots', version: OLDEST_SCHEMA.bots! - 1, crashed: true }
  ])('$name.db at version $version (only in the WAL: $crashed) is refused and left as it was', ({ name, version, crashed }) => {
    const profile = join(root, 'profile')
    writeDatabase(profile, name, version, crashed)
    const before = bytesOf(profile)
    expect(() => new ProfileDatabase({ profileHome: profile, name })).toThrow(refused)
    expect(() => refuseOldProfile(profile)).toThrow(refused)
    expect(bytesOf(profile)).toEqual(before)
  })

  it.each([
    { name: 'run', crashed: false },
    { name: 'run', crashed: true },
    { name: 'bots', crashed: false },
    { name: 'bots', crashed: true }
  ])('$name.db at its oldest version (only in the WAL: $crashed) opens with its rows', ({ name, crashed }) => {
    const profile = join(root, 'profile')
    writeDatabase(profile, name, OLDEST_SCHEMA[name]!, crashed)
    refuseOldProfile(profile)
    const db = new ProfileDatabase({ profileHome: profile, name })
    try {
      expect(db.userVersion()).toBe(OLDEST_SCHEMA[name])
      expect(db.database.prepare('SELECT text FROM kept').all()).toEqual([{ text: 'still here' }])
    } finally {
      db.close()
    }
  })

  it('`engine fsck` does not open run.db of a profile whose bots.db is too old', () => {
    const profile = join(root, 'profile')
    writeDatabase(profile, 'run', RUN_MIGRATIONS.at(-1)!.version)
    writeDatabase(profile, 'bots', OLDEST_SCHEMA.bots! - 1)
    const before = bytesOf(profile)
    expect(() => new RunFsck({ profileHome: profile }).check()).toThrow(refused)
    expect(bytesOf(profile)).toEqual(before)
  })

  it('no database and an empty file are both a new database', () => {
    refuseOldProfile(join(root, 'none'))
    const profile = join(root, 'profile')
    mkdirSync(join(profile, 'run'), { recursive: true })
    writeFileSync(join(profile, 'run', 'run.db'), '')
    const db = new ProfileDatabase({ profileHome: profile })
    try {
      db.migrate(RUN_MIGRATIONS)
      expect(db.userVersion()).toBe(RUN_MIGRATIONS.at(-1)!.version)
    } finally {
      db.close()
    }
  })
})

const create = () => MousseMainService.create({ homeDir: join(root, 'home'), repoRoot: root, headless: true, requireOwnership: false })
const connect = async (main: MousseMainService) => {
  const ownerToken = main.getOwnerLease()!.owner.token
  const server = new MmsProtocolServer({ mms: main, ownerToken, version: 'test' })
  const client = new LocalMmsClient({ homeDir: join(root, 'home'), endpoint: await server.start(), ownerToken, clientType: 'gui', requestedCapabilities: [PROFILES_V1_CAPABILITY] })
  await client.connect()
  return { client, close: async () => { await client.close(); await server.stop() } }
}
const REFUSED = [
  { code: 'data_too_old', name: 'bots', write: (profile: string) => writeDatabase(profile, 'bots', OLDEST_SCHEMA.bots! - 1) },
  { code: 'storage_unreadable', name: 'run', write: (profile: string) => writeDamaged(profile, 'run') }
]
/** What must not have changed: nothing at all in a profile that is too old, the database itself in any other. */
const keptOf = (code: string, profile: string, name: string) => code === 'data_too_old' ? bytesOf(profile) : readFileSync(join(profile, name, `${name}.db`), 'latin1')

it.each(REFUSED)('$code: the service starts the other profiles, says why it did not open this one, and leaves its data', async ({ code, name, write }) => {
  const first = await create()
  const manager = first.getInstallationHost()!.manager
  // The refused one comes first, so a start that stopped at it would leave the other closed.
  const old = manager.create({ displayName: 'Old', slug: 'old' })
  const other = manager.create({ displayName: 'Other', slug: 'other' })
  const profile = manager.getPaths(old.id).root
  await first.stop()
  write(profile)
  const before = keptOf(code, profile, name)
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)

  const main = await create()
  try {
    await main.start()
    const host = main.getInstallationHost()!
    expect(host.getLive(other.id)).toBeDefined()
    expect(host.getLive(old.id)).toBeUndefined()
    await expect(main.getProfileServices(old.id)).rejects.toMatchObject({ code })
    expect(warn.mock.calls.flat().filter((line) => String(line).includes(join(profile, name, `${name}.db`)))).toHaveLength(1)
    expect(keptOf(code, profile, name)).toEqual(before)
  } finally {
    await main.stop()
  }
}, 30_000)

it.each(REFUSED)('$code: the service does not start on such a default profile, and leaves its data', async ({ code, name, write }) => {
  const first = await create()
  const host = first.getInstallationHost()!
  const profile = host.manager.getPaths(host.getDefaultProfileId()).root
  await first.stop()
  rmSync(join(profile, name), { recursive: true, force: true })
  write(profile)
  const before = keptOf(code, profile, name)
  await expect(create()).rejects.toMatchObject({ code })
  expect(keptOf(code, profile, name)).toEqual(before)
}, 30_000)

it.each(REFUSED)('$code: an archived profile is not restored: the app is told why, and it stays archived with its data', async ({ code, name, write }) => {
  const main = await MousseMainService.create({ homeDir: join(root, 'home'), repoRoot: root, headless: true, ownerKind: 'test' })
  await main.start()
  const { client, close } = await connect(main)
  try {
    const host = main.getInstallationHost()!
    const made = host.manager.create({ displayName: 'Old', slug: 'old' })
    const archived = host.manager.archive(made.id, made.revision)
    const profile = host.manager.getPaths(made.id).root
    write(profile)
    const before = keptOf(code, profile, name)
    const manifest = readFileSync(join(root, 'home', 'installation.json'), 'utf8')
    const path = join(profile, name, `${name}.db`)
    await expect(client.request('profiles.restore', { profileId: made.id, expectedRevision: archived.revision })).rejects.toMatchObject({ code, message: expect.stringContaining(path) })
    expect(keptOf(code, profile, name)).toEqual(before)
    expect(readFileSync(join(root, 'home', 'installation.json'), 'utf8')).toBe(manifest)
    expect(host.manager.get(made.id).status).toBe('archived')
  } finally {
    await close()
    await main.stop()
  }
}, 30_000)

/** Overwrites the first page of `table`; the returned call removes the damaged database. */
function damagePage(path: string, table: string): () => void {
  const db = new DatabaseSync(path)
  const page = Number(db.prepare("SELECT rootpage FROM sqlite_master WHERE type='table' AND name=?").get(table)!.rootpage)
  const size = Number(db.prepare('PRAGMA page_size').get()!.page_size)
  db.close()
  writeFileSync(path, readFileSync(path).fill(0xff, (page - 1) * size, page * size))
  return () => rmSync(join(path, '..'), { recursive: true })
}

/** What keeps a profile from opening or starting though its version reads fine; each returns what ends it. */
const CANNOT_OPEN = [
  {
    why: 'another process holds it locked',
    reason: 'database is locked',
    stop: (path: string) => {
      const holder = new DatabaseSync(path)
      holder.exec('PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE')
      return () => holder.close()
    }
  },
  {
    why: 'another connection holds the write lock, which only the start runs into',
    code: 'handler_error',
    told: 'Something went wrong',
    reason: 'database is locked',
    stop: (path: string) => {
      const holder = new DatabaseSync(path)
      holder.exec('BEGIN IMMEDIATE')
      return () => holder.close()
    }
  },
  { why: 'a page of a table is damaged', reason: 'Profile database', stop: (path: string) => damagePage(path, 'runs') },
  {
    why: 'a page was damaged after a clean stop, which the open does not check for',
    reason: 'Profile database',
    stop: (path: string) => {
      writeFileSync(join(path, '..', 'daemon-end-cause'), `${Date.now()} requested\n`)
      return damagePage(path, 'daemon_epochs')
    }
  }
]

it.each(CANNOT_OPEN)('$why: the service and the other profiles run, this one is listed with its reason in the log, and it opens afterwards', async ({ code = 'storage_unreadable', reason, told = reason, stop }) => {
  // A lock is waited for 5 s; here 200 ms.
  const exec = DatabaseSync.prototype.exec
  vi.spyOn(DatabaseSync.prototype, 'exec').mockImplementation(function (this: DatabaseSync, sql) { exec.call(this, sql.replace('busy_timeout=5000', 'busy_timeout=200')) })
  const first = await create()
  const manager = first.getInstallationHost()!.manager
  const held = manager.create({ displayName: 'Held', slug: 'held' })
  const other = manager.create({ displayName: 'Other', slug: 'other' })
  const profile = manager.getPaths(held.id).root
  await first.stop()
  const path = join(profile, 'run', 'run.db')
  openRunStore(profile).db.close()
  // The look for a version too old sees nothing wrong: no WAL, a version it knows.
  expect(existsSync(`${path}-wal`)).toBe(false)
  const end = stop(path)
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)

  const main = await MousseMainService.create({ homeDir: join(root, 'home'), repoRoot: root, headless: true, ownerKind: 'test' })
  let connection: Awaited<ReturnType<typeof connect>> | undefined
  try {
    refuseOldProfile(profile)
    await main.start()
    connection = await connect(main)
    const host = main.getInstallationHost()!
    host.startAfterReadyWork()
    expect(main.threads.createThread('Works').name).toBe('Works')
    expect(host.getLive(other.id)).toBeDefined()
    expect(host.getLive(held.id)).toBeUndefined()
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(reason))
    const { profiles } = await connection.client.request<{ profiles: Array<{ id: string; status: string }> }>('profiles.list')
    expect(profiles).toContainEqual(expect.objectContaining({ id: held.id, status: 'active' }))
    await expect(connection.client.request('profiles.bind', { profile: held.id })).rejects.toMatchObject({ code, message: expect.stringContaining(told) })

    end()
    const services = await main.getProfileServices(held.id)
    expect(services.threads.createThread('Back').name).toBe('Back')
  } finally {
    await connection?.close()
    await main.stop()
  }
}, 60_000)

it('a damaged bots.db turns only the bots off: its threads open, the reason is logged and told, and the file is left as it was', async () => {
  const start = async () => {
    const main = await MousseMainService.create({ homeDir: join(root, 'home'), repoRoot: root, headless: true, ownerKind: 'test' })
    await main.start()
    return main
  }
  const first = await start()
  const profile = first.getProfileHomeDir()
  const thread = first.threads.createThread('Kept')
  await first.stop()
  rmSync(join(profile, 'bots'), { recursive: true, force: true })
  writeDamaged(profile, 'bots')
  const path = join(profile, 'bots', 'bots.db')
  const before = readFileSync(path)
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)

  const main = await start()
  const { client, close } = await connect(main)
  try {
    expect(main.threads.getThread(thread.id)?.name).toBe('Kept')
    await expect(client.request('bots.personal.list', {})).rejects.toMatchObject({ code: 'bots_unavailable' })
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('personal bots are unavailable'), { error: expect.stringContaining('corrupt') })
  } finally {
    await close()
    await main.stop()
  }
  expect(readFileSync(path)).toEqual(before)
}, 30_000)
