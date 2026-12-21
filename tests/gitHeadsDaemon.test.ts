/**
 * `git.heads`, the call behind the sidebar's thread cards: every card's branch without a Git process, and a push
 * (`git.headsChanged`) when Mousse makes a thread's worktree or renames its branch.
 *
 * Threads: one in its own worktree (heard of when its worktree is planned, made and renamed), one in its project's folder,
 * one whose worktree is not made yet, one whose worktree is not on
 * disk (retired), one unknown; projects: a repository, and one unknown.
 */
import * as childProcess from 'node:child_process'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { AssistantMessage } from '../src/shared/transcript'
import type { GitHeadsResult } from '../src/shared/types'
import * as snapshots from '../src/mms/actions/snapshots'
import { MousseMainService } from '../src/mms/MousseMainService'
import type { ProviderAdapter, TurnInput, TurnResult, TurnSink } from '../src/mms/harness/adapter'
import { dispatchMethod } from '../src/mms/protocol/handlers'
import { WORKTREE_TRASH_QUIET_MS, WorktreeRetirementService } from '../src/mms/lifecycle/WorktreeRetirementService'
import { ProviderAuthService } from '../src/mms/providers/ProviderAuthService'
import { testHarness } from '../src/mms/run/testkit/harness'
import { ThreadWorkspaceManager } from '../src/mms/workspace/ThreadWorkspaceManager'
import { acquireRepositoryLease } from '../src/mms/git/RepositoryLease'
import { resolveRepositoryIdentity } from '../src/mms/git/RepositoryIdentity'
import { releaseExecutionLeaseHandle, waitAcquireExecutionLease } from '../src/mms/queue/ThreadExecutionLease'
import { providerResponse } from './fixtures/agent-platform/agent-runtime-policy/helpers'
import { PI_TEST_CAPABILITIES } from './support/piStub'

let home: string
let repo: string
let main: MousseMainService
let projectId: string
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()

// Every Git process this process starts, however it is started.
let started = 0
const prototype = (childProcess as unknown as { ChildProcess: { prototype: { spawn(options: { file?: string }): unknown } } }).ChildProcess.prototype
const spawn = prototype.spawn

beforeEach(async () => {
  prototype.spawn = function (this: unknown, options: { file?: string }) {
    if (/^git(\.exe)?$/i.test(basename(String(options?.file ?? '')))) started++
    return spawn.call(this, options)
  }
  home = realpathSync(mkdtempSync(join(tmpdir(), 'mousse-heads-')))
  repo = join(home, 'repo')
  mkdirSync(repo)
  git(repo, 'init', '-q', '-b', 'main')
  writeFileSync(join(repo, 'value.txt'), 'base\n')
  git(repo, 'add', '.')
  git(repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'base')
  vi.spyOn(ProviderAuthService.prototype, 'init').mockResolvedValue(undefined)
  main = await MousseMainService.create({ homeDir: join(home, 'home'), headless: true, ownerKind: 'test' })
  await main.start()
  main.settings.set({ provider: { instanceId: 'pi:openai', llmProvider: 'openai', model: 'fixture-model' },
    integrations: { ...main.settings.get().integrations, skills: { ...main.settings.get().integrations.skills, enabled: false } } })
  const adapter: ProviderAdapter = {
    driver: 'pi',
    capabilities: PI_TEST_CAPABILITIES,
    configured: () => true,
    async startTurn(input: TurnInput, sink: TurnSink): Promise<TurnResult> {
      const providerRef = { provider: input.llmProvider, model: input.model }
      sink.providerRef(providerRef)
      sink.text({ phase: 'complete', content: 'done', contentIndex: 0 })
      return { text: 'done', aborted: false, modelName: 'Scripted', totalResponseTimeMs: 1, usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }, contextSignature: 'scripted', providerRef }
    },
    interrupt: async () => 'not_active'
  }
  main.orchestrator.setHarness(testHarness({ adapters: [adapter], profileHome: main.getProfileHomeDir() }))
  projectId = main.projects.openProject(repo).id
})

afterEach(async () => {
  prototype.spawn = spawn
  vi.restoreAllMocks()
  await main.stop()
  // On Windows a just-stopped service's folders can stay held for a moment (master's fixtures meet the same EPERM).
  try { rmSync(home, { recursive: true, force: true, maxRetries: 50, retryDelay: 200 }) } catch { /* left for the temp folder's own cleanup */ }
})

const heads = (params: unknown) => dispatchMethod({ mms: main, globalSequence: () => 0 }, 'git.heads', params) as Promise<GitHeadsResult>

it.each([
  'during manifest checkout creation',
  'after manifest reconstruction returns, before generation publication',
  'during retained-snapshot restore'
])('hides the checkout and refuses old-generation Git reads %s', { timeout: 120_000 }, async (pause) => {
  const request = (method: string, params: unknown) => dispatchMethod({
    mms: main,
    globalSequence: () => 0,
    connection: { id: 'git-panel', clientType: 'gui', capabilities: new Set() }
  }, method, params)
  const thread = main.threads.createThread('Rebuilt', projectId, repo, {})
  const manager = new ThreadWorkspaceManager(main.threads.getThreadDir(thread.id))
  const workspace = await manager.provision(thread.id, 'main', repo)
  const scope = { threadId: thread.id, workspaceGeneration: workspace.generation ?? 0 }

  const reading = Promise.withResolvers<void>()
  const finishRead = Promise.withResolvers<void>()
  const getStatus = main.gitService.getStatus.bind(main.gitService)
  const status = vi.spyOn(main.gitService, 'getStatus').mockImplementationOnce(async (...args) => {
    const result = await getStatus(...args)
    reading.resolve()
    await finishRead.promise
    return result
  })
  const pending = request('git.status', scope)
  // Attach the rejection handler before releasing the read.
  const readResult = pending.catch((error: unknown) => error)
  let restoring: Promise<unknown> | undefined
  const finishRebuild = Promise.withResolvers<void>()
  try {
    await Promise.race([reading.promise, pending])
    const retained = pause === 'during retained-snapshot restore'
    if (retained) {
      writeFileSync(join(workspace.worktreePath, 'value.txt'), 'retained edit\n')
      const snapshot = await snapshots.takeSnapshotAsync(workspace.worktreePath, { reason: 'test restore' })
      git(repo, 'update-ref', workspace.retainedRef, snapshot.sha)
      git(repo, 'worktree', 'remove', '--force', workspace.worktreePath)
      expect(manager.hasReconstructionManifest()).toBe(false)
    } else {
      // Retired the way an older version's storage cleanup did; its manifest still brings it back.
      const location = main.threads.getThreadDir(thread.id)
      const taskLease = await waitAcquireExecutionLease(location)
      const repositoryLease = await acquireRepositoryLease(resolveRepositoryIdentity(repo, { requireMutationCapability: true }))
      try {
        const retirement = new WorktreeRetirementService(main.threads.lifecycleStore, { taskLease, repositoryLease })
        const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: workspace.worktreePath, encoding: 'utf8' }).trim()
        await retirement.prepare({ taskId: thread.id, worktreePath: workspace.worktreePath, branch: workspace.branch, sourcePath: join(location, 'workspace.json'), repositoryId: workspace.repositoryId, baseSha: workspace.baseSha, resultSha: head }, { keepIgnored: true })
        const manifest = retirement.pathFor(thread.id, workspace.worktreePath)
        await retirement.retire(manifest)
        // Deleted from the trash once it had waited there, so the restore rebuilds it from the manifest.
        await retirement.expireTrash(manifest, { now: Date.now() + 2 * WORKTREE_TRASH_QUIET_MS })
      } finally { repositoryLease.release(); releaseExecutionLeaseHandle(taskLease) }
      expect(manager.hasReconstructionManifest()).toBe(true)
    }
    expect(existsSync(workspace.worktreePath)).toBe(false)

    const atPause = Promise.withResolvers<void>()
    const waitHere = async () => {
      atPause.resolve()
      await finishRebuild.promise
    }
    if (retained) {
      const move = snapshots.moveFilesToSnapshotAsync
      vi.spyOn(snapshots, 'moveFilesToSnapshotAsync').mockImplementationOnce(async (...args) => {
        await waitHere()
        return move(...args)
      })
    } else if (pause === 'during manifest checkout creation') {
      const reconstruct = WorktreeRetirementService.prototype.reconstruct
      vi.spyOn(WorktreeRetirementService.prototype, 'reconstruct').mockImplementationOnce(function (this: WorktreeRetirementService, path) {
        return reconstruct.call(this, path, { env: {}, prepare: waitHere })
      })
    } else {
      const verify = ThreadWorkspaceManager.prototype.verify
      vi.spyOn(ThreadWorkspaceManager.prototype, 'verify').mockImplementation(async function (this: ThreadWorkspaceManager, metadata, options) {
        if (metadata?.threadId === thread.id && metadata.generation === scope.workspaceGeneration + 1) await waitHere()
        return verify.call(this, metadata, options)
      })
    }
    restoring = request('workspace.restore', { threadId: thread.id })
    await Promise.race([atPause.promise, restoring.then(() => { throw new Error('Restore did not reach the requested pause') })])
    expect(existsSync(join(workspace.worktreePath, '.git'))).toBe(true)
    const file = join(workspace.worktreePath, 'value.txt')
    if (pause === 'during manifest checkout creation') expect(existsSync(file)).toBe(false)
    else expect(readFileSync(file, 'utf8')).toBe('base\n')
    expect(manager.load()).toMatchObject({ generation: scope.workspaceGeneration, lifecycle: 'ready' })

    expect.soft((await heads({ threadIds: [thread.id] })).threads[thread.id]).toMatchObject({ missing: true })
    expect.soft(status).toHaveBeenCalledTimes(1)
    await expect.soft(request('git.status', { ...scope, attempt: 1 })).rejects.toMatchObject({ code: 'workspace_changed' })
    expect.soft(status).toHaveBeenCalledTimes(1)
    finishRead.resolve()
    expect.soft(await readResult).toMatchObject({ code: 'workspace_changed' })
  } finally {
    finishRead.resolve()
    finishRebuild.resolve()
    await readResult
    await restoring
  }

  if (pause === 'during retained-snapshot restore') {
    expect(readFileSync(join(workspace.worktreePath, 'value.txt'), 'utf8')).toBe('retained edit\n')
  }
  const generation = scope.workspaceGeneration + 1
  expect((await heads({ threadIds: [thread.id] })).threads[thread.id]).toMatchObject({ folder: workspace.worktreePath, generation })
  await expect(request('git.status', { ...scope, workspaceGeneration: generation })).resolves.toMatchObject({ status: { isRepo: true } })
})
