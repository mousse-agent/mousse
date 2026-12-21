import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const fsyncCalls = vi.hoisted(() => ({ count: 0 }))
/** How many coming synchronous renames onto `threads-index.json` fail with EIO. */
const syncIndexRenameFailures = vi.hoisted(() => ({ left: 0 }))
const asyncWriteGate = vi.hoisted(() => ({
  syncGate: null as { entered: () => void; wait: Promise<void> } | null,
  renameGate: null as { entered: () => void; wait: Promise<void> } | null,
  /** Holds the parent-directory fsync that follows the rename, for the folder named in `dir`. */
  dirSyncGate: null as { dir: string; entered: () => void; wait: Promise<void> } | null
}))

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  return {
    ...actual,
    renameSync: (...args: Parameters<typeof actual.renameSync>) => {
      if (syncIndexRenameFailures.left > 0 && String(args[1]).endsWith('threads-index.json')) {
        syncIndexRenameFailures.left -= 1
        throw Object.assign(new Error('EIO: injected rename failure'), { code: 'EIO' })
      }
      return actual.renameSync(...args)
    },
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
      const dirGate = asyncWriteGate.dirSyncGate
      if (dirGate && path === dirGate.dir) {
        const origSync = handle.sync.bind(handle)
        handle.sync = async () => {
          if (asyncWriteGate.dirSyncGate === dirGate) {
            asyncWriteGate.dirSyncGate = null
            dirGate.entered()
            await dirGate.wait
          }
          return origSync()
        }
      }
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
    renameSync: (...args: Parameters<typeof actual.renameSync>) => {
      if (syncIndexRenameFailures.left > 0 && String(args[1]).endsWith('threads-index.json')) {
        syncIndexRenameFailures.left -= 1
        throw Object.assign(new Error('EIO: injected rename failure'), { code: 'EIO' })
      }
      return actual.renameSync(...args)
    },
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

/** Waits for the index flush on its way, and any follow-up it starts, to finish. */
async function drainIndexWrites(threads: ThreadDataStore): Promise<void> {
  const writer = (threads as unknown as { indexWriter: { writeInFlight: Promise<void> | null } }).indexWriter
  while (writer.writeInFlight) await writer.writeInFlight
}

describe('daemon hot writes budget', () => {
  let root: string
  let previousHome: string | undefined

  beforeEach(() => {
    fsyncCalls.count = 0
    asyncWriteGate.syncGate = null
    asyncWriteGate.renameGate = null
    asyncWriteGate.dirSyncGate = null
    syncIndexRenameFailures.left = 0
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

  it('the debounced threads-index.json flush its timer starts runs off the main thread', async () => {
    const projects = new ProjectManager(root)
    const threads = new ThreadDataStore(projects, root)
    projects.setThreadStore(threads)
    const created = threads.createThread('Alpha')
    let markSynced!: () => void
    const synced = new Promise<void>((resolve) => { markSynced = resolve })
    asyncWriteGate.syncGate = { entered: markSynced, wait: Promise.resolve() }
    // The debounce timer is the one passed in: a synchronous flush would run, and fsync, inside its callback.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      threads.setThreadArchived(created.id, true)
      fsyncCalls.count = 0
      vi.advanceTimersByTime(1_000)
    } finally {
      vi.useRealTimers()
    }
    expect(fsyncCalls.count).toBe(0)
    await synced
    await drainIndexWrites(threads)
    expect(fsyncCalls.count).toBe(0)
    const disk = JSON.parse(readFileSync(join(root, 'threads-index.json'), 'utf8')) as Array<{ id: string; archivedAt?: string }>
    expect(disk.find((entry) => entry.id === created.id)?.archivedAt).toBeTruthy()
  })

  it('keeps a thread another store of the same profile created while a flush was in flight', async () => {
    const projectsA = new ProjectManager(root)
    const a = new ThreadDataStore(projectsA, root)
    projectsA.setThreadStore(a)
    const projectsB = new ProjectManager(root)
    const b = new ThreadDataStore(projectsB, root)
    projectsB.setThreadStore(b)
    const first = a.createThread('First')
    a.setThreadArchived(first.id, true)

    let release!: () => void
    let markEntered!: () => void
    const entered = new Promise<void>((resolve) => { markEntered = resolve })
    const wait = new Promise<void>((resolve) => { release = resolve })
    asyncWriteGate.syncGate = { entered: markEntered, wait }
    const inFlight = a.flushStandaloneIndexAsync()
    await entered
    const second = b.createThread('Second')
    release()
    await inFlight

    const read = () => JSON.parse(readFileSync(join(root, 'threads-index.json'), 'utf8')) as Array<{ id: string; archivedAt?: string }>
    expect(read().map((entry) => entry.id)).toEqual(expect.arrayContaining([first.id, second.id]))
    // The edit that stood down is still pending and lands on the newer file.
    await a.flushStandaloneIndexAsync()
    const after = read()
    expect(after.map((entry) => entry.id)).toEqual(expect.arrayContaining([first.id, second.id]))
    expect(after.find((entry) => entry.id === first.id)?.archivedAt).toBeTruthy()
  })

  it('keeps a thread another store of the same profile created after a flush renamed but before it finished', async () => {
    const projectsA = new ProjectManager(root)
    const a = new ThreadDataStore(projectsA, root)
    projectsA.setThreadStore(a)
    const projectsB = new ProjectManager(root)
    const b = new ThreadDataStore(projectsB, root)
    projectsB.setThreadStore(b)
    const first = a.createThread('First')
    a.setThreadArchived(first.id, true)

    let release!: () => void
    let markEntered!: () => void
    const entered = new Promise<void>((resolve) => { markEntered = resolve })
    const wait = new Promise<void>((resolve) => { release = resolve })
    asyncWriteGate.dirSyncGate = { dir: root, entered: markEntered, wait }
    const inFlight = a.flushStandaloneIndexAsync()
    await entered
    const second = b.createThread('Second')
    release()
    await inFlight
    const third = a.createThread('Third')

    const read = () => JSON.parse(readFileSync(join(root, 'threads-index.json'), 'utf8')) as Array<{ id: string; archivedAt?: string }>
    expect(read().map((entry) => entry.id)).toEqual(expect.arrayContaining([first.id, second.id, third.id]))
    a.flushStandaloneIndex()
    b.flushStandaloneIndex()
    const after = read()
    expect(after.map((entry) => entry.id)).toEqual(expect.arrayContaining([first.id, second.id, third.id]))
    expect(after.find((entry) => entry.id === first.id)?.archivedAt).toBeTruthy()
    a.closeThreadStorage()
    b.closeThreadStorage()
  })

  it('keeps a thread a reopened store creates while the closed store retries its failed close flush', async () => {
    const projects = new ProjectManager(root)
    const old = new ThreadDataStore(projects, root)
    projects.setThreadStore(old)
    const first = old.createThread('First')
    // Only the retry timer is passed in; every write still runs for real.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    let reopened: ThreadDataStore
    let release!: () => void
    let markEntered!: () => void
    const entered = new Promise<void>((resolve) => { markEntered = resolve })
    const wait = new Promise<void>((resolve) => { release = resolve })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
      old.setThreadArchived(first.id, true)
      syncIndexRenameFailures.left = 1
      old.closeThreadStorage()
      expect(syncIndexRenameFailures.left).toBe(0)
      const reopenedProjects = new ProjectManager(root)
      reopened = new ThreadDataStore(reopenedProjects, root)
      reopenedProjects.setThreadStore(reopened)
      asyncWriteGate.syncGate = { entered: markEntered, wait }
      vi.advanceTimersByTime(1_000)
    } finally {
      vi.useRealTimers()
      warn.mockRestore()
    }
    await entered
    const second = reopened.createThread('Second')
    release()
    await drainIndexWrites(old)
    await drainIndexWrites(reopened)

    const disk = JSON.parse(readFileSync(join(root, 'threads-index.json'), 'utf8')) as Array<{ id: string; archivedAt?: string }>
    expect(disk.map((entry) => entry.id)).toEqual(expect.arrayContaining([first.id, second.id]))
    expect(disk.find((entry) => entry.id === first.id)?.archivedAt).toBeTruthy()
    reopened.closeThreadStorage()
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
    await drainIndexWrites(threads)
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
  const routeFiles = (taskId: string) => {
    const dir = join(root, 'lifecycle', 'locations')
    return readdirSync(dir).filter((name) => (JSON.parse(readFileSync(join(dir, name), 'utf8')) as { taskId: string }).taskId === taskId).map((name) => join(dir, name))
  }
  /** A gate file held by another live process (this test's parent), as `acquireGate` would find it. */
  const holdGateElsewhere = (taskId: string) => {
    const dir = join(root, 'lifecycle', 'gates', taskId)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'gate.lock'), JSON.stringify({ pid: process.ppid, token: 'other', processInstanceId: 'other-process' }))
    return () => rmSync(join(dir, 'gate.lock'), { force: true })
  }
  const malformedRecord = () => writeFileSync(join(root, 'lifecycle', 'tasks', 'task-bad.json'), '{')

  it('answers a lookup from its own route without scanning other tasks or taking the registry gate', () => {
    const store = new ResourceLifecycleStore({ profileId: 'test-profile', profileHome: root })
    const dirA = join(root, 'thread-data', 'standalone', 'task-a')
    const dirB = join(root, 'thread-data', 'standalone', 'task-b')
    store.initialize()
    store.registerTask({ taskId: 'task-a', location: dirA, creating: true })
    store.registerTask({ taskId: 'task-b', location: dirB, creating: true })
    for (const file of routeFiles('task-b')) unlinkSync(file)
    holdGateElsewhere('_registry')
    malformedRecord()

    const reopened = new ResourceLifecycleStore({ profileId: 'test-profile', profileHome: root })
    expect(reopened.findByLocation(dirA)?.taskId).toBe('task-a')
    expect(() => reopened.assertPathAdmission(dirA, 'write')).not.toThrow()
    // No scan ran: the other task's lost route is still lost.
    expect(routeFiles('task-b')).toHaveLength(0)
  })

  it('puts back a lost route although another task is busy elsewhere or its record is malformed', () => {
    const store = new ResourceLifecycleStore({ profileId: 'test-profile', profileHome: root })
    const dirA = join(root, 'thread-data', 'standalone', 'task-a')
    const dirB = join(root, 'thread-data', 'standalone', 'task-b')
    store.initialize()
    store.registerTask({ taskId: 'task-a', location: dirA, creating: true })
    store.registerTask({ taskId: 'task-b', location: dirB, creating: true })
    for (const file of [...routeFiles('task-a'), ...routeFiles('task-b')]) unlinkSync(file)
    const releaseB = holdGateElsewhere('task-b')
    malformedRecord()

    const reopened = new ResourceLifecycleStore({ profileId: 'test-profile', profileHome: root })
    expect(reopened.findByLocation(dirA)?.taskId).toBe('task-a')
    expect(routeFiles('task-a')).toHaveLength(1)
    // Its gate is held elsewhere: answered from its record, repaired on a later miss.
    expect(reopened.findByLocation(dirB)?.taskId).toBe('task-b')
    expect(routeFiles('task-b')).toHaveLength(0)
    releaseB()
    expect(reopened.findByLocation(join(root, 'thread-data', 'standalone', 'task-new'))).toBeUndefined()
    expect(routeFiles('task-b')).toHaveLength(1)
  })
  it('finds a task whose unreadable record is repaired later, on the same store', () => {
    const store = new ResourceLifecycleStore({ profileId: 'test-profile', profileHome: root })
    const dirA = join(root, 'thread-data', 'standalone', 'task-a')
    store.initialize()
    store.registerTask({ taskId: 'task-a', location: dirA, creating: true })
    for (const file of routeFiles('task-a')) unlinkSync(file)
    const recordPath = join(root, 'lifecycle', 'tasks', 'task-a.json')
    const valid = readFileSync(recordPath)
    writeFileSync(recordPath, '{')

    const reopened = new ResourceLifecycleStore({ profileId: 'test-profile', profileHome: root })
    expect(reopened.findByLocation(dirA)).toBeUndefined()
    writeFileSync(recordPath, valid)
    expect(reopened.findByLocation(dirA)?.taskId).toBe('task-a')
    expect(routeFiles('task-a')).toHaveLength(1)
  })
})
