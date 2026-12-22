import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { spawnSync } from 'node:child_process'
import { build } from 'esbuild'
import { MousseMainService } from '../src/mms/MousseMainService'
import { MmsProtocolServer } from '../src/mms/protocol/server'
import { LocalMmsClient } from '../src/mms/protocol/client'
import { WorkspaceResolver } from '../src/mms/workspace/WorkspaceResolver'
import { ThreadActionService } from '../src/mms/actions/ThreadActionService'
import { buildSubagentResultReport } from '../src/mms/agents/subagentResultReport'
import * as executionLease from '../src/mms/queue/ThreadExecutionLease'
import { waitAcquireExecutionLease, releaseExecutionLeaseHandle } from '../src/mms/queue/ThreadExecutionLease'
import { ThreadJournal } from '../src/mms/data/ThreadJournal'
import { acquireWorkspaceMutationLease, resolveOwnedThreadWorkspace } from '../src/mms/workspace/WorkflowWorkspace'
import { ThreadWorkspaceManager } from '../src/mms/workspace/ThreadWorkspaceManager'
import { CRASH_CHILD_REQUIRE, actionOptions, git, gitFoundationFixture } from './fixtures/gitFoundation'
import { testHarness } from '../src/mms/run/testkit/harness'
import { piAdapter } from './run/phase6Fixture'
import { PI_TEST_CAPABILITIES } from './support/piStub'

describe('Git foundation through daemon protocol', () => {
  let f: ReturnType<typeof gitFoundationFixture>
  let mms: MousseMainService
  let server: MmsProtocolServer
  let client: LocalMmsClient
  beforeEach(async () => {
    f = gitFoundationFixture()
    mms = await MousseMainService.create({ homeDir: f.home, headless: true, ownerKind: 'test' })
    await mms.start()
    const ownerToken = mms.getOwnerLease()!.owner.token
    server = new MmsProtocolServer({ mms, ownerToken, version: 'test' })
    const endpoint = await server.start()
    client = new LocalMmsClient({ homeDir: f.home, endpoint, ownerToken, clientType: 'gui' })
    await client.connect()
    // No shipped runtime has strong containment now (Pi's RPC engine is weak, so a restore asks for a review first):
    // a Mousse-run one stands in, so undo and redo here restore without one.
    vi.spyOn(mms.orchestrator, 'capabilitiesForThread').mockReturnValue(PI_TEST_CAPABILITIES as never)
  }, 30_000)
  afterEach(async () => {
    vi.restoreAllMocks()
    await client?.close()
    await server?.stop()
    await mms?.stop()
    f?.dispose()
  })

  it('a public main-agent send writes into the task and a read-only follow-up reads those bytes', async () => {
    const provider = mms.providerAuth.models.getProviders().find((item) => mms.providerAuth.models.getModels(item.id).length > 0)!
    const model = mms.providerAuth.models.getModels(provider.id)[0]
    mms.settings.set({ provider: { instanceId: `pi:${provider.id}`, llmProvider: provider.id, model: model.id } })
    // Pi's agent runs its file tools in its own process, in the turn's folder: the scripted turns do the same.
    const replies: Array<(cwd: string) => string> = [
      (cwd) => { writeFileSync(join(cwd, 'value.txt'), 'main-agent bytes\n'); return 'Wrote task bytes.' },
      (cwd) => `Read task bytes: ${f.read(cwd)}`
    ]
    const adapter = piAdapter((input) => {
      const next = replies.shift()
      if (!next) throw new Error('Main provider fixture exhausted')
      return next(input.cwd!)
    })
    mms.orchestrator.setHarness(testHarness({ adapters: [adapter], profileHome: mms.getProfileHomeDir() }))
    const project = mms.projects.openProject(f.repo)
    const thread = mms.threads.createThread('Actual main agent', project.id)
    const result = await client.request<{ message: string }>('orchestrator.send', { threadId: thread.id, content: 'Write value.txt in this task.', mode: 'agent' })
    expect(result.message).toContain('Wrote task bytes')
    const metadata = new ThreadWorkspaceManager(mms.threads.getThreadDir(thread.id)).load()!
    expect(f.read(metadata.worktreePath)).toBe('main-agent bytes\n')
    expect(f.read(f.repo)).toBe('base\n')
    expect(adapter.turns[0]!.cwd).toBe(metadata.worktreePath)
    const followUp = await client.request<{ message: string }>('orchestrator.send', { threadId: thread.id, content: 'Read value.txt without changes.', mode: 'agent' })
    expect(adapter.turns[1]!.cwd).toBe(metadata.worktreePath)
    expect(followUp.message).toContain('main-agent bytes')
    expect((await client.request<{ content: string }>('files.read', { threadId: thread.id, path: 'value.txt' })).content).toContain('main-agent bytes')
    expect(new ThreadActionService(mms.threads.getThreadDir(thread.id)).list().some((action) => action.receiptId && action.changedPaths.some((path) => path.path === 'value.txt'))).toBe(true)
    expect(git(f.repo, 'rev-parse', 'HEAD')).toBe(f.baseSha)
    const directory = mms.threads.getThreadDir(thread.id)
    const currentHead = git(metadata.worktreePath, 'rev-parse', 'HEAD')
    const child = f.child('conflicting-main-child', currentHead)
    const childResult = f.commit(child, 'conflicting child\n')
    // The agent commits its own work on the thread's branch, as it is free to; the child's commit then conflicts with it.
    await new ThreadActionService(directory).runCheckpointedAction({ ...actionOptions(metadata.worktreePath, 'conflicting-parent'), threadId: thread.id }, () => {
      writeFileSync(join(metadata.worktreePath, 'value.txt'), 'conflicting parent\n')
      git(metadata.worktreePath, 'commit', '-qam', 'conflicting parent')
    })
    const before = git(metadata.worktreePath, 'status', '--porcelain', '--untracked-files=all')
    // The child's result is reported, never merged: the thread's files stay as they are, and the next turn runs.
    expect(buildSubagentResultReport({ cwd: child, workedIn: child, shared: false, baseSha: currentHead, resultSha: childResult })).toMatchObject({ changedFiles: ['value.txt'] })
    expect(git(metadata.worktreePath, 'status', '--porcelain', '--untracked-files=all')).toBe(before)
    expect(f.read(metadata.worktreePath)).toBe('conflicting parent\n')
    replies.push(() => 'Continued after the conflict.')
    expect(await client.request('orchestrator.send', { threadId: thread.id, content: 'Continue after the conflict', mode: 'agent' })).toMatchObject({ message: 'Continued after the conflict.' })
  }, 45_000)

  it('a queued workflow writer is admitted after HEAD moved while it waited, and records the dirty input as outside changes', async () => {
    const project = mms.projects.openProject(f.repo)
    const thread = mms.threads.createThread('Queued writer', project.id)
    const context = { profileId: mms.profileId, projectId: project.id, threadId: thread.id }
    const owner = { profileId: mms.profileId, projects: mms.projects, threads: mms.threads }
    const workspace = await resolveOwnedThreadWorkspace(owner, context)
    const lease = await waitAcquireExecutionLease(workspace.threadDirectory, { source: 'queue-fixture' })
    let pending: ReturnType<typeof acquireWorkspaceMutationLease>
    try {
      pending = acquireWorkspaceMutationLease(owner, context, workspace, new AbortController().signal)
      f.commit(workspace.workspacePath, 'unmanaged while queued\n')
      writeFileSync(join(workspace.workspacePath, 'pending.txt'), 'recorded as outside changes')
    } finally { releaseExecutionLeaseHandle(lease) }
    const head = git(workspace.workspacePath, 'rev-parse', 'HEAD')
    const writer = await pending!
    writer.release()
    // Nothing is rejected, moved or committed: the files the writer found are recorded as the user's first.
    expect(git(workspace.workspacePath, 'rev-parse', 'HEAD')).toBe(head)
    expect(f.read(workspace.workspacePath, 'pending.txt')).toBe('recorded as outside changes')
    const outside = new ThreadActionService(workspace.threadDirectory).list().find((action) => action.turnId.startsWith('user-changes:'))!
    expect(outside).toMatchObject({ actor: { kind: 'user' }, state: 'completed' })
    expect(outside.changedPaths.map((item) => item.path).sort()).toEqual(['pending.txt', 'value.txt'])
  }, 30_000)

  it('a message sent while an agent\'s result is recorded waits for the thread\'s lock instead of running on the recorder\'s', async () => {
    const adapter = piAdapter(() => 'ran')
    mms.orchestrator.setHarness(testHarness({ adapters: [adapter], profileHome: mms.getProfileHomeDir() }))
    const provider = mms.providerAuth.models.getProviders().find((item) => mms.providerAuth.models.getModels(item.id).length > 0)!
    mms.settings.set({ provider: { instanceId: `pi:${provider.id}`, llmProvider: provider.id, model: mms.providerAuth.models.getModels(provider.id)[0]!.id } })
    const thread = mms.threads.createThread('Agent result', mms.projects.openProject(f.repo).id)
    const recorder = mms.orchestrator as unknown as { withTaskWriter(session: unknown, work: () => Promise<void>): Promise<void> }
    await recorder.withTaskWriter(mms.orchestrator.getOrCreateSession(thread.id), async () => {
      expect(await mms.orchestrator.send('meanwhile', false, { threadId: thread.id })).toMatchObject({ queued: true })
      expect(adapter.turns).toHaveLength(0)
    })
    await vi.waitFor(() => expect(adapter.turns).toHaveLength(1), { timeout: 10_000 })
  }, 30_000)

  it('an Abort whose wait for the thread runs out says the thread is busy', async () => {
    const thread = mms.threads.createThread('Busy abort', mms.projects.openProject(f.repo).id)
    const directory = mms.threads.getThreadDir(thread.id)
    await new WorkspaceResolver(directory, thread.id, f.repo).resolve('agent')
    new ThreadJournal(directory).append({ operationId: 'conflict', operationType: 'undo', state: 'recovery_required', details: {} })
    const lease = await waitAcquireExecutionLease(directory, { source: 'storage-sweep' })
    const wait = executionLease.waitAcquireExecutionLease
    vi.spyOn(executionLease, 'waitAcquireExecutionLease').mockImplementation((dir, opts) => wait(dir, { ...opts, waitMs: 0 }))
    try {
      await expect(client.request('operations.abort', { threadId: thread.id, operationId: 'conflict' })).rejects.toMatchObject({ code: 'thread_busy' })
    } finally { releaseExecutionLeaseHandle(lease) }
  }, 30_000)

  it('public recovery finishes conversation restoration after a process exits with only the undo receipt persisted', async () => {
    const project = mms.projects.openProject(f.repo)
    const thread = mms.threads.createThread('Recovery API', project.id)
    const directory = mms.threads.getThreadDir(thread.id)
    const workspace = (await new WorkspaceResolver(directory, thread.id, f.repo).resolve('agent')).workspacePath!
    mms.orchestrator.replaceConversationState(thread.id, [
      { id: 'audit-message', role: 'user', content: 'Retained history', timestamp: Date.now() }
    ], { version: 2, fidelity: 'native', activeStartIndex: 0, messages: [{ role: 'user', content: 'Retained context', timestamp: Date.now() }] })
    const actions = new ThreadActionService(directory)
    await actions.runCheckpointedAction({ ...actionOptions(workspace), threadId: thread.id,
      presentationMessageEnd: 1, conversationBoundary: { headEntryId: 'audit-message' }
    }, () => writeFileSync(join(workspace, 'value.txt'), 'before crash\n'))
    const runner = join(f.root, 'public-crash.mjs')
    await build({ entryPoints: ['tests/fixtures/git-foundation-crash-child.ts'], outfile: runner, bundle: true, platform: 'node', format: 'esm', logLevel: 'silent', banner: { js: CRASH_CHILD_REQUIRE } })
    const beforeCrash = git(workspace, 'rev-parse', 'HEAD')
    const refused = spawnSync(process.execPath, [runner, directory, workspace, 'receipt'], { env: { ...process.env, MOUSSE_HOME: f.home }, windowsHide: true, encoding: 'utf8', timeout: 20_000 })
    expect(refused.status).toBe(1)
    expect(refused.stderr).toContain('Lifecycle-managed storage requires initialized profile admission')
    expect(git(workspace, 'rev-parse', 'HEAD')).toBe(beforeCrash)
    expect(actions.list()).toHaveLength(1)
    const crashed = spawnSync(process.execPath, [runner, directory, workspace, 'receipt', 'undo', mms.getProfileHomeDir(), mms.profileId], { env: { ...process.env, MOUSSE_HOME: f.home }, windowsHide: true, encoding: 'utf8', timeout: 20_000 })
    expect(crashed.status, crashed.stderr).toBe(86)
    const undoneHead = git(workspace, 'rev-parse', 'HEAD')
    expect(f.read(workspace)).toBe('base\n')
    expect(mms.orchestrator.getMessages(thread.id)).toHaveLength(1)
    await client.request('operations.recover', { threadId: thread.id })
    expect(mms.orchestrator.getMessages(thread.id)).toHaveLength(0)
    expect(mms.orchestrator.getMessagesForPersistence(thread.id)).toHaveLength(1)
    expect(mms.orchestrator.getMessagesForPersistence(thread.id)[0]?.hidden).toBe(true)
    expect(actions.list()).toHaveLength(2)
    await client.request('operations.recover', { threadId: thread.id })
    expect(git(workspace, 'rev-parse', 'HEAD')).toBe(undoneHead)
    expect(actions.list()).toHaveLength(2)
    await client.request('actions.redo', { threadId: thread.id })
    expect(f.read(workspace)).toBe('before crash\n')
    expect(mms.orchestrator.getMessages(thread.id)).toHaveLength(1)
  }, 30_000)
})
