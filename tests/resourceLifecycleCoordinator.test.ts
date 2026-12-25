import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { readFile as readRecord } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { releaseExecutionLeaseHandle, tryAcquireExecutionLease } from '../src/mms/queue/ThreadExecutionLease'
import { ResourceLifecycleStore } from '../src/mms/lifecycle/ResourceLifecycleStore'
import { ResourceLifecycleCoordinator, type ResourceLifecycleHooks } from '../src/mms/lifecycle/ResourceLifecycleCoordinator'
import { registerThreadLifecycleGate } from '../src/mms/queue/ThreadLifecycleAdmission'
import { atomicWriteJsonSync } from '../src/mms/data/AtomicFs'
import { ThreadJournal } from '../src/mms/data/ThreadJournal'

vi.mock('node:fs/promises', async (load) => {
  const actual = await load<typeof import('node:fs/promises')>()
  return { ...actual, readFile: vi.fn(actual.readFile) }
})

const homes: string[] = []
afterEach(() => { for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true }) })
function fixture(hooks: Partial<ResourceLifecycleHooks> = {}) {
  const home = mkdtempSync(join(tmpdir(), 'resource-coordinator-')); homes.push(home)
  const location = join(home, 'thread-data', 'standalone', 'task')
  const store = new ResourceLifecycleStore({ profileId: 'p', profileHome: home })
  registerThreadLifecycleGate(home, store)
  store.registerTask({ taskId: 'task', location, creating: true })
  mkdirSync(location, { recursive: true })
  atomicWriteJsonSync(join(location, 'meta.json'), { id: 'task' })
  atomicWriteJsonSync(join(location, 'messages.json'), [{ content: 'preserve conversation' }])
  const coordinator = new ResourceLifecycleCoordinator(store, { drain: async () => {}, settleMutationOwnership: async () => {}, projectIndex: () => {}, ...hooks })
  return { home, location, store, coordinator }
}

describe('reversible lifecycle moves and recovery', () => {
  it('preserves data, makes exact requests idempotent and rejects stale requests', async () => {
    const { location, store, coordinator } = fixture()
    const bytes = readFileSync(join(location, 'messages.json'))
    const admission = store.captureAdmission('task')
    const trashed = await coordinator.trash({ taskId: 'task', operationId: 'delete', expectedGeneration: 1 })
    expect(trashed.state).toBe('trashed'); expect(trashed.generation).toBe(2)
    expect(readFileSync(join(trashed.location, 'messages.json'))).toEqual(bytes)
    expect((await coordinator.trash({ taskId: 'task', operationId: 'delete', expectedGeneration: 1 })).generation).toBe(2)
    await expect(coordinator.restore({ taskId: 'task', operationId: 'delete' })).rejects.toThrow('different input')
    await expect(coordinator.restore({ taskId: 'task', operationId: 'restore', expectedGeneration: 1 })).rejects.toThrow('generation')
    const restored = await coordinator.restore({ taskId: 'task', operationId: 'restore', expectedGeneration: 2 })
    expect(restored.location).toBe(location); expect(restored.state).toBe('active'); expect(restored.generation).toBe(3)
    expect(readFileSync(join(location, 'messages.json'))).toEqual(bytes)
    expect(() => store.assertAdmission(admission)).toThrow('generation')
    const originalResult = coordinator.getOperationResult('task', 'delete')
    const recordBytes = readFileSync(store.recordPath('task'))
    expect((await coordinator.trash({ taskId: 'task', operationId: 'delete', expectedGeneration: 1 })).state).toBe('active')
    expect(coordinator.getOperationResult('task', 'delete')).toEqual(originalResult)
    expect(originalResult).toMatchObject({ kind: 'trash', state: 'trashed', generation: 2 })
    expect(readFileSync(store.recordPath('task'))).toEqual(recordBytes)
  })

  it('rejects busy preflight without fencing existing writers or changing generation', async () => {
    const { location, store, coordinator } = fixture({ assertCanTrash: () => { throw new Error('active execution') } })
    const admission = store.captureAdmission('task')
    await expect(coordinator.trash({ taskId: 'task', operationId: 'busy' })).rejects.toThrow('active execution')
    store.withAdmission(admission, 'write', () => atomicWriteJsonSync(join(location, 'completion.json'), { persisted: true }))
    expect(store.require('task').generation).toBe(1)
    expect(store.require('task').operations).toEqual([])
  })

  it('does not move a thread something still holds, or clear thread data on a failed move', async () => {
    const { location, store, coordinator } = fixture()
    atomicWriteJsonSync(join(location, 'messages.json'), [{ id: 'user-input' }])
    const lease = tryAcquireExecutionLease(location)!
    await expect(coordinator.trash({ taskId: 'task', operationId: 'move' })).rejects.toThrow('still holds the thread')
    expect(existsSync(location)).toBe(true)
    expect(JSON.parse(readFileSync(join(location, 'messages.json'), 'utf8'))).toEqual([{ id: 'user-input' }])
    expect(store.require('task').operations.at(-1)?.phase).toBe('drained')
    releaseExecutionLeaseHandle(lease)
    expect((await coordinator.recover('task')).state).toBe('trashed')
  })

  // Windows refuses to move a folder with an open file in it, and the move holds the event loop that would close them.
  it('moves a thread whose journal is being read ahead, once that read has ended', async () => {
    let finish = () => {}
    const held = new Promise<void>((resolve) => { finish = resolve })
    const { readFile } = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
    const { location, coordinator } = fixture({
      onPhase: async (_record, phase) => {
        if (phase !== 'move-prepared') return
        void new ThreadJournal(location, { readOnly: true }).readAhead()
        await vi.waitFor(() => expect(readRecord).toHaveBeenCalled())
      }
    })
    mkdirSync(join(location, 'journal'))
    writeFileSync(join(location, 'journal', `${'1'.padStart(16, '0')}.json`), JSON.stringify({ schemaVersion: 1, sequence: 1, operationId: 'op', operationType: 'fixture', state: 'completed', createdAt: '2026-01-01T00:00:00.000Z' }))
    vi.mocked(readRecord).mockImplementationOnce((async (path: string) => { await held; return readFile(path, 'utf8') }) as unknown as typeof readRecord)
    const moving = coordinator.trash({ taskId: 'task', operationId: 'delete' })
    await vi.waitFor(() => expect(readRecord).toHaveBeenCalled())
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(existsSync(location)).toBe(true)
    finish()
    const trashed = await moving
    expect(trashed.state).toBe('trashed')
    expect(existsSync(location)).toBe(false)
    expect(new ThreadJournal(trashed.location, { readOnly: true }).list()).toHaveLength(1)
  })

  it('recovers a rename completed before mapping publication without recreating the old path', async () => {
    const { location, store, coordinator } = fixture({ onPhase: (_record, phase) => { if (phase === 'move-prepared') throw new Error('simulated exit') } })
    await expect(coordinator.trash({ taskId: 'task', operationId: 'move' })).rejects.toThrow('simulated exit')
    const intent = store.require('task').operations.at(-1)!
    mkdirSync(join(store.profileHome, 'trash', 'threads'), { recursive: true })
    renameSync(intent.from, intent.to)
    const restarted = new ResourceLifecycleStore({ profileId: 'p', profileHome: store.profileHome })
    let settled = false, projected = false
    const recovery = new ResourceLifecycleCoordinator(restarted, { drain: async () => {}, settleMutationOwnership: async () => { settled = true }, projectIndex: () => { projected = true } })
    expect((await recovery.recover('task')).state).toBe('trashed')
    expect(settled).toBe(false); expect(projected).toBe(true); expect(existsSync(location)).toBe(false)
  })

  it('holds the fence across failed index projection and restores idle using only the internal write permit', async () => {
    const { location, store, coordinator } = fixture()
    await coordinator.trash({ taskId: 'task', operationId: 'trash' })
    let attempts = 0
    const restore = new ResourceLifecycleCoordinator(store, { drain: async () => {}, settleMutationOwnership: async () => {}, projectIndex: (record) => {
      atomicWriteJsonSync(join(record.location, 'messages.json'), [])
      expect(() => store.withPathAdmission(record.location, 'execution', () => undefined)).toThrow('fenced')
      if (++attempts === 1) throw new Error('index interrupted')
    } })
    await expect(restore.restore({ taskId: 'task', operationId: 'restore' })).rejects.toThrow('index interrupted')
    expect(store.require('task').state).toBe('restore-moving')
    expect(() => atomicWriteJsonSync(join(location, 'late.json'), {})).toThrow('fenced')
    expect((await restore.recover('task')).state).toBe('active')
    expect(JSON.parse(readFileSync(join(location, 'messages.json'), 'utf8'))).toEqual([])
  })

  it('rejects concurrent lifecycle operations during drain without holding the stable gate', async () => {
    let release!: () => void
    const draining = new Promise<void>((resolve) => { release = resolve })
    const { store, coordinator } = fixture({ drain: () => draining })
    const pending = coordinator.trash({ taskId: 'task', operationId: 'first' })
    expect(store.withGate('task', () => true)).toBe(true)
    const other = new ResourceLifecycleCoordinator(store, { drain: async () => {}, settleMutationOwnership: async () => {}, projectIndex: () => {} })
    await expect(other.trash({ taskId: 'task', operationId: 'first' })).rejects.toThrow('running')
    await expect(other.restore({ taskId: 'task', operationId: 'second' })).rejects.toThrow('Cannot restore')
    release(); expect((await pending).state).toBe('trashed')
  })
})
