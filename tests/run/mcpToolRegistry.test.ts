import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ChatMessage, PendingUserQuestions, Thread } from '../../src/shared/types'
import { ATTEMPT_TOKEN_KEY, checkedInHandler, McpToolError, refused, ToolRegistry, TURN_TOKEN_KEY, type McpCallRequest, type ThreadSearchHit } from '../../src/mms/run/mcp/appTools'
import { appToolRegistry, appTurn, denied as refusalIn, fakeAppToolHost, refusalOf } from './appToolsFixture'
import { delegationFixture, type DelegationFixture } from './delegationFixture'

/** The tools a credential lists before the app tools joined (still listed, still these classes). */
const PHASE5_TOOLS: Record<string, string> = {
  request_answer: 'actsAsCaller',
  question_ask: 'actsAsCaller',
  task_create: 'actsAsCaller',
  task_update: 'actsAsCaller',
  task_delete: 'actsAsCaller',
  task_list: 'actsAsCaller',
  thread_read: 'readsOthers',
  thread_wait: 'readsOthers',
  thread_send: 'managesOthers',
  // Listed as its widest kind, the subagent (`delegate_task`'s): a call of kind thread is held to `managesOthers`.
  thread_create: 'actsAsCaller',
  thread_stop: 'managesOthers',
  queue_list: 'readsOthers',
  queue_update: 'managesOthers',
  // Phase 6 (SPEC §16.2).
  thread_fork: 'startsThreads',
  thread_return: 'editsWorkspace'
}

describe('Mousse tool registry (SPEC §15.1)', () => {
  let fx: DelegationFixture | undefined
  afterEach(() => {
    fx?.dispose()
    fx = undefined
  })

  const setup = async (hostOverrides: Parameters<typeof fakeAppToolHost>[0] = {}) => {
    fx = delegationFixture()
    const run = await fx.runningRun('parent')
    const fake = fakeAppToolHost(hostOverrides)
    const { registry, turns, request } = appToolRegistry(fx.engine, fake.host)
    const registered = turns.register(appTurn({ threadId: 'parent', runId: run.runId }))
    const ctx = (overrides: Partial<Parameters<typeof request>[0]> = {}): McpCallRequest =>
      request({ threadId: 'parent', runId: run.runId, ...overrides })
    return { fx, run, registry, turns, registered, ctx, request, ...fake }
  }

  it('refuses a tool registered without an access class or a class', () => {
    const registry = new ToolRegistry({ activeRunId: () => 'run-1' })
    const tool = { name: 'x', description: 'x', inputSchema: { type: 'object' }, class: 'read', handler: () => ({ text: '' }) }
    expect(() => registry.register(tool as never)).toThrow(/no access class/)
    expect(() => registry.register({ ...tool, access: 'admin' } as never)).toThrow(/no access class/)
    expect(() => registry.register({ ...tool, access: 'reads', class: 'other' } as never)).toThrow(/no class/)
    registry.register({ ...tool, access: 'reads', class: 'read' })
    expect(() => registry.register({ ...tool, access: 'reads', class: 'read' })).toThrow(/already registered/)
  })

  it('lists every Phase 5 tool with its access class and a plain JSON schema', async () => {
    const { registry } = await setup()
    const listed = registry.listFor({ readOnly: false })
    const byName = Object.fromEntries(listed.map((tool) => [tool.name, tool.access]))
    for (const [name, access] of Object.entries(PHASE5_TOOLS)) expect(byName[name], name).toBe(access)
    for (const tool of listed) {
      expect(tool.inputSchema.type).toBe('object')
      expect(Object.getOwnPropertySymbols(tool.inputSchema)).toEqual([])
    }
    expect((registry.get('delegate_task')!.inputSchema.properties as Record<string, unknown>).modeCeiling).toBeUndefined()
    // The older names stay callable (the delegation ones in process, or as a variant of a thread tool) but are never listed.
    for (const hidden of ['create_subagent', 'create_subagents', 'recall_subagent', 'integrate_delegation', 'integrate_subagent', 'list_delegations', 'queue_enqueue'])
      expect(listed.some((tool) => tool.name === hidden), hidden).toBe(false)
  })

  it('refuses a queue tool on a thread the host does not know with mousse_scope_denied, and queues on its own', async () => {
    const { registry, ctx, enqueued } = await setup()
    const denied = await refusalIn(registry.call('queue_enqueue', { content: 'hi', threadId: 'other', expectedRevision: 'rev-0' }, ctx()))
    expect(denied?.refused.code).toBe('scope_denied')
    expect(denied?.code).toBe('mousse_scope_denied')
    expect(enqueued).toEqual([])
    const ok = await registry.call('queue_enqueue', { content: 'hi' }, ctx())
    expect(ok.isError).toBeUndefined()
    expect(enqueued).toEqual([{ threadId: 'parent', input: { content: 'hi' } }])
  })

  it('thread_read reaches the caller and its lineage, and refuses a thread the host does not know', async () => {
    const { fx, registry, run, ctx } = await setup()
    await fx.delegate(run.runId, 'call-1')
    const own = JSON.parse((await registry.call('thread_read', {}, ctx())).text)
    expect(own.threadId).toBe('parent')
    expect(own.events.length).toBeGreaterThan(0)
    const child = JSON.parse((await registry.call('thread_read', { threadId: 'child-1' }, ctx())).text)
    expect(child.events.some((event: { type: string }) => event.type === 'thread.lineage')).toBe(true)
    await fx.runningRun('stranger')
    const denied = await refusalIn(registry.call('thread_read', { threadId: 'stranger' }, ctx()))
    expect(denied?.code).toBe('mousse_scope_denied')
    const badLimit = await registry.call('thread_read', { limit: 0 }, ctx())
    expect(badLimit.isError).toBe(true)
  })

  it('thread_read of a lineage thread shows run lifecycle only, and a delegation result only to its own child (M7)', async () => {
    const { fx, registry, run, turns, request } = await setup()
    const mine = await fx.delegate(run.runId, 'call-mine', { prompt: 'parent prompt for me' })
    const sibling = await fx.delegate(run.runId, 'call-sibling', { prompt: 'parent prompt for the sibling' })
    fx.finish(sibling.childRunId, 'sibling secret result')
    fx.engine.markStarting(mine.childRunId)
    fx.engine.markRunning(mine.childRunId)
    turns.register(appTurn({ threadId: mine.childThreadId, runId: mine.childRunId }))
    const read = JSON.parse((await registry.call('thread_read', { threadId: 'parent' }, request({ threadId: mine.childThreadId, runId: mine.childRunId }))).text) as {
      events: Array<{ type: string; payload: Record<string, unknown> }>; nextAfterSeq: number; maxSeq: number
    }
    const types = new Set(read.events.map((event) => event.type))
    expect(types.has('run.status')).toBe(true)
    for (const hidden of ['inbox.status', 'effect.status', 'tool.status', 'transfer.status'])
      expect(types.has(hidden)).toBe(false)
    const text = JSON.stringify(read.events)
    expect(text).not.toContain('sibling secret result')
    expect(text).not.toContain('parent prompt for')
    const delegationEvents = read.events.filter((event) => event.type === 'delegation.status')
    expect(delegationEvents.filter((event) => event.payload.childThreadId === sibling.childThreadId).every((event) => event.payload.result === null)).toBe(true)
    expect(read.nextAfterSeq).toBeGreaterThan(0)
    // The caller's own child result is visible to it once it is published.
    fx.finish(mine.childRunId, 'my own result')
    const next = await fx.runningRun(mine.childThreadId)
    turns.register(appTurn({ threadId: mine.childThreadId, runId: next.runId }))
    const own = await registry.call('thread_read', { threadId: 'parent' }, request({ threadId: mine.childThreadId, runId: next.runId }))
    expect(own.text).toContain('my own result')
    expect(own.text).not.toContain('sibling secret result')
  })

  describe('caller authority (PR 2 §2)', () => {
    it('a credential acts only for its own run: never re-pointed to another one, and closed once its run ends', async () => {
      const { fx, registry, run, ctx, host, delegation } = await setup()
      // The credential names an older run: refused, the handler is never reached.
      const stale = await registry.call('list_subagents', {}, ctx({ runId: 'run:stale' })).catch((error) => error)
      expect(stale).toBeInstanceOf(McpToolError)
      expect(stale.code).toBe('mousse_caller_not_live')
      expect(host.delegation).not.toHaveBeenCalled()
      await registry.call('list_subagents', {}, ctx())
      expect(host.delegation).toHaveBeenLastCalledWith(expect.objectContaining({ runId: run.runId }))
      expect(delegation.listSubagents).toHaveBeenCalledTimes(1)
      fx.engine.markTerminal(run.runId, 'completed')
      const ended = await registry.call('task_list', {}, ctx()).catch((err) => err)
      expect(ended.code).toBe('mousse_caller_not_live')
    })

    it('a credential of an older epoch, or of a run with no registered turn, reaches no handler', async () => {
      const { registry, ctx, registered, enqueued } = await setup()
      const old = await registry.call('queue_enqueue', { content: 'x' }, ctx({ current: () => false })).catch((error) => error)
      expect(old.code).toBe('mousse_caller_not_live')
      registered.drop()
      const dropped = await registry.call('queue_enqueue', { content: 'x' }, ctx()).catch((error) => error)
      expect(dropped.code).toBe('mousse_caller_not_live')
      expect(enqueued).toEqual([])
    })

    it('a call that waited for a turn the runtime started acts as that run once it is active', async () => {
      fx = delegationFixture()
      const first = await fx.runningRun('parent')
      fx.engine.markTerminal(first.runId, 'completed')
      const fake = fakeAppToolHost()
      let release!: (gate: { runId: string | null }) => void
      const gate = new Promise<{ runId: string | null }>((resolve) => { release = resolve })
      fake.host.awaitLiveRun = () => gate
      const { registry, turns, request } = appToolRegistry(fx.engine, fake.host)
      const previous = turns.register(appTurn({ threadId: 'parent', runId: first.runId }))
      const call = registry.call('question_ask', { questions: [{ id: 'q1', prompt: 'Which?', options: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }] }], [TURN_TOKEN_KEY]: previous.turn.turnToken },
        request({ threadId: 'parent', runId: first.runId, binding: 'per_call', provider: 'claude' }))
      const continuation = await fx.runningRun('parent')
      // The continuation keeps the token of the turn it continues.
      const next = turns.register(appTurn({ threadId: 'parent', runId: continuation.runId }), { continuation: true })
      expect(next.turn.turnToken).toBe(previous.turn.turnToken)
      release({ runId: continuation.runId })
      expect(JSON.parse((await call).text)).toEqual({ q1: 'a' })
    })

    it('per_call: a Claude call must carry the active turn token, which is stripped before the handler', async () => {
      const { registry, ctx, registered, tasks } = await setup()
      const claude = (args: Record<string, unknown>) => registry.call('task_create', args, ctx({ binding: 'per_call', provider: 'claude' }))
      await expect(claude({ description: 'P' })).rejects.toMatchObject({ code: 'mousse_caller_not_live' })
      await expect(claude({ description: 'P', [TURN_TOKEN_KEY]: 'an-earlier-turn' })).rejects.toMatchObject({ code: 'mousse_caller_not_live' })
      expect(tasks.list()).toHaveLength(0)
      const created = await claude({ description: 'P', [TURN_TOKEN_KEY]: registered.turn.turnToken })
      expect(created.isError).toBeFalsy()
      expect(tasks.list()).toHaveLength(1)
    })

    it('per_call: a runtime that tags calls by attempt must carry the active attempt token', async () => {
      const { registry, ctx, turns, run, tasks } = await setup()
      turns.register(appTurn({ threadId: 'parent', runId: run.runId, attemptToken: 'attempt-2' }))
      const pi = (token: string) => registry.call('task_create', { description: 'P', [ATTEMPT_TOKEN_KEY]: token }, ctx({ binding: 'per_call', provider: 'pi:openai' }))
      await expect(pi('attempt-1')).rejects.toMatchObject({ code: 'mousse_caller_not_live' })
      expect(tasks.list()).toHaveLength(0)
      await pi('attempt-2')
      expect(tasks.list()).toHaveLength(1)
    })
  })

  describe('same-epoch delayed calls: a held turn-N call released during turn N+1', () => {
    /** A browser tool whose port records every dispatch: the N+1 browser must stay untouched. */
    const browserSetup = async (binding: 'per_call' | 'drained_turn') => {
      const dispatched: string[] = []
      const port = {
        dispatch: vi.fn(async (_context: unknown, name: string) => { dispatched.push(name); return { text: 'ok' } }),
        resolveTarget: () => ({ backend: 'managed-chromium' as const }),
        requestAccess: async () => 'already-allowed' as const
      }
      const s = await setup({ browserRuntime: () => port as never })
      const browser = { mode: 'structured', execution: { source: 'gui', threadId: 'parent' }, policy: { allowedTools: ['browser_open'] } } as never
      s.turns.register(appTurn({ threadId: 'parent', runId: s.run.runId, browser }))
      return { ...s, dispatched, binding }
    }

    it('Claude (turn token): refused, no handler reached, the browser untouched', async () => {
      const s = await browserSetup('per_call')
      const turnN = s.turns.get(s.run.runId)!.turnToken
      s.fx.engine.markTerminal(s.run.runId, 'completed')
      const next = await s.fx.runningRun('parent')
      s.turns.register(appTurn({ threadId: 'parent', runId: next.runId, browser: s.turns.get(s.run.runId)!.browser }))
      // The bearer was kept and re-bound to N+1 (per_call keeps warm reuse); the stamp is N's.
      const held = await s.registry.call('browser_open', { url: 'https://example.com', [TURN_TOKEN_KEY]: turnN },
        s.request({ threadId: 'parent', runId: next.runId, binding: 'per_call', provider: 'claude' })).catch((error) => error)
      expect(held.code).toBe('mousse_caller_not_live')
      expect(s.dispatched).toEqual([])
    })

    it('Pi (attempt token): refused, no handler reached, the browser untouched', async () => {
      const s = await browserSetup('per_call')
      s.turns.register(appTurn({ threadId: 'parent', runId: s.run.runId, attemptToken: 'a-1', browser: s.turns.get(s.run.runId)!.browser }))
      s.fx.engine.markTerminal(s.run.runId, 'completed')
      const next = await s.fx.runningRun('parent')
      s.turns.register(appTurn({ threadId: 'parent', runId: next.runId, attemptToken: 'a-2', browser: s.turns.get(s.run.runId)!.browser }))
      const held = await s.registry.call('browser_open', { [ATTEMPT_TOKEN_KEY]: 'a-1' },
        s.request({ threadId: 'parent', runId: next.runId, binding: 'per_call', provider: 'pi:openai' })).catch((error) => error)
      expect(held.code).toBe('mousse_caller_not_live')
      expect(s.dispatched).toEqual([])
    })

    it('Codex/ACP (bearer) after a Stop: the bearer was rotated, so the call is refused before any handler', async () => {
      const s = await browserSetup('drained_turn')
      s.fx.engine.markTerminal(s.run.runId, 'interrupted')
      const next = await s.fx.runningRun('parent')
      s.turns.register(appTurn({ threadId: 'parent', runId: next.runId, browser: s.turns.get(s.run.runId)!.browser }))
      // Stop rotated the epoch: turn N's bearer is no longer current, and it was bound to run N.
      const held = await s.registry.call('browser_open', {}, s.request({ threadId: 'parent', runId: s.run.runId, current: () => false })).catch((error) => error)
      expect(held.code).toBe('mousse_caller_not_live')
      expect(s.dispatched).toEqual([])
    })
  })

  it('a read-only child calls only reads and readOnlySafe tools', async () => {
    const { registry, ctx, enqueued } = await setup({ readOnlyThread: () => true })
    const refused = await refusalIn(registry.call('queue_enqueue', { content: 'x' }, ctx()))
    expect(refused?.code).toBe('mousse_read_only')
    expect(enqueued).toEqual([])
    expect(await refusalIn(registry.call('create_quick_action', { label: 'x', kind: 'bash', payload: 'ls' }, ctx()))).toMatchObject({ code: 'mousse_read_only' })
    expect((await registry.call('queue_list', {}, ctx())).isError).toBeUndefined()
    const listed = registry.listForThread('parent').map((tool) => tool.name)
    expect(listed).toContain('question_ask')
    expect(listed).not.toContain('queue_enqueue')
    expect(listed).not.toContain('integrate_delegation')
  })

  it('a tool Settings turned off is refused at call time with the reason, and writes no ledger row', async () => {
    const ledger = { start: vi.fn(() => 'inv'), commit: vi.fn(), failed: vi.fn() }
    const { registry, ctx, turns, run, host } = await setup({ toolLedger: () => ledger })
    turns.register(appTurn({ threadId: 'parent', runId: run.runId, settingsEnabled: (name) => name !== 'question_ask' }))
    const outcome = await registry.call('question_ask', { questions: [{ id: 'q1', prompt: 'Which?', options: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }] }] }, ctx())
    expect(outcome).toEqual(refused('unavailable', 'Tool "question_ask" is disabled in Settings → Skills & MCP.'))
    expect(host.askUser).not.toHaveBeenCalled()
    expect(ledger.start).not.toHaveBeenCalled()
  })

  describe('thread_fork and thread_merge_back (SPEC §16.2)', () => {
    /** A finished child run on `child-1`, so `parent` has a lineage thread to fork; the host knows `child-1` and `stranger`. */
    const withFinishedChild = async () => {
      const known = new Set(['child-1', 'stranger'])
      const s = await setup({ threadMeta: (id) => (known.has(id) ? ({ id, name: `Thread ${id}`, projectId: 'p1' }) as Thread : undefined) })
      const child = await s.fx.delegate(s.run.runId, 'call-child')
      s.fx.finish(child.childRunId, 'child answer')
      return { ...s, child }
    }

    it('thread_fork forks a thread outside the caller lineage too; one it cannot read is refused, creating nothing', async () => {
      const open = await withFinishedChild()
      open.fx.finish((await open.fx.runningRun('stranger')).runId, 'stranger answer')
      expect(await refusalIn(open.registry.call('thread_fork', { sourceThreadId: 'nowhere' }, open.ctx()))).toMatchObject({ code: 'mousse_scope_denied' })
      expect([...open.fx.threads]).toEqual(['child-1'])
      const forked = JSON.parse((await open.registry.call('thread_fork', { sourceThreadId: 'stranger' }, open.ctx())).text) as { threadId: string }
      expect(open.fx.engine.delegations.getLineage(forked.threadId)).toMatchObject({ parentThreadId: 'stranger', relationship: 'fork' })
    })

    it('thread_fork forks a lineage thread, and a retry with the same clientRequestId returns the same fork', async () => {
      const { fx, registry, ctx, run } = await withFinishedChild()
      const first = JSON.parse((await registry.call('thread_fork', { sourceThreadId: 'child-1', clientRequestId: 'try-b' }, ctx({ toolCallId: 'mcp:1' }))).text) as { threadId: string; transferId: string }
      const retry = JSON.parse((await registry.call('thread_fork', { sourceThreadId: 'child-1', clientRequestId: 'try-b' }, ctx({ toolCallId: 'mcp:2' }))).text)
      expect(retry).toEqual(first)
      expect(fx.store.getReceipt(`thread_fork:${run.runId}:try-b`)).toMatchObject({ commandKind: 'thread.fork', status: 'accepted' })
      expect(fx.engine.delegations.getLineage(first.threadId)).toMatchObject({ parentThreadId: 'child-1', relationship: 'fork' })
      // Without a clientRequestId each call is its own action.
      const second = JSON.parse((await registry.call('thread_fork', { sourceThreadId: 'child-1' }, ctx({ toolCallId: 'mcp:3' }))).text)
      const third = JSON.parse((await registry.call('thread_fork', { sourceThreadId: 'child-1' }, ctx({ toolCallId: 'mcp:4' }))).text)
      expect(new Set([first.threadId, second.threadId, third.threadId]).size).toBe(3)
      expect(fx.store.getReceipt(`thread_fork:${run.runId}:mcp:3`)).not.toBeNull()
    })

    it('thread_merge_back acts for the caller\'s own fork only, and derives its clientRequestId from the run and call', async () => {
      // Accept edits, so the call reaches the tool without asking (the asking is covered below).
      const { fx, registry, ctx, run } = await setup({ permissionModeFor: () => 'accept_edits' })
      const mergeBack = vi.spyOn(fx.engine, 'mergeBack')
      expect(await refusalIn(registry.call('thread_merge_back', { forkThreadId: 'someone-else' }, ctx()))).toMatchObject({ code: 'mousse_scope_denied' })
      expect(await refusalIn(registry.call('thread_merge_back', { threadId: 'someone-else' }, ctx()))).toMatchObject({ code: 'mousse_scope_denied' })
      expect(mergeBack).not.toHaveBeenCalled()
      // `parent` is not a fork, so the engine refuses; the request id shows what the tool sent.
      const derived = await registry.call('thread_merge_back', {}, ctx({ toolCallId: 'mcp:merge' }))
      expect(derived.isError).toBe(true)
      expect(mergeBack).toHaveBeenLastCalledWith({ forkThreadId: 'parent', clientRequestId: `thread_merge_back:${run.runId}:mcp:merge` })
      await registry.call('thread_merge_back', { forkThreadId: 'parent', clientRequestId: 'retry-1' }, ctx({ toolCallId: 'mcp:other' }))
      expect(mergeBack).toHaveBeenLastCalledWith({ forkThreadId: 'parent', clientRequestId: `thread_merge_back:${run.runId}:retry-1` })
    })
  })
})

describe('reading and managing other threads (SPEC §15.1)', () => {
  let fx: DelegationFixture | undefined
  afterEach(() => {
    fx?.dispose()
    fx = undefined
  })

  const NOW = '2026-10-12T00:00:00.000Z'
  const thread = (id: string, patch: Partial<Thread> = {}): Thread =>
    ({ id, name: `Thread ${id}`, createdAt: NOW, updatedAt: NOW, startedAt: NOW, projectId: 'p1', ...patch }) as Thread

  /** `parent` (the caller) and `stranger` hold live runs; `elsewhere` (another project) and `loose` (no project) are known to the host. */
  const world = async (extraHost: Parameters<typeof fakeAppToolHost>[0] = {}) => {
    fx = delegationFixture()
    const parentRun = await fx.runningRun('parent')
    const strangerRun = await fx.runningRun('stranger')
    const threads = new Map<string, Thread>([
      ['parent', thread('parent')],
      ['stranger', thread('stranger', { name: 'Stranger work' })],
      ['elsewhere', thread('elsewhere', { projectId: 'p2', name: 'Elsewhere work' })],
      ['loose', thread('loose', { projectId: undefined, name: 'Loose notes' })]
    ])
    const messages = new Map<string, ChatMessage[]>()
    const activity = new Map<string, { queuedCount: number; pendingQuestions: PendingUserQuestions[] }>()
    const hits: ThreadSearchHit[] = []
    const ledger = { start: vi.fn(() => 'inv'), commit: vi.fn(), failed: vi.fn() }
    const fake = fakeAppToolHost({
      threadMeta: (id) => threads.get(id),
      listThreads: () => [...threads.values()],
      listProjects: () => [{ id: 'p1', name: 'One' }, { id: 'p2', name: 'Two' }],
      searchThreads: (query, limit, options) =>
        hits
          .filter((hit) => !options?.allow || options.allow(threads.get(hit.threadId) ?? thread(hit.threadId, { projectId: hit.projectId })))
          .filter((hit) => !options?.titlesOnly || hit.matchType !== 'message')
          .filter((hit) => hit.threadName.toLowerCase().includes(query.toLowerCase()) || hit.snippet?.includes(query))
          .slice(0, limit),
      threadMessages: (id) => messages.get(id) ?? [],
      threadActivity: (id) => activity.get(id) ?? { queuedCount: 0, pendingQuestions: [] },
      toolLedger: () => ledger,
      ...extraHost
    })
    const { registry, turns, request } = appToolRegistry(fx.engine, fake.host)
    turns.register(appTurn({ threadId: 'parent', runId: parentRun.runId }))
    turns.register(appTurn({ threadId: 'stranger', runId: strangerRun.runId }))
    const runs: Record<string, string> = { parent: parentRun.runId, stranger: strangerRun.runId }
    const call = (who: string, name: string, args: Record<string, unknown> = {}) => registry.call(name, args, request({ threadId: who, runId: runs[who] }))
    const read = async (who: string, args: Record<string, unknown>) => JSON.parse((await call(who, 'thread_read', args)).text)
    const denied = refusalIn
    return { fx, registry, turns, request, threads, messages, activity, hits, ledger, runs, call, read, denied, parentRun, strangerRun, ...fake }
  }

  const message = (index: number, content: string, role: ChatMessage['role'] = 'user'): ChatMessage => ({ id: `m${index}`, role, content, timestamp: NOW })

  describe('registration guard for tools that take a thread id', () => {
    const tool = (name: string, access: string, properties: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
      ({ name, description: name, inputSchema: { type: 'object', properties }, access, class: 'read', handler: () => ({ text: '' }), ...extra }) as never
    const id = { type: 'string' }

    it.each([
      ['a reads tool with threadId', 'reads', { threadId: id }],
      ['an actsAsCaller tool with threadId', 'actsAsCaller', { threadId: id }],
      ['a startsThreads tool with sourceThreadId', 'startsThreads', { sourceThreadId: id }],
      ['a readsOthers tool with a second thread id', 'readsOthers', { threadId: id, otherThreadId: id }],
      ['a managesOthers tool with threadIds', 'managesOthers', { threadIds: { type: 'array', items: id } }],
      ['a writesThreads tool with forkThreadId', 'writesThreads', { threadId: id, forkThreadId: id }],
      ['a thread id nested in an array of objects', 'reads', { targets: { type: 'array', items: { type: 'object', properties: { parentThreadId: id } } } }]
    ])('refuses %s', (_name, access, properties) => {
      const registry = new ToolRegistry({ activeRunId: () => 'run-1' })
      expect(() => registry.register(tool('t', access, properties))).toThrow(/takes a thread id .* the access check does not cover/)
    })

    it('accepts the tools the check covers, a tool that says where it checks, and a tool with no thread input', () => {
      const registry = new ToolRegistry({ activeRunId: () => 'run-1' })
      registry.register(tool('reads_others', 'readsOthers', { threadId: id }))
      registry.register(tool('manages_others', 'managesOthers', { threadId: id }))
      registry.register(tool('writes_own', 'writesThreads', { threadId: id }))
      registry.register(tool('declared', 'reads', { threadId: id, sourceThreadId: id }, { authorize: checkedInHandler('the handler accepts the caller\'s own thread only') }))
      registry.register(tool('plain', 'reads', { query: id, projectId: id }))
      expect(() => registry.register(tool('blank', 'reads', { threadId: id }, { authorize: checkedInHandler('  ') }))).toThrow(/does not cover/)
    })

    it('every tool of the Mousse registry passes it, so a new one must declare how it checks a thread', async () => {
      const { registry } = await world()
      for (const registered of registry.list()) {
        const names = JSON.stringify(registered.inputSchema).match(/"\w*[tT]hreadIds?"\s*:/g) ?? []
        if (names.length) expect(['readsOthers', 'managesOthers', 'writesThreads'].includes(registered.access) || Boolean(registered.authorize?.where), registered.name).toBe(true)
      }
      expect(registry.get('thread_fork')!.authorize?.where).toBeTruthy()
    })
  })

  it('a thread that does not exist is refused like a private one, with no ledger row and no handler run', async () => {
    const { call, denied, ledger, threads } = await world()
    threads.set('secret', thread('secret', { localOnly: true }))
    for (const args of [{}, { view: 'messages' }]) {
      const unknown = await denied(call('parent', 'thread_read', { threadId: 'no-such-thread', ...args }))
      const hidden = await denied(call('parent', 'thread_read', { threadId: 'secret', ...args }))
      expect(unknown!.code).toBe('mousse_scope_denied')
      expect(hidden!.code).toBe('mousse_scope_denied')
      expect(unknown!.message.replace('no-such-thread', 'X')).toBe(hidden!.message.replace('secret', 'X'))
    }
    expect(ledger.start).not.toHaveBeenCalled()
  })

  /** Every page a reader gets by following the continuation, until it says there is no more. */
  const allPages = async (read: (args: Record<string, unknown>) => Promise<Record<string, any>>, args: Record<string, unknown>, cursor: 'afterIndex' | 'afterSeq') => {
    const pages: Array<Record<string, any>> = []
    let at = 0
    for (;;) {
      const page = await read({ ...args, [cursor]: at })
      pages.push(page)
      const next = cursor === 'afterIndex' ? page.nextAfterIndex : page.nextAfterSeq
      if (!page.capped || next === at) return pages
      at = next
    }
  }

  it('thread_list pages with a cursor bound to the thread and the query, and each page lists only what that thread may read', async () => {
    const { call, threads, denied } = await world()
    for (let at = 1; at <= 5; at += 1) threads.set(`t${at}`, thread(`t${at}`, { updatedAt: `2026-10-0${6 - at}T00:00:00.000Z` }))
    const list = async (args: Record<string, unknown>) => JSON.parse((await call('parent', 'thread_list', args)).text) as { threads: Array<{ id: string }>; nextCursor: string | null; complete: boolean }
    const whole = await list({})
    expect(whole).toMatchObject({ nextCursor: null, complete: true })
    const pages: string[][] = []
    let page = await list({ limit: 3 })
    for (;;) {
      pages.push(page.threads.map((row) => row.id))
      if (page.complete) break
      expect(page.nextCursor).toEqual(expect.any(String))
      page = await list({ limit: 3, cursor: page.nextCursor })
    }
    expect(page.nextCursor).toBeNull()
    expect(pages.map((ids) => ids.length)).toEqual([3, 3, 3])
    expect(pages.flat()).toEqual(whole.threads.map((row) => row.id))
    // Another thread, or the same thread with other filters, can't continue it; a made-up cursor is refused too.
    const first = await list({ limit: 3 })
    expect(await denied(call('stranger', 'thread_list', { limit: 3, cursor: first.nextCursor }))).toMatchObject({ code: 'cursor_mismatch' })
    expect(await denied(call('parent', 'thread_list', { limit: 3, projectId: 'p1', cursor: first.nextCursor }))).toMatchObject({ code: 'cursor_mismatch' })
    expect(await denied(call('parent', 'thread_list', { cursor: 'not-a-cursor' }))).toMatchObject({ code: 'invalid_cursor' })
    // The next page is built for the thread that presents the cursor: a thread made private since is not on it.
    const next = pages[1]![0]!
    threads.set(next, { ...threads.get(next)!, localOnly: true })
    expect((await list({ limit: 3, cursor: first.nextCursor })).threads.map((row) => row.id)).toEqual([...pages[1]!.slice(1), pages[2]![0]])
    threads.set(next, { ...threads.get(next)!, localOnly: undefined })
    // The last row of a page updated before the next page is read: the next page goes on from where it was, and
    // repeats none of the page before.
    const last = pages[0]!.at(-1)!
    threads.set(last, { ...threads.get(last)!, updatedAt: '2026-12-01T00:00:00.000Z' })
    expect((await list({ limit: 3, cursor: first.nextCursor })).threads.map((row) => row.id)).toEqual(pages[1])
  })

  it('thread_search: titles, projects and message matches with snippets in every project, private threads left out before the limit', async () => {
    const seen: Array<{ limit: number; titlesOnly?: boolean; maxMessageThreads?: number; allow?: (thread: Thread) => boolean }> = []
    const { call, hits, host } = await world()
    hits.push(
      { threadId: 'stranger', threadName: 'Stranger work', projectId: 'p1', projectName: 'One', matchType: 'thread' },
      { threadId: 'stranger', threadName: 'Stranger work', projectId: 'p1', projectName: 'One', matchType: 'message', snippet: 'the work: a plan', messageId: 'm1' },
      { threadId: 'elsewhere', threadName: 'Elsewhere work', projectId: 'p2', projectName: 'Two', matchType: 'thread' }
    )
    const search = host.searchThreads!
    host.searchThreads = (query, limit, options) => (seen.push({ limit, ...options }), search(query, limit, options))
    const results = JSON.parse((await call('parent', 'thread_search', { query: 'work' })).text).results as Array<Record<string, unknown>>
    expect(results.map((hit) => [hit.threadId, hit.matchType])).toEqual([['stranger', 'thread'], ['stranger', 'message'], ['elsewhere', 'thread']])
    expect(results[1]).toMatchObject({ snippet: 'the work: a plan', link: 'mousse://thread/stranger' })
    expect(seen[0]).toMatchObject({ limit: 50, titlesOnly: false, maxMessageThreads: 100 })
    const allow = seen[0].allow!
    expect(allow(thread('elsewhere', { projectId: 'p2' }))).toBe(true)
    expect(allow(thread('loose', { projectId: undefined }))).toBe(true)
    expect(allow(thread('secret', { localOnly: true }))).toBe(false)
    expect(allow(thread('a-bot', { botOwned: true } as Partial<Thread>))).toBe(false)
    expect(JSON.parse((await call('parent', 'thread_search', { query: 'work', limit: 2 })).text).results).toHaveLength(2)
    expect((await call('parent', 'thread_search', { query: '  ' })).isError).toBe(true)
    expect((await call('parent', 'thread_search', { query: 'x'.repeat(513) })).isError).toBe(true)
    expect((await call('parent', 'thread_search', { query: 'work', limit: 201 })).isError).toBe(true)
  })

  it('a definition run is held to the thread check before its approval is asked, so a refused call never prompts a person', async () => {
    fx = delegationFixture()
    const run = await fx.runningRun('parent')
    await fx.runningRun('stranger')
    const asked: string[] = []
    const policy = {
      profileId: 'default', threadId: 'parent', runId: 'r', definitionId: 'def-1', definitionRevision: 'rev-1', source: 'editor',
      workspace: { mode: 'thread_worktree', canonicalRoots: [process.cwd()] },
      script: { enabled: false, allowFilesystem: false, allowNetwork: false, executionMode: 'workspace', interpreters: [] },
      approval: { askUser: true, policy: 'always', unattendedBehavior: 'pause' },
      memoryScope: 'off', includeCurrentThread: false, includeProjectInstructions: false, attachmentPolicy: 'none',
      fallbacks: { enabled: false, retryOn: [], allowHigherCost: false, retryCount: 0, backoffMs: 0 },
      fallbackModels: []
    }
    const definition = {
      policy,
      grants: { skills: [], mcpTools: [], builtinTools: ['thread_read', 'thread_list'].map((id) => ({ id, source: 'definition' })), denied: [] },
      approve: async (request: { argumentDigest: string }) => (asked.push('asked'), { status: 'approved', digest: request.argumentDigest })
    }
    const fake = fakeAppToolHost({ threadMeta: (id) => (id === 'no-such-thread' ? undefined : thread(id)), listThreads: () => [thread('stranger')], listProjects: () => [] })
    const { registry, turns, request } = appToolRegistry(fx.engine, fake.host)
    turns.register(appTurn({ threadId: 'parent', runId: run.runId, definition: definition as never }))
    const as = () => request({ threadId: 'parent', runId: run.runId })
    // A thread that does not exist: refused by the thread check, which comes before the definition's approval.
    expect(await refusalIn(registry.call('thread_read', { threadId: 'no-such-thread' }, as()))).toMatchObject({ code: 'mousse_scope_denied' })
    expect(asked).toEqual([])
    // Another thread passes the check and then meets the definition's own approval.
    expect((await registry.call('thread_read', { threadId: 'stranger' }, as())).isError).toBeFalsy()
    expect(asked).toEqual(['asked'])
  })
})

describe('workspace-changing tools and the permission mode', () => {
  let fx: DelegationFixture | undefined
  afterEach(() => {
    fx?.dispose()
    fx = undefined
  })

  const setup = async (mode: 'ask' | 'accept_edits' | 'full' | undefined, answer: 'allow' | 'reject' | 'throw' = 'allow') => {
    fx = delegationFixture()
    const run = await fx.runningRun('parent')
    const asked: Array<{ threadId: string; approval: unknown }> = []
    const fake = fakeAppToolHost({
      ...(mode ? { permissionModeFor: () => mode } : {}),
      askApproval: async (threadId, _questions, options) => {
        asked.push({ threadId, approval: options.approval })
        if (answer === 'throw') throw new Error('dismissed')
        return { permission: answer }
      }
    })
    const { registry, turns, request } = appToolRegistry(fx.engine, fake.host)
    turns.register(appTurn({ threadId: 'parent', runId: run.runId }))
    const call = (name = 'thread_merge_back', args: Record<string, unknown> = {}) =>
      registry.call(name, args, request({ threadId: 'parent', runId: run.runId }))
    return { call, asked, registry, run, turns, ...fake }
  }
  const refused = (result: { isError?: boolean; text: string }) => result.isError === true && result.text.includes('did not approve')

  it('asks under Ask before the handler runs, and a rejection leaves the workspace untouched', async () => {
    const { call, asked } = await setup('ask', 'reject')
    await expect(call()).resolves.toMatchObject({ isError: true, text: expect.stringContaining('did not approve') })
    expect(asked).toEqual([{ threadId: 'parent', approval: expect.objectContaining({ action: 'edit', permissionKey: 'mousse:merge_back' }) }])
  })

  it('refuses, saying the permission mode could not be read, when the host cannot read it: it neither asks nor runs as Ask', async () => {
    const { call, asked } = await setup(undefined, 'allow')
    const outcome = await call()
    expect(refusalOf(outcome)).toMatchObject({ code: 'mousse_unreadable', message: expect.stringContaining('permission mode could not be read'), refused: { code: 'unavailable' } })
    expect(asked).toEqual([])
  })

  it('the retired integrate_delegation is not offered over MCP and asks nothing', async () => {
    const { call, asked, delegation, registry } = await setup('ask', 'reject')
    await expect(call('integrate_delegation', { delegationId: 'd1' })).rejects.toMatchObject({ code: 'mousse_unknown_tool' })
    expect(delegation.reportResult).not.toHaveBeenCalled()
    expect(asked).toEqual([])
    // In process it stays dispatchable for replayed transcripts, and changes no workspace.
    expect(registry.get('integrate_delegation')).toMatchObject({ callable: 'in_process', access: 'actsAsCaller', readOnlySafe: true })
  })

  it('refuses a call that names another thread before it asks the user anything', async () => {
    const { call, asked } = await setup('ask')
    expect(await refusalIn(call('thread_merge_back', { threadId: 'someone-else' }))).toMatchObject({ code: 'mousse_scope_denied' })
    expect(asked).toEqual([])
  })
})
