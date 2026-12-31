/**
 * runRemoteTurn tells its caller once the user's message is stored, on an ordinary turn and on a
 * slash-workflow admission. A turn that never stores the message does not report acceptance, and a
 * throwing observer cannot abort a turn whose message is already stored.
 */
import { mkdtempSync, realpathSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ThreadDataStore } from '../src/mms/data/ThreadDataStore'
import { ProjectManager } from '../src/mms/data/ProjectManager'
import { OrchestratorService } from '../src/mms/orchestrator/OrchestratorService'
import { executionLeaseOwner, isExecutionLeaseHeld, releaseExecutionLeaseHandle, tryAcquireExecutionLease } from '../src/mms/queue/ThreadExecutionLease'
import { RunEngine } from '../src/mms/run/RunEngine'
import { DomainRpcError } from '../src/mms/protocol/domainRegistry'
import type { WorkflowChatRun } from '../src/shared/workflowChat'
import { piAdapter, waitFor } from './run/phase6Fixture'
import { createOrchestrator } from './run/testOrchestrator'

describe('remote turn input acceptance', () => {
  let home: string
  let store: ThreadDataStore
  let orch: OrchestratorService
  let chatCalls: number
  let reply: () => string | Promise<string>

  beforeEach(() => {
    home = realpathSync(mkdtempSync(join(tmpdir(), 'mousse-accept-')))
    process.env.MOUSSE_HOME = home
    store = new ThreadDataStore(new ProjectManager())
    chatCalls = 0
    reply = () => 'reply'
    orch = createOrchestrator(home, store, [piAdapter(() => {
      chatCalls += 1
      return reply()
    })])
  })

  afterEach(() => {
    vi.restoreAllMocks()
    rmSync(home, { recursive: true, force: true })
    delete process.env.MOUSSE_HOME
  })

  function stubWorkflowChat(threadId: string) {
    const run: WorkflowChatRun = {
      invocationId: 'invocation-1', profileId: 'p', threadId, definitionId: 'd',
      revisionId: 'r', runId: 'run-1', title: 'Review', state: 'succeeded'
    }
    ;(orch as any).workflowChat = {
      prepare: async (_thread: string, input: { content: string }) => ({
        content: input.content, workflowInvocationId: 'invocation-1'
      }),
      execute: async () => run,
      observe: async () => ({ snapshot: { manifest: { state: 'succeeded' } }, aborted: false }),
      abandon: () => undefined
    }
  }

  it('reports acceptance once for an ordinary turn', async () => {
    const thread = store.createThread('Ordinary')
    const accepted = vi.fn(() => {
      // The message is already on the thread when the observer runs.
      expect(orch.getMessages(thread.id).map((m) => m.content)).toContain('hello')
    })
    const result = await orch.runRemoteTurn(thread.id, 'hello', store, { onUserInputAccepted: accepted })
    expect(result.error).toBeUndefined()
    expect(accepted).toHaveBeenCalledTimes(1)
    expect(chatCalls).toBe(1)
  }, 30_000)

  it('reports acceptance once when a slash workflow is admitted', async () => {
    const thread = store.createThread('Workflow')
    stubWorkflowChat(thread.id)
    const accepted = vi.fn()
    const prepare = vi.spyOn((orch as any).workflowChat, 'prepare')
    const node = `nod_${'7'.repeat(26)}`
    const result = await orch.runRemoteTurn(thread.id, '/review', store, {
      sentFrom: { node },
      onUserInputAccepted: accepted
    })
    expect(result.error).toBeUndefined()
    expect(prepare.mock.calls[0]!.slice(2, 4), 'the workflow is that computer\'s').toEqual(['remote', node])
    expect(result.transcriptWritten).toBe(true)
    expect(orch.getMessages(thread.id).filter((m) => m.role === 'user').map((m) => m.content)).toEqual(['/review'])
    expect(accepted).toHaveBeenCalledTimes(1)
    expect(chatCalls).toBe(0)
  }, 30_000)

  it('a slash workflow an automation starts leaves a question on the thread open, and says which thread and messages are its own', async () => {
    const thread = store.createThread('Workflow')
    stubWorkflowChat(thread.id)
    const answered = vi.fn()
    orch.setAutomationRunHooks({ notice: () => '', usage: () => undefined, files: () => undefined, turnEnded: () => undefined, answered })
    const onTurn = vi.fn()
    const result = await orch.runIsolatedScheduledJob('/review', { jobId: 'job', occurrenceAt: 'o1', occurrenceKey: 'o1', threadId: thread.id, jobName: 'Review', starter: 'local', onTurn })
    expect(result).toMatchObject({ silent: false, threadId: thread.id })
    expect(result.error).toBeUndefined()
    expect(orch.getMessages(thread.id).filter((m) => m.role === 'user').map((m) => m.workflowInvocationId)).toEqual(['invocation-1'])
    expect(onTurn.mock.calls).toEqual([['invocation-1']])
    expect(answered).not.toHaveBeenCalled()
  }, 30_000)

  it('does not report acceptance when the thread does not exist or the turn is cancelled first', async () => {
    const accepted = vi.fn()
    expect(
      await orch.runRemoteTurn('missing', 'hello', store, { onUserInputAccepted: accepted })
    ).toMatchObject({ error: expect.stringMatching(/not found/i) })

    const thread = store.createThread('Cancelled')
    const cancelled = new AbortController()
    cancelled.abort()
    const result = await orch.runRemoteTurn(thread.id, 'hello', store, {
      signal: cancelled.signal,
      onUserInputAccepted: accepted
    })
    expect(result).toMatchObject({ aborted: true })
    expect(orch.getMessages(thread.id)).toEqual([])
    expect(accepted).not.toHaveBeenCalled()
  }, 30_000)

  it('releases the lease when the run cannot be recorded and accepts the next message', async () => {
    const thread = store.createThread('Admission failed')
    const accepted = vi.fn()
    vi.spyOn(RunEngine.prototype, 'dispatch').mockRejectedValueOnce(new Error('Run database unavailable'))

    await expect(orch.runRemoteTurn(thread.id, 'first', store, { onUserInputAccepted: accepted }))
      .resolves.toMatchObject({ error: 'Run database unavailable' })
    expect(accepted).not.toHaveBeenCalled()
    expect(orch.getMessages(thread.id)).toEqual([])
    expect(chatCalls).toBe(0)

    await expect(orch.runRemoteTurn(thread.id, 'second', store)).resolves.toMatchObject({ text: 'reply' })
    expect(chatCalls).toBe(1)
  })

  it('keeps running an ordinary turn when the observer throws', async () => {
    const thread = store.createThread('Throwing')
    const accepted = vi.fn(() => { throw new Error('observer failed') })
    const result = await orch.runRemoteTurn(thread.id, 'hello', store, { onUserInputAccepted: accepted })
    expect(accepted).toHaveBeenCalledTimes(1)
    expect(result.error).toBeUndefined()
    expect(chatCalls).toBe(1)
    expect(orch.getMessages(thread.id).map((m) => m.role)).toEqual(['user', 'assistant'])
  }, 30_000)

  it('keeps a workflow admission going when the observer throws', async () => {
    const thread = store.createThread('Throwing workflow')
    stubWorkflowChat(thread.id)
    const accepted = vi.fn(() => { throw new Error('observer failed') })
    const result = await orch.runRemoteTurn(thread.id, '/review', store, {
      onUserInputAccepted: accepted
    })
    expect(accepted).toHaveBeenCalledTimes(1)
    expect(result.error).toBeUndefined()
    expect(result.transcriptWritten).toBe(true)
    expect(orch.getMessages(thread.id).some((m) => m.workflowRun?.runId === 'run-1')).toBe(true)
  }, 30_000)

  it('leaves the lock with the turn that runs by the time a workflow it waited for ends', async () => {
    const thread = store.createThread('Workflow, then a message')
    const directory = store.getThreadDir(thread.id)
    stubWorkflowChat(thread.id)
    let observing = false
    ;(orch as any).workflowChat.observe = (_run: unknown, signal: AbortSignal) => {
      observing = true
      return new Promise((_done, fail) => signal.addEventListener('abort', () => fail(signal.reason), { once: true }))
    }
    const stop = new AbortController()
    const workflow = orch.runRemoteTurn(thread.id, '/review', store, { signal: stop.signal })
    await waitFor(() => observing, 'the workflow to be waited for')
    expect(isExecutionLeaseHeld(directory)).toBe(false)

    let finish!: (text: string) => void
    reply = () => new Promise((done) => { finish = done })
    const next = orch.send('next', false, { threadId: thread.id })
    await waitFor(() => chatCalls === 1, 'the next turn to run')
    const holder = executionLeaseOwner(directory)
    expect(holder).not.toBeNull()

    stop.abort()
    await expect(workflow).resolves.toMatchObject({ aborted: true })
    expect(executionLeaseOwner(directory)).toBe(holder)
    expect(orch.getOrCreateSession(thread.id).executionLease?.owner).toBe(holder)

    finish('done')
    await expect(next).resolves.toMatchObject({ message: 'done' })
    expect(isExecutionLeaseHeld(directory)).toBe(false)
  }, 30_000)

  /** A workflow from a phone whose start waits for `admit`, with a window's message queued behind that start. */
  async function workflowWithQueuedMessage(threadId: string) {
    stubWorkflowChat(threadId)
    const chat = (orch as any).workflowChat
    const run = await chat.execute()
    let admit!: () => void
    const admission = new Promise<void>((done) => { admit = done })
    let starting = false
    chat.execute = async () => { starting = true; await admission; return run }
    let end!: () => void
    const ended = new Promise<void>((done) => { end = done })
    chat.observe = async () => { await ended; return { snapshot: { manifest: { state: 'succeeded' }, result: 'fine' }, aborted: false } }
    const workflow = orch.runRemoteTurn(threadId, '/review', store)
    await waitFor(() => starting, 'the workflow to start')
    const queued = await orch.send('queued meanwhile', false, { threadId })
    expect(queued.queued).toBe(true)
    return { workflow, admit, end }
  }
  const workflowMessage = (threadId: string) => orch.getMessages(threadId).find((message) => message.role === 'assistant' && message.workflowRun)?.content

  it('answers with the result of a workflow while another turn runs, and saves it once that turn ends', async () => {
    const thread = store.createThread('Workflow behind a turn')
    let finish!: (text: string) => void
    reply = () => (chatCalls === 1 ? new Promise((done) => { finish = done }) : 'second')
    const { workflow, admit, end } = await workflowWithQueuedMessage(thread.id)
    admit()
    await waitFor(() => chatCalls === 1, 'the queued message to run')
    const next = await orch.send('one more', false, { threadId: thread.id })
    expect(next.queued).toBe(true)

    end()
    await expect(workflow).resolves.toMatchObject({ text: expect.stringContaining('Result: "fine"'), silent: false, transcriptWritten: true })
    expect(orch.isActiveTurnRunning(thread.id)).toBe(true)
    expect(workflowMessage(thread.id)).toContain('State at admission')

    finish('first')
    await waitFor(() => chatCalls === 2 && !orch.isConversationHistoryBusy(thread.id), 'both messages to run')
    expect(workflowMessage(thread.id)).toContain('Result: "fine"')
    expect(orch.getMessages(thread.id).map((message) => message.role === 'user' ? message.content : message.workflowRun ? 'workflow' : message.content))
      .toEqual(['/review', 'workflow', 'queued meanwhile', 'first', 'one more', 'second'])
    expect(isExecutionLeaseHeld(store.getThreadDir(thread.id))).toBe(false)
  }, 30_000)

  it('has the result in the thread when it answers and the thread is free, and answers it even when the save fails', async () => {
    const thread = store.createThread('Free thread')
    stubWorkflowChat(thread.id)
    await orch.runRemoteTurn(thread.id, '/review', store)
    expect(workflowMessage(thread.id)).toContain('State: succeeded')

    const other = store.createThread('Save fails')
    stubWorkflowChat(other.id)
    const warned = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    ;(orch as any).workflowChat.observe = async () => {
      vi.spyOn(orch as any, 'persistDurable').mockRejectedValueOnce(new Error('disk full'))
      return { snapshot: { manifest: { state: 'succeeded' } }, aborted: false }
    }
    const result = await orch.runRemoteTurn(other.id, '/review', store)
    expect(result.error).toBeUndefined()
    expect(result.text).toContain('State: succeeded')
    expect(warned).toHaveBeenCalledWith("a workflow's result could not be saved in its thread", expect.objectContaining({ error: 'disk full' }))
    expect(isExecutionLeaseHeld(store.getThreadDir(other.id))).toBe(false)
  }, 30_000)

  it('shuts down at once while a workflow result waits for the thread', async () => {
    const thread = store.createThread('Shutdown')
    stubWorkflowChat(thread.id)
    let other!: NonNullable<ReturnType<typeof tryAcquireExecutionLease>>
    ;(orch as any).workflowChat.observe = async () => {
      other = tryAcquireExecutionLease(store.getThreadDir(thread.id), { source: 'git-operation' })!
      return { snapshot: { manifest: { state: 'succeeded' } }, aborted: false }
    }
    await expect(orch.runRemoteTurn(thread.id, '/review', store)).resolves.toMatchObject({ text: expect.stringContaining('State: succeeded') })
    expect(workflowMessage(thread.id)).toContain('State at admission')

    const started = Date.now()
    await orch.shutdown(5_000)
    expect(Date.now() - started).toBeLessThan(2_000)
    releaseExecutionLeaseHandle(other)
    expect(isExecutionLeaseHeld(store.getThreadDir(thread.id))).toBe(false)
  }, 30_000)

  it('gives the lock back when a workflow is refused before its turn runs', async () => {
    const thread = store.createThread('Refused workflow')
    stubWorkflowChat(thread.id)
    ;(orch as any).workflowChat.prepare = async () => { throw new DomainRpcError('workflow_not_found', 'No such workflow') }
    await expect(orch.runRemoteTurn(thread.id, '/nothing', store)).resolves.toMatchObject({ error: 'No such workflow' })
    expect(isExecutionLeaseHeld(store.getThreadDir(thread.id))).toBe(false)
    await expect(orch.runRemoteTurn(thread.id, 'hello', store)).resolves.toMatchObject({ text: 'reply' })
  }, 30_000)

  it('refuses a remote turn on a bot\'s thread before storing the message (PR 6 §6)', async () => {
    const thread = store.createThread('Bot thread')
    orch.setBotDispatcher({ ownerOf: (threadId: string) => (threadId === thread.id ? 'Site editor' : undefined) } as never)
    const accepted = vi.fn()
    const result = await orch.runRemoteTurn(thread.id, 'hello', store, { onUserInputAccepted: accepted })
    expect(result.error).toMatch(/belongs to the bot Site editor/)
    expect(orch.getMessages(thread.id)).toEqual([])
    expect(accepted).not.toHaveBeenCalled()
    expect(chatCalls).toBe(0)
  }, 30_000)
})
