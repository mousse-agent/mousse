/**
 * A streaming thread's timed save (every 500 ms) is written by the database worker while the event loop runs on. It
 * keeps the thread's data lock until the write is done, and everything else in this process that writes the thread
 * finishes it first, so writes keep their order. Each kind of work that relies on "saved before" is a row below.
 */
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MousseMainService } from '../src/mms/MousseMainService'
import type { ChatMessage, ThreadData } from '../src/shared/types'
import { getThreadDataMutationLockPath, settleThreadMutationOwnership } from '../src/mms/queue/ThreadExecutionLease'
import { backgroundSaveCount } from '../src/mms/data/backgroundSaves'
import { ThreadDbClient } from '../src/mms/data/threadDb/threadDbClient'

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

  it.each(waiters)('is finished first by $case, which then finds it on disk', async ({ run }) => {
    const sent = sentToWorker()
    const saving = mms.threads.mutateThreadDataInBackground(threadId, () => ({ messages: [message('m0'), message('m1')] }))
    await sent
    run(mms)
    expect(backgroundSaveCount()).toBe(0)
    await saving
    expect(existsSync(getThreadDataMutationLockPath(dir))).toBe(false)
    expect(ids(mms.threads.loadThreadData(threadId))).toContain('m1')
  })

  it('is made at once, in order, by a save that waits before it was sent', async () => {
    // A thread not in memory is read in first, off the loop: a save that waits meanwhile makes this one first.
    mms.threads.forgetThreadData(threadId)
    const saving = mms.threads.mutateThreadDataInBackground(threadId, (current) => ({ messages: [...current.messages, message('m1')] }))
    mms.threads.mutateThreadData(threadId, (current) => ({ messages: [...current.messages, message('m2')] }))
    await saving
    expect(ids(mms.threads.loadThreadData(threadId))).toEqual(['m0', 'm1', 'm2'])
  })

  // An awaited save (`OrchestratorService.persistDurable`) never makes the loop wait for the write worker: not to read a
  // thread that is not in memory, not to catch up, and not while another thread's write is still on its way (a
  // synchronous call would first wait for that write). Every row starts while the other thread's save is being written.
  const loops: Array<{ case: string; prepare: (s: MousseMainService) => void; patch: (current: ThreadData) => Partial<ThreadData>; saved: string[] }> = [
    { case: 'a thread in memory', prepare: () => undefined, patch: (current) => ({ messages: [...current.messages, message('m1')] }), saved: ['m0', 'm1'] },
    { case: 'a thread not in memory', prepare: (s) => s.threads.forgetThreadData(threadId), patch: (current) => ({ messages: [...current.messages, message('m1')] }), saved: ['m0', 'm1'] },
    // Its time is moved by the transcript's count, which is not read from the worker either.
    { case: 'a save of agents alone', prepare: () => undefined, patch: () => ({ agents: [{ id: 'agent-1' }] as never }), saved: ['m0'] },
    // Nothing differs, and the hourly blob collection is due.
    { case: 'a save with nothing to write', prepare: () => { vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 2 * 60 * 60_000) }, patch: (current) => ({ messages: current.messages }), saved: ['m0'] }
  ]

  it.each(loops)('saves $case without a synchronous call to the write worker', async ({ prepare, patch, saved }) => {
    const other = mms.threads.createThread('Other').id
    mms.threads.mutateThreadData(other, () => ({ messages: [message('o0')] }))
    prepare(mms)
    const sent = sentToWorker()
    const otherSave = mms.threads.mutateThreadDataInBackground(other, () => ({ messages: [message('o0'), message('o1')] }))
    await sent
    const callSync = vi.spyOn(ThreadDbClient.prototype, 'callSync')
    try {
      await mms.threads.mutateThreadDataInBackground(threadId, patch)
      await otherSave
      expect(callSync.mock.calls.map(([op]) => op)).toEqual([])
    } finally {
      vi.restoreAllMocks()
    }
    expect(ids(mms.threads.loadThreadData(threadId))).toEqual(saved)
    expect(ids(mms.threads.loadThreadData(other))).toEqual(['o0', 'o1'])
  })

  it('is on disk after the service stops', async () => {
    void mms.threads.mutateThreadDataInBackground(threadId, () => ({ messages: [message('m0'), message('m1')] }))
    await mms.stop()
    expect(existsSync(getThreadDataMutationLockPath(dir))).toBe(false)
    await open()
    expect(ids(mms.threads.loadThreadData(threadId))).toEqual(['m0', 'm1'])
  })
})
