import { describe, expect, it, vi } from 'vitest'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'fs'
import { randomUUID } from 'crypto'
import { dirname, join } from 'path'
import { tmpdir } from 'os'
import { ProjectManager } from '../src/mms/data/ProjectManager'
import { ThreadDataStore, ThreadListBusyError } from '../src/mms/data/ThreadDataStore'

function withTemporaryMousseHome(run: (root: string) => void): void {
  const previousHome = process.env.MOUSSE_HOME
  const root = mkdtempSync(join(tmpdir(), 'mousse-thread-ordering-'))
  process.env.MOUSSE_HOME = join(root, 'home')
  try {
    run(root)
  } finally {
    if (previousHome === undefined) delete process.env.MOUSSE_HOME
    else process.env.MOUSSE_HOME = previousHome
    rmSync(root, { recursive: true, force: true })
  }
}

describe('persisted sidebar ordering', () => {
  it('keeps a thread archived whose saved metadata names its archive time settledAt, as an older Mousse wrote it', () => {
    withTemporaryMousseHome((root) => {
      const projects = new ProjectManager()
      const threads = new ThreadDataStore(projects)
      projects.setThreadStore(threads)
      const project = projects.openProject(join(root, 'proj'))
      const standalone = threads.setThreadArchived(threads.createThread('Standalone').id, true)
      const inProject = threads.setThreadArchived(threads.createThread('In a project', project.id).id, true)
      const open = threads.createThread('Still open', project.id)
      threads.flushStandaloneIndex()
      // Every file that holds a thread's metadata, as an older Mousse left it: the time under `settledAt`.
      const files: string[] = []
      const walk = (dir: string): void => {
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
          const path = join(dir, entry.name)
          if (entry.isDirectory()) walk(path)
          else if (entry.name === 'meta.json' || entry.name === 'threads-index.json') files.push(path)
        }
      }
      walk(process.env.MOUSSE_HOME!)
      let rewritten = 0
      for (const path of files) {
        const text = readFileSync(path, 'utf8')
        if (!text.includes('"archivedAt"')) continue
        writeFileSync(path, text.replaceAll('"archivedAt"', '"settledAt"'))
        rewritten += 1
      }
      // The standalone thread's folder and index entry, and the project thread's folder.
      expect(rewritten).toBeGreaterThanOrEqual(3)

      const upgraded = new ThreadDataStore(projects)
      projects.setThreadStore(upgraded)
      for (const [id, at] of [[standalone.id, standalone.archivedAt], [inProject.id, inProject.archivedAt]] as const) {
        expect(upgraded.getThread(id)).toMatchObject({ archivedAt: at })
        expect(upgraded.getThread(id)).not.toHaveProperty('settledAt')
        expect(upgraded.listAllThreads().find((thread) => thread.id === id)?.archivedAt).toBe(at)
      }
      expect(upgraded.getThread(open.id)?.archivedAt).toBeUndefined()
      // The next write of the thread stores the time under its new name only.
      upgraded.updateThreadMeta(inProject.id, { name: 'Renamed after the upgrade' })
      upgraded.flushStandaloneIndex()
      const meta = files.map((path) => readFileSync(path, 'utf8')).find((text) => text.includes('Renamed after the upgrade'))!
      expect(JSON.parse(meta)).toMatchObject({ archivedAt: inProject.archivedAt })
      expect(JSON.parse(meta)).not.toHaveProperty('settledAt')
    })
  })

  it('treats legacy titled project threads as started even without startedAt', () => {
    withTemporaryMousseHome((root) => {
      const projects = new ProjectManager()
      const threads = new ThreadDataStore(projects)
      projects.setThreadStore(threads)
      const project = projects.openProject(join(root, 'proj'))
      const thread = threads.createThread('Real title from before startedAt', project.id)

      expect(thread.startedAt).toBeUndefined()
      expect(threads.isThreadStarted(thread.id)).toBe(true)
      expect(threads.listAllThreads().find((entry) => entry.id === thread.id)?.startedAt).toBeTruthy()
    })
  })

  describe('lists another process changed on disk', () => {
    // Each store is what one process holds: its own caches over the same files. B stands for the other process
    // (another daemon session, the CLI, a restore from the trash); a hand edit of meta.json is checked too.
    function twoStores(root: string) {
      const projectsA = new ProjectManager()
      const a = new ThreadDataStore(projectsA)
      projectsA.setThreadStore(a)
      const project = projectsA.openProject(join(root, 'proj'))
      const projectsB = new ProjectManager()
      const b = new ThreadDataStore(projectsB)
      projectsB.setThreadStore(b)
      return { a, b, project }
    }
    const names = (threads: { name: string }[]) => threads.map((thread) => thread.name)

    it('shows a thread the other store archived or discarded, at the next create', () => {
      withTemporaryMousseHome((root) => {
        const { a, b, project } = twoStores(root)
        const done = a.createThread('Done', project.id)
        const unused = a.createThread('Unused', project.id)
        a.listAllThreads()
        b.setThreadArchived(done.id, true)
        b.discardUnusedThread(unused.id)

        a.createThread('Next', project.id)
        const listed = a.listThreads(project.id)
        expect(listed.find((thread) => thread.id === done.id)?.archivedAt).toBeTruthy()
        expect(listed.some((thread) => thread.id === unused.id)).toBe(false)
      })
    })

    it('lists a thread folder put there by hand (a restore from a backup) at the next create', () => {
      withTemporaryMousseHome((root) => {
        const { a, project } = twoStores(root)
        const thread = a.createThread('Original', project.id)
        a.listAllThreads()
        // No Mousse writer: only the project's thread folder changes, not its list revision.
        const copyId = randomUUID()
        const copyDir = join(dirname(a.getThreadDir(thread.id)), copyId)
        cpSync(a.getThreadDir(thread.id), copyDir, { recursive: true })
        const metaPath = join(copyDir, 'meta.json')
        writeFileSync(metaPath, JSON.stringify({ ...JSON.parse(readFileSync(metaPath, 'utf8')), id: copyId, name: 'Restored by hand', order: -50 }))

        const next = a.createThread('Next', project.id)
        expect(a.listThreads(project.id).find((entry) => entry.id === copyId)?.name).toBe('Restored by hand')
        expect(next.order).toBeLessThan(-50)
      })
    })

    // Review repro 2: only the group a create touched was checked, so another project's new thread stayed missing.
    it("lists another project's new thread in the full list after a create in a different project", () => {
      withTemporaryMousseHome((root) => {
        const projectsA = new ProjectManager()
        const a = new ThreadDataStore(projectsA)
        projectsA.setThreadStore(a)
        const project = projectsA.openProject(join(root, 'proj'))
        const other = projectsA.openProject(join(root, 'other'))
        const projectsB = new ProjectManager()
        const b = new ThreadDataStore(projectsB)
        projectsB.setThreadStore(b)
        a.createThread('In P', project.id)
        a.createThread('In Q', other.id)
        a.listAllThreads()
        const fromB = b.createThread('B in Q', other.id)
        a.createThread('A again in P', project.id)
        expect(a.listAllThreads().some((entry) => entry.id === fromB.id)).toBe(true)
        // A fallback read with nothing created in between finds it too.
        const looseFromB = b.createThread('B loose')
        expect(a.listAllThreads().some((entry) => entry.id === looseFromB.id)).toBe(true)
      })
    })

    // Review repro 3: an unusable revision path read as "no revision", and a failed revision write was invisible to others.
    it('never reuses a list over a revision it cannot read, and a write that cannot publish one changes nothing', () => {
      withTemporaryMousseHome((root) => {
        const { a, b, project } = twoStores(root)
        const thread = a.createThread('Before', project.id)
        a.listAllThreads()
        // The revision's path becomes a folder: it can be neither read nor written.
        const revision = (a as unknown as { listRevisionPath: (id: string) => string }).listRevisionPath(project.id)
        rmSync(revision, { force: true })
        mkdirSync(revision)
        expect(() => b.updateThreadMeta(thread.id, { name: 'After' })).toThrow(/thread list revision/)
        expect(JSON.parse(readFileSync(join(a.getThreadDir(thread.id), 'meta.json'), 'utf8')).name).toBe('Before')
        // A rename written without going through a store (a writer that could not publish) shows: the list is read again.
        const metaPath = join(a.getThreadDir(thread.id), 'meta.json')
        writeFileSync(metaPath, JSON.stringify({ ...JSON.parse(readFileSync(metaPath, 'utf8')), name: 'Written anyway' }))
        expect(a.listThreads(project.id).find((entry) => entry.id === thread.id)?.name).toBe('Written anyway')
      })
    })

    // Review repro: B renames an existing thread after A computed its new thread's order. Another process would wait for
    // A's lock; a second store in this process enters it (the lock is re-entrant per process), the closest a test gets.
    it("shows another store's rename made while this store was computing a new thread's order", () => {
      withTemporaryMousseHome((root) => {
        const { a, b, project } = twoStores(root)
        const existing = a.createThread('Existing', project.id)
        a.listAllThreads()
        const store = a as unknown as { projectOrderUnderLock: (id: string, trusted: boolean) => number }
        const order = store.projectOrderUnderLock.bind(a)
        vi.spyOn(store, 'projectOrderUnderLock').mockImplementationOnce((id: string, trusted: boolean) => {
          const next = order(id, trusted)
          b.updateThreadMeta(existing.id, { name: 'Renamed by B' })
          return next
        })
        a.createThread('New', project.id)
        expect(a.listThreads(project.id).find((entry) => entry.id === existing.id)?.name).toBe('Renamed by B')
      })
    })

    // Review repro: B finishes a create after A wrote its thread, before A records the project's new revision.
    it("lists another store's thread made just before this store records its write", () => {
      withTemporaryMousseHome((root) => {
        const { a, b, project } = twoStores(root)
        a.createThread('First', project.id)
        a.listAllThreads()
        const store = a as unknown as {
          publishListRevision: (id: string, phase: 'pending' | 'done') => string
          groupSignature: (id?: string) => string | undefined
        }
        const publish = store.publishListRevision.bind(a)
        const signature = store.groupSignature.bind(a)
        let published = false
        let made: { id: string; order: number } | undefined
        vi.spyOn(store, 'publishListRevision').mockImplementation((id: string, phase: 'pending' | 'done') => {
          const token = publish(id, phase)
          if (phase === 'done') published = true
          return token
        })
        // B's create lands after A published its revision and before A reads the signature it records.
        vi.spyOn(store, 'groupSignature').mockImplementation((id?: string) => {
          if (published && !made && id === project.id) made = b.createThread('Made by B', project.id)
          return signature(id)
        })
        const mine = a.createThread('Mine', project.id)
        vi.restoreAllMocks()
        const listed = a.listThreads(project.id)
        expect(listed.some((entry) => entry.id === made!.id)).toBe(true)
        expect(new Set(listed.map((entry) => entry.order)).size).toBe(listed.length)
        expect(mine.order).not.toBe(made!.order)
      })
    })

    it('does not reuse a list while another writer left the revision pending', () => {
      withTemporaryMousseHome((root) => {
        const { a, project } = twoStores(root)
        const thread = a.createThread('Before', project.id)
        a.listAllThreads()
        const revision = (a as unknown as { listRevisionPath: (id: string) => string }).listRevisionPath(project.id)
        // Another process marked it pending and wrote the metadata, then stopped before marking it done.
        writeFileSync(revision, 'pending:' + randomUUID())
        const metaPath = join(a.getThreadDir(thread.id), 'meta.json')
        writeFileSync(metaPath, JSON.stringify({ ...JSON.parse(readFileSync(metaPath, 'utf8')), name: 'Half-finished writer' }))
        a.createThread('Next', project.id)
        expect(a.listThreads(project.id).find((entry) => entry.id === thread.id)?.name).toBe('Half-finished writer')
      })
    })
  })

  describe('the list lock is the innermost lock, and a write that cannot have it changes nothing', () => {
    /** A lock file as another live process leaves it while it holds the lock (this test runner's parent process). */
    const holdAsAnotherProcess = (path: string): void => {
      mkdirSync(dirname(path), { recursive: true })
      const now = new Date().toISOString()
      writeFileSync(path, JSON.stringify({ pid: process.ppid, processInstanceId: 'another-process', token: randomUUID(), acquiredAt: now, heartbeatAt: now }))
    }
    const gatePath = (store: ThreadDataStore, taskId: string) => join((store.lifecycleStore as unknown as { root: string }).root, 'gates', taskId, 'gate.lock')
    const listLockPath = (store: ThreadDataStore, projectId: string) => (store as unknown as { listLockPath: (id: string) => string }).listLockPath(projectId)
    const revisionOf = (store: ThreadDataStore, projectId: string) => readFileSync((store as unknown as { listRevisionPath: (id: string) => string }).listRevisionPath(projectId), 'utf8')
    const orderOnDisk = (store: ThreadDataStore, id: string) => JSON.parse(readFileSync(join(store.getThreadDir(id), 'meta.json'), 'utf8')).order as number
    /** Runs `work` with the clock jumping a second per read, so the list lock's wait runs out at once. */
    const pastTheWait = <T>(work: () => T): T => {
      let now = Date.now()
      const clock = vi.spyOn(Date, 'now').mockImplementation(() => (now += 1_000))
      try { return work() } finally { clock.mockRestore() }
    }

    function store(root: string) {
      const projects = new ProjectManager()
      const threads = new ThreadDataStore(projects)
      projects.setThreadStore(threads)
      return { threads, project: projects.openProject(join(root, 'proj')) }
    }

    // Review repro: a lifecycle gate busy in another process, met under the list lock, stopped a reorder part way.
    it("changes no row of a reorder when one row's lifecycle gate is busy, and leaves the revision done", () => {
      withTemporaryMousseHome((root) => {
        const { threads, project } = store(root)
        const made = ['One', 'Two', 'Three'].map((name) => threads.createThread(name, project.id))
        const before = made.map((thread) => orderOnDisk(threads, thread.id))
        // A first read from disk backfills unstarted threads (`ensureStartedAt`); the revision is taken after it.
        threads.listThreads(project.id)
        const revision = revisionOf(threads, project.id)
        const busy = gatePath(threads, made[0]!.id)
        holdAsAnotherProcess(busy)
        // The listed order reversed: every row but one moves, the busy one among them.
        const reversed = threads.listThreads(project.id).map((thread) => thread.id).reverse()
        expect(() => threads.reorderThreads(project.id, reversed)).toThrow(/busy/)
        expect(made.map((thread) => orderOnDisk(threads, thread.id))).toEqual(before)
        expect(revisionOf(threads, project.id)).toBe(revision)
        // A single write refused the same way leaves the revision done too, so lists stay reusable.
        expect(() => threads.updateThreadMeta(made[0]!.id, { name: 'Renamed' })).toThrow(/busy/)
        expect(revisionOf(threads, project.id)).toBe(revision)
        rmSync(busy)
        threads.reorderThreads(project.id, reversed)
        expect(threads.listThreads(project.id).map((thread) => thread.id)).toEqual(reversed)
      })
    })

    // Review repro: a trash in another process during a rename moved a folder; the rename certified the list with it.
    it("drops its list when another process moves a thread folder while it writes, instead of certifying it", () => {
      withTemporaryMousseHome((root) => {
        const { threads, project } = store(root)
        const kept = threads.createThread('Kept', project.id)
        const trashed = threads.createThread('Trashed elsewhere', project.id)
        threads.listThreads(project.id)
        const folder = threads.getThreadDir(trashed.id)
        const internals = threads as unknown as { publishListRevision: (id: string, phase: 'pending' | 'done') => string }
        const publish = internals.publishListRevision.bind(threads)
        vi.spyOn(internals, 'publishListRevision').mockImplementation((id: string, phase: 'pending' | 'done') => {
          const token = publish(id, phase)
          // Another process's trash moves the folder out of the project outside this lock, while the rename writes.
          if (phase === 'pending' && existsSync(folder)) renameSync(folder, join(root, 'moved-away'))
          return token
        })
        try {
          threads.updateThreadMeta(kept.id, { name: 'Renamed' })
        } finally {
          vi.restoreAllMocks()
        }
        expect(threads.listThreads(project.id).map((thread) => thread.id)).toEqual([kept.id])
      })
    })

    // Review: a run start marks its thread started and bumps it; a list busy once must not leave either undone.
    it('tries marking a thread started, and bumping it, once more when the list was busy', () => {
      withTemporaryMousseHome((root) => {
        const { threads, project } = store(root)
        threads.createThread('Older', project.id)
        const thread = threads.createThread('Draft', project.id)
        threads.createThread('Newer', project.id)
        const internals = threads as unknown as { writeThreadMeta: (...args: unknown[]) => unknown }
        const write = internals.writeThreadMeta.bind(threads)
        let busy = 0
        vi.spyOn(internals, 'writeThreadMeta').mockImplementation((...args: unknown[]) => {
          busy += 1
          if (busy % 2 === 1) throw new ThreadListBusyError()
          return write(...args)
        })
        try {
          const touched = threads.touchThreadUserActivity(thread.id)
          expect(touched).toMatchObject({ newlyStarted: true, bumped: true })
        } finally {
          vi.restoreAllMocks()
        }
        expect(threads.listThreads(project.id)[0]!.id).toBe(thread.id)
        expect(threads.getThread(thread.id)?.startedAt).toBeTruthy()
      })
    })

    // Review repro: a create that timed out on the list lock left an active lifecycle record and an empty folder.
    it('a create that cannot have the list lock in time makes nothing, and says the thread list is busy', () => {
      withTemporaryMousseHome((root) => {
        const { threads, project } = store(root)
        threads.createThread('Existing', project.id)
        const folders = readdirSync(dirname(threads.getThreadDir(threads.listThreads(project.id)[0]!.id)))
        holdAsAnotherProcess(listLockPath(threads, project.id))
        const id = randomUUID()
        expect(() => pastTheWait(() => threads.createThread('New', project.id, undefined, { id }))).toThrow('Thread list busy, try again.')
        expect(threads.lifecycleStore.get(id)).toBeUndefined()
        expect(readdirSync(dirname(threads.getThreadDir(threads.listThreads(project.id)[0]!.id)))).toEqual(folders)
        rmSync(listLockPath(threads, project.id))
        expect(threads.createThread('New', project.id, undefined, { id }).id).toBe(id)
      })
    })

    // Review repro: a discard that timed out on the list lock had already forgotten the lifecycle record.
    it('a discard that cannot have the list lock in time leaves the thread as it was', () => {
      withTemporaryMousseHome((root) => {
        const { threads, project } = store(root)
        const unused = threads.createThread('Unused', project.id)
        const folder = threads.getThreadDir(unused.id)
        holdAsAnotherProcess(listLockPath(threads, project.id))
        expect(() => pastTheWait(() => threads.discardUnusedThread(unused.id))).toThrow('Thread list busy, try again.')
        expect(threads.lifecycleStore.get(unused.id)?.state).toBe('active')
        expect(existsSync(folder)).toBe(true)
        rmSync(listLockPath(threads, project.id))
        threads.discardUnusedThread(unused.id)
        expect(threads.lifecycleStore.get(unused.id)).toBeUndefined()
        expect(existsSync(folder)).toBe(false)
      })
    })
  })
})
