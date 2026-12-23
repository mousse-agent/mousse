import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ProjectManager } from '../src/mms/data/ProjectManager'
import { ThreadDataStore } from '../src/mms/data/ThreadDataStore'
import { ThreadJournal } from '../src/mms/data/ThreadJournal'
import { ResourceLifecycleCoordinator } from '../src/mms/lifecycle/ResourceLifecycleCoordinator'
import { captureThreadLifecyclePath } from '../src/mms/queue/ThreadLifecycleAdmission'
import { settleThreadMutationOwnership } from '../src/mms/queue/ThreadExecutionLease'
import { archived } from './support/archived'

const homes: string[] = []
afterEach(() => { for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true }) })

function open(home: string) {
  const threads = new ThreadDataStore(new ProjectManager(home), home, { profileId: 'integration' })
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
  const home = mkdtempSync(join(tmpdir(), 'mousse-lifecycle-integration-')); homes.push(home)
  return { home, ...open(home) }
}

describe('managed thread lifecycle integration', () => {
  it('rejects deterministic execution-thread recreation after restart, then restores its original data', async () => {
    const f = fixture()
    const thread = f.threads.ensureExecutionThread('scheduled-key', 'Scheduled')
    const path = f.threads.getThreadDir(thread.id)
    f.threads.mutateThreadData(thread.id, () => ({ messages: [{ id: 'saved', role: 'user', content: 'original message', timestamp: '2026-01-01T00:00:00Z' }] }))
    const before = f.threads.loadThreadData(thread.id)
    await f.coordinator.trash({ taskId: thread.id, operationId: 'trash' })
    const restarted = open(f.home)
    expect(() => restarted.threads.ensureExecutionThread('scheduled-key', 'Must not recreate')).toThrow()
    expect(existsSync(path)).toBe(false)
    await restarted.coordinator.restore({ taskId: thread.id, operationId: 'restore' })
    expect(restarted.threads.loadThreadData(thread.id)).toEqual(before)
  })

  it('fences a cached journal writer across a complete trash/restore cycle', async () => {
    const f = fixture(), thread = f.threads.createThread('Cached writers')
    const path = f.threads.getThreadDir(thread.id)
    const journal = new ThreadJournal(path)
    await f.coordinator.trash({ taskId: thread.id, operationId: 'trash' })
    await f.coordinator.restore({ taskId: thread.id, operationId: 'restore' })
    expect(() => journal.append({ operationId: 'stale', operationType: 'test', state: 'planned' })).toThrow(/generation|changed/i)
  })

  it('invalidates a captured child admission when only its parent moves', async () => {
    const f = fixture(), parent = f.threads.createThread('Parent')
    const child = f.threads.ensureExecutionThread('child-key', 'Child', undefined, { parentTaskId: parent.id })
    const assertCurrent = captureThreadLifecyclePath(f.threads.getThreadDir(child.id))
    await f.coordinator.trash({ taskId: parent.id, operationId: 'trash' })
    expect(() => f.threads.assertThreadAdmission(child.id)).toThrow()
    expect(open(f.home).threads.listAllThreads()).toHaveLength(0)
    await f.coordinator.restore({ taskId: parent.id, operationId: 'restore' })
    expect(assertCurrent).toThrow(/ancestor|generation|changed/i)
    expect(() => f.threads.assertThreadAdmission(child.id)).not.toThrow()
  })
})
