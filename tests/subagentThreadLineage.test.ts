import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ProjectManager } from '../src/mms/data/ProjectManager'
import { backfillSubagentLineage, lineageForChild } from '../src/mms/data/subagentLineage'
import { ThreadDataStore } from '../src/mms/data/ThreadDataStore'
import { ResourceLifecycleCoordinator } from '../src/mms/lifecycle/ResourceLifecycleCoordinator'
import { settleThreadMutationOwnership } from '../src/mms/queue/ThreadExecutionLease'

const homes: string[] = []
afterEach(() => { for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true }) })

function open(home: string) {
  const threads = new ThreadDataStore(new ProjectManager(home), home, { profileId: 'subagents' })
  const coordinator = new ResourceLifecycleCoordinator(threads.lifecycleStore, {
    assertCanTrash: (record) => settleThreadMutationOwnership(record.location),
    drain: async () => undefined,
    settleMutationOwnership: async (record) => settleThreadMutationOwnership(record.location),
    projectIndex: (record) => {
      threads.cancelLifecycleQueue(record, record.operations.at(-1)!.id)
      threads.projectLifecycleIndex(record)
    }
  })
  return { threads, coordinator }
}

function fixture() {
  const home = mkdtempSync(join(tmpdir(), 'mousse-subagent-lineage-')); homes.push(home)
  return { home, ...open(home) }
}

/** A subagent the way `createChildThread` makes one. */
function child(threads: ThreadDataStore, parentId: string, name = 'Child') {
  const parent = threads.getThread(parentId)!
  return threads.createThread(name, undefined, undefined, {
    lineage: lineageForChild(parent),
    ownerThreadId: parentId,
    workspaceBinding: { policy: 'isolated' },
    modelOverride: { instanceId: 'pi:openai', llmProvider: 'openai', model: 'gpt-x' }
  })
}

describe('subagent thread metadata and ownership', () => {
  it('writes lineage, binding and model with the first meta and registers the parent as owner', () => {
    const { threads } = fixture()
    const parent = threads.createThread('Parent')
    const sub = child(threads, parent.id)
    expect(sub).toMatchObject({
      lineage: { parentThreadId: parent.id, rootThreadId: parent.id, relationship: 'subagent' },
      workspaceBinding: { policy: 'isolated' },
      modelOverride: { model: 'gpt-x' }
    })
    expect(threads.getThread(sub.id)).toMatchObject({ lineage: { parentThreadId: parent.id } })
    expect(threads.listAllThreads().find((thread) => thread.id === sub.id)?.lineage?.rootThreadId).toBe(parent.id)
    expect(threads.lifecycleStore.require(sub.id).parentTaskId).toBe(parent.id)
  })

  it('registers an owner that had no lifecycle record yet', () => {
    const { threads } = fixture()
    const parent = threads.createThread('Parent')
    threads.lifecycleStore.forgetCreatedTask(parent.id)
    expect(threads.lifecycleStore.get(parent.id)).toBeUndefined()
    const sub = child(threads, parent.id)
    expect(threads.lifecycleStore.require(parent.id).state).toBe('active')
    expect(threads.lifecycleStore.require(sub.id).parentTaskId).toBe(parent.id)
  })
})

describe('failed creation of a subagent', () => {
  it('refuses a subagent that has messages', () => {
    const { threads } = fixture()
    const parent = threads.createThread('Parent')
    const sub = child(threads, parent.id)
    threads.mutateThreadData(sub.id, () => ({ messages: [{ id: 'm', role: 'user', content: 'hi', timestamp: '2026-01-01T00:00:00Z' }] }))
    expect(() => threads.discardUnusedThread(sub.id)).toThrow(/has messages/)
    expect(threads.lifecycleStore.require(sub.id).parentTaskId).toBe(parent.id)
  })

  it('an unused bot execution thread (no lineage yet) is discarded only by naming the owner that made it', () => {
    const { threads } = fixture()
    const parent = threads.createThread('Parent')
    const other = threads.createThread('Other')
    const sub = threads.ensureExecutionThread('bot:b:act:a:sub:1', 'Bot: Prices', undefined, { parentTaskId: parent.id }, { botOwned: true })
    const dir = threads.getThreadDir(sub.id)
    expect(() => threads.discardUnusedThread(sub.id)).toThrow(/owned by/)
    expect(() => threads.discardUnusedThread(sub.id, { ownedBy: other.id })).toThrow(/owned by/)
    expect(existsSync(dir)).toBe(true)
    threads.discardUnusedThread(sub.id, { ownedBy: parent.id })
    expect(existsSync(dir)).toBe(false)
    expect(threads.lifecycleStore.get(sub.id)).toBeUndefined()
    expect(threads.getThread(sub.id)).toBeUndefined()
  })

  describe('forgetCreatedTask on an owned task', () => {
    it.each([
      ['without naming the owner', undefined],
      ['naming a different owner', { ownedBy: 'someone-else' }]
    ])('refuses %s', (_name, options) => {
      const { threads } = fixture()
      const parent = threads.createThread('Parent')
      const sub = child(threads, parent.id)
      expect(() => threads.lifecycleStore.forgetCreatedTask(sub.id, options)).toThrow(/unused new task/)
      expect(threads.lifecycleStore.get(sub.id)).toBeDefined()
    })

    it('refuses a task that owns others', () => {
      const { threads } = fixture()
      const parent = threads.createThread('Parent')
      const sub = child(threads, parent.id)
      child(threads, sub.id)
      expect(() => threads.lifecycleStore.forgetCreatedTask(sub.id, { ownedBy: parent.id })).toThrow(/owns other tasks/)
    })

    it('still refuses an unowned task when an owner is named', () => {
      const { threads } = fixture()
      const plain = threads.createThread('Plain')
      expect(() => threads.lifecycleStore.forgetCreatedTask(plain.id, { ownedBy: 'x' })).toThrow(/unused new task/)
    })
  })

  describe('crash boundaries', () => {
    it('a subagent created but never committed to the run store is discarded at the next start', () => {
      const f = fixture()
      const parent = f.threads.createThread('Parent')
      const orphan = child(f.threads, parent.id, 'Orphan')
      const committed = child(f.threads, parent.id, 'Committed')
      // The daemon died here: only `committed` ever got its run-store lineage row.
      const restarted = open(f.home).threads
      expect(restarted.discardOrphanedSubagents((id) => id === committed.id)).toEqual([orphan.id])
      expect(restarted.getThread(orphan.id)).toBeUndefined()
      expect(restarted.lifecycleStore.get(orphan.id)).toBeUndefined()
      expect(restarted.getThread(committed.id)).toBeDefined()
      expect(restarted.discardOrphanedSubagents((id) => id === committed.id)).toEqual([])
    })

    it('a discard that died after dropping the registration leaves an unowned empty thread that the next start removes', () => {
      const f = fixture()
      const parent = f.threads.createThread('Parent')
      const sub = child(f.threads, parent.id)
      const dir = f.threads.getThreadDir(sub.id)
      f.threads.lifecycleStore.forgetCreatedTask(sub.id, { ownedBy: parent.id })
      expect(existsSync(dir)).toBe(true)
      const restarted = open(f.home).threads
      expect(restarted.discardOrphanedSubagents(() => false)).toEqual([sub.id])
      expect(existsSync(dir)).toBe(false)
      expect(restarted.getThread(sub.id)).toBeUndefined()
      expect(restarted.listAllThreads().map((thread) => thread.id)).toEqual([parent.id])
    })

    it('a creation that died after registering ownership, before meta.json, is discarded at the next start and does not block the owner', async () => {
      const f = fixture()
      const parent = f.threads.createThread('Parent')
      const sub = child(f.threads, parent.id)
      // The registration and the directory exist; nothing was written into it.
      const dir = f.threads.getThreadDir(sub.id)
      f.threads.quiesceThreadStorage(dir)
      rmSync(join(dir, 'meta.json'))
      rmSync(join(dir, 'thread.db'))
      rmSync(join(dir, 'terminals'), { recursive: true })
      const index = join(f.home, 'threads-index.json')
      writeFileSync(index, JSON.stringify(JSON.parse(readFileSync(index, 'utf8')).filter((entry: { id: string }) => entry.id !== sub.id)))
      expect(f.threads.lifecycleStore.require(sub.id).parentTaskId).toBe(parent.id)

      const restarted = open(f.home)
      expect(restarted.threads.listAllThreads().map((thread) => thread.id)).not.toContain(sub.id)
      expect(restarted.threads.discardOrphanedSubagents(() => false)).toEqual([sub.id])
      expect(existsSync(dir)).toBe(false)
      expect(restarted.threads.lifecycleStore.get(sub.id)).toBeUndefined()
      expect(restarted.threads.discardOrphanedSubagents(() => false)).toEqual([])
      await restarted.coordinator.trash({ taskId: parent.id, operationId: 'trash' })
      await restarted.coordinator.restore({ taskId: parent.id, operationId: 'restore' })
      expect(restarted.threads.getThread(parent.id)?.id).toBe(parent.id)
    })

    it('a creation that died after meta.json, before the standalone index entry, is discarded at the next start', () => {
      const f = fixture()
      const parent = f.threads.createThread('Parent')
      const sub = child(f.threads, parent.id)
      const dir = f.threads.getThreadDir(sub.id)
      const index = join(f.home, 'threads-index.json')
      writeFileSync(index, JSON.stringify(JSON.parse(readFileSync(index, 'utf8')).filter((entry: { id: string }) => entry.id !== sub.id)))
      expect(existsSync(join(dir, 'meta.json'))).toBe(true)

      const restarted = open(f.home).threads
      expect(restarted.discardOrphanedSubagents(() => false)).toEqual([sub.id])
      expect(existsSync(dir)).toBe(false)
      expect(restarted.lifecycleStore.get(sub.id)).toBeUndefined()
      expect(restarted.listAllThreads().map((thread) => thread.id)).toEqual([parent.id])
    })

    it('keeps a metadata-less child that has a run-store row', () => {
      const f = fixture()
      const parent = f.threads.createThread('Parent')
      const sub = child(f.threads, parent.id)
      rmSync(join(f.threads.getThreadDir(sub.id), 'meta.json'))
      expect(open(f.home).threads.discardOrphanedSubagents((id) => id === sub.id)).toEqual([])
      expect(f.threads.lifecycleStore.get(sub.id)).toBeDefined()
    })

    it('leaves the children of a trashed owner alone', async () => {
      const f = fixture()
      const parent = f.threads.createThread('Parent')
      const sub = child(f.threads, parent.id)
      await f.coordinator.trash({ taskId: parent.id, operationId: 'trash' })
      const restarted = open(f.home)
      expect(restarted.threads.discardOrphanedSubagents(() => false)).toEqual([])
      await restarted.coordinator.restore({ taskId: parent.id, operationId: 'restore' })
      expect(restarted.threads.getThread(sub.id)).toBeDefined()
    })

    it('keeps an orphan that has messages and does not throw', () => {
      const f = fixture()
      const parent = f.threads.createThread('Parent')
      const sub = child(f.threads, parent.id)
      f.threads.mutateThreadData(sub.id, () => ({ messages: [{ id: 'm', role: 'user', content: 'hi', timestamp: '2026-01-01T00:00:00Z' }] }))
      expect(open(f.home).threads.discardOrphanedSubagents(() => false)).toEqual([])
      expect(f.threads.getThread(sub.id)).toBeDefined()
    })

    it('ignores threads without lineage', () => {
      const f = fixture()
      f.threads.createThread('Plain')
      expect(open(f.home).threads.discardOrphanedSubagents(() => false)).toEqual([])
    })
  })
})

describe('lineage backfill for children created before thread metadata carried it', () => {
  it('copies the run store lineage into metadata, rooted at the top of the chain, and adopts no ownership', () => {
    const { threads } = fixture()
    const parent = threads.createThread('Parent')
    const first = threads.createThread('First')
    const second = threads.createThread('Second')
    const repaired = backfillSubagentLineage(threads, [
      { threadId: first.id, parentThreadId: parent.id },
      { threadId: second.id, parentThreadId: first.id }
    ])
    expect(repaired.sort()).toEqual([first.id, second.id].sort())
    expect(threads.getThread(first.id)?.lineage).toEqual({ parentThreadId: parent.id, rootThreadId: parent.id, relationship: 'subagent' })
    expect(threads.getThread(second.id)?.lineage).toEqual({ parentThreadId: first.id, rootThreadId: parent.id, relationship: 'subagent' })
    // D7: old children stay unowned and keep their place in the list.
    expect(threads.lifecycleStore.require(first.id).parentTaskId).toBeUndefined()
    expect(threads.getThread(first.id)?.updatedAt).toBe(first.updatedAt)
  })

  it('is idempotent', () => {
    const { threads } = fixture()
    const parent = threads.createThread('Parent')
    const old = threads.createThread('Old')
    const rows = [{ threadId: old.id, parentThreadId: parent.id }]
    expect(backfillSubagentLineage(threads, rows)).toEqual([old.id])
    expect(backfillSubagentLineage(threads, rows)).toEqual([])
    expect(threads.getThread(old.id)?.lineage?.parentThreadId).toBe(parent.id)
  })

  it('terminates on a cycle in the run store rows', () => {
    const { threads } = fixture()
    const a = threads.createThread('A')
    const b = threads.createThread('B')
    expect(() => backfillSubagentLineage(threads, [
      { threadId: a.id, parentThreadId: b.id },
      { threadId: b.id, parentThreadId: a.id }
    ])).not.toThrow()
  })
})
