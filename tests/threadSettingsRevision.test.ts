import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MousseMainService } from '../src/mms/MousseMainService'
import { withBuiltInAgents } from '../src/mms/run/testkit/harness'
import { dispatchMethod, type HandlerContext } from '../src/mms/protocol/handlers'
import { ProjectManager } from '../src/mms/data/ProjectManager'
import { ThreadDataStore } from '../src/mms/data/ThreadDataStore'
import * as executionLease from '../src/mms/queue/ThreadExecutionLease'
import { registerThreadLifecycleGate } from '../src/mms/queue/ThreadLifecycleAdmission'
import type { Thread } from '../src/shared/types'

let home: string
let mms: MousseMainService
let ctx: HandlerContext
const call = <T = { thread: Thread }>(method: string, params: Record<string, unknown>) => dispatchMethod(ctx, method, params) as Promise<T>

beforeEach(async () => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'mousse-settings-revision-')))
  process.env.MOUSSE_HOME = home
  mms = await MousseMainService.create({ homeDir: home, headless: true, ownerKind: 'test' })
  withBuiltInAgents(mms.providerInstances)
  await mms.start()
  ctx = { mms, globalSequence: () => 0, connection: { clientType: 'gui' } } as unknown as HandlerContext
})

afterEach(async () => {
  vi.restoreAllMocks()
  await mms.stop()
  rmSync(home, { recursive: true, force: true })
  delete process.env.MOUSSE_HOME
})

/** Replaces the turn's wait for its thread's folders with `turnWait`. Returns whether the turn's wait was reached. */
function turnFolderWait(turnWait: () => Promise<'ready' | 'stopped' | 'aborted'>): () => boolean {
  const waits = vi.spyOn(mms.orchestrator, 'waitForThreadFolders').mockImplementation(turnWait)
  return () => waits.mock.calls.length > 0
}

/** The profile's run engine. */
function engine() {
  return (mms.orchestrator as unknown as { runEngine: import('../src/mms/run/RunEngine').RunEngine }).runEngine
}

const sonnet = { instanceId: 'claude', model: 'sonnet' }
const opus = { instanceId: 'claude', model: 'opus' }

/** A chat that has had its first message, in `mode`. */
function start(thread: Thread, mode: NonNullable<Thread['permissionMode']>): Thread {
  return mms.threads.updateThreadMeta(thread.id, { permissionMode: mode, startedAt: new Date().toISOString() } as never)
}

async function projectThread(): Promise<Thread> {
  const path = join(home, 'repo')
  mkdirSync(path, { recursive: true })
  execFileSync('git', ['init', '-q'], { cwd: path })
  const project = (await call<{ project: { id: string } }>('projects.open', { path })).project
  return (await call('threads.create', { name: 'New Chat', projectId: project.id })).thread
}

describe("a thread's settings revision", () => {
  it('ABA: Sonnet, Opus, Sonnet set elsewhere still refuses a set read before them', async () => {
    const thread = await projectThread()
    const read = (await call('threads.setModel', { threadId: thread.id, model: sonnet })).thread
    for (const model of [opus, sonnet]) await call('threads.setModel', { threadId: thread.id, model })
    expect(mms.threads.getThread(thread.id)?.modelOverride).toEqual(read.modelOverride)
    await expect(call('threads.setModel', { threadId: thread.id, model: opus, ifRevision: read.settingsRevision })).rejects.toMatchObject({ code: 'thread_settings_changed' })
    expect(mms.threads.getThread(thread.id)?.modelOverride?.model).toBe('sonnet')
  })
})

describe('a send bound to what was shown (expect)', () => {
  /** The turn is not run here: the send's options are what the daemon hands it. */
  function captureTurns() {
    return vi.spyOn(mms.orchestrator, 'send').mockResolvedValue({ message: '', actions: [] } as never)
  }

  it('runs on the shown model in the shown mode, never queues, and refuses anything changed', async () => {
    const thread = await projectThread()
    const set = (await call('threads.setModel', { threadId: thread.id, model: sonnet })).thread
    const withMode = start(thread, 'ask')
    const turns = captureTurns()
    const expect_ = { permissionMode: 'ask', model: { instanceId: 'claude', llmProvider: set.modelOverride!.llmProvider, model: 'sonnet' }, settingsRevision: withMode.settingsRevision }
    await call('orchestrator.send', { threadId: thread.id, content: 'hi', expect: expect_ })
    expect(turns).toHaveBeenCalledTimes(1)
    expect(turns.mock.calls[0]![2]).toMatchObject({ refuseQueue: true, modelOverride: expect.objectContaining({ instanceId: 'claude', model: 'sonnet' }) })
    expect(turns.mock.calls[0]![2]).not.toHaveProperty('permissionMode')

    // Each difference is refused before a turn is asked for: the mode, the model, the revision (ABA included).
    await expect(call('orchestrator.send', { threadId: thread.id, content: 'hi', expect: { ...expect_, permissionMode: 'full' } })).rejects.toMatchObject({ code: 'thread_settings_changed', details: { permissionMode: 'ask' } })
    await expect(call('orchestrator.send', { threadId: thread.id, content: 'hi', expect: { ...expect_, model: { ...expect_.model, model: 'opus' } } })).rejects.toMatchObject({ code: 'thread_settings_changed' })
    for (const model of [opus, sonnet]) await call('threads.setModel', { threadId: thread.id, model })
    await expect(call('orchestrator.send', { threadId: thread.id, content: 'hi', expect: expect_ })).rejects.toMatchObject({ code: 'thread_settings_changed', details: { revision: withMode.settingsRevision! + 2 } })
    expect(turns).toHaveBeenCalledTimes(1)
  })

  it('is compared again inside the engine admission: a change made while the send waits for the thread lock is refused', async () => {
    const thread = start(await projectThread(), 'ask')
    const run = engine()
    const lock = (run as unknown as { mutex: { withLock(key: string, fn: () => Promise<void>): Promise<void> } }).mutex
    let release!: () => void
    const held = lock.withLock(thread.id, () => new Promise<void>((resolve) => { release = resolve }))
    // The send has passed the handler's comparison once it asks the engine to admit it.
    let reached!: () => void
    const atDispatch = new Promise<void>((resolve) => { reached = resolve })
    const dispatch = run.dispatch.bind(run)
    vi.spyOn(run, 'dispatch').mockImplementation((...args: Parameters<typeof run.dispatch>) => { reached(); return dispatch(...args) })
    const sending = call('orchestrator.send', { threadId: thread.id, content: 'hi', expect: { permissionMode: 'ask', settingsRevision: thread.settingsRevision } })
    await atDispatch
    await call('threads.setModel', { threadId: thread.id, model: opus })
    release()
    await held
    await expect(sending).rejects.toMatchObject({ code: 'thread_settings_changed', details: { modelOverride: { model: 'opus' } } })
    expect(run.listRuns(thread.id)).toEqual([])
  })

  it.each(['lease timeout', 'Stop'] as const)('a bound turn whose lease wait ends with %s is cancelled and never queued', async (reason) => {
    const thread = await projectThread()
    mms.settings.set({ permissions: { defaultMode: 'ask' } })
    let peer: executionLease.ThreadLeaseHandle | null = null
    const waits = turnFolderWait(async () => {
      peer = executionLease.tryAcquireExecutionLease(mms.threads.getThreadDir(thread.id), { source: 'test-writer' })
      return 'ready'
    })
    let startedWaiting!: () => void
    const waiting = new Promise<void>((resolve) => { startedWaiting = resolve })
    const wait = executionLease.waitAcquireExecutionLease
    vi.spyOn(executionLease, 'waitAcquireExecutionLease').mockImplementation((dir, opts) => {
      startedWaiting()
      return wait(dir, reason === 'lease timeout' ? { ...opts, waitMs: 0 } : opts)
    })
    const sending = call('orchestrator.send', { threadId: thread.id, content: 'hi', expect: { permissionMode: 'ask' } })
    void sending.catch(() => undefined)
    try {
      await waiting
      if (reason === 'Stop') {
        await call('orchestrator.abort', { threadId: thread.id })
        await expect(sending).rejects.toThrow('The thread was stopped before this message started.')
      } else {
        await expect(sending).rejects.toMatchObject({ code: 'thread_busy' })
      }
      expect(waits()).toBe(true)
      expect(peer).not.toBeNull()
      expect(mms.runEngine.queue.list(thread.id)).toEqual([])
      expect(mms.orchestrator.getMessages(thread.id).filter((message) => message.role === 'user')).toEqual([])
      expect(engine().listRuns(thread.id).map((entry) => entry.status)).toEqual(['cancelled'])
    } finally {
      if (peer) executionLease.releaseExecutionLeaseHandle(peer)
    }
  })
})

describe('a change another process made, which this daemon has not read yet', () => {
  /** Another process on the same profile, as a second daemon session would be. */
  function anotherProcess(): ThreadDataStore {
    const threadsHome = (mms.threads as unknown as { homeDir: string }).homeDir
    const profileId = (mms.threads.lifecycleStore as unknown as { profileId: string }).profileId
    const other = new ThreadDataStore(new ProjectManager(threadsHome), threadsHome, { profileId })
    // This daemon's own lifecycle authority stays the one its paths use.
    registerThreadLifecycleGate(threadsHome, mms.threads.lifecycleStore)
    return other
  }

  it('refuses it under the list lock too, when the change lands after the handler checked', async () => {
    const thread = await projectThread()
    const shown = (await call('threads.setModel', { threadId: thread.id, model: sonnet })).thread.settingsRevision!
    mms.threads.listAllThreads()
    const other = anotherProcess()
    // The other process's change lands between the handler's check and this daemon's write.
    const read = mms.threads.threadOnDisk.bind(mms.threads)
    vi.spyOn(mms.threads, 'threadOnDisk').mockImplementationOnce((id: string) => {
      const before = read(id)
      other.updateThreadMeta(thread.id, { permissionMode: 'ask' }, { touch: false })
      return before
    })
    await expect(call('threads.setModel', { threadId: thread.id, model: opus, ifRevision: shown })).rejects.toMatchObject({ code: 'thread_settings_changed' })
    expect(mms.threads.threadOnDisk(thread.id)!.modelOverride?.model).toBe('sonnet')
  })
})
