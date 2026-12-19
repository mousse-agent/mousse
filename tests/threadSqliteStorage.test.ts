import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ProjectManager } from '../src/mms/data/ProjectManager'
import { ThreadDataStore } from '../src/mms/data/ThreadDataStore'
import { ResourceLifecycleCoordinator } from '../src/mms/lifecycle/ResourceLifecycleCoordinator'
import { settleThreadMutationOwnership } from '../src/mms/queue/ThreadExecutionLease'
import { ARTIFACT_MARKERS, lifecycleRecordReads, readThreadLifecycleRecords, readThreadLifecycleRecordsSync, readThreadRecordSync, threadRecordPath } from '../src/mms/data/threadRecords'
import { existingThreadDbClient, sharedThreadDbClient, threadDbWriteCount } from '../src/mms/data/threadDb/threadDbClient'
import { getExternalResourceClaims, getExternalResourceClaimsFromFacts } from '../src/mms/lifecycle/LifecycleClaims'
import { buildResourceInventory, buildResourceInventoryFromFacts, OwnershipFacts } from '../src/mms/lifecycle/ResourceInventory'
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
describe('lifecycle records read off the event loop', () => {
  /** The thread database reads by worker: `sync` waits on the write worker, `async` runs on the read worker. */
  function countReads() {
    const client = sharedThreadDbClient()
    const reads = { sync: 0, async: 0 }
    const callSync = client.callSync.bind(client)
    const call = client.call.bind(client)
    vi.spyOn(client, 'callSync').mockImplementation(((op: string, ...args: unknown[]) => {
      if (op === 'readLifecycleRecords') reads.sync++
      return (callSync as (op: string, ...args: unknown[]) => unknown)(op, ...args)
    }) as typeof client.callSync)
    vi.spyOn(client, 'call').mockImplementation(((op: string, ...args: unknown[]) => {
      if (op === 'readLifecycleRecords') reads.async++
      return (call as (op: string, ...args: unknown[]) => Promise<unknown>)(op, ...args)
    }) as typeof client.call)
    return reads
  }

  const agentIds = (data: unknown) => (data as Array<{ id: string }>).map((agent) => agent.id)
  const sessionsOf = (claims: Array<{ kind: string; identity: string }>) => claims.filter((claim) => claim.kind === 'agent-session').map((claim) => claim.identity).sort()
  const comparable = (inventory: { sources: unknown; resources: unknown; blockers: unknown }) => ({ sources: inventory.sources, resources: inventory.resources, blockers: inventory.blockers })

  function profile(count: number) {
    const { threads } = open(home())
    const ids = Array.from({ length: count }, (_, i) => {
      const thread = threads.createThread(`Owner ${i}`, undefined, undefined, { started: true })
      threads.mutateThreadData(thread.id, () => ({ agents: [{ id: `a${i}`, status: 'done' } as never] }))
      return thread.id
    })
    return { threads, store: threads.lifecycleStore, ids }
  }

  it('claims what the pass that may not wait claims, without waiting on the write worker, and sees a write made between passes', async () => {
    const { threads, store, ids } = profile(3)
    const reads = countReads()
    // A thread's own inventory, its database not read before.
    const ownFacts = new OwnershipFacts()
    const inventory = await buildResourceInventory(store, store.require(ids[0]!), {}, ownFacts)
    expect(reads).toEqual({ sync: 0, async: 1 })
    expect(comparable(inventory)).toEqual(comparable(buildResourceInventoryFromFacts(store, store.require(ids[0]!), ownFacts)))
    const facts = new OwnershipFacts()
    const claims = await getExternalResourceClaims(store, new Set(), facts)
    expect(reads).toEqual({ sync: 0, async: 3 })
    expect(sessionsOf(claims)).toEqual(ids.map((id, i) => `${id}/a${i}`).sort())
    expect(getExternalResourceClaimsFromFacts(store, new Set(), facts)).toEqual(claims)
    // A new agent: a pass that missed it could let cleanup remove what it uses.
    threads.mutateThreadData(ids[1]!, () => ({ agents: [{ id: 'a1', status: 'done' } as never, { id: 'b1', status: 'done' } as never] }))
    const again = await getExternalResourceClaims(store, new Set(), facts)
    expect(sessionsOf(again)).toContain(`${ids[1]}/b1`)
    expect(reads).toEqual({ sync: 0, async: 4 })
  })

  it('reads again a database written while its read was on its way, and keeps only what it holds now', async () => {
    const { threads, ids } = profile(1)
    const dir = threads.getThreadDir(ids[0]!)
    const client = sharedThreadDbClient()
    const call = client.call.bind(client)
    let written = false
    vi.spyOn(client, 'call').mockImplementation((async (op: string, ...args: unknown[]) => {
      const answer = await (call as (op: string, ...args: unknown[]) => Promise<unknown>)(op, ...args)
      if (op === 'readLifecycleRecords' && !written) {
        written = true
        threads.mutateThreadData(ids[0]!, () => ({ agents: [{ id: 'a0', status: 'done' } as never, { id: 'late', status: 'done' } as never] }))
      }
      return answer
    }) as typeof client.call)
    const callSync = vi.spyOn(client, 'callSync')
    expect(agentIds((await readThreadLifecycleRecords(dir)).agents?.data)).toEqual(['a0', 'late'])
    expect(written).toBe(true)
    // What was kept is the second read's: the next read takes it, without a database read.
    const before = lifecycleRecordReads.count
    expect(agentIds(readThreadLifecycleRecordsSync(dir).agents?.data)).toEqual(['a0', 'late'])
    expect(lifecycleRecordReads.count).toBe(before)
    expect(callSync.mock.calls.filter(([op]) => op === 'readLifecycleRecords')).toHaveLength(0)
  })

  it('waits for a save of the thread sent and not yet committed, so it never keeps what the save replaces', async () => {
    const { threads, ids } = profile(1)
    const dir = threads.getThreadDir(ids[0]!)
    const client = sharedThreadDbClient()
    // A read worker answers from the file as it is when the read is asked, which may be before the write worker commits.
    vi.spyOn(client, 'call').mockImplementation((async (op: string, dirArg: string, markers: string[]) => {
      if (op !== 'readLifecycleRecords') throw new Error(`unexpected ${op}`)
      return new ThreadDbEngine({ idleCloseMs: 0 }).readLifecycleRecords(dirArg, markers)
    }) as unknown as typeof client.call)
    const callSync = vi.spyOn(client, 'callSync')
    const writes = threadDbWriteCount(dir)
    const saving = threads.mutateThreadDataInBackground(ids[0]!, () => ({ agents: [{ id: 'a0', status: 'done' } as never, { id: 'streamed', status: 'done' } as never] }))
    // The save is sent (counted) and its write not yet made.
    while (threadDbWriteCount(dir) === writes) await new Promise<void>((resume) => setImmediate(resume))
    expect(new ThreadDbEngine({ idleCloseMs: 0 }).readLifecycleRecords(dir, ARTIFACT_MARKERS).agents).toHaveLength(1)
    expect(agentIds((await readThreadLifecycleRecords(dir)).agents?.data)).toEqual(['a0', 'streamed'])
    // Read after the save, not by falling back to the write worker, which would take the save's answer first.
    expect(callSync.mock.calls.filter(([op]) => op === 'readLifecycleRecords')).toHaveLength(0)
    await saving
    expect(agentIds(readThreadLifecycleRecordsSync(dir).agents?.data)).toEqual(['a0', 'streamed'])
  })

  it('refuses a database that is a link as the pass that may not wait does, without reading it', async () => {
    const { threads, store, ids } = profile(1)
    const dir = threads.getThreadDir(ids[0]!)
    threads.quiesceAllThreadStorage()
    const moved = join(home(), 'elsewhere.db')
    renameSync(join(dir, 'thread.db'), moved)
    for (const suffix of ['-wal', '-shm']) rmSync(join(dir, `thread.db${suffix}`), { force: true })
    symlinkSync(moved, join(dir, 'thread.db'))
    const reads = countReads()
    await expect(readThreadLifecycleRecords(dir)).rejects.toThrow('Thread database is not a regular file')
    const facts = new OwnershipFacts()
    const inventory = await buildResourceInventory(store, store.require(ids[0]!), {}, facts)
    expect(inventory.blockers).toEqual(expect.arrayContaining([expect.stringMatching(/thread\.db#agents\.json: Lifecycle path is a link/)]))
    expect(comparable(inventory)).toEqual(comparable(buildResourceInventoryFromFacts(store, store.require(ids[0]!), facts)))
    expect(reads).toEqual({ sync: 0, async: 0 })
  })

  // Where the thread folder's link points once it is swapped mid-read: each must refuse, not read through the link.
  it.each([
    // The database stays the same file, so its own lstat and stamp still match the read.
    { swappedTo: 'itself, database and all', blocker: /thread\.db#agents\.json: Lifecycle path is a link/, target: (dir: string) => `${dir}-real` },
    // No database there, so the records are read as JSON files: the folders checked before the wait are checked again.
    { swappedTo: 'a folder of JSON records without a database', blocker: /\/agents\.json: Lifecycle path is a link/, target: (dir: string) => {
      mkdirSync(`${dir}-legacy`)
      writeFileSync(join(`${dir}-legacy`, 'agents.json'), JSON.stringify([{ id: 'linked', status: 'done' }]))
      return `${dir}-legacy`
    } },
  ])('refuses a thread folder swapped for a link to $swappedTo while its records were read', async ({ blocker, target }) => {
    const { store, ids } = profile(1)
    const dir = store.require(ids[0]!).location
    const client = sharedThreadDbClient()
    const call = client.call.bind(client)
    vi.spyOn(client, 'call').mockImplementation((async (op: string, ...args: unknown[]) => {
      const answer = await (call as (op: string, ...args: unknown[]) => Promise<unknown>)(op, ...args)
      if (op === 'readLifecycleRecords') {
        renameSync(dir, `${dir}-real`)
        symlinkSync(target(dir), dir)
      }
      return answer
    }) as typeof client.call)
    const callSync = vi.spyOn(client, 'callSync')
    const inventory = await buildResourceInventory(store, store.require(ids[0]!), {})
    expect(inventory.blockers).toEqual(expect.arrayContaining([expect.stringMatching(blocker)]))
    expect(inventory.resources.filter((resource) => resource.kind === 'agent-session')).toEqual([])
    expect(callSync.mock.calls.filter(([op]) => op === 'readLifecycleRecords')).toHaveLength(0)
  })

  it('reports a record that is not JSON as the pass that may not wait does, without waiting on the write worker', async () => {
    const { threads, store, ids } = profile(1)
    const dir = threads.getThreadDir(ids[0]!)
    threads.quiesceAllThreadStorage()
    const db = new DatabaseSync(join(dir, 'thread.db'))
    db.prepare("UPDATE state SET payload = '{' WHERE key = 'agents'").run()
    db.close()
    const reads = countReads()
    const facts = new OwnershipFacts()
    const inventory = await buildResourceInventory(store, store.require(ids[0]!), {}, facts)
    expect(reads).toEqual({ sync: 0, async: 1 })
    expect(inventory.blockers).toEqual(expect.arrayContaining([expect.stringMatching(/thread\.db#agents\.json: .*JSON/)]))
    expect(comparable(inventory)).toEqual(comparable(buildResourceInventoryFromFacts(store, store.require(ids[0]!), facts)))
  })
})
