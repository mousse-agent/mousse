/**
 * Receipt release holds the repository lease only for short batches: a receipt's refs are its thread's alone, so each
 * batch reads only that thread's records and the refs, records its intent with nothing awaited until its one Git
 * transaction starts, and lets go when a turn wants the repository. These cases pin what that must keep:
 * - a turn that asks for the repository during a long release gets it between batches;
 * - a fork's checkpoint pin of a receipt waits for a release under way, and the release finishes after its releaser dies;
 * - a stop between the recorded intent and the delete leaves the refs, and the next run finishes the release.
 */
import { execFileSync, spawn } from 'node:child_process'
import { spawnGit } from '../src/mms/git/gitSpawn'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, mkdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { buildSync } from 'esbuild'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ResourceLifecycleStore } from '../src/mms/lifecycle/ResourceLifecycleStore'
import { ThreadWorkspaceManager } from '../src/mms/workspace/ThreadWorkspaceManager'
import { pinForkCheckpoint } from '../src/mms/workspace/forkCheckpointPin'
import { ThreadActionService } from '../src/mms/actions/ThreadActionService'
import { ChangeReceiptService } from '../src/mms/actions/ChangeReceiptService'
import { UndoRetentionService } from '../src/mms/actions/UndoRetentionService'
import { RELEASE_BATCH_SIZE, ReceiptRefReleaseService } from '../src/mms/actions/ReceiptRefReleaseService'
import { acquireRepositoryLease } from '../src/mms/git/RepositoryLease'
import { resolveRepositoryIdentity } from '../src/mms/git/RepositoryIdentity'
import { ThreadJournal } from '../src/mms/data/ThreadJournal'
import { actionOptions, CRASH_CHILD_REQUIRE, git, gitFoundationFixture } from './fixtures/gitFoundation'
import * as reservations from '../src/mms/actions/undoRefClaims'

// Git starts are counted where Mousse starts them (`gitSpawn`), on the spawn helper or on this thread.
vi.mock('../src/mms/git/gitSpawn', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/mms/git/gitSpawn')>()
  return { ...actual, spawnGit: vi.fn(actual.spawnGit) }
})

// Each case makes several checkpoints, each a few Git processes; process starts are slow on Windows.
vi.setConfig({ testTimeout: 180_000 })

let f: ReturnType<typeof gitFoundationFixture>
beforeEach(() => { f = gitFoundationFixture() })
afterEach(() => { vi.restoreAllMocks(); f.dispose() })

async function fixture(receipts = 1) {
  writeFileSync(join(f.thread, 'meta.json'), JSON.stringify({ id: 'task' }))
  const store = new ResourceLifecycleStore({ profileId: 'default', profileHome: f.home, allowedTaskRoots: [f.root] })
  store.registerTask({ taskId: 'task', location: f.thread })
  const workspace = await new ThreadWorkspaceManager(f.thread).provision('task', 'main', f.repo)
  for (let i = 0; i < receipts; i++) {
    await new ThreadActionService(f.thread).runCheckpointedAction(actionOptions(workspace.worktreePath, `turn-${i}`), () => writeFileSync(join(workspace.worktreePath, 'value.txt'), `change ${i}\n`))
  }
  let now = Date.now()
  const retention = new UndoRetentionService(f.thread, () => now)
  await retention.configure(workspace.worktreePath, { windowMs: 1000, migrationGraceMs: 1000, maxForwardStepMs: 60 * 60_000 }, true)
  now += 10000
  await retention.sweep(workspace.worktreePath)
  return { store, workspace, receipts: new ChangeReceiptService(f.thread).list(),
    release: new ReceiptRefReleaseService(store, 'task', () => now), advance: (ms: number) => { now += ms; return now } }
}

const refExists = (ref: string): boolean => git(f.repo, 'for-each-ref', '--format=%(refname)', ref) === ref

it('a turn that asks for the repository during a long release gets it between batches', async () => {
  const { workspace, receipts, release, advance } = await fixture()
  // The other receipts use the same real snapshot. Seed their independent refs and expired journal entries together
  // so the test exercises batching without taking eleven copies of identical worktree files.
  const additional = Array.from({ length: RELEASE_BATCH_SIZE }, () => {
    const id = randomUUID()
    return { ...receipts[0]!, id, operationId: id, retainedRefs: [`refs/mousse/changes/${id}/before`, `refs/mousse/changes/${id}/after`] }
  })
  const transaction = additional.flatMap((receipt) => [
    `create ${receipt.retainedRefs[0]} ${receipt.beforeSha}`,
    `create ${receipt.retainedRefs[1]} ${receipt.afterSha}`
  ]).join('\n') + '\n'
  execFileSync('git', ['update-ref', '--stdin'], { cwd: f.repo, input: transaction })
  const journal = new ThreadJournal(f.thread)
  for (const receipt of additional) journal.append({ operationId: receipt.operationId, operationType: 'change-checkpoint', state: 'completed', details: { receipt } })
  journal.append({ operationId: randomUUID(), operationType: 'undo-retention', state: 'completed', details: {
    version: 1, kind: 'expire', at: advance(0), ids: additional.map((receipt) => receipt.id)
  } })
  // A turn of another thread asks for the repository lease while the first batch holds it.
  const identity = resolveRepositoryIdentity(f.repo)
  const order: string[] = []
  let turn: Promise<void> | undefined
  const result = await release.release(workspace.worktreePath, {
    afterCheck: () => {
      order.push('batch')
      turn ??= acquireRepositoryLease(identity).then((lease) => { order.push('turn'); lease.release() })
    }
  })
  await turn
  expect(result.retained).toEqual([])
  expect(result.releasedRefs).toHaveLength((receipts.length + additional.length) * 2)
  // The turn ran after the first batch and before the second, not after the whole release.
  expect(order).toEqual(['batch', 'turn', 'batch'])
})

it('a stuck ref leaves its receipt pending while other receipts finish in separate lease holds', async () => {
  const { workspace, receipts, release, advance } = await fixture(2)
  const [stuck, other] = receipts
  const identity = resolveRepositoryIdentity(f.repo)
  const lock = join(identity.commonDir, `${stuck!.retainedRefs[0]}.lock`)
  mkdirSync(dirname(lock), { recursive: true })
  writeFileSync(lock, '')
  const order: string[] = []
  const others: Promise<void>[] = []
  const result = await release.release(workspace.worktreePath, { afterCheck: () => {
    order.push('batch')
    others.push(acquireRepositoryLease(identity).then((lease) => { order.push('other'); lease.release() }))
  } })
  await Promise.all(others)
  // Someone else waiting for the repository gets it between any two holds.
  expect(order).toEqual(['batch', 'other', 'batch', 'other', 'batch', 'other'])
  expect(result.releasedRefs).toEqual(other!.retainedRefs)
  expect(result.retained).toEqual([{ receiptId: stuck!.id, reason: expect.stringContaining('.lock') }])
  expect(stuck!.retainedRefs.every(refExists)).toBe(true)
  expect(other!.retainedRefs.some(refExists)).toBe(false)
  expect(result.oldestPendingReleaseAgeMs).toBeTypeOf('number')

  unlinkSync(lock)
  advance(5 * 60_000)
  const backingOff = await release.release(workspace.worktreePath)
  expect(backingOff.releasedRefs).toEqual([])
  expect(backingOff.oldestPendingReleaseAgeMs).toBe(result.oldestPendingReleaseAgeMs! + 5 * 60_000)
  advance(6 * 60_000)
  const recovered = await release.release(workspace.worktreePath)
  expect(recovered.releasedRefs).toEqual(stuck!.retainedRefs)
  expect(recovered.oldestPendingReleaseAgeMs).toBeNull()
})

it('a fork cannot pin a receipt a release is under way for, and the release finishes after its releaser dies', async () => {
  const { workspace, receipts, release, advance } = await fixture()
  const receipt = receipts[0]!

  const bundle = join(f.root, 'release-child.mjs')
  buildSync({ stdin: { resolveDir: resolve('.'), loader: 'ts', contents: `
    import { writeSync } from 'node:fs'
    import { ReceiptRefReleaseService } from './src/mms/actions/ReceiptRefReleaseService'
    import { ResourceLifecycleStore } from './src/mms/lifecycle/ResourceLifecycleStore'
    const [home, root, checkout, now] = process.argv.slice(2)
    const store = new ResourceLifecycleStore({ profileId: 'default', profileHome: home, allowedTaskRoots: [root] })
    await new ReceiptRefReleaseService(store, 'task', () => Number(now)).release(checkout, { afterPrepared() {
      writeSync(1, 'prepared\\n')
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0)
    } })
  ` }, bundle: true, platform: 'node', format: 'esm', outfile: bundle, banner: { js: CRASH_CHILD_REQUIRE } })
  // The bundle is outside the repository: the packages it loads when it runs (koffi for Git on Windows) come from the repository's.
  const child = spawn(process.execPath, [bundle, f.home, f.root, workspace.worktreePath, String(advance(0))], { stdio: ['ignore', 'pipe', 'inherit'], env: { ...process.env, NODE_PATH: resolve('node_modules') } })
  const exited = once(child, 'exit')
  try {
    const prepared = once(child.stdout, 'data').then(([chunk]) => String(chunk).trim())
    expect(await Promise.race([prepared, exited.then(([code]) => `child exited with ${code}`)])).toBe('prepared')
    expect(receipt.retainedRefs.every(refExists)).toBe(true)
  } finally { child.kill('SIGKILL'); await exited }

  const fork = join(f.root, 'fork-workspace')
  mkdirSync(fork)
  await expect(pinForkCheckpoint('fork', fork, f.repo, resolveRepositoryIdentity(f.repo).key, {
    id: 'fork-action', endSha: receipt.afterSha, receiptId: receipt.id
  })).rejects.toThrow('pending release')
  const recovered = await release.release(workspace.worktreePath)
  expect(recovered.releasedRefs).toEqual(receipt.retainedRefs)
  expect(receipt.retainedRefs.some(refExists)).toBe(false)
})

it('a stop between the recorded intent and the delete keeps the refs, and the next run finishes the release', async () => {
  const { workspace, receipts, release } = await fixture(2)
  const stopped = await release.release(workspace.worktreePath, { afterPrepared: () => { throw new Error('stopped') } })
  expect(stopped.releasedRefs).toEqual([])
  expect(stopped.retained.map((item) => item.reason)).toEqual(['stopped', 'stopped'])
  for (const receipt of receipts) for (const ref of receipt.retainedRefs) expect(refExists(ref)).toBe(true)
  const prepared = [...new ThreadJournal(f.thread).latestByOperation().values()].filter((entry) => entry.operationType === 'undo-ref-release')
  expect(prepared.map((entry) => entry.state)).toEqual(['prepared', 'prepared'])
  const finished = await release.release(workspace.worktreePath)
  expect(finished.retained).toEqual([])
  expect(finished.releasedRefs.sort()).toEqual(receipts.flatMap((receipt) => receipt.retainedRefs).sort())
  for (const receipt of receipts) for (const ref of receipt.retainedRefs) expect(refExists(ref)).toBe(false)
  expect((await release.release(workspace.worktreePath)).releasedRefs).toEqual([])
})

it('lets Git unwind the first lock when the second ref is busy, then releases both refs on retry', async () => {
  const { store, workspace, receipts, advance } = await fixture()
  const receipt = receipts[0]!
  const repository = resolveRepositoryIdentity(f.repo)
  git(f.repo, 'config', 'core.filesRefLockTimeout', '60000')
  const [firstLock, secondLock] = receipt.retainedRefs.map((ref) => join(repository.commonDir, `${ref}.lock`))
  writeFileSync(secondLock!, '')
  vi.mocked(spawnGit).mockClear()
  try {
    let preparedAt = 0
    const result = await new ReceiptRefReleaseService(store, 'task', () => advance(0)).release(workspace.worktreePath, {
      afterPrepared: () => { preparedAt = performance.now() }
    })
    const writers = vi.mocked(spawnGit).mock.calls.flatMap(([, argv], i) => argv.includes('update-ref') && argv.includes('--stdin')
      ? [vi.mocked(spawnGit).mock.results[i]!.value as ReturnType<typeof spawnGit>] : [])
    expect(writers).toHaveLength(1)
    expect(preparedAt).toBeGreaterThan(0)
    expect(performance.now() - preparedAt).toBeLessThan(27_000)
    expect(result.releasedRefs).toEqual([])
    const next = await acquireRepositoryLease(repository, { maxWaitMs: 10_000 })
    try { expect(writers[0]!.exitCode !== null || writers[0]!.signalCode !== null).toBe(true) }
    finally { next.release() }
    expect(receipt.retainedRefs.every(refExists)).toBe(true)
  } finally { unlinkSync(secondLock!) }

  const retryAfter = reservations.pendingUndoRefRelease(repository, receipt.id)?.retryAfter
  if (retryAfter !== undefined) advance(retryAfter - advance(0) + 1)
  const retry = await new ReceiptRefReleaseService(store, 'task', () => advance(0)).release(workspace.worktreePath)
  expect(retry.releasedRefs).toEqual(receipt.retainedRefs)
  expect(receipt.retainedRefs.some(refExists)).toBe(false)
  expect(existsSync(firstLock!)).toBe(false)
})
