/**
 * Thread addresses (docs/plans/tool-api.md §1.2 "Addressing"): the `thread` argument of the thread tools names a target
 * by id, by `self`/`parent`/`child:`/`sibling:`/`bot:`, by `children`/`descendants`, or by a bare title inside the family.
 * An address only names a target, and a retry reaches what its first call recorded, never a new holder of the name.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Thread } from '../../src/shared/types'
import { CommandRejection } from '../../src/mms/run/db/RunStoreError'
import { botReachOf } from '../../src/mms/run/mcp/appTools/registry'
import { appToolRegistry, appTurn, denied, fakeAppToolHost } from './appToolsFixture'
import { delegationFixture, type DelegationFixture } from './delegationFixture'

const NOW = '2026-11-27T00:00:00.000Z'
const thread = (id: string, name: string, patch: Partial<Thread> = {}): Thread => ({ id, name, createdAt: NOW, updatedAt: NOW, startedAt: NOW, projectId: 'p1', ...patch }) as Thread
const subagentOf = (parentThreadId: string) => ({ lineage: { parentThreadId, rootThreadId: 'parent', relationship: 'subagent' as const } })

describe('thread addresses', () => {
  let fx: DelegationFixture | undefined
  afterEach(() => {
    fx?.dispose()
    fx = undefined
  })

  /** `parent` has subagents Reader (running) and Writer; Reader has a subagent titled Writer too. */
  const family = async (extra: Parameters<typeof appToolRegistry>[2] = {}) => {
    fx = delegationFixture()
    const f = fx
    const parentRun = await f.runningRun('parent')
    const reader = await f.delegate(parentRun.runId, 'c1', { title: 'Reader' })
    const writer = await f.delegate(parentRun.runId, 'c2', { title: 'Writer' })
    f.engine.markStarting(reader.childRunId)
    const readerRun = f.engine.markRunning(reader.childRunId)
    f.engine.markStarting(writer.childRunId)
    const writerRun = f.engine.markRunning(writer.childRunId)
    const nested = await f.delegate(readerRun.runId, 'g1', { title: 'Writer' })
    const threads = new Map<string, Thread>([
      ['parent', thread('parent', 'Lead')],
      [reader.childThreadId, thread(reader.childThreadId, 'Reader', subagentOf('parent'))],
      [writer.childThreadId, thread(writer.childThreadId, 'Writer', subagentOf('parent'))],
      [nested.childThreadId, thread(nested.childThreadId, 'Writer', subagentOf(reader.childThreadId))]
    ])
    const fake = fakeAppToolHost({
      threadMeta: (id) => threads.get(id),
      listThreads: () => [...threads.values()],
      showAgentAction: vi.fn(),
      sendToThread: vi.fn(async () => ({ runId: 'run:sent', sequence: 1, queued: false, replayed: false }))
    })
    const { registry, turns, request } = appToolRegistry(f.engine, fake.host, extra)
    const runs: Record<string, string> = { parent: parentRun.runId, [reader.childThreadId]: readerRun.runId, [writer.childThreadId]: writerRun.runId }
    for (const [threadId, runId] of Object.entries(runs)) turns.register(appTurn({ threadId, runId, subagent: threadId !== 'parent' }))
    const send = (from: string, args: Record<string, unknown>, toolCallId?: string) =>
      registry.call('thread_send', args, request({ threadId: from, runId: runs[from], ...(toolCallId ? { toolCallId } : {}) }))
    const result = async (promise: Promise<{ text: string }>) => JSON.parse((await promise).text) as Record<string, unknown>
    const notes = (threadId: string) => f.engine.inbox.listForThread(threadId).filter((row) => (row.payload as { kind?: string }).kind === 'agent_note')
    const call = (tool: string, from: string, args: Record<string, unknown>, options: { toolCallId?: string; signal?: AbortSignal } = {}) =>
      registry.call(tool, args, request({ threadId: from, runId: runs[from], ...options }))
    return { f, host: fake.host, parentRun, runs, threads, send, call, result, notes, delegation: fake.delegation, reader: reader.childThreadId, writer: writer.childThreadId, nested: nested.childThreadId }
  }

  it('child: names only the caller\'s own subagents; an unknown name lists what there is; a bare title never leaves the family', async () => {
    const { send, notes, reader, writer } = await family()
    // Writer is the parent's child, not Reader's: child:Writer from Reader names Reader's own subagent; from the parent's
    // side, child:Deep (nobody's title) is refused with the parent's own subagents as candidates.
    const refusal = await denied(send('parent', { thread: 'child:Deep', content: 'hi', intent: 'note' }))
    expect(refusal).toMatchObject({ code: 'unknown_address' })
    expect((refusal!.details.candidates as Array<{ threadId: string }>).map((row) => row.threadId)).toEqual([reader, writer])
    // Reader's subagent "Writer" is another parent's child: Writer (which has none) can't reach it with child:Writer.
    expect(await denied(send(writer, { thread: 'child:Writer', content: 'hi', intent: 'note' }))).toMatchObject({ code: 'unknown_address', message: expect.stringContaining('none') })
    // A title nobody in the family has is refused, not looked up elsewhere.
    expect(await denied(send(reader, { thread: 'Nobody', content: 'hi', intent: 'note' }))).toMatchObject({ code: 'unknown_address', message: expect.stringContaining('named by its id') })
    expect(notes(writer)).toEqual([])
  })

  it('a note names its subagent with subagent, by title or childThreadId; one that names none is refused and sends nothing', async () => {
    const { send, result, notes, reader, writer, nested } = await family()
    expect(await result(send('parent', { subagent: 'reader', content: 'use v2', intent: 'note' }))).toMatchObject({ threadId: reader })
    expect(await result(send('parent', { subagent: writer, content: 'use v2', intent: 'note' }))).toMatchObject({ threadId: writer })
    expect(notes(reader)).toHaveLength(1)
    expect(notes(writer)).toHaveLength(1)
    // Reader's own subagent is not the parent's: named from the parent, it is refused, and nothing reaches anyone.
    expect(await denied(send('parent', { subagent: nested, content: 'use v2', intent: 'note' }))).toMatchObject({ code: 'invalid_arguments', message: expect.stringContaining('names none of your subagents') })
    expect(await denied(send('parent', { subagent: 'Nobody', content: 'use v2', intent: 'note' }))).toMatchObject({ code: 'invalid_arguments' })
    expect(notes(nested)).toEqual([])
    expect(notes(reader)).toHaveLength(1)
  })

  it('a retried note by subagent reaches the subagent its first call recorded, even after a rename', async () => {
    const { send, result, notes, threads, reader, writer } = await family()
    expect(await result(send('parent', { subagent: 'Reader', content: 'use v2', intent: 'note' }, 'mcp:n1'))).toMatchObject({ threadId: reader })
    threads.set(reader, { ...threads.get(reader)!, name: 'Old reader' })
    threads.set(writer, { ...threads.get(writer)!, name: 'Reader' })
    expect(await result(send('parent', { subagent: 'Reader', content: 'use v2', intent: 'note' }, 'mcp:n1'))).toMatchObject({ threadId: reader })
    expect(notes(writer)).toEqual([])
    expect(notes(reader)).toHaveLength(1)
  })

  describe('a subagent that runs on another computer', () => {
    const REMOTE = { node: 'nod_00000000000000000000000001', prompt: 'Run the tests', permissionMode: 'accept_edits' as const, worktree: true, projectId: null, instanceId: null, model: null, deadlineAt: null }
    /** `family` with a subagent there too, whose thread here only stands in for the one there. */
    const withRemote = async () => {
      const w = await family()
      const task = await w.f.delegate(w.parentRun.runId, 'c3', { title: 'Mac tester', remote: REMOTE })
      const far = `${REMOTE.node}:far-thread`
      w.threads.set(task.childThreadId, thread(task.childThreadId, 'Mac tester', { ...subagentOf('parent'), runsOn: { node: REMOTE.node, computerName: 'Laptop', ref: far } }))
      // That computer puts a note that names no run into the one that is active there: here one that carries the task on.
      const steer = vi.fn(async (_target: unknown, runId?: string) => ({ status: 'accepted' as const, runId: runId ?? 'far-run-2' }))
      ;(w.host as { remoteThreads?: unknown }).remoteThreads = {
        self: () => 'nod_00000000000000000000000000', paired: () => true, homeId: (threadId: string) => threadId, homes: () => [], steer,
        reach: () => ({ ok: true, node: REMOTE.node, remoteThreadId: 'far-thread', computer: 'Laptop', threadId: far })
      }
      const started = () => w.f.engine.remoteSubagents.update(task.delegationId, { remoteThreadId: 'far-thread', remoteRunId: 'far-run-1', state: 'running' })
      /** Its thread here got nothing: no note, and no run but its task's. */
      const untouched = () => {
        w.f.reconciler.runOnce()
        expect(w.notes(task.childThreadId)).toEqual([])
        expect(w.f.store.listRuns(task.childThreadId).map((run) => run.runId)).toEqual([task.childRunId])
      }
      return { ...w, task, far, steer, started, untouched, standIn: task.childThreadId }
    }

    it.each([
      ['its title', (_id: string) => ({ subagent: 'Mac tester' })],
      ['its thread here', (id: string) => ({ thread: id })],
      ['threadId', (id: string) => ({ threadId: id })]
    ])('gets a note by %s in the run it works on there, never in its thread here', async (_name, named) => {
      const { send, result, steer, started, untouched, standIn, far } = await withRemote()
      started()
      expect(await result(send('parent', { ...named(standIn), content: 'use v2', intent: 'note' }))).toMatchObject({ threadId: far, computer: 'Laptop', runId: 'far-run-2' })
      expect(steer).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ remoteThreadId: 'far-thread' }), undefined, 'use v2', expect.anything())
      untouched()
    })

    it('a note that names a run there is for that run only', async () => {
      const { send, result, steer, started, standIn } = await withRemote()
      started()
      steer.mockResolvedValueOnce({ status: 'ignored', reason: 'run_not_active' } as never)
      expect((await denied(send('parent', { thread: standIn, content: 'use v2', intent: 'note', runId: 'far-run-1' })))!.details).toMatchObject({ conflict: 'run_not_active', expectedRunId: 'far-run-1' })
      expect(steer.mock.calls[0]![1]).toBe('far-run-1')
      // The run of its task here means the task, whichever run works on it there now.
      steer.mockResolvedValueOnce({ status: 'ignored', reason: 'run_not_active' } as never)
      expect((await denied(send('parent', { subagent: 'Mac tester', content: 'use v2', intent: 'note' }, 'mcp:n2')))!.message).toContain('has no active run on Laptop')
      expect(await result(send('parent', { subagent: 'Mac tester', content: 'use v2', intent: 'note' }, 'mcp:n3'))).toMatchObject({ runId: 'far-run-2' })
    })

    it('gets a note to children as one by name; once it has finished it is skipped like any other', async () => {
      const { f, task, send, result, notes, steer, started, untouched, standIn, reader, writer, far } = await withRemote()
      started()
      const note = (key: string) => result(send('parent', { thread: 'children', content: 'use v2', intent: 'note' }, key))
      const rows = (await note('mcp:1')).results as Array<{ threadId: string }>
      expect(rows.map((row) => row.threadId)).toEqual([reader, writer, standIn])
      expect(rows[2]).toMatchObject({ result: { threadId: far, runId: 'far-run-2' } })
      expect(steer).toHaveBeenCalledTimes(1)
      expect([notes(reader).length, notes(writer).length]).toEqual([1, 1])
      untouched()
      await f.engine.settleRemoteRun(task.childRunId, 'completed', undefined, 'Done there.')
      f.engine.remoteSubagents.update(task.delegationId, { state: 'done' })
      expect(((await note('mcp:2')).results as unknown[])[2]).toMatchObject({ threadId: standIn, status: 'skipped' })
      expect(steer).toHaveBeenCalledTimes(1)
      untouched()
    })

    it('is sent nothing while it is being started or waits on a question', async () => {
      const { f, task, send, steer, started, untouched } = await withRemote()
      const note = () => denied(send('parent', { subagent: 'Mac tester', content: 'use v2', intent: 'note' }))
      expect((await note())!.details).toMatchObject({ conflict: 'steer_target_not_ready' })
      started()
      f.engine.remoteSubagents.update(task.delegationId, { waitingInput: true })
      expect((await note())!.details).toMatchObject({ conflict: 'waiting_on_request' })
      expect(steer).not.toHaveBeenCalled()
      untouched()
    })
  })

  it('children sends to each subagent, and a retry never widens the set it recorded', async () => {
    const { f, parentRun, send, result, notes, threads, reader, writer } = await family()
    const first = await result(send('parent', { thread: 'children', content: 'stop and report', intent: 'note' }, 'mcp:all'))
    expect((first.results as Array<{ threadId: string }>).map((row) => row.threadId)).toEqual([reader, writer])
    const late = await f.delegate(parentRun.runId, 'c3', { title: 'Late' })
    threads.set(late.childThreadId, thread(late.childThreadId, 'Late', subagentOf('parent')))
    const retry = await result(send('parent', { thread: 'children', content: 'stop and report', intent: 'note' }, 'mcp:all'))
    expect((retry.results as Array<{ threadId: string }>).map((row) => row.threadId)).toEqual([reader, writer])
    expect(notes(late.childThreadId)).toEqual([])
    expect(notes(reader)).toHaveLength(1)
  })

  it('a send to children that skipped a thread never sends to it on a retry by id', async () => {
    const { f, send, result, notes, threads, reader, nested } = await family()
    // Reader's only subagent has finished: its children name that one thread, and the send skips it.
    f.engine.markTerminal(f.engine.listRuns(nested)[0].runId, 'completed')
    expect((await result(send(reader, { thread: 'children', content: 'use v2', intent: 'note' }, 'mcp:one'))).results).toEqual([expect.objectContaining({ threadId: nested, status: 'skipped' })])
    await f.runningRun(nested)
    // The retry by threadId names the same set of threads: refused, not sent.
    expect(await denied(send(reader, { threadId: nested, content: 'use v2', intent: 'note' }, 'mcp:one'))).toMatchObject({ code: 'conflict', message: expect.stringContaining('skipped this thread') })
    // By its id or title as thread, the same.
    expect(await denied(send(reader, { thread: nested, content: 'use v2', intent: 'note' }, 'mcp:one'))).toMatchObject({ code: 'conflict', message: expect.stringContaining('skipped this thread') })
    expect(await denied(send(reader, { thread: 'child:Writer', content: 'use v2', intent: 'note' }, 'mcp:one'))).toMatchObject({ code: 'conflict', message: expect.stringContaining('skipped this thread') })
    // The same words as the first call replay its skipped row.
    expect((await result(send(reader, { thread: 'children', content: 'use v2', intent: 'note' }, 'mcp:one'))).results).toEqual([expect.objectContaining({ threadId: nested, status: 'skipped' })])
    expect(notes(nested)).toEqual([])
    // Once the caller can't read it, the refusal says only that it is out of reach.
    threads.set(nested, { ...threads.get(nested)!, localOnly: true })
    const hidden = await denied(send(reader, { threadId: nested, content: 'use v2', intent: 'note' }, 'mcp:one'))
    expect(hidden).toMatchObject({ code: 'scope_denied' })
    expect(hidden!.message).not.toContain('skipped')
  })

  it('a skipped thread the caller can no longer read gets an out-of-reach row on the retry, not a skipped one', async () => {
    const { f, runs, send, result, threads, reader, writer } = await family()
    f.engine.markTerminal(runs[writer], 'completed')
    await result(send('parent', { thread: 'children', content: 'use v2', intent: 'note' }, 'mcp:hide'))
    threads.set(writer, { ...threads.get(writer)!, localOnly: true })
    const retried = await result(send('parent', { thread: 'children', content: 'use v2', intent: 'note' }, 'mcp:hide'))
    const rows = retried.results as Array<Record<string, unknown>>
    expect(rows[0]).toMatchObject({ threadId: reader })
    expect(rows[1]).toMatchObject({ refused: { code: 'scope_denied' } })
    expect(rows[1].status).toBeUndefined()
    expect(retried.note).toBeUndefined()
  })

  it('bot: resolves only a bot the caller may reach', async () => {
    const { send, threads, reader } = await family()
    expect(await denied(send('parent', { thread: 'bot:Pip', content: 'hi', intent: 'note' }))).toMatchObject({ code: 'unknown_address', message: expect.stringContaining('you may reach none') })
    // A thread Pip started reaches Pip (and the tool then says it does not message bots yet).
    threads.set('parent', { ...threads.get('parent')!, startedByBot: { botId: 'bot-pip', name: 'Pip' } })
    expect(await denied(send('parent', { thread: 'bot:pip', content: 'hi', intent: 'note' }))).toMatchObject({ refused: { code: 'unavailable' } })
    expect(await denied(send(reader, { thread: 'bot:Pip', content: 'hi', intent: 'note' }))).toMatchObject({ code: 'unknown_address' })
  })

  it('a reserved word or prefix is refused as a new subagent\'s title', async () => {
    const { f, parentRun } = await family()
    for (const title of ['children', 'Parent', 'child:x', 'bot: Pip'])
      await expect(f.delegate(parentRun.runId, `r-${title}`, { title })).rejects.toSatisfy((error) => error instanceof CommandRejection && error.reason === 'reserved_title')
    // A word that only contains one is free.
    await expect(f.delegate(parentRun.runId, 'r-ok', { title: 'Parent reviewer' })).resolves.toMatchObject({ childThreadId: expect.any(String) })
  })

  // Sol's review of #2060: what a refusal may name, what a key may be reused for, and what a fan-out reports.

  it('a key first used with an id is refused for a wider set, and reused in other words for the same thread it replays', async () => {
    const { send, result, notes, reader, writer } = await family()
    await result(send('parent', { threadId: reader, content: 'use v2', intent: 'note' }, 'mcp:k'))
    expect(await denied(send('parent', { thread: 'children', content: 'use v2', intent: 'note' }, 'mcp:k'))).toMatchObject({ code: 'conflict', details: { conflict: 'client_request_id_conflict' } })
    expect(await result(send('parent', { thread: 'child:Reader', content: 'use v2', intent: 'note' }, 'mcp:k'))).toMatchObject({ threadId: reader, replayed: true })
    expect(notes(reader)).toHaveLength(1)
    expect(notes(writer)).toEqual([])
  })

  it('bot: from an ordinary thread reads the owner\'s bots by name, never a bot\'s turn', async () => {
    const activationOf = vi.fn(() => undefined)
    const list = vi.fn(() => [])
    const { send, threads } = await family({ bots: () => ({ host: { activationOf, bots: { list } } }) as never })
    expect(await denied(send('parent', { thread: 'bot:Pip', content: 'hi', intent: 'note' }))).toMatchObject({ code: 'unknown_address' })
    threads.set('parent', { ...threads.get('parent')!, startedByBot: { botId: 'bot-pip', name: 'Pip' } })
    expect(await denied(send('parent', { thread: 'bot:Pip', content: 'hi', intent: 'note' }))).toMatchObject({ refused: { code: 'unavailable' } })
    expect(activationOf).not.toHaveBeenCalled()
    // Any of the owner's bots may be named, tagged or not: the list is read, every bot in it.
    expect(list).toHaveBeenCalledWith('', 'local')
  })

  it('which bots bot: may name follows the turn: a bot turn needs bot_send, its work\'s subagent too', () => {
    const bot = (tools: string[], role = 'activation') => appTurn({ threadId: 't', runId: 'r', bot: { appTools: new Set(tools), role } as never }) as never
    expect(botReachOf(appTurn({ threadId: 't', runId: 'r' }) as never)).toBe('own')
    expect(botReachOf(bot(['bot_send']))).toBe('others')
    expect(botReachOf(bot(['bot_list']))).toBe('none')
    expect(botReachOf(bot([]))).toBe('none')
    expect(botReachOf(bot(['bot_send'], 'subagent'))).toBe('others')
    expect(botReachOf(bot([], 'subagent'))).toBe('none')
  })

  it('a cancelled fan-out sends nothing more: the targets it did not reach are not_sent', async () => {
    const { call, delegation, reader, writer } = await family()
    const stop = new AbortController()
    vi.mocked(delegation.continueSubagent).mockImplementation(async (input) => {
      stop.abort()
      return { delegationId: 'd2', input }
    })
    const sent = JSON.parse((await call('thread_send', 'parent', { thread: 'children', content: 'next step' }, { signal: stop.signal })).text) as { results: Array<Record<string, unknown>> }
    expect(delegation.continueSubagent).toHaveBeenCalledTimes(1)
    expect(sent.results.map((row) => [row.threadId, row.status])).toEqual([[reader, undefined], [writer, 'not_sent']])
  })

  it('stopping descendants reports every recorded thread, the ones below a subagent as stopped with it', async () => {
    const { call, delegation, reader, writer, nested } = await family()
    const stopped = JSON.parse((await call('thread_stop', 'parent', { thread: 'descendants' })).text) as { results: Array<Record<string, unknown>> }
    expect(delegation.taskCancel).toHaveBeenCalledTimes(2)
    expect(stopped.results.map((row) => row.threadId)).toEqual([reader, writer, nested])
    expect(stopped.results[2]).toMatchObject({ status: 'stopped' })
  })

  // S6b: the family as a list (docs/plans/tool-api.md §1.2 "Family", "Paging").

  it('thread_list scope family lists the caller first, then the family it can read, in pages bound to it and the query', async () => {
    const { call, result, threads, delegation, reader, writer, nested } = await family()
    vi.mocked(delegation.listSubagents).mockReturnValue([{ title: 'Writer', childThreadId: nested, state: 'running', latestDelegationId: 'd-nested' }] as never)
    const rows = (page: Record<string, unknown>) => (page.items as Array<{ thread: string; relation: string; parentThread?: string }>).map(({ thread, relation, parentThread }) => [thread, relation, parentThread])
    const whole = await result(call('thread_list', reader, { scope: 'family' }))
    expect(rows(whole)).toEqual([[reader, 'self', undefined], ['parent', 'parent', undefined], [writer, 'sibling', 'parent'], [nested, 'child', reader]])
    // A row of the caller's own subagent carries what list_subagents says of it.
    expect((whole.items as unknown[])[3]).toMatchObject({ title: 'Writer', state: 'running', latestDelegationId: 'd-nested' })
    expect(whole).toMatchObject({ nextCursor: null, complete: true })
    const first = await result(call('thread_list', reader, { scope: 'family', limit: 2 }))
    expect(rows(first).map(([id]) => id)).toEqual([reader, 'parent'])
    expect(first).toMatchObject({ complete: false, nextCursor: expect.any(String) })
    const second = await result(call('thread_list', reader, { scope: 'family', limit: 2, cursor: first.nextCursor }))
    expect(rows(second).map(([id]) => id)).toEqual([writer, nested])
    expect(second).toMatchObject({ nextCursor: null, complete: true })
    // Another thread, or another query, can't continue it.
    expect(await denied(call('thread_list', writer, { scope: 'family', limit: 2, cursor: first.nextCursor }))).toMatchObject({ code: 'cursor_mismatch' })
    expect(await denied(call('thread_list', reader, { scope: 'family', limit: 2, includeArchived: true, cursor: first.nextCursor }))).toMatchObject({ code: 'cursor_mismatch' })
    // A sibling made private is on no page, even one a cursor from before continues.
    threads.set(writer, { ...threads.get(writer)!, localOnly: true })
    expect(rows(await result(call('thread_list', reader, { scope: 'family', limit: 2, cursor: first.nextCursor }))).map(([id]) => id)).toEqual([nested])
    expect(rows(await result(call('thread_list', reader, { scope: 'family' }))).map(([id]) => id)).not.toContain(writer)
  })
})
