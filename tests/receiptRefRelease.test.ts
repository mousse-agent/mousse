import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ResourceLifecycleStore } from '../src/mms/lifecycle/ResourceLifecycleStore'
import { ThreadWorkspaceManager } from '../src/mms/workspace/ThreadWorkspaceManager'
import { ThreadActionService } from '../src/mms/actions/ThreadActionService'
import { ChangeReceiptService } from '../src/mms/actions/ChangeReceiptService'
import { UndoRetentionService } from '../src/mms/actions/UndoRetentionService'
import { ReceiptRefReleaseService } from '../src/mms/actions/ReceiptRefReleaseService'
import { CodeRevertService } from '../src/mms/actions/CodeRevertService'
import { ThreadJournal } from '../src/mms/data/ThreadJournal'
import { actionOptions, git, gitFoundationFixture } from './fixtures/gitFoundation'
import { seedLegacyNamedEpisode } from './fixtures/legacy-named-agent'
import * as gitProcess from '../src/mms/git/runGitProcess'

// The real-Git setup and exact read-back both start processes, which can be slow on Windows.
vi.setConfig({ testTimeout: 120_000 })

let f: ReturnType<typeof gitFoundationFixture>
beforeEach(() => { f = gitFoundationFixture() })
afterEach(() => f.dispose())
async function fixture() {
  writeFileSync(join(f.thread, 'meta.json'), JSON.stringify({ id: 'task' }))
  const store = new ResourceLifecycleStore({ profileId: 'default', profileHome: f.home, allowedTaskRoots: [f.root] })
  store.registerTask({ taskId: 'task', location: f.thread })
  const workspace = await new ThreadWorkspaceManager(f.thread).provision('task', 'main', f.repo)
  const { action } = await new ThreadActionService(f.thread).runCheckpointedAction(actionOptions(workspace.worktreePath), () => writeFileSync(join(workspace.worktreePath, 'value.txt'), 'retained result\n'))
  const receipt = new ChangeReceiptService(f.thread).list()[0]!
  let now = Date.now()
  const retention = new UndoRetentionService(f.thread, () => now)
  await retention.configure(workspace.worktreePath, { windowMs: 1000, migrationGraceMs: 1000, maxForwardStepMs: 100000 }, true)
  now += 10000
  await retention.sweep(workspace.worktreePath)
  return { store, workspace, receipt, action, release: new ReceiptRefReleaseService(store, 'task', () => now) }
}

it('releases only exclusive expired receipt refs and leaves current/user branches and transcript readable', async () => {
  const { workspace, receipt, release, action } = await fixture()
  const userHead = git(f.repo, 'rev-parse', 'HEAD')
  writeFileSync(join(f.thread, 'messages.json'), JSON.stringify([{ content: 'retained transcript' }]))
  const result = await release.release(workspace.worktreePath)
  expect(result.retained).toEqual([])
  expect(result.releasedRefs).toEqual(receipt.retainedRefs)
  expect(result.reclaimedGitBytes).toBeNull()
  expect(git(f.repo, 'rev-parse', 'HEAD')).toBe(userHead)
  expect(git(workspace.worktreePath, 'rev-parse', workspace.retainedRef)).toBe(action.endSha)
  expect(f.read(f.thread, 'messages.json')).toContain('retained transcript')
  const { id: _id, workspaceId: _workspaceId, generation: _generation, retainedRefs: _refs, createdAt: _createdAt, ...input } = receipt
  await expect(new ChangeReceiptService(f.thread).record(workspace.worktreePath, input)).resolves.toEqual(receipt)
  expect(git(f.repo, 'for-each-ref', '--format=%(refname)', `refs/mousse/changes/${receipt.id}`)).toBe('')
  await expect(new CodeRevertService(f.thread).revertCode(action.id, workspace.worktreePath)).rejects.toThrow('expired')
})

it('retries a crash after CAS deletion without recreating either ref', async () => {
  const { workspace, receipt, release } = await fixture()
  const interrupted = await release.release(workspace.worktreePath, { afterGit: () => { throw new Error('injected crash') } })
  expect(interrupted.retained[0]?.reason).toContain('injected crash')
  expect(git(f.repo, 'for-each-ref', '--format=%(refname)', `refs/mousse/changes/${receipt.id}`)).toBe('')
  const recovered = await release.release(workspace.worktreePath)
  expect(recovered.retained).toEqual([])
  expect(recovered.releasedRefs).toEqual(receipt.retainedRefs)
  expect((await release.release(workspace.worktreePath)).releasedRefs).toEqual([])
})

it('keeps a release prepared when Git omits a dangling symbolic ref from read-back', async () => {
  const { workspace, receipt, release } = await fixture()
  const [before] = receipt.retainedRefs
  let replaced = false
  try {
    const result = await release.release(workspace.worktreePath, { afterGit: () => {
      git(f.repo, 'symbolic-ref', before!, 'refs/heads/this-branch-does-not-exist')
      replaced = true
    } })
    expect(result.releasedRefs).toEqual([])
    expect(result.retained).toEqual([{ receiptId: receipt.id, reason: expect.stringContaining('Symbolic') }])
    expect(new ThreadJournal(f.thread).unsettled().some((entry) => entry.operationType === 'undo-ref-release' && entry.state === 'prepared')).toBe(true)
  } finally { if (replaced) git(f.repo, 'symbolic-ref', '--delete', before!) }
}, 60_000)

it('refuses a changed ref', async () => {
  const { workspace, receipt, release } = await fixture()
  git(workspace.worktreePath, 'update-ref', receipt.retainedRefs[0]!, receipt.afterSha)
  const result = await release.release(workspace.worktreePath)
  expect(result.releasedRefs).toEqual([])
  expect(result.retained[0]?.reason).toContain('changed')
  expect(git(f.repo, 'rev-parse', receipt.retainedRefs[0]!)).toBe(receipt.afterSha)
})

it('preserves a saved-branch claim and blocks physical release during pending integration', async () => {
  const { workspace, receipt, release } = await fixture()
  writeFileSync(join(f.thread, 'conversation-branches.json'), JSON.stringify([{ id: 'saved', retainedRef: receipt.retainedRefs[0] }]))
  expect((await release.release(workspace.worktreePath)).retained[0]?.reason).toContain('claim')
  expect(git(f.repo, 'rev-parse', receipt.retainedRefs[0]!)).toBe(receipt.beforeSha)
  new ThreadJournal(f.thread).append({ operationId: 'pending-integration', operationType: 'integrate', state: 'prepared' })
  await expect(release.release(workspace.worktreePath)).rejects.toThrow('recovery')
})

it('keeps both refs when a saved branch claims one after discovery and before Git admission', async () => {
  const { workspace, receipt, release } = await fixture()
  const run = gitProcess.runGitProcess
  const start = vi.spyOn(gitProcess, 'runGitProcess').mockImplementation((args, options) => {
    if (args.includes('update-ref') && args.includes('--no-deref') && options.input?.includes(receipt.retainedRefs[0]!)) {
      writeFileSync(join(f.thread, 'conversation-branches.json'), JSON.stringify([{ id: 'late-claim', retainedRef: receipt.retainedRefs[0] }]))
    }
    return run(args, options)
  })
  try {
    const result = await release.release(workspace.worktreePath)
    expect(result.releasedRefs).toEqual([])
    expect(result.retained).toEqual([{ receiptId: receipt.id, reason: expect.stringContaining('claim') }])
    expect(git(f.repo, 'rev-parse', receipt.retainedRefs[0]!)).toBe(receipt.beforeSha)
    expect(git(f.repo, 'rev-parse', receipt.retainedRefs[1]!)).toBe(receipt.afterSha)
    expect(new ThreadJournal(f.thread).ofTypes('undo-ref-release')).toEqual([])
  } finally {
    start.mockRestore()
  }
}, 60_000)

it('rejects symbolic replacement rather than following it into user refs', async () => {
  const { workspace, receipt, release } = await fixture()
  const primary = git(f.repo, 'symbolic-ref', 'HEAD')
  const head = git(f.repo, 'rev-parse', 'HEAD')
  git(f.repo, 'symbolic-ref', receipt.retainedRefs[0]!, primary)
  expect((await release.release(workspace.worktreePath)).retained[0]?.reason).toMatch(/symbolic/i)
  expect(git(f.repo, 'rev-parse', primary)).toBe(head)
})

it('protects the actual named-agent latest episode receipt across logical Undo expiry', async () => {
  const { workspace, receipt, release } = await fixture()
  seedLegacyNamedEpisode(f.thread, { name: 'Reviewer', episodeId: 'review-episode', worktreePath: workspace.worktreePath,
    receiptId: receipt.id, resultSha: receipt.afterSha })
  const result = await release.release(workspace.worktreePath)
  expect(result.releasedRefs).toEqual([])
  expect(result.retained[0]?.reason).toContain('claim')
  expect(git(f.repo, 'rev-parse', receipt.retainedRefs[1]!)).toBe(receipt.afterSha)
})

it.each(['not a valid Git object identity\n', '0'.repeat(40) + '\n'])('keeps ref release pending when post-deletion verification encounters corrupt Git authority: %j', async (corruptRef) => {
  const { workspace, receipt, release } = await fixture()
  const result = await release.release(workspace.worktreePath, { afterGit: () => {
    const commonDir = resolve(workspace.worktreePath, git(workspace.worktreePath, 'rev-parse', '--git-common-dir'))
    const path = join(commonDir, receipt.retainedRefs[0]!)
    mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, corruptRef)
  } })
  expect(result.releasedRefs).toEqual([])
  expect(result.retained).toHaveLength(1)
  const operations = [...new ThreadJournal(f.thread).latestByOperation().values()].filter((entry) => entry.operationType === 'undo-ref-release')
  expect(operations).toHaveLength(1)
  expect(operations[0].state).toBe('prepared')
  expect(git(f.repo, 'rev-parse', 'HEAD')).toBe(f.baseSha)
}, 30_000)
