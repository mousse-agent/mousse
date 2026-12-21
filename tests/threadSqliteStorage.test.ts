import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ProjectManager } from '../src/mms/data/ProjectManager'
import { ThreadDataStore } from '../src/mms/data/ThreadDataStore'
import { ResourceLifecycleCoordinator } from '../src/mms/lifecycle/ResourceLifecycleCoordinator'
import { settleThreadMutationOwnership } from '../src/mms/queue/ThreadExecutionLease'
import { lifecycleRecordReads, readThreadLifecycleRecordsSync, readThreadRecordSync, threadRecordPath } from '../src/mms/data/threadRecords'
import { existingThreadDbClient } from '../src/mms/data/threadDb/threadDbClient'
import { ThreadDbEngine } from '../src/mms/data/threadDb/threadDbEngine'
import type { ChatMessage, ThreadContextState } from '../src/shared/types'

const homes: string[] = []
const stores: ThreadDataStore[] = []
afterEach(async () => {
  vi.restoreAllMocks()
  // A save queues a search index update a second later; send and finish it before the folders go.
  for (const threads of stores.splice(0)) {
    await threads.flushSearchIndex()
    threads.quiesceAllThreadStorage()
  }
  await existingThreadDbClient()?.closeIndex()
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true })
})

function open(home: string) {
  const threads = new ThreadDataStore(new ProjectManager(home), home, { profileId: 'sqlite-test' })
  stores.push(threads)
  const coordinator = new ResourceLifecycleCoordinator(threads.lifecycleStore, {
    assertCanTrash: (record) => settleThreadMutationOwnership(record.location),
    drain: async () => undefined,
    settleMutationOwnership: async (record) => settleThreadMutationOwnership(record.location),
    quiesceDisk: async () => { threads.quiesceAllThreadStorage(); return () => undefined },
    projectIndex: (record) => {
      threads.cancelLifecycleQueue(record, record.operations.at(-1)!.id)
      threads.projectLifecycleIndex(record)
    }
  })
  return { threads, coordinator }
}

function home(): string {
  const path = realpathSync(mkdtempSync(join(tmpdir(), 'mousse-sqlite-store-')))
  homes.push(path)
  return path
}

const message = (id: string, content: string): ChatMessage =>
  ({ id, role: 'user', content, timestamp: '2026-01-01T00:00:00.000Z' }) as ChatMessage
const contextState: ThreadContextState = {
  measurement: {
    kind: 'reported',
    provider: 'anthropic',
    selectedModel: 'claude-sonnet-4-6',
    modelName: 'claude-sonnet-4-6',
    input: 100,
    cacheRead: 200,
    cacheWrite: 0,
    contextWindow: 200_000,
    headEntryId: 'm1'
  }
}

describe('threads kept in thread.db', () => {
  it('starts new threads in a database and keeps their data across a restart', () => {
    const path = home()
    const { threads } = open(path)
    const thread = threads.createThread('New')
    const dir = threads.getThreadDir(thread.id)
    expect(existsSync(join(dir, 'thread.db'))).toBe(true)
    expect(existsSync(join(dir, 'messages.json'))).toBe(false)
    threads.mutateThreadData(thread.id, () => ({ messages: [message('m1', 'one')], contextState }))
    threads.mutateThreadData(thread.id, (current) => ({ messages: [...current.messages, message('m2', 'two')] }))
    const restarted = open(path).threads
    const data = restarted.loadThreadData(thread.id)
    expect(data.messages.map((m) => m.content)).toEqual(['one', 'two'])
    expect(data.contextState).toEqual(contextState)
    expect(restarted.getThread(thread.id)?.startedAt).toBeTruthy()
    expect(existsSync(join(dir, 'conversation-state.json'))).toBe(false)
  })

  it('moves to the trash and back with its database, and the lifecycle readers find its agents in it', async () => {
    const path = home()
    const { threads, coordinator } = open(path)
    const thread = threads.createThread('Moving', undefined, undefined, { started: true })
    threads.mutateThreadData(thread.id, () => ({ messages: [message('m1', 'kept')], agents: [{ id: 'a1', worktreePath: '/w/a1', branch: 'mousse/agent/a1' } as never] }))
    const dir = threads.getThreadDir(thread.id)
    expect(threadRecordPath(dir, 'agents.json')).toBe(join(dir, 'thread.db#agents.json'))
    expect(readThreadRecordSync(threadRecordPath(dir, 'agents.json'))?.data).toEqual([{ id: 'a1', worktreePath: '/w/a1', branch: 'mousse/agent/a1' }])
    await coordinator.trash({ taskId: thread.id, operationId: 'trash' })
    expect(existsSync(join(dir, 'thread.db'))).toBe(false)
    await coordinator.restore({ taskId: thread.id, operationId: 'restore' })
    expect(threads.loadThreadData(thread.id).messages.map((m) => m.content)).toEqual(['kept'])
    threads.mutateThreadData(thread.id, (current) => ({ messages: [...current.messages, message('m2', 'after restore')] }))
    expect(open(path).threads.loadThreadData(thread.id).messages).toHaveLength(2)
  })

  it('reads agents, sessions and artifact-bearing messages in one read-only open without checkpointing an active WAL', () => {
    const path = home()
    const { threads } = open(path)
    const thread = threads.createThread('Batched lifecycle', undefined, undefined, { started: true })
    const dir = threads.getThreadDir(thread.id)
    const artifactId = '11111111-1111-4111-8111-111111111111'
    threads.mutateThreadData(thread.id, () => ({
      messages: [message('m1', 'plain'), { ...message('m2', 'with artifact'), artifactId } as never],
      agents: [{ id: 'a1', worktreePath: '/w/a1', branch: 'mousse/agent/a1' } as never],
      mousseAgentSessions: [{ id: 's1', worktreePath: '/w/s1', $history: ['omitted'], $context: { big: true } } as never]
    }))
    // Keep a separate write engine open so the WAL stays active and uncheckpointed, then read via a fresh engine.
    const reader = new ThreadDbEngine({ idleCloseMs: 0 })
    const walBefore = existsSync(join(dir, 'thread.db-wal')) ? readFileSync(join(dir, 'thread.db-wal')).length : 0
    const batched = reader.readLifecycleRecords(dir, ['"sha256"', '"artifactId"', '"artifactRef"', '"blobId"'])
    expect(batched.agents).toEqual([{ id: 'a1', worktreePath: '/w/a1', branch: 'mousse/agent/a1' }])
    expect(batched.sessions).toEqual([expect.objectContaining({ id: 's1', worktreePath: '/w/s1' })])
    expect((batched.sessions as Array<Record<string, unknown>>)[0]).not.toHaveProperty('$history')
    expect((batched.sessions as Array<Record<string, unknown>>)[0]).not.toHaveProperty('$context')
    expect(batched.messages).toHaveLength(1)
    expect((batched.messages[0] as { id: string }).id).toBe('m2')
    expect(reader.openCount()).toBe(0)
    if (walBefore > 0) expect(readFileSync(join(dir, 'thread.db-wal')).length).toBe(walBefore)
    const viaHelper = readThreadLifecycleRecordsSync(dir)
    expect(viaHelper.agents?.data).toEqual(batched.agents)
    expect(viaHelper.sessions?.data).toEqual(batched.sessions)
    expect(viaHelper.messages.data).toEqual(batched.messages)
  })

  it('opens an unchanged thread database once across ownership passes, and sees a write on the very next read', () => {
    const path = home()
    const { threads } = open(path)
    const dirs = [0, 1, 2].map((i) => {
      const thread = threads.createThread(`Owner ${i}`, undefined, undefined, { started: true })
      threads.mutateThreadData(thread.id, () => ({ agents: [{ id: `a${i}`, worktreePath: `/w/a${i}`, branch: `mousse/agent/a${i}` } as never] }))
      return { id: thread.id, dir: threads.getThreadDir(thread.id) }
    })
    const before = lifecycleRecordReads.count
    for (let pass = 0; pass < 3; pass++) for (const { dir } of dirs) readThreadLifecycleRecordsSync(dir)
    // Three passes over three unchanged databases: each opened once, not three times.
    expect(lifecycleRecordReads.count - before).toBe(3)
    // A new agent worktree in one thread: an ownership pass that missed it could let cleanup remove it.
    threads.mutateThreadData(dirs[1]!.id, () => ({ agents: [
      { id: 'a1', worktreePath: '/w/a1', branch: 'mousse/agent/a1' } as never,
      { id: 'b1', worktreePath: '/w/b1', branch: 'mousse/agent/b1' } as never
    ] }))
    expect((readThreadLifecycleRecordsSync(dirs[1]!.dir).agents?.data as Array<{ id: string }>).map((agent) => agent.id)).toEqual(['a1', 'b1'])
    expect(lifecycleRecordReads.count - before).toBe(4)
    // Each caller gets its own copy: changing one does not change what the next pass reads.
    const copy = readThreadLifecycleRecordsSync(dirs[0]!.dir).agents!.data as Array<{ id: string }>
    copy[0]!.id = 'changed'
    expect((readThreadLifecycleRecordsSync(dirs[0]!.dir).agents?.data as Array<{ id: string }>)[0]!.id).toBe('a0')
  })

  it('indexes visible transcript order for new and existing thread.db files and preserves exact page counts and cursors', async () => {
    const { DatabaseSync } = await import('node:sqlite')
    const path = home()
    const { threads } = open(path)
    const thread = threads.createThread('Paged', undefined, undefined, { started: true })
    const dir = threads.getThreadDir(thread.id)
    threads.mutateThreadData(thread.id, () => ({
      messages: [
        message('m1', 'first'),
        { ...message('h1', 'hidden-1'), hidden: true } as ChatMessage,
        message('dup', 'dup-first'),
        message('m2', 'second'),
        { ...message('h2', 'hidden-2'), hidden: true } as ChatMessage,
        message('dup', 'dup-second'),
        message('m3', 'third'),
        message('m4', 'fourth')
      ]
    }))
    threads.quiesceAllThreadStorage()

    // Simulate a pre-existing format-2 database created before items_visible_order existed.
    const dbPath = join(dir, 'thread.db')
    const raw = new DatabaseSync(dbPath)
    raw.exec('DROP INDEX IF EXISTS items_visible_order')
    raw.close()

    const engine = new ThreadDbEngine({ idleCloseMs: 0 })
    const newest = engine.page(dir, { limit: 3, maxBytes: 1024 * 1024 })
    expect(newest.messages.map((p) => (JSON.parse(p) as ChatMessage).content)).toEqual(['dup-second', 'third', 'fourth'])
    expect(newest.earlier).toEqual({ before: 'dup\u001f1', count: 3 })
    expect(newest.later).toBeUndefined()

    const earlier = engine.page(dir, { before: newest.earlier!.before, limit: 2, maxBytes: 1024 * 1024 })
    expect(earlier.messages.map((p) => (JSON.parse(p) as ChatMessage).content)).toEqual(['dup-first', 'second'])
    expect(earlier.earlier).toEqual({ before: 'dup\u001f0', count: 1 })
    expect(earlier.later).toEqual({ after: 'm2', count: 3 })

    const forward = engine.page(dir, { after: 'dup\u001f0', limit: 2, maxBytes: 1024 * 1024 })
    expect(forward.messages.map((p) => (JSON.parse(p) as ChatMessage).content)).toEqual(['second', 'dup-second'])
    expect(forward.earlier).toEqual({ before: 'm2', count: 2 })
    expect(forward.later).toEqual({ after: 'dup\u001f1', count: 2 })
    engine.close(dir)

    // Verify the covering partial index was created and SQLite uses it for the count queries.
    const inspect = new DatabaseSync(dbPath)
    const beforePlan = (inspect.prepare("EXPLAIN QUERY PLAN SELECT count(*) AS n FROM items WHERE coll = 'm' AND hidden = 0 AND (ord, rid) < (10000, 10)").all() as Array<{ detail: string }>).map((r) => r.detail).join(' | ')
    const afterPlan = (inspect.prepare("EXPLAIN QUERY PLAN SELECT count(*) AS n FROM items WHERE coll = 'm' AND hidden = 0 AND (ord, rid) > (10000, 10)").all() as Array<{ detail: string }>).map((r) => r.detail).join(' | ')
    inspect.close()
    expect(beforePlan).toContain('COVERING INDEX items_visible_order')
    expect(afterPlan).toContain('COVERING INDEX items_visible_order')
  })
})

/**
 * Ownership passes that can wait read each thread's lifecycle records on the read worker. Read on the write worker,
 * the main thread waited (`Atomics.wait`) behind every write queued for any thread, once per thread whose database
 * changed. Inputs: a pass that can wait or not; a database unchanged, written between reads, written while its read
 * is on its way, with a save sent and not yet committed; a database that is a link.
 */
