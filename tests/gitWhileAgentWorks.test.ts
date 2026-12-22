/**
 * Git buttons while an agent works in the folder, through the real daemon and a real running turn: every change of
 * files, index, branches or history is refused at once and changes nothing, whichever thread or profile the agent
 * belongs to and however the folder is named, while Push and Fetch still run.
 */
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { testHarness } from '../src/mms/run/testkit/harness'
import { sharedThreadDbClient } from '../src/mms/data/threadDb/threadDbClient'
import { WorkspaceResolver } from '../src/mms/workspace/WorkspaceResolver'
import { AGENT_WORKING_MESSAGE, type GitChangesResult, type GitStatusSnapshot } from '../src/shared/types'
import { resolvedDefinition } from './fixtures/agent-platform/agent-runtime-policy/helpers'
import { git } from './fixtures/gitFoundation'
import { lifecycleHarness } from './fixtures/resource-lifecycle-harness'
import { piAdapter, waitFor } from './run/phase6Fixture'

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 })

const REFUSED = { code: 'thread_busy', message: AGENT_WORKING_MESSAGE }

describe('Git while an agent works in the folder', () => {
  let f: Awaited<ReturnType<typeof lifecycleHarness>>
  let repo: string
  let origin: string
  let project: { id: string }
  let sent: Promise<unknown>
  let working: number
  let finish: () => void
  /** How long the provider goes on after a Stop, as one that is slow to let go does. */
  let lingersMs: number

  beforeEach(async () => {
    f = await lifecycleHarness()
    repo = join(f.root, 'repo')
    origin = join(f.root, 'origin.git')
    git(f.root, 'init', '-q', '--bare', '-b', 'main', origin)
    git(f.root, 'init', '-q', '-b', 'main', repo)
    for (const [key, value] of [['user.name', 'Test'], ['user.email', 'test@example.invalid'], ['commit.gpgsign', 'false'], ['core.hooksPath', join(f.root, 'no-hooks')]]) git(repo, 'config', key!, value!)
    writeFileSync(join(repo, 'a.txt'), 'one\n')
    mkdirSync(join(repo, 'sub'))
    writeFileSync(join(repo, 'sub', 'b.txt'), 'one\n')
    git(repo, 'add', '-A'); git(repo, 'commit', '-qm', 'first')
    git(repo, 'remote', 'add', 'origin', origin); git(repo, 'push', '-qu', 'origin', 'main')
    git(repo, 'branch', 'other')
    writeFileSync(join(repo, 'a.txt'), 'two\n'); git(repo, 'commit', '-qam', 'second')
    writeFileSync(join(repo, 'a.txt'), 'edited\n')

    working = 0
    lingersMs = 0
    sent = Promise.resolve()
    f.services.settings.set({ provider: { instanceId: 'pi:openai', llmProvider: 'openai', model: 'deterministic' } })
    f.services.orchestrator.setHarness(testHarness({
      profileHome: f.services.getProfileHomeDir(),
      adapters: [piAdapter(async (input) => {
        working++
        await new Promise<void>((resolve) => {
          finish = resolve
          input.signal?.addEventListener('abort', () => setTimeout(resolve, lingersMs), { once: true })
        })
        return 'done'
      })]
    }))
    await f.services.start()
    project = f.services.projects.openProject(repo)
  })
  afterEach(async () => {
    vi.restoreAllMocks()
    finish?.()
    await sent
    // The thread's last save sends its search index notice a second later; its file has to be closed before the folder goes.
    await new Promise((resolve) => setTimeout(resolve, 1_200))
    await sharedThreadDbClient().call('closeEverything')
    await f.close()
  })

  /** Starts a turn that works until `finish()`; in the project's folder unless the thread has a worktree of its own. */
  async function agentStarts(worktreeEnabled = false) {
    const thread = f.services.threads.createThread('Working', project.id, undefined, { worktreeEnabled })
    sent = f.rpc.request('orchestrator.send', { threadId: thread.id, content: 'work' }).catch(() => undefined)
    await waitFor(() => working === 1, 'the turn to reach the provider', 30_000)
    return thread
  }
  const statusOf = async (params: Record<string, unknown>, client = f.rpc) => (await client.request<{ status: GitStatusSnapshot }>('git.status', params)).status
  const everything = () => [git(repo, 'for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads'), git(repo, 'symbolic-ref', 'HEAD'), git(repo, 'status', '--porcelain=v1'), git(repo, 'stash', 'list')]

  it('refuses every change at once and changes nothing, and lets Push and Fetch run; the end of the turn turns them on again', async () => {
    const scope = { projectId: project.id }
    const file = (await f.rpc.request<GitChangesResult>('git.changes', scope)).files.find((entry) => entry.path === 'a.txt')!
    expect((await statusOf(scope)).agentWorking).toBeUndefined()
    await agentStarts()
    expect((await statusOf(scope)).agentWorking).toBe(true)

    const before = everything()
    const changes: Array<[string, Record<string, unknown>]> = [
      ['git.checkout', { branch: 'other', dirty: 'stash' }],
      ['git.commit', { message: 'x' }],
      ['git.commit', { message: 'x', amend: true }],
      ['git.stage', { paths: ['a.txt'] }],
      ['git.unstage', { all: true }],
      ['git.discard', { paths: ['a.txt'] }],
      ['git.pull', {}],
      ['git.abortInProgress', { kind: 'merge' }],
      ['git.continueInProgress', { kind: 'merge' }],
      ['git.createBranch', { name: 'new' }],
      ['git.renameBranch', { name: 'other', newName: 'renamed' }],
      ['git.deleteBranch', { name: 'other', force: true }],
      ['git.include', { path: 'a.txt', version: file.version, include: false }],
      ['git.include', { all: true, include: false }],
      ['git.undoLastCommit', { expectedHead: git(repo, 'rev-parse', 'HEAD') }],
      ['git.revert', { path: 'a.txt', version: file.version }],
      ['git.restoreReverted', { revertId: 'any' }],
      ['git.init', {}],
      ['github.createRepository', { name: 'sample', visibility: 'private' }]
    ]
    for (const [method, params] of changes) {
      const started = Date.now()
      await expect(f.rpc.request(method, { ...scope, ...params }), method).rejects.toMatchObject(REFUSED)
      expect(Date.now() - started, `${method} waited`).toBeLessThan(3_000)
    }
    expect(everything()).toEqual(before)

    await f.rpc.request('git.push', { ...scope, expectedBranch: 'main' })
    expect(git(origin, 'rev-parse', 'refs/heads/main')).toBe(git(repo, 'rev-parse', 'HEAD'))
    await expect(f.rpc.request('git.fetch', scope)).resolves.toMatchObject({ status: { agentWorking: true } })

    finish()
    await sent
    expect((await statusOf(scope)).agentWorking).toBeUndefined()
    await f.rpc.request('git.commit', { ...scope, message: 'third' })
    expect(git(repo, 'log', '-1', '--format=%s')).toBe('third')
  })

  it('goes by the real folder: another profile that opened it as a subfolder or through a link is refused too', async () => {
    const linked = join(f.root, 'linked')
    symlinkSync(repo, linked, 'junction')
    const bob = await f.connect(f.bob.id)
    const scopes = [join(repo, 'sub'), linked].map((path) => ({ projectId: f.bobServices.projects.openProject(path).id }))
    await agentStarts()
    for (const scope of scopes) {
      expect((await statusOf(scope, bob)).agentWorking).toBe(true)
      await expect(bob.request('git.createBranch', { ...scope, name: 'from-bob' })).rejects.toMatchObject(REFUSED)
    }
    expect(git(repo, 'branch', '--list', 'from-bob')).toBe('')
  })

  it('counts a saved agent that runs in the folder', async () => {
    const { orchestrator } = f.services
    const running = Promise.withResolvers<never>()
    vi.spyOn(orchestrator, 'checkDefinitionTurn').mockReturnValue(undefined)
    const turn = vi.spyOn(orchestrator, 'executeDefinitionTurn').mockReturnValue(running.promise)
    const thread = f.services.threads.createThread('Saved agent', project.id, undefined, { worktreeEnabled: false })
    const run = orchestrator.runAgentDefinition({ profileId: f.alice.id, input: 'inspect', resolved: resolvedDefinition({ profileId: f.alice.id }), threadId: thread.id, projectPath: repo } as never).catch(() => undefined)
    await vi.waitFor(() => expect(turn).toHaveBeenCalled())
    await expect(f.rpc.request('git.commit', { projectId: project.id, message: 'x' })).rejects.toMatchObject(REFUSED)
    running.reject(new Error('ended'))
    await run
    await f.rpc.request('git.commit', { projectId: project.id, message: 'after the run' })
    expect(git(repo, 'log', '-1', '--format=%s')).toBe('after the run')
  })

  it('refuses a Publish into the project folder an agent works in', async () => {
    const source = f.services.threads.createThread('To publish', project.id)
    await new WorkspaceResolver(f.services.threads.getThreadDir(source.id), source.id, repo).resolve('agent')
    const head = git(repo, 'rev-parse', 'HEAD')
    await agentStarts()
    await expect(f.rpc.request('publish.start', { threadId: source.id, targetBranch: 'main' })).rejects.toMatchObject(REFUSED)
    expect(git(repo, 'rev-parse', 'HEAD')).toBe(head)
  })

  it('leaves the project folder alone while the agent works in a worktree of its own, whose own changes are refused', async () => {
    const thread = await agentStarts(true)
    await expect(f.rpc.request('git.commit', { threadId: thread.id, message: 'x' })).rejects.toMatchObject(REFUSED)
    expect((await statusOf({ threadId: thread.id })).agentWorking).toBe(true)
    expect((await statusOf({ projectId: project.id })).agentWorking).toBeUndefined()
    await f.rpc.request('git.createBranch', { projectId: project.id, name: 'beside' })
    expect(git(repo, 'branch', '--show-current')).toBe('beside')
  })

  it('refuses a change after Stop until the agent has let go, then takes it', async () => {
    const thread = await agentStarts()
    lingersMs = 2_000
    const stopped = f.rpc.request('orchestrator.abort', { threadId: thread.id })
    await vi.waitFor(async () => expect((await statusOf({ projectId: project.id })).agentWorking).toBeUndefined(), { timeout: 1_500, interval: 50 })
    await expect(f.rpc.request('git.commit', { projectId: project.id, message: 'too early' })).rejects.toMatchObject(REFUSED)
    await stopped
    await sent
    await f.rpc.request('git.commit', { projectId: project.id, message: 'after stop' })
    expect(git(repo, 'log', '-1', '--format=%s')).toBe('after stop')
  })
})
