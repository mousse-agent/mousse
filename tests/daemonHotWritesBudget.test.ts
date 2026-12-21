import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const fsyncCalls = vi.hoisted(() => ({ count: 0 }))
const asyncWriteGate = vi.hoisted(() => ({
  syncGate: null as { entered: () => void; wait: Promise<void> } | null,
  renameGate: null as { entered: () => void; wait: Promise<void> } | null
}))

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  return {
    ...actual,
    fsyncSync: (...args: Parameters<typeof actual.fsyncSync>) => {
      fsyncCalls.count += 1
      return actual.fsyncSync(...args)
    }
  }
})

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...actual,
    open: async (...args: Parameters<typeof actual.open>) => {
      const handle = await actual.open(...args)
      const path = String(args[0])
      if (asyncWriteGate.syncGate && path.includes('threads-index.json')) {
        const origSync = handle.sync.bind(handle)
        handle.sync = async () => {
          await origSync()
          const gate = asyncWriteGate.syncGate
          if (gate) {
            asyncWriteGate.syncGate = null
            gate.entered()
            await gate.wait
          }
        }
      }
      return handle
    },
    rename: async (...args: Parameters<typeof actual.rename>) => {
      const target = String(args[1])
      if (asyncWriteGate.renameGate && target.endsWith('threads-index.json')) {
        const gate = asyncWriteGate.renameGate
        asyncWriteGate.renameGate = null
        gate.entered()
        await gate.wait
      }
      return actual.rename(...args)
    }
  }
})

vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>()
  return {
    ...actual,
    fsyncSync: (...args: Parameters<typeof actual.fsyncSync>) => {
      fsyncCalls.count += 1
      return actual.fsyncSync(...args)
    }
  }
})

import { ProjectManager } from '../src/mms/data/ProjectManager'
import { ThreadDataStore } from '../src/mms/data/ThreadDataStore'
import { ResourceLifecycleStore } from '../src/mms/lifecycle/ResourceLifecycleStore'
import { readTickerHeartbeat, recordTickerHeartbeat } from '../src/mms/scheduled/ScheduledJobStore'

describe('daemon hot writes budget', () => {
  let root: string
  let previousHome: string | undefined

  beforeEach(() => {
    fsyncCalls.count = 0
    asyncWriteGate.syncGate = null
    asyncWriteGate.renameGate = null
    previousHome = process.env.MOUSSE_HOME
    root = mkdtempSync(join(tmpdir(), 'mousse-hot-writes-'))
    process.env.MOUSSE_HOME = root
  })

  afterEach(() => {
    if (previousHome === undefined) delete process.env.MOUSSE_HOME
    else process.env.MOUSSE_HOME = previousHome
    rmSync(root, { recursive: true, force: true })
  })

  it('recordTickerHeartbeat writes atomically without fsyncSync on the main thread', () => {
    const at = new Date('2026-12-21T12:00:00.000Z')
    fsyncCalls.count = 0
    recordTickerHeartbeat(true, root, at)
    expect(fsyncCalls.count).toBe(0)
    const read = readTickerHeartbeat(root)
    expect(read.heartbeatAt).toBe(at.toISOString())
    expect(read.successAt).toBe(at.toISOString())
  })

  it('writeLocationIndexes avoids fsyncSync while keeping the routing index visible immediately', () => {
    const store = new ResourceLifecycleStore({ profileId: 'test-profile', profileHome: root })
    const threadDir = join(root, 'thread-data', 'standalone', 'task-1')
    // Seed a task location so registerTask writes both location index and authoritative record.
    store.initialize()
    fsyncCalls.count = 0
    const record = store.registerTask({ taskId: 'task-1', location: threadDir, creating: true })
    expect(record.taskId).toBe('task-1')
    // Only the authoritative task record fsyncs (2 calls: file + dir), NOT the location index (would be 4).
    // Before the fix, registerTask ran atomicWriteJsonSync for both location index and record (4+ fsyncSync calls).
    expect(fsyncCalls.count).toBeLessThanOrEqual(2)
    expect(store.findByLocation(threadDir)?.taskId).toBe('task-1')
  })

  it('debounced standalone threads-index.json flush performs zero main-thread fsyncSync calls', async () => {
    const projects = new ProjectManager(root)
    const threads = new ThreadDataStore(projects, root)
    projects.setThreadStore(threads)
    const created = threads.createThread('Alpha')
    // Seed a realistic index file size (775 threads) via updates.
    threads.setThreadArchived(created.id, true)
    fsyncCalls.count = 0
    const flushAsync = (threads as unknown as { flushStandaloneIndexAsync?: () => Promise<void> }).flushStandaloneIndexAsync
    if (flushAsync) {
      await flushAsync.call(threads)
    } else {
      threads.flushStandaloneIndex()
    }
    expect(fsyncCalls.count).toBe(0)
    const indexPath = join(root, 'threads-index.json')
    expect(existsSync(indexPath)).toBe(true)
    const disk = JSON.parse(readFileSync(indexPath, 'utf8')) as Array<{ id: string; archivedAt?: string }>
    expect(disk.find((entry) => entry.id === created.id)?.archivedAt).toBeTruthy()
  })

  it('keeps a thread created while an async standalone index flush is in flight', async () => {
    const projects = new ProjectManager(root)
    const threads = new ThreadDataStore(projects, root)
    projects.setThreadStore(threads)
    const first = threads.createThread('First')
    threads.setThreadArchived(first.id, true)
    const flushAsync = (threads as unknown as { flushStandaloneIndexAsync?: () => Promise<void> }).flushStandaloneIndexAsync
    expect(typeof flushAsync).toBe('function')
    const inFlight = flushAsync!.call(threads)
    // Structural write (createThread) runs synchronously while the async flush is in flight.
    const second = threads.createThread('Second')
    await inFlight
    // Wait a tick for any follow-up reconcile flush triggered by the generation bump.
    await new Promise((resolve) => setTimeout(resolve, 25))
    const disk = JSON.parse(readFileSync(join(root, 'threads-index.json'), 'utf8')) as Array<{ id: string }>
    const ids = disk.map((entry) => entry.id)
    expect(ids).toContain(first.id)
    expect(ids).toContain(second.id)
  })

  it('never lets a stale async flush overwrite newer creates or leave a stale file on quit', async () => {
    const projects = new ProjectManager(root)
    const threads = new ThreadDataStore(projects, root)
    projects.setThreadStore(threads)
    const first = threads.createThread('First')
    threads.setThreadArchived(first.id, true)

    let release!: () => void
    let markEntered!: () => void
    const entered = new Promise<void>((r) => { markEntered = r })
    const wait = new Promise<void>((r) => { release = r })
    // Unfixed code hits renameGate; fixed code hits syncGate before checking generation + renameSync.
    asyncWriteGate.renameGate = { entered: markEntered, wait }
    asyncWriteGate.syncGate = { entered: markEntered, wait }

    const flushAsync = (threads as unknown as { flushStandaloneIndexAsync: () => Promise<void> }).flushStandaloneIndexAsync
    const inFlight = flushAsync.call(threads)
    await entered

    const second = threads.createThread('Second')
    release()
    await inFlight

    // Immediately after the stale flush resolves (e.g. quitting before any follow-up timer), disk must keep both.
    const diskNow = JSON.parse(readFileSync(join(root, 'threads-index.json'), 'utf8')) as Array<{ id: string }>
    expect(diskNow.map((e) => e.id)).toContain(first.id)
    expect(diskNow.map((e) => e.id)).toContain(second.id)

    // A third create + explicit sync flush must also keep all three.
    const third = threads.createThread('Third')
    threads.flushStandaloneIndex()
    const diskAfter = JSON.parse(readFileSync(join(root, 'threads-index.json'), 'utf8')) as Array<{ id: string }>
    expect(diskAfter.map((e) => e.id)).toEqual(expect.arrayContaining([first.id, second.id, third.id]))
  })

  it('keeps concurrent metadata edits when an earlier async flush finishes', async () => {
    const projects = new ProjectManager(root)
    const threads = new ThreadDataStore(projects, root)
    projects.setThreadStore(threads)
    const first = threads.createThread('First')
    const second = threads.createThread('Second')

    threads.setThreadArchived(first.id, true)
    let release!: () => void
    let markEntered!: () => void
    const entered = new Promise<void>((r) => { markEntered = r })
    const wait = new Promise<void>((r) => { release = r })
    asyncWriteGate.renameGate = { entered: markEntered, wait }
    asyncWriteGate.syncGate = { entered: markEntered, wait }

    const flushAsync = (threads as unknown as { flushStandaloneIndexAsync: () => Promise<void> }).flushStandaloneIndexAsync
    const inFlight = flushAsync.call(threads)
    await entered

    // Second metadata edit arrives while the first async flush is in flight.
    threads.setThreadArchived(second.id, true)
    release()
    await inFlight
    // Drain the follow-up flush triggered in `.finally()`.
    while ((threads as unknown as { standaloneIndexWriteInFlight: Promise<void> | null }).standaloneIndexWriteInFlight) {
      await (threads as unknown as { standaloneIndexWriteInFlight: Promise<void> | null }).standaloneIndexWriteInFlight
    }
    await flushAsync.call(threads)

    const disk = JSON.parse(readFileSync(join(root, 'threads-index.json'), 'utf8')) as Array<{ id: string; archivedAt?: string }>
    expect(disk.find((e) => e.id === first.id)?.archivedAt).toBeTruthy()
    expect(disk.find((e) => e.id === second.id)?.archivedAt).toBeTruthy()
  })

  it('repairs a missing single location-index file on reopen when the task record survives', () => {
    const store = new ResourceLifecycleStore({ profileId: 'test-profile', profileHome: root })
    const threadDir = join(root, 'thread-data', 'standalone', 'task-survive')
    store.initialize()
    store.registerTask({ taskId: 'task-survive', location: threadDir, creating: true })

    // Simulate power loss dropping one non-fsynced route file while locations/ and tasks/ survive.
    const locationsDir = join(root, 'lifecycle', 'locations')
    const files = readdirSync(locationsDir).filter((f) => f.endsWith('.json'))
    expect(files.length).toBeGreaterThan(0)
    unlinkSync(join(locationsDir, files[0]!))

    const reopened = new ResourceLifecycleStore({ profileId: 'test-profile', profileHome: root })
    expect(reopened.findByLocation(threadDir)?.taskId).toBe('task-survive')
    expect(() => reopened.assertPathAdmission(threadDir, 'write')).not.toThrow()
  })
})
