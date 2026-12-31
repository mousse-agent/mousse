/**
 * Git buttons while an agent works in the folder, through the real daemon and a real running turn: every change of
 * files, index, branches or history is refused at once and changes nothing, whichever thread or profile the agent
 * belongs to and however the folder is named, while Push and Fetch still run. An agent that starts during a change waits.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { testHarness } from '../src/mms/run/testkit/harness'
import type { MmsProfileServices } from '../src/mms/MmsProfileServices'
import { sharedThreadDbClient } from '../src/mms/data/threadDb/threadDbClient'
import { resolveRepositoryIdentity } from '../src/mms/git/RepositoryIdentity'
import { acquireRepositoryLease } from '../src/mms/git/RepositoryLease'
import { acquireExecutionLease, releaseExecutionLeaseHandle } from '../src/mms/queue/ThreadExecutionLease'
import { ThreadWorkspaceManager } from '../src/mms/workspace/ThreadWorkspaceManager'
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
  /** The provider edits a file and ends, instead of working until `finish()`. */
  let edits: boolean
  let savedAgentsLeave: Array<() => Promise<void>>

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
    edits = false
    savedAgentsLeave = []
    sent = Promise.resolve()
    f.services.settings.set({ provider: { instanceId: 'pi:openai', llmProvider: 'openai', model: 'deterministic' } })
    f.services.orchestrator.setHarness(testHarness({
      profileHome: f.services.getProfileHomeDir(),
      adapters: [piAdapter(async (input) => {
        working++
        if (edits) return writeFileSync(join(input.cwd!, 'a.txt'), 'by the agent\n'), 'edited'
        await new Promise<void>((resolve) => {
          finish = resolve
          input.signal?.addEventListener('abort', () => setTimeout(resolve, lingersMs), { once: true })
        })
        return 'done'
      })]
    }))
    await Promise.all([f.services.start(), f.bobServices.start()])
    project = f.services.projects.openProject(repo)
  })
  afterEach(async () => {
    vi.restoreAllMocks()
    finish?.()
    await Promise.all([sent, ...savedAgentsLeave.map((leaves) => leaves())])
    // The thread's last save sends its search index notice a second later; its file has to be closed before the folder goes.
    await Promise.all([f.services.threads.flushSearchIndex(), f.bobServices.threads.flushSearchIndex()])
    await sharedThreadDbClient().call('closeEverything')
    await f.close()
  })

  function sends(worktreeEnabled = false) {
    const thread = f.services.threads.createThread('Working', project.id, undefined, { worktreeEnabled, started: true })
    sent = f.rpc.request('orchestrator.send', { threadId: thread.id, content: 'work' }).catch(() => undefined)
    return thread
  }
  /** Runs a saved agent of a profile in a folder; `turn` is called once it works there, and it works until `leaves()`. */
  function savedAgent(services: MmsProfileServices, profileId: string, folder: string) {
    const running = Promise.withResolvers<never>()
    vi.spyOn(services.orchestrator, 'checkDefinitionTurn').mockReturnValue(undefined)
    const turn = vi.spyOn(services.orchestrator, 'executeDefinitionTurn').mockReturnValue(running.promise)
    const thread = services.threads.createThread('Saved agent', services.projects.openProject(folder).id, undefined, { worktreeEnabled: false })
    const run = services.orchestrator.runAgentDefinition({ profileId, input: 'inspect', resolved: resolvedDefinition({ profileId }), threadId: thread.id, projectPath: folder } as never).catch(() => undefined)
    const leaves = async () => { running.reject(new Error('ended')); await run }
    savedAgentsLeave.push(leaves)
    return { turn, leaves }
  }
  /** Bob's saved agent, working in the folder. */
  async function bobsAgent(folder: string) {
    const agent = savedAgent(f.bobServices, f.bob.id, folder)
    await vi.waitFor(() => expect(agent.turn).toHaveBeenCalled(), { timeout: 10_000 })
    return agent
  }
  /** A Git hook that waits until it is let go. */
  function heldHook(name: string) {
    const hooks = join(f.root, 'hooks')
    mkdirSync(hooks)
    writeFileSync(join(hooks, name), `#!/bin/sh\n: > '${hooks}/started'\nwhile [ ! -f '${hooks}/go' ]; do sleep 0.05; done\n`)
    chmodSync(join(hooks, name), 0o755)
    git(repo, 'config', 'core.hooksPath', hooks)
    return { started: () => waitFor(() => existsSync(join(hooks, 'started')), 'the hook', 10_000), letGo: () => writeFileSync(join(hooks, 'go'), '') }
  }
  /** Refused with the reason, without waiting for anything. */
  async function refusedAtOnce(method: string, params: Record<string, unknown>, client = f.rpc) {
    const started = Date.now()
    await expect(client.request(method, params), method).rejects.toMatchObject(REFUSED)
    expect(Date.now() - started, `${method} waited`).toBeLessThan(3_000)
  }
  /** Starts a turn that works until `finish()`; in the project's folder unless the thread has a worktree of its own. */
  async function agentStarts(worktreeEnabled = false) {
    const thread = sends(worktreeEnabled)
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
    for (const [method, params] of changes) await refusedAtOnce(method, { ...scope, ...params })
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

  it('makes an agent that starts during a change wait for it: a turn and another profile\'s saved agent', async () => {
    const hook = heldHook('pre-commit')
    const committed = f.rpc.request('git.commit', { projectId: project.id, message: 'slow hook' })
    await hook.started()
    sends()
    const saved = savedAgent(f.bobServices, f.bob.id, repo)
    // Both count at once, so no further change comes between.
    await vi.waitFor(async () => expect((await statusOf({ projectId: project.id })).agentWorking).toBe(true), { timeout: 10_000 })
    await refusedAtOnce('git.createBranch', { projectId: project.id, name: 'between' })
    await new Promise((resolve) => setTimeout(resolve, 1_500))
    expect([working, saved.turn.mock.calls.length]).toEqual([0, 0])
    hook.letGo()
    await committed
    await waitFor(() => working === 1 && saved.turn.mock.calls.length === 1, 'both agents to work', 20_000)
    expect(git(repo, 'log', '-1', '--format=%s')).toBe('slow hook')
    finish()
    await sent
    // One of the two is still there.
    await refusedAtOnce('git.createBranch', { projectId: project.id, name: 'between' })
    await saved.leaves()
    await f.rpc.request('git.createBranch', { projectId: project.id, name: 'after-both' })
  })

  it('refuses a change between the answer and the turn\'s checkpoint', async () => {
    const thread = await agentStarts()
    const held = await acquireRepositoryLease(resolveRepositoryIdentity(repo))
    try {
      finish()
      await waitFor(() => f.services.orchestrator.getTurnState(thread.id)?.phase === 'completed', 'the answer', 10_000)
      expect((await statusOf({ projectId: project.id })).agentWorking).toBe(true)
      await refusedAtOnce('git.commit', { projectId: project.id, message: 'x' })
    } finally { held.release() }
    await sent
    await f.rpc.request('git.commit', { projectId: project.id, message: 'after the checkpoint' })
  })

  it('refuses Undo, Revert code, Redo and a branch switch while another profile\'s agent is in the thread\'s worktree', async () => {
    edits = true
    const thread = sends(true)
    await sent
    const directory = f.services.threads.getThreadDir(thread.id)
    const worktree = new ThreadWorkspaceManager(directory).load()!.worktreePath
    const content = () => readFileSync(join(worktree, 'a.txt'), 'utf8')
    const { actions } = await f.rpc.request<{ actions: Array<{ id: string }> }>('actions.list', { threadId: thread.id })
    expect(content()).toBe('by the agent\n')

    const first = await bobsAgent(worktree)
    await refusedAtOnce('actions.undoLatest', { threadId: thread.id })
    await refusedAtOnce('actions.revertCode', { threadId: thread.id, actionId: actions.at(-1)!.id })
    await refusedAtOnce('actions.activateBranch', { threadId: thread.id, conversationBranchId: 'main' })
    expect(content()).toBe('by the agent\n')
    await first.leaves()
    const { diffSha } = await f.rpc.request<{ diffSha: string }>('actions.undoLatest', { threadId: thread.id })
    const between = await bobsAgent(worktree)
    await refusedAtOnce('actions.undoLatest', { threadId: thread.id, reviewedDiffSha: diffSha })
    expect(content()).toBe('by the agent\n')
    await between.leaves()
    await f.rpc.request('actions.undoLatest', { threadId: thread.id, reviewedDiffSha: diffSha })
    expect(content()).toBe('two\n')

    const second = await bobsAgent(worktree)
    await refusedAtOnce('actions.redo', { threadId: thread.id })
    expect(content()).toBe('two\n')
    await second.leaves()
    await f.rpc.request('actions.redo', { threadId: thread.id })
    expect(content()).toBe('by the agent\n')
  })

  it('refuses Publish and Discard before they wait for the thread\'s lock', async () => {
    const source = f.services.threads.createThread('To publish', project.id)
    const directory = f.services.threads.getThreadDir(source.id)
    await new WorkspaceResolver(directory, source.id, repo).resolve('agent')
    const worktree = new ThreadWorkspaceManager(directory).load()!.worktreePath
    writeFileSync(join(worktree, 'a.txt'), 'mine\n')
    const head = git(repo, 'rev-parse', 'HEAD')
    const locked = acquireExecutionLease(directory, { source: 'test' })
    try {
      const inProject = await bobsAgent(repo)
      await refusedAtOnce('publish.start', { threadId: source.id, targetBranch: 'main' })
      await inProject.leaves()
      const inWorktree = await bobsAgent(worktree)
      await refusedAtOnce('workspace.discardPendingChanges', { threadId: source.id, confirmed: true })
      await inWorktree.leaves()
    } finally { releaseExecutionLeaseHandle(locked) }
    expect(git(repo, 'rev-parse', 'HEAD')).toBe(head)
    expect(readFileSync(join(worktree, 'a.txt'), 'utf8')).toBe('mine\n')
  })

  it('refuses a clone into an empty folder an agent works in', async () => {
    const empty = join(f.root, 'empty')
    mkdirSync(empty)
    const clone = vi.spyOn(f.services.gitService.github, 'cloneRepository').mockResolvedValue(empty)
    const agent = await bobsAgent(empty)
    await refusedAtOnce('github.cloneRepository', { repository: 'owner/sample', destination: empty })
    expect(clone).not.toHaveBeenCalled()
    await agent.leaves()
    await f.rpc.request('github.cloneRepository', { repository: 'owner/sample', destination: empty })
    expect(clone).toHaveBeenCalledOnce()
  })

  it('tells the windows of every profile when an agent entered and left, so the buttons agree with the refusal', async () => {
    const read: Array<boolean | undefined> = []
    f.rpc.onEvent((event) => {
      if (event.type === 'files.changed') void statusOf({ projectId: project.id }).then((status) => read.push(status.agentWorking))
    })
    await f.rpc.subscribe(0)
    await f.rpc.request('files.follow', { folders: [{ projectId: project.id, files: true }] })
    const agent = await bobsAgent(repo)
    await vi.waitFor(() => expect(read.at(-1)).toBe(true))
    await agent.leaves()
    await vi.waitFor(() => expect(read.at(-1)).toBeUndefined())
  })

  it('leaves the project folder alone while the agent works in a worktree of its own, whose own changes are refused', async () => {
    const thread = await agentStarts(true)
    // Its own thread's changes give the same one reason, never that a turn or queued work is in the way.
    for (const [method, params] of [
      ['git.commit', { message: 'x' }], ['actions.undoLatest', {}], ['actions.activateBranch', { conversationBranchId: 'main' }], ['workspace.discardPendingChanges', { confirmed: true }]
    ] as const) await refusedAtOnce(method, { threadId: thread.id, ...params })
    expect((await statusOf({ threadId: thread.id })).agentWorking).toBe(true)
    expect((await statusOf({ projectId: project.id })).agentWorking).toBeUndefined()
    await f.rpc.request('git.createBranch', { projectId: project.id, name: 'beside' })
    expect(git(repo, 'branch', '--show-current')).toBe('beside')
  })

  it('refuses a change after Stop until the agent has let go, then takes it', async () => {
    const thread = await agentStarts()
    lingersMs = 2_000
    const stopped = f.rpc.request('orchestrator.abort', { threadId: thread.id })
    await waitFor(() => !f.services.orchestrator.isTurnActive(thread.id), 'the turn to show as stopped', 1_500)
    expect((await statusOf({ projectId: project.id })).agentWorking).toBe(true)
    await refusedAtOnce('git.commit', { projectId: project.id, message: 'too early' })
    await stopped
    await sent
    await f.rpc.request('git.commit', { projectId: project.id, message: 'after stop' })
    expect(git(repo, 'log', '-1', '--format=%s')).toBe('after stop')
  })
})
