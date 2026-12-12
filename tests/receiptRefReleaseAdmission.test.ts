/**
 * Receipt release reads who claims what without blocking, before Git starts, and at the moment Git starts only checks
 * that the records it read are unchanged (`LifecycleReadLog.check`). These cases pin what that must keep:
 * - a claim another thread writes after ownership was read and before Git starts keeps the refs: the check refuses,
 *   and the next try reads ownership again and finds the claim;
 * - with nothing changed, Git starts without any thread's records being read again at that moment.
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ResourceLifecycleStore } from '../src/mms/lifecycle/ResourceLifecycleStore'
import { ThreadWorkspaceManager } from '../src/mms/workspace/ThreadWorkspaceManager'
import { ThreadActionService } from '../src/mms/actions/ThreadActionService'
import { ChangeReceiptService } from '../src/mms/actions/ChangeReceiptService'
import { UndoRetentionService } from '../src/mms/actions/UndoRetentionService'
import { ReceiptRefReleaseService } from '../src/mms/actions/ReceiptRefReleaseService'
import { ThreadJournal } from '../src/mms/data/ThreadJournal'
import { actionOptions, git, gitFoundationFixture } from './fixtures/gitFoundation'
import * as claims from '../src/mms/lifecycle/LifecycleClaims'
import * as inventory from '../src/mms/lifecycle/ResourceInventory'
import * as gitProcess from '../src/mms/git/runGitProcess'

// Each case makes a checkpoint, a few Git processes; process starts are slow on Windows.
vi.setConfig({ testTimeout: 120_000 })

let f: ReturnType<typeof gitFoundationFixture>
beforeEach(() => { f = gitFoundationFixture() })
afterEach(() => { vi.restoreAllMocks(); f.dispose() })

async function fixture() {
  writeFileSync(join(f.thread, 'meta.json'), JSON.stringify({ id: 'task' }))
  const store = new ResourceLifecycleStore({ profileId: 'default', profileHome: f.home, allowedTaskRoots: [f.root] })
  store.registerTask({ taskId: 'task', location: f.thread })
  const workspace = await new ThreadWorkspaceManager(f.thread).provision('task', 'main', f.repo)
  await new ThreadActionService(f.thread).runCheckpointedAction(actionOptions(workspace.worktreePath), () => writeFileSync(join(workspace.worktreePath, 'value.txt'), 'retained result\n'))
  let now = Date.now()
  const retention = new UndoRetentionService(f.thread, () => now)
  await retention.configure(workspace.worktreePath, { windowMs: 1000, migrationGraceMs: 1000, maxForwardStepMs: 60 * 60_000 }, true)
  now += 10000
  await retention.sweep(workspace.worktreePath)
  return { store, workspace, receipt: new ChangeReceiptService(f.thread).list()[0]!, release: new ReceiptRefReleaseService(store, 'task', () => now) }
}

const refExists = (ref: string): boolean => git(f.repo, 'for-each-ref', '--format=%(refname)', ref) === ref

it('a claim another thread writes after ownership was read and before Git starts keeps the refs', async () => {
  const { store, workspace, receipt, release } = await fixture()
  // Another thread, known before the release, that claims nothing yet.
  const fork = join(f.root, 'fork')
  mkdirSync(join(fork, 'journal'), { recursive: true })
  writeFileSync(join(fork, 'meta.json'), JSON.stringify({ id: 'fork' }))
  store.registerTask({ taskId: 'fork', location: fork })
  const capture = vi.spyOn(claims, 'captureOwnershipVerdict')
  const fullRead = vi.spyOn(claims, 'ownershipVerdictFromFacts')
  const run = gitProcess.runGitProcess
  let capturesBeforeClaim: number | undefined
  vi.spyOn(gitProcess, 'runGitProcess').mockImplementation((args, options) => {
    // Ownership has been read; Git has not started. The thread copies the receipt, as another process would: through
    // its own journal, not through this process's lifecycle store.
    if (capturesBeforeClaim === undefined && args.includes('update-ref') && options.input?.includes(receipt.retainedRefs[0]!)) {
      capturesBeforeClaim = capture.mock.calls.length
      new ThreadJournal(fork).append({ operationId: 'copied', operationType: 'change-checkpoint', state: 'completed', details: { receipt } })
    }
    return run(args, options)
  })
  const result = await release.release(workspace.worktreePath)
  expect(result.releasedRefs).toEqual([])
  expect(result.retained).toEqual([{ receiptId: receipt.id, reason: expect.stringContaining('another task or profile') }])
  for (const ref of receipt.retainedRefs) expect(refExists(ref)).toBe(true)
  expect(new ThreadJournal(f.thread).ofTypes('undo-ref-release')).toEqual([])
  // The check at Git start refused without reading the records again; the next try read ownership again and saw the claim.
  expect(capturesBeforeClaim).toBeGreaterThan(0)
  expect(capture.mock.calls.length).toBeGreaterThan(capturesBeforeClaim!)
  expect(fullRead).not.toHaveBeenCalled()
})

it('starts Git without reading any thread\'s records again when nothing changed since they were read', async () => {
  const { workspace, receipt, release } = await fixture()
  const passes = vi.spyOn(inventory, 'inventorySteps')
  const fullRead = vi.spyOn(claims, 'ownershipVerdictFromFacts')
  const run = gitProcess.runGitProcess
  const readAtAdmission: number[] = []
  vi.spyOn(gitProcess, 'runGitProcess').mockImplementation((args, options) => {
    const admit = options.beforeStart
    if (!admit) return run(args, options)
    return run(args, { ...options, beforeStart: () => {
      const before = passes.mock.calls.length
      try { admit() } finally { readAtAdmission.push(passes.mock.calls.length - before) }
    } })
  })
  const result = await release.release(workspace.worktreePath)
  expect(result.retained).toEqual([])
  expect(result.releasedRefs).toEqual(receipt.retainedRefs)
  for (const ref of receipt.retainedRefs) expect(refExists(ref)).toBe(false)
  // Ownership was read, before Git; at Git start, no thread's records were.
  expect(passes).toHaveBeenCalled()
  expect(readAtAdmission.length).toBeGreaterThan(0)
  expect(readAtAdmission.every((count) => count === 0)).toBe(true)
  expect(fullRead).not.toHaveBeenCalled()
})
