import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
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

  it('moves to the trash and back with its database, and the lifecycle readers find its agents', async () => {
    const path = home()
    const { threads, coordinator } = open(path)
    const thread = threads.createThread('Moving', undefined, undefined, { started: true })
    threads.mutateThreadData(thread.id, () => ({ messages: [message('m1', 'kept')], agents: [{ id: 'a1', worktreePath: '/w/a1', branch: 'mousse/agent/a1' } as never] }))
    const dir = threads.getThreadDir(thread.id)
    expect(threadRecordPath(dir, 'agents.json')).toBe(join(dir, 'thread.db#agents.json'))
    expect(readThreadRecordSync(threadRecordPath(dir, 'agents.json'))?.data).toEqual([{ id: 'a1', worktreePath: '/w/a1', branch: 'mousse/agent/a1' }])
    // The trash inventory reads the agent from the database and refuses to lose its worktree.
    await expect(coordinator.trash({ taskId: thread.id, operationId: 'trash-refused' })).rejects.toThrow(/\/w\/a1/)
    threads.mutateThreadData(thread.id, () => ({ agents: [] }))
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
})
