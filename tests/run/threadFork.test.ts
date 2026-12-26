/**
 * SPEC §16.2 thread fork: forkable source statuses, receipt replay, the lazy `fork` transfer, and the
 * fork's first message resolving it — portable `full_summary` with the fork's own worktree seeded
 * from the source's checkpoint, and a native-capable adapter whose `forkSession` stub falls back.
 */
import { permissionModeSettled } from '../../src/shared/permissionMode'
import { existsSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { PI_TEST_CAPABILITIES } from '../support/piStub'
import type { AdapterHost, ProviderAdapter, TurnControl, TurnInput, TurnResult, TurnSink } from '../../src/mms/harness/adapter'
import { CommandRejection } from '../../src/mms/run/db/RunStoreError'
import { type ForkAccepted, type RunTerminalStatus } from '../../src/mms/run/RunEngine'
import { MousseMainService } from '../../src/mms/MousseMainService'
import { closeSharedThreadDbClient } from '../../src/mms/data/threadDb/threadDbClient'
import { testHarness } from '../../src/mms/run/testkit/harness'
import * as checkout from '../../src/mms/worktree/worktreeCheckout'
import { ThreadWorkspaceManager } from '../../src/mms/workspace/ThreadWorkspaceManager'
import { acquireRepositoryLease } from '../../src/mms/git/RepositoryLease'
import { resolveRepositoryIdentity } from '../../src/mms/git/RepositoryIdentity'
import { ChangeReceiptService } from '../../src/mms/actions/ChangeReceiptService'
import { ReceiptRefReleaseService } from '../../src/mms/actions/ReceiptRefReleaseService'
import { ThreadActionService } from '../../src/mms/actions/ThreadActionService'
import { UndoRetentionService } from '../../src/mms/actions/UndoRetentionService'
import { git, gitFoundationFixture } from '../fixtures/gitFoundation'
import { PI, phase6Daemon, piAdapter, waitFor, type Phase6Daemon } from './phase6Fixture'

/**
 * A pi-shaped adapter whose turns follow a script of modes: `reply` answers at once; `wait` runs
 * until stopped without committing anything.
 */
class StoppableAdapter implements ProviderAdapter {
  readonly driver = 'pi' as const
  readonly capabilities = PI_TEST_CAPABILITIES
  /** The prompt of each turn (a prompt runtime gets handed-over history there). */
  readonly turns: string[] = []
  waiting = false

  constructor(private readonly modes: Array<'reply' | 'wait'>) {}

  configured(): boolean {
    return true
  }

  async startTurn(input: TurnInput, sink: TurnSink, _ctl: TurnControl, _host: AdapterHost): Promise<TurnResult> {
    this.turns.push(input.prompt)
    sink.providerRef({ provider: input.llmProvider, model: input.model })
    const mode = this.modes.shift() ?? 'reply'
    if (mode !== 'reply') {
      this.waiting = true
      await new Promise<never>((_resolve, reject) =>
        input.signal.addEventListener('abort', () => reject(input.signal.reason as Error), { once: true }))
    }
    const text = `reply to ${input.prompt}`
    sink.text({ phase: 'complete', content: text, contentIndex: 0 })
    return {
      text, aborted: false, modelName: 'Scripted', totalResponseTimeMs: 1, usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
      contextSignature: 'scripted', nativeMessages: [], providerRef: { provider: input.llmProvider, model: input.model }
    }
  }

  async interrupt(): Promise<'interrupted' | 'not_active'> {
    return 'not_active'
  }
}

/** How many `<transfer>` blocks a prompt carries. */
const headers = (prompt: string) => prompt.split('<transfer ').length - 1

describe('thread fork (SPEC §16.2)', () => {
  let home: string | undefined
  let previousHome: string | undefined
  let daemon: Phase6Daemon | undefined
  let foundation: ReturnType<typeof gitFoundationFixture> | undefined

  afterEach(async () => {
    await daemon?.stop().catch(() => undefined)
    daemon = undefined
    foundation?.dispose()
    foundation = undefined
    if (home) {
      if (previousHome === undefined) delete process.env.MOUSSE_HOME
      else process.env.MOUSSE_HOME = previousHome
      rmSync(home, { recursive: true, force: true })
    }
    home = undefined
  })

  const plainHome = () => {
    home = realpathSync(mkdtempSync(join(tmpdir(), 'mousse-fork-')))
    previousHome = process.env.MOUSSE_HOME
    process.env.MOUSSE_HOME = home
    return home
  }

  /** A run on `threadId` left in `status` without a provider turn. */
  const runIn = async (d: Phase6Daemon, threadId: string, status: RunTerminalStatus | 'running') => {
    const sent = await d.engine.dispatch({ kind: 'send', starter: 'local', threadId, clientRequestId: `seed:${Math.random()}`, source: 'gui' })
    if (sent.status !== 'accepted') throw new Error('send rejected')
    d.engine.markStarting(sent.runId)
    d.engine.markRunning(sent.runId)
    return status === 'running' ? d.engine.getRun(sent.runId)! : d.engine.markTerminal(sent.runId, status)
  }

  const reason = (error: unknown) => (error instanceof CommandRejection ? error.reason : error)

  it('says in plain words that there is nothing to fork yet, also while the first turn runs', async () => {
    const d = (daemon = phase6Daemon(plainHome(), [piAdapter(() => 'unused')]))
    const thread = d.store.createThread('Source')
    const fork = () => d.engine.forkThread({ sourceThreadId: thread.id, clientRequestId: `fork-${Math.random()}` })
    await expect(fork()).rejects.toMatchObject({ reason: 'no_forkable_run', message: 'Nothing to fork yet: send this thread a message first.' })
    await runIn(d, thread.id, 'running')
    await expect(fork()).rejects.toMatchObject({ reason: 'no_forkable_run', message: 'Nothing to fork yet: wait for the first reply to finish.' })
  })

  it('a fork keeps the source thread\'s mode, or takes the looser or stricter one named for it; the source keeps its own', async () => {
    const d = (daemon = phase6Daemon(plainHome(), [piAdapter(() => 'unused')]))
    const source = d.store.createThread('Source', undefined, undefined, { permissionMode: 'accept_edits' })
    await runIn(d, source.id, 'completed')
    const fork = async (permissionMode?: 'ask' | 'full') => {
      const { threadId } = await d.engine.forkThread({ sourceThreadId: source.id, clientRequestId: `fork-${permissionMode}`, ...(permissionMode ? { permissionMode } : {}) })
      const forked = d.store.getThread(threadId)!
      // Still a choice until the fork's own first message.
      expect(permissionModeSettled(forked)).toBe(false)
      return forked.permissionMode
    }
    expect(await fork()).toBe('accept_edits')
    expect(await fork('ask')).toBe('ask')
    expect(await fork('full')).toBe('full')
    expect(d.store.getThread(source.id)?.permissionMode).toBe('accept_edits')
  })

  it('resolves portably on the first message, from the accepted checkpoint even after its source receipt is released', async () => {
    foundation = gitFoundationFixture()
    const f = foundation
    const pi = piAdapter((input) => {
      if (input.cwd && input.prompt.startsWith('Write ')) writeFileSync(join(input.cwd, 'value.txt'), `${input.prompt.slice(6)}\n`)
      return `done: ${input.prompt.split('\n\n').at(-1)}`
    })
    const d = (daemon = phase6Daemon(f.home, [pi]))
    const project = d.projects.openProject(f.repo)
    const source = d.store.createThread('Source', project.id)
    d.orch.setThreadModelOverride(source.id, PI)
    await d.orch.send({ content: 'Write one', mode: 'agent' }, false, { threadId: source.id, clientRequestId: 'w-1' })
    await d.orch.send({ content: 'Write two', mode: 'agent' }, false, { threadId: source.id, clientRequestId: 'w-2' })
    const sourceWorktree = new ThreadWorkspaceManager(d.store.getThreadDir(source.id)).load()!.worktreePath
    expect(f.read(sourceWorktree)).toBe('two\n')

    const beforeFork = git(f.repo, 'for-each-ref', '--format=%(refname)', 'refs/mousse/threads/')
    const checkpoint = d.engine.store.db.checkpoint.bind(d.engine.store.db)
    const fault = vi.spyOn(d.engine.store.db, 'checkpoint').mockImplementation((point) => {
      if (point === 'fork.beforeCommit') {
        expect(git(f.repo, 'for-each-ref', '--format=%(refname)', 'refs/mousse/threads/')).toContain('/fork-checkpoint')
        throw new Error('Fork transaction interrupted')
      }
      checkpoint(point)
    })
    try {
      await expect(d.engine.forkThread({ sourceThreadId: source.id, atRunOrdinal: 1, clientRequestId: 'fork-cancelled' })).rejects.toThrow('Fork transaction interrupted')
    } finally { fault.mockRestore() }
    expect(git(f.repo, 'for-each-ref', '--format=%(refname)', 'refs/mousse/threads/')).toBe(beforeFork)
    const checkoutLease = await acquireRepositoryLease(resolveRepositoryIdentity(f.repo))
    const created = Promise.withResolvers<string>()
    const createThread = d.store.createThread.bind(d.store)
    const capture = vi.spyOn(d.store, 'createThread').mockImplementation((...args) => {
      const thread = createThread(...args)
      created.resolve(thread.id)
      return thread
    })
    const accepting = d.engine.forkThread({ sourceThreadId: source.id, atRunOrdinal: 1, clientRequestId: 'fork-at-1' })
    try {
      const id = await created.promise
      const earlySend = d.orch.send('Send before acceptance', false, { threadId: id, clientRequestId: 'too-early' }).catch((error: unknown) => error)
      expect(d.store.listAllThreads().some((thread) => thread.id === id)).toBe(false)
      expect(await earlySend).toMatchObject({ message: `Thread not found: ${id}` })
      expect(d.engine.listRuns(id)).toEqual([])
    } finally {
      checkoutLease.release()
      capture.mockRestore()
      // Wait for acceptance to finish even if an assertion failed.
      await accepting.catch(() => undefined)
    }
    const forked = await accepting
    const sourceDir = d.store.getThreadDir(source.id)
    const sourceAction = new ThreadActionService(sourceDir).list().find((action) => action.turnId === forked.sourceRunId)!
    const receipt = new ChangeReceiptService(sourceDir).list().find((candidate) => candidate.id === sourceAction.receiptId)!
    const pin = 'refs/mousse/threads/' + forked.threadId + '/fork-checkpoint'
    expect(git(f.repo, 'rev-parse', pin)).toBe(receipt.afterSha)
    let now = Date.now()
    const retention = new UndoRetentionService(sourceDir, () => now)
    await retention.configure(sourceWorktree, { windowMs: 1, migrationGraceMs: 1, maxForwardStepMs: 60_000 }, true)
    now += 10_000
    await retention.sweep(sourceWorktree)
    const released = await new ReceiptRefReleaseService(d.store.lifecycleStore, source.id, () => now).release(sourceWorktree)
    expect(released.releasedRefs).toEqual(expect.arrayContaining(receipt.retainedRefs))
    expect(git(f.repo, 'for-each-ref', '--format=%(refname)', receipt.retainedRefs[1]!)).toBe('')
    expect(git(f.repo, 'rev-parse', pin)).toBe(receipt.afterSha)
    const response = await d.orch.send({ content: 'What is in value.txt?', mode: 'agent' }, false, { threadId: forked.threadId, clientRequestId: 'fork-first' })
    expect(response.message).toBe('done: What is in value.txt?')

    const turn = pi.turns.at(-1)!
    expect(turn.threadId).toBe(forked.threadId)
    // A prompt runtime gets the source's history as a `<transfer>` block before the message.
    expect(headers(turn.prompt)).toBe(1)
    expect(turn.prompt).toContain('<transfer label="fork (runs 1-1)">')
    expect(turn.prompt).toContain('User: Write one')
    expect(turn.prompt).toContain('Assistant: done: Write one')
    expect(turn.prompt.endsWith('What is in value.txt?')).toBe(true)
    expect(JSON.stringify(turn)).not.toContain('Write two')

    const forkWorkspace = new ThreadWorkspaceManager(d.store.getThreadDir(forked.threadId)).load()!
    expect(forkWorkspace.worktreePath).not.toBe(sourceWorktree)
    expect(turn.cwd?.startsWith(forkWorkspace.worktreePath)).toBe(true)
    expect(readFileSync(join(forkWorkspace.worktreePath, 'value.txt'), 'utf8')).toBe('one\n')
    expect(f.read(sourceWorktree)).toBe('two\n')
    expect(git(f.repo, 'for-each-ref', '--format=%(refname)', pin)).toBe('')

    const transfer = d.engine.transfers.get(forked.transferId)!
    expect(transfer).toMatchObject({ status: 'consumed', payload: { forkStrategy: 'portable', seed: { kind: 'checkpoint' } } })
    expect(d.orch.getMessages(forked.threadId).find((message) => message.kind === 'context_handoff')?.contextHandoff).toMatchObject({ transfer: 'fork', strategy: 'full_summary' })
  }, 150_000)

  it.each(['online', 'offline'] as const)('deletes a fork and keeps its checkpoint ref when its repository is %s', async (availability) => {
    const f = (foundation = gitFoundationFixture())
    const pi = piAdapter((input) => {
      writeFileSync(join(input.cwd!, 'value.txt'), 'fork checkpoint\n')
      return 'done'
    })
    const service = await MousseMainService.create({ homeDir: f.home, headless: true, ownerKind: 'daemon' })
    try {
      service.orchestrator.setHarness(testHarness({ adapters: [pi], profileHome: service.threads.lifecycleStore.profileHome }))
      await service.start()
      service.afterReady()
      await service.untilStartupLifecycleDone()

      const project = service.projects.openProject(f.repo)
      const source = service.threads.createThread('Source', project.id)
      service.orchestrator.setThreadModelOverride(source.id, PI)
      await service.orchestrator.send({ content: 'Make a checkpoint', mode: 'agent' }, false, { threadId: source.id, clientRequestId: 'delete-fork-source' })
      const { threadId } = await service.runEngine.forkThread({ sourceThreadId: source.id, clientRequestId: 'delete-fork' })
      const ref = 'refs/mousse/threads/' + threadId + '/fork-checkpoint'
      const sha = git(f.repo, 'rev-parse', ref)
      const parked = join(f.root, 'offline-repository')
      // A delete never needs the repository: the fork's work stays there, whether or not it can be reached.
      if (availability === 'offline') renameSync(f.repo, parked)
      try {
        await service.deleteThreadForGood(threadId, { internal: true })
        await service.deletesSettled()
        expect(service.threads.lifecycleStore.require(threadId).state).toBe('purged')
      } finally {
        if (availability === 'offline') renameSync(parked, f.repo)
      }
      expect(git(f.repo, 'rev-parse', ref)).toBe(sha)
    } finally {
      await service.stop()
      await service.threads.flushSearchIndex()
      await closeSharedThreadDbClient()
    }
  }, 150_000)

  it('daemon startup discards unaccepted forks, publishes accepted forks, and retires provisioned pins', async () => {
    foundation = gitFoundationFixture()
    const f = foundation
    const pi = piAdapter((input) => {
      writeFileSync(join(input.cwd!, 'value.txt'), 'selected checkpoint\n')
      return 'done'
    })
    let pin: string | undefined
    let lock: string | undefined
    let service: MousseMainService | undefined
    const boot = async () => {
      service = await MousseMainService.create({ homeDir: f.home, headless: true, ownerKind: 'daemon' })
      service.orchestrator.setHarness(testHarness({ adapters: [pi], profileHome: service.threads.lifecycleStore.profileHome }))
      await service.start()
      service.afterReady()
      await service.untilStartupLifecycleDone()
      return service
    }
    const stop = async () => {
      try {
        await service?.stop()
        await service?.threads.flushSearchIndex()
      } finally {
        service = undefined
        await closeSharedThreadDbClient()
      }
    }
    try {
      const d = await boot()
      const project = d.projects.openProject(f.repo)
      const source = d.threads.createThread('Source', project.id)
      d.orchestrator.setThreadModelOverride(source.id, PI)
      await d.orchestrator.send({ content: 'Make a checkpoint', mode: 'agent' }, false, { threadId: source.id, clientRequestId: 'restart-source' })

      const abandoned = { sourceThreadId: source.id, clientRequestId: 'restart-abandoned-fork' }
      const checkpoint = d.runEngine.store.db.checkpoint.bind(d.runEngine.store.db)
      const fault = vi.spyOn(d.runEngine.store.db, 'checkpoint').mockImplementation((point) => {
        if (point !== 'fork.beforeCommit') return checkpoint(point)
        pin = git(f.repo, 'for-each-ref', '--format=%(refname)', 'refs/mousse/threads/').split(/\r?\n/).find((ref) => ref.endsWith('/fork-checkpoint'))
        if (pin) {
          lock = join(f.repo, '.git', ...pin.split('/')) + '.lock'
          writeFileSync(lock, '')
        }
        throw new Error('Fork interrupted before acceptance')
      })
      await expect(d.runEngine.forkThread(abandoned)).rejects.toThrow('Fork interrupted before acceptance')
      fault.mockRestore()
      expect(pin).toBeDefined()
      expect(git(f.repo, 'for-each-ref', '--format=%(refname)', pin!)).toBe(pin)
      const pendingId = pin!.split('/')[3]!
      const pending = d.threads.lifecycleStore.require(pendingId)
      expect(d.threads.getThread(pendingId)).toBeUndefined()
      expect(existsSync(pending.location)).toBe(true)
      expect(d.runEngine.store.getReceipt(abandoned.clientRequestId)).toBeNull()

      const request = { sourceThreadId: source.id, clientRequestId: 'restart-accepted-fork' }
      const publish = vi.spyOn(d.threads, 'publishPendingFork').mockImplementationOnce(() => { throw new Error('Fork interrupted after acceptance') })
      await expect(d.runEngine.forkThread(request)).rejects.toThrow('Fork interrupted after acceptance')
      publish.mockRestore()
      const acceptance = d.runEngine.store.getReceipt(request.clientRequestId)
      expect(acceptance?.status).toBe('accepted')
      const accepted = acceptance!.result as ForkAccepted
      expect(d.runEngine.transfers.get(accepted.transferId)?.status).toBe('pending')
      expect(d.threads.lifecycleStore.require(accepted.threadId).pendingFork).toBe(true)
      expect(d.threads.getThread(accepted.threadId)).toBeUndefined()

      // The rejected fork's lock left its pin and staged thread on disk. Boot must discard it and publish the accepted fork.
      unlinkSync(lock!)
      lock = undefined
      await stop()
      const restarted = await boot()
      expect(restarted.threads.lifecycleStore.get(pendingId)).toBeUndefined()
      expect(existsSync(pending.location)).toBe(false)
      expect(git(f.repo, 'for-each-ref', '--format=%(refname)', pin!)).toBe('')
      expect(restarted.threads.getThread(accepted.threadId)?.id).toBe(accepted.threadId)
      expect(restarted.orchestrator.getMessages(accepted.threadId).map((message) => message.content)).toContain('Make a checkpoint')
      expect(await restarted.runEngine.forkThread(request)).toMatchObject({ threadId: accepted.threadId, transferId: accepted.transferId, replayed: true })

      const acceptedPin = `refs/mousse/threads/${accepted.threadId}/fork-checkpoint`
      const acceptedSha = git(f.repo, 'rev-parse', acceptedPin)
      lock = join(f.repo, '.git', ...acceptedPin.split('/')) + '.lock'
      writeFileSync(lock, '')
      await restarted.orchestrator.send('Use the checkpoint', false, { threadId: accepted.threadId, clientRequestId: 'restart-fork-first-send' })
      expect(restarted.runEngine.transfers.get(accepted.transferId)?.payload.seed).toMatchObject({ kind: 'checkpoint', sha: acceptedSha })
      expect(git(f.repo, 'rev-parse', acceptedPin)).toBe(acceptedSha)

      unlinkSync(lock)
      lock = undefined
      await stop()
      const resumed = await boot()
      const workspace = new ThreadWorkspaceManager(resumed.threads.getThreadDir(accepted.threadId)).load()!
      expect(readFileSync(join(workspace.worktreePath, 'value.txt'), 'utf8')).toBe('selected checkpoint\n')
      expect(git(f.repo, 'for-each-ref', '--format=%(refname)', acceptedPin)).toBe('')
    } finally {
      try { if (lock) unlinkSync(lock) } finally { await stop() }
    }
  }, 180_000)

  it('a source holding an owner answer a bot relayed never branches its provider session: the fork is portable', async () => {
    const pi = piAdapter((input) => `reply to ${input.prompt}`, { fork: 'native' }, 'session-1')
    const forkSession = vi.fn(async (ref: Parameters<NonNullable<typeof pi.forkSession>>[0]) => ({ ...ref, sessionId: 'forked-session' }))
    pi.forkSession = forkSession
    const d = (daemon = phase6Daemon(plainHome(), [pi]))
    const source = d.store.createThread('Source')
    d.orch.setThreadModelOverride(source.id, PI)
    await d.orch.send('Start', false, { threadId: source.id, clientRequestId: 'rf-1' })
    // docs/plans/owner-answer-relay.md: the relayed words are in the source's provider session too.
    d.orch.recordAgentDefinitionMessages(source.id, [{
      id: 'relay-1', role: 'system', content: 'Answered by the user in their chat with alpha.', timestamp: new Date().toISOString(),
      ownerRelay: { kind: 'typed', botId: 'b1', botName: 'alpha', messageId: 'bm_1', prompt: 'Which database?', text: 'the staging one' }
    }])
    const forked = await d.engine.forkThread({ sourceThreadId: source.id, clientRequestId: 'relay-fork' })
    await d.orch.send('Continue in the fork', false, { threadId: forked.threadId, clientRequestId: 'rf-2' })
    expect(forkSession).not.toHaveBeenCalled()
    expect(d.engine.transfers.get(forked.transferId)).toMatchObject({ status: 'consumed', payload: { forkStrategy: 'portable' } })
    expect(JSON.stringify(d.orch.getMessages(forked.threadId))).not.toContain('staging')
  })

  /** A fork whose first turn is stopped before it commits anything, then a second turn that completes. */
  const stoppedFirstTurn = async () => {
    const adapter = new StoppableAdapter(['reply', 'wait', 'reply'])
    const d = (daemon = phase6Daemon(plainHome(), [adapter]))
    const source = d.store.createThread('Source')
    d.orch.setThreadModelOverride(source.id, PI)
    await d.orch.send('Plan the parser', false, { threadId: source.id, clientRequestId: 'src-1' })
    const forked = await d.engine.forkThread({ sourceThreadId: source.id, clientRequestId: 'fork-wait' })
    const first = await d.orch.send('First in the fork', false, { threadId: forked.threadId, clientRequestId: 'fork-1', awaitMode: 'ack' })
    await waitFor(() => adapter.waiting, 'the first fork turn')
    await d.orch.abortRun(first.runId!, 'stop-fork-1', forked.threadId)
    const turnStart = () => d.engine.outbox.listForRun(first.runId!).find((effect) => effect.kind === 'turn.start')
    await waitFor(() => turnStart()?.status === 'succeeded', 'the stopped turn to settle')
    expect(d.engine.getRun(first.runId!)).toMatchObject({ status: 'interrupted', outcome: { interruptedBy: 'user' } })
    const transferAfterStop = d.engine.transfers.get(forked.transferId)!
    const second = await d.orch.send('Second in the fork', false, { threadId: forked.threadId, clientRequestId: 'fork-2' })
    return { d, adapter, forked, second, transferAfterStop }
  }

  it('a fork turn stopped before any commit leaves the transfer pending; the next turn injects it once', async () => {
    const { d, adapter, forked, second, transferAfterStop } = await stoppedFirstTurn()
    expect(transferAfterStop.status).toBe('pending')
    expect(headers(adapter.turns[1])).toBe(1)
    expect(headers(adapter.turns[2])).toBe(1)
    expect(d.engine.transfers.get(forked.transferId)).toMatchObject({ status: 'consumed', payload: { consumedBy: second.runId } })
  })
})

describe('fork point seeding (M5)', () => {
  let foundation: ReturnType<typeof gitFoundationFixture> | undefined
  afterEach(() => {
    foundation?.dispose()
    foundation = undefined
  })

  const bootWithRepo = async (onTurn: (input: TurnInput) => string) => {
    foundation = gitFoundationFixture()
    const f = foundation
    const pi = piAdapter(onTurn)
    const service = await MousseMainService.create({ homeDir: f.home, headless: true, ownerKind: 'daemon' })
    service.orchestrator.setHarness(testHarness({ adapters: [pi], profileHome: service.threads.lifecycleStore.profileHome }))
    await service.start()
    service.afterReady()
    await service.untilStartupLifecycleDone()
    const stop = async () => {
      try {
        await service.stop()
        await service.threads.flushSearchIndex()
      } finally {
        await closeSharedThreadDbClient()
      }
    }
    return { f, service, stop }
  }

  const completedRun = async (service: MousseMainService, threadId: string, clientRequestId: string) => {
    const sent = await service.runEngine.dispatch({ kind: 'send', starter: 'local', threadId, clientRequestId, source: 'gui' })
    if (sent.status !== 'accepted') throw new Error('send rejected')
    service.runEngine.markStarting(sent.runId)
    service.runEngine.markRunning(sent.runId)
    service.runEngine.markTerminal(sent.runId, 'completed')
    return sent
  }

  it('carries forward and pins the preceding code checkpoint when forking at a conversation-only turn', async () => {
    const { f, service, stop } = await bootWithRepo((input) => {
      if (input.prompt.includes('Write v1')) writeFileSync(join(input.cwd!, 'value.txt'), 'v1\n')
      return 'done'
    })
    try {
      const project = service.projects.openProject(f.repo)
      const source = service.threads.createThread('Source', project.id)
      service.orchestrator.setThreadModelOverride(source.id, PI)
      await service.orchestrator.send({ content: 'Write v1', mode: 'agent' }, false, { threadId: source.id, clientRequestId: 'carry-src-1' })

      const sourceDir = service.threads.getThreadDir(source.id)
      const sourceWorkspace = new ThreadWorkspaceManager(sourceDir).load()!
      const actions = new ThreadActionService(sourceDir)
      const codeAction = actions.list().find((action) => action.scope !== 'conversation' && action.endSha)!
      expect(codeAction).toBeDefined()

      // A pure conversation turn after the code checkpoint (no externalEffects).
      const convRun = await completedRun(service, source.id, 'carry-src-2')
      actions.replace([
        ...actions.view(),
        {
          id: 'conv-only-action',
          scope: 'conversation',
          turnId: convRun.runId,
          conversationBranchId: 'main',
          presentationMessageStart: 2,
          presentationMessageEnd: 3,
          startSha: '',
          endSha: '',
          commits: [],
          changedPaths: [],
          childIntegrations: [],
          externalEffects: [],
          reversible: true,
          state: 'completed',
          createdAt: new Date().toISOString()
        }
      ])

      // Mutate the source worktree after turn 1 so seeding from live HEAD would differ from the checkpoint.
      writeFileSync(join(sourceWorkspace.worktreePath, 'value.txt'), 'dirty-later\n')

      const forked = await service.runEngine.forkThread({
        sourceThreadId: source.id,
        atRunOrdinal: convRun.ordinal,
        clientRequestId: 'carry-fork'
      })
      expect(service.runEngine.transfers.get(forked.transferId)!.payload.pinnedCheckpoint).toBe(true)

      await service.orchestrator.send('Use carried checkpoint', false, { threadId: forked.threadId, clientRequestId: 'carry-fork-send' })
      const forkWorkspace = new ThreadWorkspaceManager(service.threads.getThreadDir(forked.threadId)).load()!
      expect(readFileSync(join(forkWorkspace.worktreePath, 'value.txt'), 'utf8')).toBe('v1\n')
      expect(service.runEngine.transfers.get(forked.transferId)!.payload.seed).toMatchObject({
        kind: 'checkpoint',
        sha: codeAction.endSha,
        actionId: codeAction.id
      })
    } finally {
      await stop()
    }
  }, 180_000)

  it('forks unpinned and seeds from live source_head for an uncheckpointed tool turn or expired Undo ref', async () => {
    const { f, service, stop } = await bootWithRepo((input) => {
      if (input.prompt.includes('Write v1')) writeFileSync(join(input.cwd!, 'value.txt'), 'v1\n')
      return 'done'
    })
    try {
      const project = service.projects.openProject(f.repo)
      const source = service.threads.createThread('Source', project.id)
      service.orchestrator.setThreadModelOverride(source.id, PI)
      await service.orchestrator.send({ content: 'Write v1', mode: 'agent' }, false, { threadId: source.id, clientRequestId: 'unpinned-src-1' })

      const sourceDir = service.threads.getThreadDir(source.id)
      const sourceWorkspace = new ThreadWorkspaceManager(sourceDir).load()!
      const actions = new ThreadActionService(sourceDir)
      const codeAction = actions.list().find((action) => action.scope !== 'conversation' && action.endSha)!
      expect(codeAction.receiptId).toBeDefined()

      // Advance source worktree HEAD so source_head is distinguishable from primary HEAD.
      writeFileSync(join(sourceWorkspace.worktreePath, 'source-only.txt'), 'committed on source\n')
      git(sourceWorkspace.worktreePath, 'add', 'source-only.txt')
      git(sourceWorkspace.worktreePath, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'source head')
      const sourceHead = git(sourceWorkspace.worktreePath, 'rev-parse', 'HEAD')
      expect(sourceHead).not.toBe(git(f.repo, 'rev-parse', 'HEAD'))

      // (1) Uncheckpointed conversation turn with externalEffects stops the backward walk.
      const uncheckpointedRun = await completedRun(service, source.id, 'unpinned-src-2')
      actions.replace([
        ...actions.view(),
        {
          id: 'uncheckpointed-tool-action',
          scope: 'conversation',
          turnId: uncheckpointedRun.runId,
          conversationBranchId: 'main',
          presentationMessageStart: 2,
          presentationMessageEnd: 3,
          startSha: '',
          endSha: '',
          commits: [],
          changedPaths: [],
          childIntegrations: [],
          externalEffects: [{ kind: 'unknown', description: 'Dispatched tools without a workspace checkpoint.', reversible: false }],
          reversible: false,
          state: 'completed',
          createdAt: new Date().toISOString()
        }
      ])

      const toolFork = await service.runEngine.forkThread({
        sourceThreadId: source.id,
        atRunOrdinal: uncheckpointedRun.ordinal,
        clientRequestId: 'unpinned-tool-fork'
      })
      expect(service.runEngine.transfers.get(toolFork.transferId)!.payload.pinnedCheckpoint).toBeUndefined()
      await service.orchestrator.send('Continue from source head', false, { threadId: toolFork.threadId, clientRequestId: 'unpinned-tool-send' })
      expect(service.runEngine.transfers.get(toolFork.transferId)!.payload.seed).toEqual({ kind: 'source_head', sha: sourceHead })
      const toolForkWorkspace = new ThreadWorkspaceManager(service.threads.getThreadDir(toolFork.threadId)).load()!
      expect(readFileSync(join(toolForkWorkspace.worktreePath, 'source-only.txt'), 'utf8')).toBe('committed on source\n')

      // (2) Expired Undo ref at a code-checkpoint turn falls back to unpinned source_head instead of refusing.
      git(f.repo, 'update-ref', '-d', `refs/mousse/changes/${codeAction.receiptId}/after`)
      const expiredFork = await service.runEngine.forkThread({
        sourceThreadId: source.id,
        atRunOrdinal: 1,
        clientRequestId: 'unpinned-expired-fork'
      })
      expect(service.runEngine.transfers.get(expiredFork.transferId)!.payload.pinnedCheckpoint).toBeUndefined()
      await service.orchestrator.send('Continue after expired ref', false, { threadId: expiredFork.threadId, clientRequestId: 'unpinned-expired-send' })
      expect(service.runEngine.transfers.get(expiredFork.transferId)!.payload.seed).toEqual({ kind: 'source_head', sha: sourceHead })
    } finally {
      await stop()
    }
  }, 180_000)

  it.each(['the accepted checkpoint', 'the source\'s HEAD'] as const)('a fork stopped while Git registers its worktree starts from %s at the next message', async (from) => {
    const { f, service, stop } = await bootWithRepo((input) => {
      if (input.prompt.includes('Write v1')) writeFileSync(join(input.cwd!, 'value.txt'), 'v1\n')
      return 'done'
    })
    const registered = vi.spyOn(checkout, 'registerWorktree')
    try {
      const source = service.threads.createThread('Source', service.projects.openProject(f.repo).id)
      service.orchestrator.setThreadModelOverride(source.id, PI)
      await service.orchestrator.send({ content: 'Write v1', mode: 'agent' }, false, { threadId: source.id, clientRequestId: 'stopped-src' })
      const sourceDir = service.threads.getThreadDir(source.id)
      const worktree = new ThreadWorkspaceManager(sourceDir).load()!.worktreePath
      if (from === 'the source\'s HEAD') {
        const receiptId = new ThreadActionService(sourceDir).list().find((action) => action.endSha)!.receiptId
        git(f.repo, 'update-ref', '-d', `refs/mousse/changes/${receiptId}/after`)
        git(worktree, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qam', 'source head')
      }
      const fork = await service.runEngine.forkThread({ sourceThreadId: source.id, atRunOrdinal: 1, clientRequestId: 'stopped-fork' })
      expect(service.runEngine.transfers.get(fork.transferId)!.payload.pinnedCheckpoint === true).toBe(from === 'the accepted checkpoint')
      registered.mockImplementationOnce(async (input) => {
        registered.mockRestore()
        await checkout.registerWorktree(input)
        // Git had not written HEAD yet.
        rmSync(join(git(input.add[0]!, 'rev-parse', '--absolute-git-dir'), 'HEAD'))
        void service.orchestrator.stopThread(fork.threadId)
        throw new DOMException('Thread stopped', 'AbortError')
      })
      await service.orchestrator.send('Continue', false, { threadId: fork.threadId, clientRequestId: 'stopped-1' }).catch(() => undefined)
      const manager = new ThreadWorkspaceManager(service.threads.getThreadDir(fork.threadId))
      expect(manager.load()!.lifecycle).toBe('provisioning')
      expect(service.runEngine.transfers.get(fork.transferId)!.payload.seed).toBeUndefined()

      await service.orchestrator.send('Continue again', false, { threadId: fork.threadId, clientRequestId: 'stopped-2' })
      expect(manager.load()!.lifecycle).toBe('ready')
      expect(readFileSync(join(manager.load()!.worktreePath, 'value.txt'), 'utf8')).toBe('v1\n')
    } finally {
      registered.mockRestore()
      await stop()
    }
  }, 180_000)

  it('forks unpinned and seeds from primary_head when workspace.json says ready but the source worktree folder is missing on disk', async () => {
    const { f, service, stop } = await bootWithRepo((input) => {
      if (input.prompt.includes('Write v1')) writeFileSync(join(input.cwd!, 'value.txt'), 'v1\n')
      return 'done'
    })
    try {
      const project = service.projects.openProject(f.repo)
      const source = service.threads.createThread('Source', project.id)
      service.orchestrator.setThreadModelOverride(source.id, PI)
      await service.orchestrator.send({ content: 'Write v1', mode: 'agent' }, false, { threadId: source.id, clientRequestId: 'missing-wt-src' })

      const sourceDir = service.threads.getThreadDir(source.id)
      const sourceWorkspace = new ThreadWorkspaceManager(sourceDir).load()!
      expect(sourceWorkspace.lifecycle).toBe('ready')
      rmSync(sourceWorkspace.worktreePath, { recursive: true, force: true })
      expect(existsSync(sourceWorkspace.worktreePath)).toBe(false)
      // workspace.json still claims lifecycle: 'ready'.
      expect(new ThreadWorkspaceManager(sourceDir).load()?.lifecycle).toBe('ready')

      const forked = await service.runEngine.forkThread({
        sourceThreadId: source.id,
        atRunOrdinal: 1,
        clientRequestId: 'missing-wt-fork'
      })
      expect(service.runEngine.transfers.get(forked.transferId)!.payload.pinnedCheckpoint).toBeUndefined()

      await service.orchestrator.send('Continue from primary', false, { threadId: forked.threadId, clientRequestId: 'missing-wt-send' })
      expect(service.runEngine.transfers.get(forked.transferId)!.payload.seed).toEqual({ kind: 'primary_head' })
      const forkWorkspace = new ThreadWorkspaceManager(service.threads.getThreadDir(forked.threadId)).load()!
      expect(forkWorkspace.lifecycle).toBe('ready')
      expect(existsSync(forkWorkspace.worktreePath)).toBe(true)
    } finally {
      await stop()
    }
  }, 180_000)

  it('does not carry forward an undone code action into a later conversation turn fork', async () => {
    const { f, service, stop } = await bootWithRepo((input) => {
      if (input.prompt.includes('Write v1')) writeFileSync(join(input.cwd!, 'value.txt'), 'v1\n')
      if (input.prompt.includes('Write v2')) writeFileSync(join(input.cwd!, 'value.txt'), 'v2\n')
      return 'done'
    })
    try {
      const project = service.projects.openProject(f.repo)
      const source = service.threads.createThread('Source', project.id)
      service.orchestrator.setThreadModelOverride(source.id, PI)
      await service.orchestrator.send({ content: 'Write v1', mode: 'agent' }, false, { threadId: source.id, clientRequestId: 'undo-cf-1' })
      await service.orchestrator.send({ content: 'Write v2', mode: 'agent' }, false, { threadId: source.id, clientRequestId: 'undo-cf-2' })

      const sourceDir = service.threads.getThreadDir(source.id)
      const actionsPath = join(sourceDir, 'actions.json')
      const actions = JSON.parse(readFileSync(actionsPath, 'utf8')) as Array<Record<string, unknown>>
      const run2Action = actions.find((action) => action.turnId === `run:thread:${source.id}:ordinal:2`)!
      // Simulate Undo of run 2: action2 is marked undone while its endSha (v2) remains recorded.
      run2Action.state = 'undone'
      const run3 = await service.runEngine.dispatch({ kind: 'send', starter: 'local', threadId: source.id, clientRequestId: 'undo-cf-3', source: 'gui' })
      if (run3.status !== 'accepted') throw new Error('run3 not accepted')
      service.runEngine.markStarting(run3.runId)
      service.runEngine.markRunning(run3.runId)
      service.runEngine.markTerminal(run3.runId, 'completed')
      actions.push({
        scope: 'conversation',
        id: 'conv-after-undo',
        turnId: run3.runId,
        conversationBranchId: 'main',
        presentationMessageStart: 0,
        presentationMessageEnd: 2,
        startSha: '',
        endSha: '',
        commits: [],
        changedPaths: [],
        childIntegrations: [],
        externalEffects: [],
        reversible: true,
        state: 'completed',
        createdAt: new Date().toISOString()
      })
      writeFileSync(actionsPath, JSON.stringify(actions, null, 2))

      const forked = await service.runEngine.forkThread({
        sourceThreadId: source.id,
        atRunOrdinal: 3,
        clientRequestId: 'undo-cf-fork'
      })
      // Must NOT pin the undone run 2 checkpoint.
      expect(service.runEngine.transfers.get(forked.transferId)!.payload.pinnedCheckpoint).toBeUndefined()
    } finally {
      await stop()
    }
  }, 180_000)
})
