/**
 * `thread_create`'s two kinds (docs/plans/tool-api.md §2.1, #2004): who may start each, the old names of the subagent
 * kind, a retry under either name, and what an older call that names no kind starts.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentThreadRequest, ToolOutcome } from '../../src/mms/run/mcp/appTools'
import { appToolRegistry, appTurn, denied, fakeAppToolHost } from './appToolsFixture'
import { delegationFixture, type DelegationFixture } from './delegationFixture'

describe('thread_create kinds', () => {
  let fx: DelegationFixture | undefined
  afterEach(() => {
    fx?.dispose()
    fx = undefined
  })

  /** An agent's turn in thread `parent` of project `home` (or No project), with fake owners recording what was started. */
  const setup = async (options: { readOnly?: boolean; callerProjectId?: string | null } = {}) => {
    fx = delegationFixture()
    const run = await fx.runningRun('parent')
    const callerProjectId = options.callerProjectId === undefined ? 'home' : options.callerProjectId
    const createThread = vi.fn(async (request: AgentThreadRequest) => ({
      threadId: 'started', title: request.title ?? 'New Thread', projectId: request.projectId, runsIn: 'project_folder' as const, permissionMode: 'ask' as const, replayed: false,
      ...(request.firstMessage ? { firstMessage: { sent: true as const, runId: 'child-run' } } : {})
    }))
    const createRemoteThread = vi.fn(async (request: { computer: string; title?: string; firstMessage?: string }) => ({
      status: 'created' as const,
      threadId: `mac:started`,
      computer: request.computer,
      title: request.title ?? 'New Thread',
      runsIn: 'project_folder' as const,
      permissionMode: 'ask' as const,
      replayed: false,
      ...(request.firstMessage ? { firstMessage: 'sent' as const, runId: 'remote-run' } : {})
    }))
    const watchSettle = vi.fn(() => 'watch-1')
    const fake = fakeAppToolHost({
      createThread,
      createRemoteThread,
      watchSettle,
      threadMeta: (id) => ({ id, name: id, ...(callerProjectId !== null ? { projectId: callerProjectId } : {}) }) as never,
      ...(options.readOnly ? { readOnlyThread: () => true } : {})
    })
    const { registry, turns, request } = appToolRegistry(fx.engine, fake.host)
    turns.register(appTurn({ threadId: 'parent', runId: run.runId }))
    const call = (name: string, args: Record<string, unknown>, toolCallId = `mcp:${Math.random()}`): Promise<ToolOutcome> =>
      registry.call(name, args, request({ threadId: 'parent', runId: run.runId, toolCallId }))
    return { call, createThread, createRemoteThread, delegateTask: fake.delegation.delegateTask, engine: fx.engine, registry }
  }
  const subagent = { prompt: 'Read the logs', title: 'Log reader', workspace: 'shared' }
  const lacks = (outcome: ToolOutcome) => (JSON.parse(outcome.text) as { refused: { lacks?: string } }).refused.lacks

  it('kind subagent is held by a read-only child; kind thread needs threads.start, which it lacks', async () => {
    const { call, createThread, delegateTask } = await setup({ readOnly: true })
    expect((await call('thread_create', { kind: 'subagent', ...subagent })).isError).toBeUndefined()
    expect(delegateTask).toHaveBeenCalledTimes(1)
    const thread = await call('thread_create', { kind: 'thread', projectId: 'other', title: 'Release notes' })
    expect((await denied(Promise.resolve(thread)))?.code).toBe('mousse_read_only')
    expect(lacks(thread)).toBe('threads.start')
    expect(createThread).not.toHaveBeenCalled()
  })

  it('an agent\'s kind thread starts a shown thread in a project; its hidden is refused, with nothing started', async () => {
    const { call, createThread } = await setup()
    expect((await call('thread_create', { kind: 'thread', projectId: 'other', title: 'Release notes' })).isError).toBeUndefined()
    expect(createThread).toHaveBeenCalledWith(expect.not.objectContaining({ hidden: expect.anything() }), expect.anything())
    const hidden = await denied(call('thread_create', { kind: 'thread', projectId: 'other', title: 'Background', hidden: true }))
    expect(hidden?.message).toMatch(/hidden is for a personal bot's thread/)
    expect(hidden?.message).toMatch(/kind "subagent"/)
    expect(createThread).toHaveBeenCalledTimes(1)
    // A kind is required of a new caller, and an argument of the other kind is a mistake about the kind.
    expect((await denied(call('thread_create', { kind: 'helper', projectId: 'other' })))?.message).toMatch(/kind must be "subagent" or "thread"/)
    expect((await denied(call('thread_create', { kind: 'subagent', ...subagent, projectId: 'other' })))?.message).toMatch(/projectId is for kind "thread"/)
  })

  it('an older call with no kind starts the thread it always did, its hidden one shown, under the same request key', async () => {
    const { call, createThread, delegateTask } = await setup()
    await call('thread_create', { projectId: 'home', title: 'Docs pass', firstMessage: 'Tidy the docs' })
    expect(createThread).toHaveBeenCalledTimes(1)
    // A hidden thread in its own project, with a first message: the same thread as before (its permissions, its workspace,
    // the chain's hold on its first message), never a subagent. The service never hides an agent's thread (#2004).
    const quiet = await call('thread_create', { projectId: 'home', firstMessage: 'Check the flaky test', workspace: 'new_worktree', hidden: true }, 'mcp:quiet')
    expect(quiet.isError).toBeUndefined()
    expect(JSON.parse(quiet.text).note).toMatch(/kind "subagent"/)
    expect(createThread).toHaveBeenCalledTimes(2)
    expect(createThread).toHaveBeenLastCalledWith(expect.objectContaining({ projectId: 'home', workspace: 'new_worktree', firstMessage: 'Check the flaky test' }), expect.objectContaining({ clientRequestId: 'thread_create:parent:mcp:quiet' }))
    // A retry is the same request: the key names the call, not the run.
    await call('thread_create', { projectId: 'home', firstMessage: 'Check the flaky test', workspace: 'new_worktree', hidden: true }, 'mcp:quiet')
    expect(createThread).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ clientRequestId: 'thread_create:parent:mcp:quiet' }))
    expect(delegateTask).not.toHaveBeenCalled()
  })

  describe('kind thread with notify in the caller\'s own project', () => {
    it.each([
      { name: 'same project with notify', callerProjectId: 'home', args: { kind: 'thread', projectId: 'home', title: 'Side bug', message: 'Investigate rate limit', notify: true }, allow: false },
      { name: 'same project (whitespace) with notify', callerProjectId: 'home', args: { kind: 'thread', projectId: ' home ', message: 'Investigate rate limit', notify: true }, allow: false },
      { name: 'same project with notify and userRequestedThread: false', callerProjectId: 'home', args: { kind: 'thread', projectId: 'home', message: 'Side bug', notify: true, userRequestedThread: false }, allow: false },
      { name: 'same project with notify and userRequestedThread: true', callerProjectId: 'home', args: { kind: 'thread', projectId: 'home', title: 'User threads', message: 'Start first draft', notify: true, userRequestedThread: true }, allow: true },
      { name: 'both No project with notify', callerProjectId: null, args: { kind: 'thread', projectId: null, message: 'Side task', notify: true }, allow: false },
      { name: 'both No project with notify and userRequestedThread: true', callerProjectId: null, args: { kind: 'thread', projectId: null, message: 'User thread', notify: true, userRequestedThread: true }, allow: true },
      { name: 'same project without notify (handoff)', callerProjectId: 'home', args: { kind: 'thread', projectId: 'home', title: 'Handoff', message: 'Take over this work' }, allow: true },
      { name: 'same project with notify: false', callerProjectId: 'home', args: { kind: 'thread', projectId: 'home', message: 'Handoff', notify: false }, allow: true },
      { name: 'another project with notify', callerProjectId: 'home', args: { kind: 'thread', projectId: 'other', message: 'Check server side', notify: true }, allow: true },
      { name: 'project caller to No project with notify', callerProjectId: 'home', args: { kind: 'thread', projectId: null, message: 'Standalone check', notify: true }, allow: true },
      { name: 'No project caller to a project with notify', callerProjectId: null, args: { kind: 'thread', projectId: 'other', message: 'Check repo', notify: true }, allow: true }
    ])('local: $name', async ({ callerProjectId, args, allow }) => {
      const { call, createThread } = await setup({ callerProjectId })
      const outcome = await call('thread_create', args)
      if (allow) {
        expect(outcome.isError).toBeUndefined()
        expect(createThread).toHaveBeenCalledTimes(1)
        if (args.userRequestedThread) expect(JSON.parse(outcome.text).note).not.toMatch(/kind "subagent"/)
      } else {
        const refusal = await denied(Promise.resolve(outcome))
        expect(refusal?.message).toMatch(/kind "subagent"/)
        expect(refusal?.message).toMatch(/userRequestedThread: true/)
        expect(refusal?.message).toMatch(/omit notify/)
        expect(refusal?.message).toMatch(/No thread was created/)
        if (callerProjectId === null) expect(refusal?.message).not.toMatch(/in your own project/)
        expect(createThread).not.toHaveBeenCalled()
      }
    })

    it.each([
      { name: 'same repo (default) with notify', callerProjectId: 'home', args: { kind: 'thread', computer: 'Mac', message: 'Run on Mac', notify: true }, allow: false },
      { name: 'same repo (default) with notify and userRequestedThread: true', callerProjectId: 'home', args: { kind: 'thread', computer: 'Mac', message: 'Run on Mac', notify: true, userRequestedThread: true }, allow: true },
      { name: 'fromProjectId matching caller with notify', callerProjectId: 'home', args: { kind: 'thread', computer: 'Mac', fromProjectId: 'home', message: 'Run on Mac', notify: true }, allow: false },
      { name: 'No project caller to No project there with notify', callerProjectId: null, args: { kind: 'thread', computer: 'Mac', projectId: null, message: 'Run on Mac', notify: true }, allow: false },
      { name: 'same repo without notify (handoff)', callerProjectId: 'home', args: { kind: 'thread', computer: 'Mac', message: 'Handoff on Mac' }, allow: true },
      { name: 'explicit remote projectId with notify', callerProjectId: 'home', args: { kind: 'thread', computer: 'Mac', projectId: 'far-other', message: 'Check other repo', notify: true }, allow: true },
      { name: 'different fromProjectId with notify', callerProjectId: 'home', args: { kind: 'thread', computer: 'Mac', fromProjectId: 'other', message: 'Check other repo', notify: true }, allow: true },
      { name: 'project caller to No project there with notify', callerProjectId: 'home', args: { kind: 'thread', computer: 'Mac', projectId: null, message: 'Standalone on Mac', notify: true }, allow: true }
    ])('remote: $name', async ({ callerProjectId, args, allow }) => {
      const { call, createRemoteThread } = await setup({ callerProjectId })
      const outcome = await call('thread_create', args)
      if (allow) {
        expect(outcome.isError).toBeUndefined()
        expect(createRemoteThread).toHaveBeenCalledTimes(1)
        if (args.userRequestedThread) expect(JSON.parse(outcome.text).note).not.toMatch(/kind "subagent"/)
      } else {
        const refusal = await denied(Promise.resolve(outcome))
        expect(refusal?.message).toMatch(/kind "subagent" and computer/)
        expect(refusal?.message).toMatch(/userRequestedThread: true/)
        expect(refusal?.message).toMatch(/No thread was created/)
        expect(createRemoteThread).not.toHaveBeenCalled()
      }
    })
  })
})
