/**
 * The repository lease between processes is an OS lock (`RepositoryLease`). Real child processes run the real lease code:
 * - a killed holder lets go at once, and a live holder is never taken over;
 * - acquirers that race never hold it together;
 * - the lock works on long Windows paths, and a lock file that cannot be opened is waited for, then named as busy.
 */
import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { buildSync } from 'esbuild'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { resolveRepositoryIdentity, type RepositoryIdentity } from '../src/mms/git/RepositoryIdentity'
import { acquireRepositoryLease, getRepositoryLockPath, REPOSITORY_LEASE_TIMING, RepositoryLeaseBusyError } from '../src/mms/git/RepositoryLease'
import { GIT_STOP_TIMING, gitStopProbe, runGitProcess } from '../src/mms/git/runGitProcess'
import { withGitMutationLocks } from '../src/mms/actions/GitOperationCoordinator'
import { OsLock } from '../src/mms/platform/osLock'
import { sqliteFilePath } from '../src/mms/data/sqliteFilePath'
import { STORE_TRASH_RETRY, trashProjectStoreWhenFree, trashRemovedProjectStores } from '../src/mms/actions/SnapshotRefReleaseService'
import { snapshotTrashRoot } from '../src/mms/workspace/SnapshotWorkspace'

const dirs: string[] = []
const children: ChildProcess[] = []
let script: string

function repo(): string {
  const dir = mkdtempSync(join(tmpdir(), 'mousse-lease-os-')); dirs.push(dir)
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, stdio: 'ignore' })
  git('init', '-q'); git('config', 'user.email', 'test@example.test'); git('config', 'user.name', 'Test')
  writeFileSync(join(dir, 'README'), 'x'); git('add', '.'); git('commit', '-qm', 'init')
  return dir
}

beforeAll(() => {
  const work = mkdtempSync(join(tmpdir(), 'mousse-lease-os-child-')); dirs.push(work)
  // `hold <repo>`: takes the lease, forgets its handle, says `held` after a garbage collection, keeps it until killed.
  // `race <repo> <log> <go>`: waits for `go`, takes the lease, records when it held it, and lets go.
  writeFileSync(join(work, 'child.ts'), [
    `import { appendFileSync, existsSync } from 'node:fs'`,
    `import { acquireRepositoryLease } from ${JSON.stringify(resolve('src/mms/git/RepositoryLease'))}`,
    `import { resolveRepositoryIdentity } from ${JSON.stringify(resolve('src/mms/git/RepositoryIdentity'))}`,
    `const [mode, repo, a, b] = process.argv.slice(2)`,
    `const identity = resolveRepositoryIdentity(repo)`,
    `const sleeper = new Int32Array(new SharedArrayBuffer(4))`,
    `if (mode === 'hold') {`,
    `  await acquireRepositoryLease(identity)`,
    `  for (let i = 0; i < 5; i += 1) { await new Promise((done) => setTimeout(done, 10)); (globalThis as any).gc() }`,
    `  console.log('held')`,
    `  setInterval(() => undefined, 60_000)`,
    `} else {`,
    `  console.log('ready')`,
    `  while (!existsSync(b)) Atomics.wait(sleeper, 0, 0, 1)`,
    `  const lease = await acquireRepositoryLease(identity)`,
    `  appendFileSync(a, 'enter ' + process.pid + '\\n')`,
    `  Atomics.wait(sleeper, 0, 0, 60)`,
    `  appendFileSync(a, 'exit ' + process.pid + '\\n')`,
    `  lease.release()`,
    `}`
  ].join('\n'))
  script = join(work, 'child.mjs')
  buildSync({ entryPoints: [join(work, 'child.ts')], bundle: true, platform: 'node', format: 'esm', outfile: script, logLevel: 'silent', banner: { js: "import { createRequire } from 'module'; const require = createRequire(import.meta.url);" } })
})

const leaseTiming = { ...REPOSITORY_LEASE_TIMING }
const stopTiming = { ...GIT_STOP_TIMING }
afterEach(async () => {
  Object.assign(REPOSITORY_LEASE_TIMING, leaseTiming)
  Object.assign(GIT_STOP_TIMING, stopTiming)
  delete gitStopProbe.alive
  delete gitStopProbe.kill
  vi.restoreAllMocks()
  // A killed holder lets go of its files only once it has exited (on Windows, its open handles hold the folder).
  await Promise.all(children.splice(0).map((made) => { made.kill('SIGKILL'); return exited(made) }))
  while (dirs.length > 1) rmSync(dirs.pop()!, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
})

function child(args: string[]): ChildProcess {
  const made = spawn(process.execPath, ['--expose-gc', script, ...args], { stdio: ['ignore', 'pipe', 'inherit'] })
  children.push(made)
  return made
}
const said = (made: ChildProcess): Promise<string> => new Promise((done) => made.stdout!.once('data', (data) => done(String(data).trim())))
function exited(made: ChildProcess): Promise<void> {
  return new Promise((done) => { if (made.exitCode !== null || made.signalCode !== null) done(); else made.once('exit', () => done()) })
}
const busy = (identity: RepositoryIdentity, opts: { maxWaitMs?: number } = {}): Promise<RepositoryLeaseBusyError> =>
  acquireRepositoryLease(identity, { maxWaitMs: 500, ...opts }).then(
    (lease) => { lease.release(); throw new Error('the lease was taken') },
    (error: unknown) => { expect(error).toBeInstanceOf(RepositoryLeaseBusyError); return error as RepositoryLeaseBusyError }
  )
const acquires = async (identity: RepositoryIdentity): Promise<number> => {
  const begun = Date.now()
  const lease = await acquireRepositoryLease(identity, { maxWaitMs: 5_000 })
  lease.release()
  return Date.now() - begun
}

describe('the repository lease between processes', () => {
  it('lets go at once when its holder is killed', async () => {
    const root = repo(); const identity = resolveRepositoryIdentity(root)
    const holder = child(['hold', root])
    expect(await said(holder)).toBe('held')
    const error = await busy(identity, { maxWaitMs: 300 })
    expect(error.message).toContain('another Mousse on this computer')
    holder.kill('SIGKILL'); await exited(holder)
    // The OS let go with the process.
    expect(await acquires(identity)).toBeLessThan(2_000)
  }, 30_000)

  it('never lets processes that race for it hold it together', async () => {
    const root = repo(); const work = mkdtempSync(join(tmpdir(), 'mousse-lease-race-')); dirs.push(work)
    const log = join(work, 'holds.log'); const go = join(work, 'go')
    for (let round = 0; round < 8; round += 1) {
      rmSync(go, { force: true }); rmSync(log, { force: true })
      const racers = Array.from({ length: 4 }, () => child(['race', root, log, go]))
      await Promise.all(racers.map(said))
      writeFileSync(go, '')
      await Promise.all(racers.map(exited))
      const lines = readFileSync(log, 'utf8').trim().split('\n')
      expect(lines).toHaveLength(8)
      for (let index = 0; index < lines.length; index += 2) {
        expect(lines[index]!.startsWith('enter ')).toBe(true)
        expect(lines[index + 1]).toBe(lines[index]!.replace('enter', 'exit'))
      }
    }
  }, 120_000)
})

/** A repository identity whose metadata folder is `metadataDir` (as a hidden store's is). */
function identityAt(metadataDir: string): RepositoryIdentity {
  mkdirSync(metadataDir, { recursive: true })
  return { commonDir: metadataDir, key: metadataDir, worktreePath: metadataDir, metadataDir, capability: { allowed: true } } as RepositoryIdentity
}

describe('the repository lock file', () => {
  it('works where its path is longer than Windows paths normally may be', async () => {
    const base = mkdtempSync(join(tmpdir(), 'mousse-lease-long-')); dirs.push(base)
    const identity = identityAt(join(base, ...Array.from({ length: 6 }, (_, index) => `${'deep-folder-name-'.repeat(3)}${index}`), 'mousse'))
    expect(getRepositoryLockPath(identity).length).toBeGreaterThan(300)
    const lease = await acquireRepositoryLease(identity, { maxWaitMs: 5_000 })
    expect(existsSync(getRepositoryLockPath(identity))).toBe(true)
    // While it is held, a second caller here waits.
    await busy(identity, { maxWaitMs: 200 })
    lease.release()
    await acquires(identity)
  })

  it('waits while the lock file cannot be opened, ends busy with what failed, and goes on once it can', async () => {
    const base = mkdtempSync(join(tmpdir(), 'mousse-lease-cantopen-')); dirs.push(base)
    const identity = identityAt(join(base, 'mousse'))
    // A folder where the lock file belongs: SQLite cannot open it (SQLITE_CANTOPEN).
    mkdirSync(getRepositoryLockPath(identity))
    const error = await busy(identity, { maxWaitMs: 300 })
    expect(error.message).toContain('could not be used')
    expect(((error.cause as { errcode?: number }).errcode ?? 0) & 0xff).toBe(14)
    const waiting = acquireRepositoryLease(identity, { maxWaitMs: 5_000 })
    await new Promise((done) => setTimeout(done, 100))
    rmdirSync(getRepositoryLockPath(identity))
    ;(await waiting).release()
  })

  it('moves a removed project\'s store to the trash once nothing has its lock file open', async () => {
    const home = mkdtempSync(join(tmpdir(), 'mousse-lease-trash-')); dirs.push(home)
    const metadata = join(home, 'project-data', 'project-1', 'snapshots.git', 'mousse')
    mkdirSync(metadata, { recursive: true })
    writeFileSync(join(metadata, 'project-removed'), '')
    // Another process waiting for the store's lock has the lock file open.
    const waiter = new DatabaseSync(sqliteFilePath(join(metadata, 'repository-mutation.lock')), { timeout: 0 })
    waiter.exec('BEGIN EXCLUSIVE')
    const retry = { ...STORE_TRASH_RETRY }
    Object.assign(STORE_TRASH_RETRY, { attempts: 6, firstDelayMs: 50 })
    try {
      expect(() => trashProjectStoreWhenFree('project-1', home)).not.toThrow()
      waiter.exec('ROLLBACK'); waiter.close()
      const until = Date.now() + 5_000
      while (existsSync(join(home, 'project-data', 'project-1')) && Date.now() < until) await new Promise((done) => setTimeout(done, 20))
      expect(existsSync(join(home, 'project-data', 'project-1'))).toBe(false)
      expect(readdirSync(snapshotTrashRoot(home)).some((name) => name.startsWith('project-project-1-'))).toBe(true)
    } finally {
      Object.assign(STORE_TRASH_RETRY, retry)
      try { waiter.close() } catch { /* closed */ }
    }
  })

  it('ends a wait with no limit of its own once the lock file stays unusable, and a later wait never reports that cause', async () => {
    const base = mkdtempSync(join(tmpdir(), 'mousse-lease-cap-')); dirs.push(base)
    const identity = identityAt(join(base, 'mousse'))
    REPOSITORY_LEASE_TIMING.unavailableLimitMs = 300
    mkdirSync(getRepositoryLockPath(identity))
    const begun = Date.now()
    const error = await acquireRepositoryLease(identity).then(() => undefined, (failure: unknown) => failure)
    expect(error).toBeInstanceOf(RepositoryLeaseBusyError)
    expect(((error as Error).cause as { errcode?: number }).errcode! & 0xff).toBe(14)
    expect(Date.now() - begun).toBeLessThan(3_000)
    rmdirSync(getRepositoryLockPath(identity))
    // Held here now: a wait that ends behind it says nothing of the earlier failure.
    const lease = await acquireRepositoryLease(identity, { maxWaitMs: 5_000 })
    const later = await busy(identity, { maxWaitMs: 200 })
    expect(later.cause).toBeUndefined()
    expect(later.message).not.toContain('could not be used')
    lease.release()
  })

  it.skipIf(process.platform === 'win32')('stays held while a stopped POSIX Git command is still running, and says what to do', async () => {
    const root = repo(); const identity = resolveRepositoryIdentity(root)
    const threadDirectory = mkdtempSync(join(tmpdir(), 'mousse-lease-retained-')); dirs.push(threadDirectory)
    Object.assign(GIT_STOP_TIMING, { exitWaitMs: 200, slowPollMs: 50, survivorLimitMs: 300 })
    let lingering = true
    gitStopProbe.alive = () => lingering
    // A kill that does nothing leaves the process group alive for the survivor check.
    gitStopProbe.kill = () => undefined
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const controller = new AbortController()
    const running = withGitMutationLocks(threadDirectory, root, 'test', () => runGitProcess(['-c', 'alias.slow=!: > git-ready; sleep 30', 'slow'], { cwd: root, env: process.env }), undefined, undefined, controller.signal)
    await vi.waitFor(() => expect(existsSync(join(root, 'git-ready'))).toBe(true), { timeout: 10_000 })
    controller.abort()
    const ran = await running
    expect(ran.error?.code).toBe('ABORT_ERR')
    // Past the survivor limit it is still held.
    await vi.waitFor(() => expect(logged).toHaveBeenCalled(), { timeout: 10_000 })
    const error = await busy(identity, { maxWaitMs: 300 })
    const command = Number(/A stopped git command is still running \(pid (\d+)/.exec(error.message)?.[1])
    expect(command).toBeGreaterThan(0)
    expect(error.message).toContain('Close it or restart Mousse.')
    lingering = false
    await acquires(identity)
    // The command and what it started are ended here, so its folder can be removed.
    try { process.kill(-command, 'SIGKILL') } catch { /* gone */ }
    await vi.waitFor(() => expect(() => process.kill(command, 0)).toThrow(), { timeout: 5_000 })
  }, 30_000)

  it.skipIf(process.platform === 'win32')('never holds a lock on a lock file that another took the place of while it waited', async () => {
    const base = mkdtempSync(join(tmpdir(), 'mousse-lease-inode-')); dirs.push(base)
    const identity = identityAt(join(base, 'mousse'))
    const lockAt = (path: string): DatabaseSync => {
      const db = new DatabaseSync(path, { timeout: 0 })
      db.exec('BEGIN EXCLUSIVE')
      return db
    }
    // Held by a connection that is none of the lease's own, so the waiter opens this file and keeps trying it.
    mkdirSync(identity.metadataDir, { recursive: true })
    const original = lockAt(getRepositoryLockPath(identity))
    const tries = vi.spyOn(OsLock.prototype, 'tryLock')
    const waiting = acquireRepositoryLease(identity, { maxWaitMs: 1_000 })
    await vi.waitFor(() => expect(tries.mock.results.filter((result) => result.value === false).length).toBeGreaterThan(1))
    // The file is replaced, and the new one is locked by someone else; then the original is let go.
    unlinkSync(getRepositoryLockPath(identity))
    const other = lockAt(getRepositoryLockPath(identity))
    original.close()
    await expect(waiting).rejects.toBeInstanceOf(RepositoryLeaseBusyError)
    other.close()
    // Free again, the file at the path now is the one that is locked.
    await acquires(identity)
  })

  it('moves the stores of removed projects that no thread uses to the trash when storage cleanup runs', () => {
    const home = mkdtempSync(join(tmpdir(), 'mousse-lease-sweep-')); dirs.push(home)
    const metadata = join(home, 'project-data', 'project-2', 'snapshots.git', 'mousse')
    mkdirSync(metadata, { recursive: true })
    writeFileSync(join(metadata, 'project-removed'), '')
    mkdirSync(join(home, 'project-data', 'project-3', 'snapshots.git', 'mousse'), { recursive: true })
    expect(trashRemovedProjectStores(home)).toBe(1)
    expect(existsSync(join(home, 'project-data', 'project-2'))).toBe(false)
    expect(existsSync(join(home, 'project-data', 'project-3'))).toBe(true)
  })
})
