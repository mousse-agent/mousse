/**
 * A streaming thread's timed save (every 500 ms) is written by the database worker while the event loop runs on. It
 * keeps the thread's data lock until the write is done, and everything else in this process that writes the thread
 * finishes it first, so writes keep their order. Each kind of work that relies on "saved before" is a row below.
 */
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MousseMainService } from '../src/mms/MousseMainService'
import type { ChatMessage, ThreadData } from '../src/shared/types'
import { getThreadDataMutationLockPath, settleThreadMutationOwnership, withThreadDataMutationLock } from '../src/mms/queue/ThreadExecutionLease'
import { backgroundSaveCount } from '../src/mms/data/backgroundSaves'
import { ThreadDbClient } from '../src/mms/data/threadDb/threadDbClient'
import { setDiagSink } from '../src/mms/log/diag'

const message = (id: string, content = id): ChatMessage => ({ id, role: 'user', content, createdAt: '2026-11-30T00:00:00.000Z' }) as ChatMessage
const ids = (data: ThreadData) => data.messages.map((item) => item.id)

describe('the timed save, written in the background', () => {
  let home: string
  let mms: MousseMainService
  let threadId: string
  let dir: string

  async function open(): Promise<void> {
    mms = await MousseMainService.create({ homeDir: home, headless: true, ownerKind: 'test' })
    await mms.start()
  }

  beforeEach(async () => {
    home = mkdtempSync(join(tmpdir(), 'mousse-bg-save-'))
    process.env.MOUSSE_HOME = home
    await open()
    threadId = mms.threads.createThread('Streaming').id
    dir = mms.threads.getThreadDir(threadId)
    mms.threads.mutateThreadData(threadId, () => ({ messages: [message('m0')] }))
    expect(mms.threads.usesThreadDb(threadId)).toBe(true)
  })

  afterEach(async () => {
    await mms.stop()
    rmSync(home, { recursive: true, force: true })
    delete process.env.MOUSSE_HOME
  })

  /** Resolves once the save was sent to the database worker, which then writes it while the loop runs on. */
  function sentToWorker(): Promise<void> {
    const send = ThreadDbClient.prototype.writeInBackground
    return new Promise((resolve) => {
      const spy = vi.spyOn(ThreadDbClient.prototype, 'writeInBackground').mockImplementation(function (this: ThreadDbClient, ...args) {
        spy.mockRestore()
        const write = send.apply(this, args as Parameters<typeof send>)
        resolve()
        return write
      })
    })
  }

  it('returns before the write, keeps the lock while it is written, and gives it back after', async () => {
    const sent = sentToWorker()
    const saving = mms.threads.mutateThreadDataInBackground(threadId, () => ({ messages: [message('m0'), message('m1')] }))
    expect(backgroundSaveCount()).toBe(1)
    await sent
    expect(existsSync(getThreadDataMutationLockPath(dir))).toBe(true)
    await saving
    expect(backgroundSaveCount()).toBe(0)
    expect(existsSync(getThreadDataMutationLockPath(dir))).toBe(false)
    expect(ids(mms.threads.loadThreadData(threadId))).toEqual(['m0', 'm1'])
  })

  it('runs two timed saves of one thread in the order they were made', async () => {
    const first = mms.threads.mutateThreadDataInBackground(threadId, () => ({ messages: [message('m0'), message('a')] }))
    const second = mms.threads.mutateThreadDataInBackground(threadId, () => ({ messages: [message('m0'), message('b')] }))
    await Promise.all([first, second])
    expect(ids(mms.threads.loadThreadData(threadId))).toEqual(['m0', 'b'])
  })

  // Work that must find the timed save on disk when it runs, each made while the save is still on its way.
  const waiters: Array<{ case: string; run: (store: MousseMainService) => void }> = [
    // The end of a turn, and every save that is waited on (`persist(true)`).
    { case: 'a save that waits', run: (s) => s.threads.mutateThreadData(threadId, (current) => ({ messages: [...current.messages, message('m2')] })) },
    // A queue change, a journal record, a meta write: anything under the thread's lifecycle gate.
    { case: 'a write in the thread folder', run: (s) => s.threads.saveMessageQueue(threadId, []) },
    // Archive, trash and delete move or remove the folder only after this quiescence proof.
    { case: 'trash, archive and delete', run: () => settleThreadMutationOwnership(dir) },
    // Releasing an idle thread asks whether anything is left unsaved.
    { case: 'an idle release', run: (s) => expect(s.threads.threadDataUnsaved(threadId, { messages: [message('m0'), message('m1')] })).toBe(false) },
    // Shutdown and closing a profile.
    { case: 'shutdown', run: (s) => s.threads.finishBackgroundSaves() }
  ]
  for (const row of waiters) for (const stage of ['not started yet', 'being written'] as const) {
    it(`finishes it first for ${row.case} (${stage}), which then runs after it`, async () => {
      const sent = sentToWorker()
      const saving = mms.threads.mutateThreadDataInBackground(threadId, () => ({ messages: [message('m0'), message('m1')] }))
      if (stage === 'being written') await sent
      row.run(mms)
      expect(backgroundSaveCount(), row.case).toBe(0)
      expect(ids(mms.threads.loadThreadData(threadId)).slice(0, 2), row.case).toEqual(['m0', 'm1'])
      await saving
      // The later work is not undone by the save it waited for.
      if (row.case === 'a save that waits') expect(ids(mms.threads.loadThreadData(threadId))).toEqual(['m0', 'm1', 'm2'])
      expect(existsSync(getThreadDataMutationLockPath(dir)), row.case).toBe(false)
    })
  }

  it('keeps a rename another process makes while the save updates the thread metadata', async () => {
    // A thread with no messages yet: its first saved message writes `meta.json` (its start time) at once.
    const renamed = mms.threads.createThread('Before').id
    const metaPath = join(mms.threads.getThreadDir(renamed), 'meta.json')
    const gate = join(mms.threads.lifecycleStore.root, 'gates', renamed, 'gate.lock')
    /** What another process does to rename the thread: take its task gate (an exclusive lock file), rewrite the name. */
    const renameElsewhere = (): 'renamed' | 'refused' => {
      mkdirSync(dirname(gate), { recursive: true })
      let fd: number
      try { fd = openSync(gate, 'wx') } catch { return 'refused' }
      try {
        const meta = JSON.parse(readFileSync(metaPath, 'utf8')) as { name: string }
        writeFileSync(`${metaPath}.other`, JSON.stringify({ ...meta, name: 'Renamed elsewhere' }))
        renameSync(`${metaPath}.other`, metaPath)
      } finally {
        closeSync(fd)
        unlinkSync(gate)
      }
      return 'renamed'
    }
    const sent = sentToWorker()
    const saving = mms.threads.mutateThreadDataInBackground(renamed, () => ({ messages: [message('m1')] }))
    await sent
    // The other process tries its rename right after the save read the metadata, before the save writes it back.
    let attempt: 'renamed' | 'refused' | undefined
    const read = fs.readFileSync
    const reads = vi.spyOn(fs, 'readFileSync').mockImplementation(function (this: unknown, ...args: unknown[]) {
      const value = (read as (...a: unknown[]) => unknown).apply(this, args)
      if (attempt === undefined && String(args[0]) === metaPath && new Error().stack?.includes('touchAfterSave')) attempt = renameElsewhere()
      return value as never
    })
    // Named imports of `fs` follow its default export only once told to.
    syncBuiltinESMExports()
    try {
      await saving
    } finally {
      reads.mockRestore()
      syncBuiltinESMExports()
    }
    // The save held the gate while it read and wrote the metadata: the rename waited, then went through.
    expect(attempt).toBe('refused')
    expect(renameElsewhere()).toBe('renamed')
    expect((JSON.parse(readFileSync(metaPath, 'utf8')) as { name: string }).name).toBe('Renamed elsewhere')
    expect((JSON.parse(readFileSync(metaPath, 'utf8')) as { startedAt?: string }).startedAt).toBeTruthy()
  })

  it('is on disk after the service stops', async () => {
    void mms.threads.mutateThreadDataInBackground(threadId, () => ({ messages: [message('m0'), message('m1')] }))
    await mms.stop()
    expect(existsSync(getThreadDataMutationLockPath(dir))).toBe(false)
    await open()
    expect(ids(mms.threads.loadThreadData(threadId))).toEqual(['m0', 'm1'])
  })

  it('fails as the waited-for save fails, and gives the lock back', async () => {
    const cycle: Record<string, unknown> = {}
    cycle.self = cycle
    const broken = () => ({ messages: [{ ...message('m1'), extra: cycle } as unknown as ChatMessage] })
    let waited: unknown
    try { mms.threads.mutateThreadData(threadId, broken) } catch (error) { waited = error }
    await expect(mms.threads.mutateThreadDataInBackground(threadId, broken)).rejects.toThrow((waited as Error).message)
    expect(existsSync(getThreadDataMutationLockPath(dir))).toBe(false)

    // A write the database worker fails: the same failure, the lock given back, and the next save works.
    const failure = new Error('disk I/O error')
    const refuse = vi.spyOn(ThreadDbClient.prototype, 'writeInBackground').mockImplementation(() => {
      const done = Promise.reject(failure)
      done.catch(() => undefined)
      return { done, settled: () => ({ ok: false, error: failure }), wait: () => { throw failure } } as never
    })
    await expect(mms.threads.mutateThreadDataInBackground(threadId, () => ({ messages: [message('m0'), message('x')] }))).rejects.toThrow('disk I/O error')
    refuse.mockRestore()
    expect(existsSync(getThreadDataMutationLockPath(dir))).toBe(false)
    await mms.threads.mutateThreadDataInBackground(threadId, () => ({ messages: [message('m0'), message('y')] }))
    expect(ids(mms.threads.loadThreadData(threadId))).toEqual(['m0', 'y'])
  })

  it('is taken by a lock of this process only after the save finished', async () => {
    void mms.threads.mutateThreadDataInBackground(threadId, () => ({ messages: [message('m0'), message('m1')] }))
    // Not re-entered: the save is finished, its lock given back, and this one taken fresh.
    withThreadDataMutationLock(dir, () => {
      expect(backgroundSaveCount()).toBe(0)
      expect(existsSync(getThreadDataMutationLockPath(dir))).toBe(true)
    })
    expect(existsSync(getThreadDataMutationLockPath(dir))).toBe(false)
  })

  it('is what the orchestrator timer runs', async () => {
    const background = vi.spyOn(mms.threads, 'mutateThreadDataInBackground')
    const orchestrator = mms.orchestrator as unknown as {
      getOrCreateSession(id: string): unknown
      sessionAls: { run(session: unknown, fn: () => void): void }
      persist(immediate?: boolean): void
    }
    const session = orchestrator.getOrCreateSession(threadId)
    vi.useFakeTimers({ toFake: ['setTimeout'] })
    try {
      orchestrator.sessionAls.run(session, () => orchestrator.persist())
      vi.advanceTimersByTime(500)
    } finally {
      vi.useRealTimers()
    }
    expect(background).toHaveBeenCalledWith(threadId, expect.any(Function), expect.anything())
    await background.mock.results[0]!.value
  })

  // A gate left empty by a full disk made every timed save of its thread throw from a timer, and the service went down
  // and came back every 15 to 60 s (#3078). The refusal now stays with that thread: logged once, and the next save retries.
  it('keeps the service running when the thread\'s lifecycle gate refuses it, and logs that once', async () => {
    const orchestrator = mms.orchestrator as unknown as {
      getOrCreateSession(id: string): unknown
      sessionAls: { run(session: unknown, fn: () => void): void }
      persist(immediate?: boolean): void
    }
    const session = orchestrator.getOrCreateSession(threadId)
    const background = vi.spyOn(mms.threads, 'mutateThreadDataInBackground')
    const gate = join(mms.threads.lifecycleStore.root, 'gates', threadId, 'gate.lock')
    mkdirSync(dirname(gate), { recursive: true })
    writeFileSync(gate, '') // Unreadable and recent: protected, so every save of the thread is refused.
    const warnings: string[] = []
    setDiagSink((level, line) => { if (level === 'warn') warnings.push(line) })
    const uncaught = vi.fn()
    process.on('uncaughtException', uncaught)
    const timedSave = async (): Promise<void> => {
      vi.useFakeTimers({ toFake: ['setTimeout'] })
      try {
        orchestrator.sessionAls.run(session, () => orchestrator.persist())
        vi.advanceTimersByTime(500)
      } finally {
        vi.useRealTimers()
      }
      await background.mock.results.at(-1)!.value.catch(() => undefined)
      await new Promise((resolve) => setImmediate(resolve))
    }
    try {
      await timedSave()
      await timedSave()
      expect(background).toHaveBeenCalledTimes(2)
      await expect(background.mock.results[0]!.value).rejects.toThrow('requires recovery')
      expect(uncaught).not.toHaveBeenCalled()
      expect(warnings.filter((line) => line.includes('timed save was refused'))).toHaveLength(1)
      expect(warnings[0]).toContain(threadId)

      unlinkSync(gate)
      await timedSave()
      expect(uncaught).not.toHaveBeenCalled()
      expect(warnings.filter((line) => line.includes('works again'))).toHaveLength(1)
    } finally {
      process.off('uncaughtException', uncaught)
      setDiagSink(null)
    }
  })
})
