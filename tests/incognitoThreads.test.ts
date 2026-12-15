/**
 * Incognito chats in the service (issue #3164, slice S1). A chat a Mousse window makes incognito (`Thread.incognito`)
 * is private and in no project. The service deletes it, never archives it, with its subagents and side chats once no
 * window shows it: about 6 s after the last window leaves it, about 30 s after a window's connection drops, a start,
 * or its making. Its agents start no threads that would outlive it and no automations. Private threads made before it
 * are never touched.
 *
 * Rules of the issue covered here: 1, 2, 3, 4 (what it leaves outside its folder: deletedThreadCopies.test.ts), 5 and 8. A delete with a
 * running turn and a question: threadDeleteRunning.test.ts. The window letting go when it shows the blank new chat:
 * guiIpcThreadRouting.test.ts and renderer/newChatLetsGoOfThread.test.ts.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { EventEmitter } from 'node:events'
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { WebContents } from 'electron'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MousseMainService } from '../src/mms/MousseMainService'
import { MmsProtocolServer } from '../src/mms/protocol/server'
import { GuiMmsController } from '../src/main/mms/GuiMmsController'
import { dispatchMethod, type HandlerContext } from '../src/mms/protocol/handlers'
import type { ProtocolClientType } from '../src/mms/protocol/types'
import { IncognitoThreadReaper, type IncognitoReaperDeps, type IncognitoRootState } from '../src/mms/lifecycle/IncognitoThreadReaper'
import { scheduleTools } from '../src/mms/run/mcp/appTools/schedules'
import { threadTools } from '../src/mms/run/mcp/appTools/thread'
import { automationTools } from '../src/mms/run/mcp/appTools/automations'
import type { MousseTool, ToolCallContext } from '../src/mms/run/mcp/appTools/types'
import type { Thread } from '../src/shared/types'
import { currentLifecycleOperation } from '../src/shared/resourceLifecycle'
import { TRASH_TO_ARCHIVE_MARKER } from '../src/mms/lifecycle/trashToArchive'
import { INCOGNITO_THREADS_CAPABILITY } from '../src/mms/protocol/types'
import { LocalMmsClient } from '../src/mms/protocol/client'

const at = '2026-12-14T12:00:00.000Z'
const thread = (id: string, patch: Partial<Thread> = {}): Thread => ({ id, name: id, createdAt: at, updatedAt: at, order: 0, ...patch })
const below = (rootId: string, relationship: 'subagent' | 'side' = 'subagent') => ({ lineage: { parentThreadId: rootId, rootThreadId: rootId, relationship } })

/**
 * The reaper with its daemon ports faked. What it is given, as rows below:
 * - who lets go: a window leaves (`left`), a window's connection closes, the service starts, a chat is made unshown;
 * - what a window shows: the chat, its subagent, its side chat, a workflow agent it owns (`owners`), nothing;
 * - which thread: an incognito chat, a private thread made before (`localOnly` only), an ordinary thread, a chat that
 *   was kept (its flag cleared);
 * - while it is deleted: a window that shows it again (after the commit), a delete that is refused, the service stopping;
 * - a window whose connection dropped while another window still shows the chat, or that came back;
 * - a chat on its way into or out of the trash, which is not listed (`unlisted`);
 * - a full scan or a thread list that cannot be read.
 * Its clock is a real scheduler's: `elapse` runs each timer when it is due, in order, never one that is not.
 */
function reaperHarness(threads: Thread[]) {
  let list = [...threads]
  const unlisted = new Map<string, 'committed' | 'returning'>()
  const committed = new Set<string>()
  const owners = new Map<string, string>()
  const viewed = new Set<string>()
  const timers = new Map<number, { at: number; run: () => void }>()
  let nextTimer = 0
  let clock = 0
  const steps: string[] = []
  let refusals = 0
  const rootOf = (id: string): string | undefined => {
    const entry = list.find((candidate) => candidate.id === id)
    if (!entry) return undefined
    const rootId = entry.lineage?.rootThreadId ?? owners.get(id) ?? id
    const root = rootId === id ? entry : list.find((candidate) => candidate.id === rootId)
    return root?.incognito === true && !root.lineage ? root.id : undefined
  }
  const deps = {
    scanRoots: vi.fn(() => [...list.filter((entry) => entry.incognito === true && !entry.lineage).map((entry) => entry.id), ...unlisted.keys()]),
    rootState: vi.fn((id: string): IncognitoRootState => {
      const listed = list.find((entry) => entry.id === id)
      if (committed.has(id) && (listed || unlisted.has(id))) return 'committed'
      if (listed) return listed.incognito === true && !listed.lineage ? 'listed' : 'gone'
      return unlisted.get(id) ?? 'gone'
    }),
    rootOf: vi.fn(rootOf),
    listThreads: vi.fn(() => list),
    isViewed: (id: string) => viewed.has(id),
    commit: vi.fn((id: string) => { steps.push(`commit ${id}`); committed.add(id) }),
    stop: vi.fn(async (id: string) => { steps.push(`stop ${id}`) }),
    quiesce: vi.fn((id: string) => { steps.push(`quiesce ${id}`) }),
    deleteForGood: vi.fn(async (id: string) => {
      if (refusals > 0) {
        refusals -= 1
        throw new Error('a terminal is busy')
      }
      steps.push(`delete ${id}`)
      list = list.filter((entry) => entry.id !== id && entry.lineage?.rootThreadId !== id && owners.get(entry.id) !== id)
      unlisted.delete(id)
      committed.delete(id)
    }),
    log: vi.fn(),
    now: () => clock,
    timers: {
      setTimeout: (run: () => void, ms: number) => { const handle = ++nextTimer; timers.set(handle, { at: clock + ms, run }); return handle },
      clearTimeout: (handle: unknown) => { timers.delete(handle as number) }
    }
  } satisfies IncognitoReaperDeps
  const reaper = new IncognitoThreadReaper(deps)
  /** What the deletes started do settles. */
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0))
  /**
   * `ms` pass (a minute: every wait). Each timer due by then runs at its time, the soonest first, with what it arms
   * meanwhile; one cancelled meanwhile does not. The deletes they start finish.
   */
  const elapse = async (ms = 60_000) => {
    const target = clock + ms
    for (let fired = 0; ; fired++) {
      if (fired > 200) throw new Error('timers keep firing: one is armed again at once')
      const due = [...timers].filter(([, timer]) => timer.at <= target).sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0]
      if (!due) break
      timers.delete(due[0])
      clock = Math.max(clock, due[1].at)
      due[1].run()
      await settle()
    }
    clock = target
    await settle()
  }
  /** A window shows `id`, or stops showing it (`left`, or its connection closed). */
  const show = (id: string) => { viewed.add(id); reaper.viewChanged(id, true) }
  const leave = (id: string, cause: 'left' | 'connection-closed' = 'left') => { viewed.delete(id); reaper.viewChanged(id, false, cause) }
  return {
    reaper, deps, viewed, unlisted, owners, steps, elapse, settle, show, leave,
    at: (ms: number) => { clock = ms },
    /** The timers armed now: their handles, and how long until each is due, in ms. */
    armed: () => [...timers.values()].map((timer) => timer.at - clock),
    handles: () => [...timers.keys()],
    threads: () => list,
    add: (entry: Thread) => { list = [...list, entry] },
    remove: (id: string) => { list = list.filter((entry) => entry.id !== id) },
    refuse: (times: number) => { refusals = times },
    update: (id: string, patch: Partial<Thread>) => { list = list.map((entry) => (entry.id === id ? { ...entry, ...patch } : entry)) }
  }
}

describe('when the reaper deletes an incognito chat', () => {
  const family = () => [
    thread('chat', { incognito: true, localOnly: true }),
    thread('helper', { incognito: true, localOnly: true, ...below('chat') }),
    thread('side', { incognito: true, localOnly: true, ...below('chat', 'side') }),
    thread('older-private', { localOnly: true }),
    thread('ordinary')
  ]

  it('deletes it 6 s after the last window leaves it, and 30 s after a window\'s connection closes (rule 2)', async () => {
    const h = reaperHarness(family())
    h.reaper.start()
    h.show('chat')
    expect(h.reaper.pending()).toEqual({})
    h.leave('chat')
    expect(h.reaper.pending()).toEqual({ chat: 6_000 })
    await h.elapse()
    expect(h.steps).toEqual(['commit chat', 'quiesce chat', 'stop chat', 'quiesce chat', 'delete chat'])
    const dropped = reaperHarness(family())
    dropped.reaper.start()
    dropped.show('chat')
    dropped.leave('chat', 'connection-closed')
    expect(dropped.reaper.pending()).toEqual({ chat: 30_000 })
  })

  it('keeps it when a window shows it again before then, or still shows its subagent or side chat (rule 2)', async () => {
    const h = reaperHarness(family())
    h.reaper.start()
    h.show('chat')
    h.leave('chat')
    h.show('chat')
    expect(h.reaper.pending()).toEqual({})
    // The chat and what is below it count as one.
    h.show('side')
    h.leave('chat')
    expect(h.reaper.pending()).toEqual({})
    h.leave('side')
    expect(h.reaper.pending()).toEqual({ chat: 6_000 })
    h.show('helper')
    expect(h.reaper.pending()).toEqual({})
    await h.elapse()
    expect(h.deps.deleteForGood).not.toHaveBeenCalled()
  })

  it('waits for a window whose connection dropped, also while another window still showed the chat (rule 2)', () => {
    const h = reaperHarness(family())
    h.reaper.start()
    h.show('chat')
    // Window A's connection drops while window B still shows the chat: A is owed its 30 s.
    h.reaper.viewChanged('chat', true, 'connection-closed')
    expect(h.reaper.pending()).toEqual({})
    h.at(4_000)
    h.leave('chat')
    expect(h.reaper.pending()).toEqual({ chat: 26_000 })
    // The control: once nothing is owed any more, a leave waits its 6 s.
    h.at(40_000)
    h.show('chat')
    h.leave('chat')
    expect(h.reaper.pending()).toEqual({ chat: 6_000 })
  })

  it('waits 30 s at a start, and for a chat just made, for a window to show it (rule 3)', () => {
    const h = reaperHarness([...family(), thread('shown', { incognito: true, localOnly: true })])
    h.viewed.add('shown')
    h.reaper.start()
    // Only the incognito chats no window shows; their subagents go with them.
    expect(h.reaper.pending()).toEqual({ chat: 30_000 })
    h.reaper.created(thread('new', { incognito: true, localOnly: true }))
    h.reaper.created(thread('new-private', { localOnly: true }))
    expect(h.reaper.pending()).toEqual({ chat: 30_000, new: 30_000 })
  })

  it('finds a chat it knows on its way back from the trash, before it is listed, and deletes it once its wait passed (N3)', async () => {
    const h = reaperHarness(family())
    h.reaper.start()
    h.show('chat')
    // Put back from the trash: announced while it moves back, before it is listed, and the window's leave was lost.
    h.viewed.delete('chat')
    h.remove('chat')
    h.unlisted.set('chat', 'returning')
    h.reaper.listChanged()
    await h.elapse(0)
    expect(h.reaper.pending()).toEqual({ chat: 30_000 })
    // Listed later, with no event of its own; nothing else asks for a check.
    h.unlisted.delete('chat')
    h.add(thread('chat', { incognito: true, localOnly: true }))
    await h.elapse(30_000)
    expect(h.steps).toContain('delete chat')
    expect(h.reaper.pending()).toEqual({})
  })

  it('looks at nothing while there is no incognito chat, its only timer the backstop scan, and wakes when one is made (cost)', async () => {
    const h = reaperHarness([thread('older-private', { localOnly: true }), thread('ordinary')])
    h.reaper.start()
    expect(h.deps.scanRoots).toHaveBeenCalledTimes(1)
    expect(h.armed()).toEqual([600_000])
    const backstop = h.handles()
    // Events about other threads, and a check asked for, look at nothing.
    h.reaper.listChanged()
    h.reaper.viewChanged('ordinary', false, 'left')
    h.reaper.check()
    await h.elapse()
    expect(h.deps.rootState).not.toHaveBeenCalled()
    expect(h.deps.listThreads).not.toHaveBeenCalled()
    expect(h.deps.scanRoots).toHaveBeenCalledTimes(1)
    // The backstop's own timer, not fired yet.
    expect(h.handles()).toEqual(backstop)
    expect(h.armed()).toEqual([540_000])
    // The control: a chat made now arms it, and the check looks at that chat alone.
    const made = thread('new', { incognito: true, localOnly: true })
    h.add(made)
    h.reaper.created(made)
    expect(h.armed()).toEqual([0])
    await h.elapse(0)
    expect(new Set(h.deps.rootState.mock.calls.map(([id]) => id))).toEqual(new Set(['new']))
  })

  it('misses no chat: a start scan that failed is tried again, a trash or restore names one, a backstop scan finds the rest (item 1)', async () => {
    const h = reaperHarness([thread('ordinary'), thread('first', { incognito: true, localOnly: true })])
    h.deps.scanRoots.mockImplementationOnce(() => { throw new Error('EIO: i/o error') })
    h.reaper.start()
    expect(h.reaper.pending()).toEqual({})
    // The next check scans again.
    await h.elapse(30_000)
    expect(h.reaper.pending()).toEqual({ first: 30_000 })
    // A restore names a chat no scan or creation told it of, before it is listed.
    h.unlisted.set('restored', 'returning')
    h.reaper.listChanged('restored')
    h.reaper.listChanged('ordinary')
    await h.elapse(0)
    expect(h.reaper.pending()).toEqual({ first: 30_000, restored: 30_000 })
    // A chat no event named (a fork published again by a replay) is found by the backstop scan.
    h.add(thread('silent', { incognito: true, localOnly: true }))
    await h.elapse(5 * 60_000)
    expect(h.reaper.pending()).not.toHaveProperty('silent')
    await h.elapse(5 * 60_000)
    expect(h.reaper.pending()).toEqual({ silent: 30_000 })
  })

  it('reads the thread list once per check, however many chats it knows (item 3)', () => {
    const h = reaperHarness([...family(), thread('other', { incognito: true, localOnly: true }), thread('third', { incognito: true, localOnly: true })])
    h.reaper.start()
    h.deps.listThreads.mockClear()
    h.reaper.check()
    expect(h.deps.listThreads).toHaveBeenCalledTimes(1)
  })

  it('commits before it ends anything: a window that shows the chat after that is not a reason to keep it (commit at start)', async () => {
    const h = reaperHarness(family())
    h.reaper.start()
    h.show('chat')
    h.leave('chat')
    // A window comes back while the chat's work ends: the delete was committed first, and goes on.
    h.deps.stop.mockImplementationOnce(async (id: string) => { h.steps.push(`stop ${id}`); h.show('chat') })
    await h.elapse(6_000)
    expect(h.steps).toEqual(['commit chat', 'quiesce chat', 'stop chat', 'quiesce chat', 'delete chat'])
    // The control: shown again before its wait ended, nothing of it is committed or ended.
    const kept = reaperHarness(family())
    kept.reaper.start()
    kept.show('chat')
    kept.leave('chat')
    await kept.elapse(5_000)
    kept.show('chat')
    await kept.elapse()
    expect(kept.steps).toEqual([])
  })

  it('counts a window that shows a workflow agent of the chat as showing the chat', async () => {
    const h = reaperHarness([...family(), thread('agent', { localOnly: true })])
    h.owners.set('agent', 'chat')
    h.reaper.start()
    h.show('agent')
    h.leave('chat')
    await h.elapse()
    expect(h.reaper.pending()).toEqual({})
    expect(h.steps).toEqual([])
    h.leave('agent')
    expect(h.reaper.pending()).toEqual({ chat: 6_000 })
  })

  it('starts no delete it has not committed while the thread list cannot be read, and keeps checking', async () => {
    const h = reaperHarness([...family(), thread('gone-chat', { incognito: true, localOnly: true })])
    h.reaper.start()
    h.remove('gone-chat')
    h.unlisted.set('gone-chat', 'committed')
    h.deps.listThreads.mockImplementation(() => { throw new Error('EIO: i/o error') })
    await h.elapse()
    // The committed one goes on; the other waits for a list it can read.
    expect(h.steps).toContain('delete gone-chat')
    expect(h.steps).not.toContain('delete chat')
    expect(h.armed().length).toBe(1)
    // Read again: the chat no window shows goes too.
    h.deps.listThreads.mockImplementation(() => h.threads())
    await h.elapse()
    expect(h.steps).toContain('delete chat')
  })

  it('tries a backstop scan that failed again half a minute later, not at once', async () => {
    const h = reaperHarness([thread('ordinary')])
    h.reaper.start()
    h.deps.scanRoots.mockImplementation(() => { throw new Error('EIO: i/o error') })
    await h.elapse(10 * 60_000)
    expect(h.deps.scanRoots).toHaveBeenCalledTimes(2)
    expect(h.armed()).toEqual([30_000])
    await h.elapse(30_000)
    expect(h.deps.scanRoots).toHaveBeenCalledTimes(3)
  })

  it('goes on with a delete whose chat is in the trash, whatever a window shows late (R1)', async () => {
    const h = reaperHarness(family())
    h.reaper.start()
    h.remove('chat')
    h.unlisted.set('chat', 'committed')
    h.viewed.add('chat')
    h.viewed.add('helper')
    // No event said so: the next check finds it.
    await h.elapse(30_000)
    expect(h.steps).toContain('delete chat')
  })

  it('waits its retry for a chat in the trash whose delete was refused, instead of trying again at once', async () => {
    const h = reaperHarness(family())
    h.reaper.start()
    h.remove('chat')
    h.unlisted.set('chat', 'committed')
    h.refuse(1)
    await h.elapse(30_000)
    expect(h.deps.deleteForGood).toHaveBeenCalledTimes(1)
    // The delete's end, and the next check, find it waiting its minute.
    await h.elapse(30_000)
    expect(h.deps.deleteForGood).toHaveBeenCalledTimes(1)
    await h.elapse(30_000)
    expect(h.steps).toContain('delete chat')
  })

  it('ends what a dropped window was owed once a window shows the chat again (N2)', () => {
    const h = reaperHarness(family())
    h.reaper.start()
    h.show('chat')
    h.leave('chat', 'connection-closed')
    expect(h.reaper.pending()).toEqual({ chat: 30_000 })
    // The window comes back a second later and leaves the next: 6 s from then, not what was owed at the drop.
    h.at(1_000)
    h.show('chat')
    h.at(2_000)
    h.leave('chat')
    expect(h.reaper.pending()).toEqual({ chat: 6_000 })
  })

  it('deletes one chat at a time: one due with another waits for that delete to end', async () => {
    const h = reaperHarness([...family(), thread('other', { incognito: true, localOnly: true })])
    h.reaper.start()
    let release = () => {}
    const deleteForGood = h.deps.deleteForGood.getMockImplementation()!
    h.deps.deleteForGood.mockImplementationOnce(async (id: string) => {
      await new Promise<void>((resolve) => { release = resolve })
      return deleteForGood(id)
    })
    await h.elapse()
    expect(h.deps.deleteForGood).toHaveBeenCalledTimes(1)
    expect(h.deps.quiesce).toHaveBeenCalledTimes(2)
    release()
    await h.elapse(0)
    expect(h.steps.filter((step) => step.startsWith('delete'))).toEqual(['delete chat', 'delete other'])
  })

  it('never deletes a private thread made before, an ordinary thread, or a chat that was kept (rule 8)', async () => {
    const h = reaperHarness(family())
    h.reaper.start()
    for (const id of ['older-private', 'ordinary']) {
      h.reaper.viewChanged(id, false, 'left')
      await h.reaper.reap(id)
    }
    expect(h.reaper.pending()).toEqual({ chat: 30_000 })
    // Kept while it waited: its flag is cleared, and it stays.
    h.update('chat', { incognito: undefined })
    await h.elapse()
    expect(h.deps.deleteForGood).not.toHaveBeenCalled()
    expect(h.deps.quiesce).not.toHaveBeenCalled()
  })

  it('ends its work before the delete: what is not a run, then every run of the family, then what they left (rule 4)', async () => {
    const h = reaperHarness(family())
    h.reaper.start()
    await h.reaper.reap('chat')
    expect(h.steps).toEqual(['commit chat', 'quiesce chat', 'stop chat', 'quiesce chat', 'delete chat'])
  })

  it('waits, when it stops, for a delete on its way, which then goes no further', async () => {
    const h = reaperHarness(family())
    h.reaper.start()
    let release = () => {}
    h.deps.stop.mockImplementationOnce(async (id: string) => {
      h.steps.push(`stop ${id}`)
      await new Promise<void>((resolve) => { release = resolve })
    })
    const reaping = h.reaper.reap('chat')
    await vi.waitFor(() => expect(h.steps).toContain('stop chat'))
    let stopped = false
    const stopping = h.reaper.stop().then(() => { stopped = true })
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(stopped).toBe(false)
    release()
    await stopping
    await reaping
    expect(h.deps.deleteForGood).not.toHaveBeenCalled()
    expect(h.deps.log).not.toHaveBeenCalled()
    expect(h.reaper.pending()).toEqual({})
  })

  it('tries a refused delete again a minute later, and logs it once', async () => {
    const h = reaperHarness(family())
    h.reaper.start()
    h.refuse(2)
    await h.elapse()
    expect(h.reaper.pending()).toEqual({ chat: 60_000 })
    await h.elapse()
    expect(h.reaper.pending()).toEqual({ chat: 60_000 })
    expect(h.deps.log).toHaveBeenCalledTimes(1)
    await h.elapse()
    expect(h.steps.at(-1)).toBe('delete chat')
    expect(h.reaper.pending()).toEqual({})
  })
})

describe('incognito chats in the service', () => {
  let home: string
  let mms: MousseMainService

  beforeEach(async () => {
    home = mkdtempSync(join(tmpdir(), 'mousse-incognito-'))
    process.env.MOUSSE_HOME = home
    mms = await MousseMainService.create({ homeDir: home, headless: true, ownerKind: 'test' })
    await mms.start()
  }, 60_000)

  afterEach(async () => {
    await mms.stop()
    try {
      rmSync(home, { recursive: true, force: true })
    } catch {
      /* ignore */
    }
    delete process.env.MOUSSE_HOME
  }, 60_000)

  /** A request as `clientType` makes it; `undefined` is a phone's backend, which has no connection. */
  const as = (clientType: ProtocolClientType | undefined, connection: Record<string, unknown> = {}) =>
    (method: string, params: Record<string, unknown> = {}) =>
      dispatchMethod(
        { mms, globalSequence: () => 0, ...(clientType ? { connection: { id: `c-${clientType}`, clientType, ...connection } } : {}) } as unknown as HandlerContext,
        method,
        params
      )
  const orchestrator = () => mms.orchestrator as unknown as {
    createChildThread(request: Record<string, unknown>): { threadId: string }
    createForkThread(creation: Record<string, unknown>): { threadId: string }
    createThreadAsAgent(input: Record<string, unknown>, options: Record<string, unknown>): Promise<unknown>
  }
  const incognito = (name = 'Throwaway') => mms.threads.createThread(name, undefined, undefined, { incognito: true, started: true })

  it('is made only by a Mousse window on this computer, always private and in no project (rule 1)', async () => {
    const made = (await as('gui')('threads.create', { name: 'Throwaway', incognito: true })) as { thread: Thread }
    expect(made.thread).toMatchObject({ incognito: true, localOnly: true })
    expect(made.thread.projectId).toBeUndefined()
    // Written with its first meta.json, and kept by every later write.
    const meta = JSON.parse(readFileSync(join(mms.threads.getThreadDir(made.thread.id), 'meta.json'), 'utf8')) as Thread
    expect(meta).toMatchObject({ incognito: true, localOnly: true })
    expect(mms.threads.updateThreadMeta(made.thread.id, { name: 'Renamed' }).incognito).toBe(true)
    // The CLI, another computer (also a window's call it carries), a phone or any other client makes none.
    const callers = [as('cli'), as('bridge'), as('test'), as(undefined), as('gui', { bridgeCaller: { node: 'nod_other' } })]
    for (const [index, call] of callers.entries())
      await expect(call('threads.create', { name: 'Not here', incognito: true }), String(index)).rejects.toMatchObject({ code: 'invalid_params' })
    // Nor one with a project, a worktree, a branch or an expiry; and it is given no expiry later.
    const later = new Date(Date.now() + 3_600_000).toISOString()
    for (const extra of [{ projectId: 'p1' }, { worktreeEnabled: true }, { baseBranch: 'main' }, { expiresAt: later }])
      await expect(as('gui')('threads.create', { name: 'No', incognito: true, ...extra }), JSON.stringify(extra)).rejects.toMatchObject({ code: 'invalid_params' })
    await expect(as('gui')('threads.setExpiry', { threadId: made.thread.id, expiresAt: later })).rejects.toMatchObject({ code: 'invalid_params' })
    expect(mms.threads.listAllThreads().filter((entry) => entry.incognito).map((entry) => entry.id)).toEqual([made.thread.id])
  })

  it('waits for windows as rule 2 says, through the windows\' own calls', async () => {
    const chat = incognito()
    const helper = orchestrator().createChildThread({ parentThreadId: chat.id, parentRunId: 'run-1', clientRequestId: 'c1', prompt: 'Look', workspace: 'shared', wake: 'none' })
    const older = mms.threads.createThread('Older private', undefined, undefined, { localOnly: true, started: true })
    // Made, and no window shows it yet.
    expect(mms.incognitoReaper.pending()).toEqual({ [chat.id]: 30_000 })
    const first = new AbortController()
    const window = (id: string, lifetime?: AbortSignal) => (threadId: string, focused: boolean) =>
      as('gui', { id, ...(lifetime ? { lifetime } : {}) })('threads.focus', { threadId, focused })
    await window('w1', first.signal)(chat.id, true)
    expect(mms.incognitoReaper.pending()).toEqual({})
    // A second window shows its subagent: the chat stays while either is shown.
    await window('w2')(helper.threadId, true)
    await window('w1')(chat.id, false)
    expect(mms.incognitoReaper.pending()).toEqual({})
    await window('w2')(helper.threadId, false)
    expect(mms.incognitoReaper.pending()).toEqual({ [chat.id]: 6_000 })
    await window('w1', first.signal)(chat.id, true)
    expect(mms.incognitoReaper.pending()).toEqual({})
    // The window's connection closes without leaving it: it may come back.
    first.abort()
    expect(mms.incognitoReaper.pending()).toEqual({ [chat.id]: 30_000 })
    // An older private thread a window leaves is not waited for (rule 8).
    await window('w3')(older.id, true)
    await window('w3')(older.id, false)
    expect(mms.incognitoReaper.pending()).toEqual({ [chat.id]: 30_000 })
  })

  it('keeps for a window whose connection dropped the wait it is owed, also while another window showed the chat (rule 2)', async () => {
    const chat = incognito()
    const dropped = new AbortController()
    const window = (id: string, lifetime?: AbortSignal) => (focused: boolean) =>
      as('gui', { id, ...(lifetime ? { lifetime } : {}) })('threads.focus', { threadId: chat.id, focused })
    await window('a', dropped.signal)(true)
    await window('b')(true)
    // Window A's connection drops while B still shows the chat; then B leaves.
    dropped.abort()
    expect(mms.incognitoReaper.pending()).toEqual({})
    await window('b')(false)
    const wait = mms.incognitoReaper.pending()[chat.id]
    expect(wait).toBeGreaterThan(25_000)
    expect(wait).toBeLessThanOrEqual(30_000)
  })

  it('finishes a chat a failed move left halfway into the trash, and never puts one back in Archived (D5)', async () => {
    const halfway = incognito('Left draining')
    const unrecorded = incognito('Left in the trash with no delete recorded')
    const store = mms.threads.lifecycleStore
    const settle = store.withMutationSettlement.bind(store)
    const failing = new Set([halfway.id, unrecorded.id])
    vi.spyOn(store, 'withMutationSettlement').mockImplementation(<T,>(taskId: string, operationId: string, fn: () => T): T => {
      // The settlement after the fence fails once for each: the move stops with the record draining.
      if (failing.delete(taskId)) throw new Error('EBUSY: resource busy or locked')
      return settle(taskId, operationId, fn)
    })
    for (const chat of [halfway, unrecorded]) {
      await mms.incognitoReaper.reap(chat.id)
      expect(store.get(chat.id)?.state, chat.name).toBe('draining')
    }
    // The reaper is held off (its delete is committed and would go on at once), so the passes below meet them alone.
    await mms.incognitoReaper.stop()
    // A cleanup pass keeps the delete recorded for both, though neither is in the trash yet: it is committed.
    await mms.storageCleanup.run('manual')
    const deletes = (mms as unknown as { threadDeletes: { committed(id: string): boolean; forgetIntent(id: string): void } }).threadDeletes
    for (const chat of [halfway, unrecorded]) expect(deletes.committed(chat.id), chat.name).toBe(true)
    // One whose record is lost anyway (an older version's trash) has its move finished, as a start does...
    deletes.forgetIntent(unrecorded.id)
    await mms.lifecycle.recover(unrecorded.id)
    expect(store.get(unrecorded.id)?.state).toBe('trashed')
    // ...and the start's pass leaves it in the trash, never back in Archived.
    expect(await mms.finishCutShortDeletes()).toContainEqual(expect.objectContaining({ taskId: unrecorded.id, outcome: 'kept' }))
    expect(store.get(unrecorded.id)?.state).toBe('trashed')
    expect(mms.threads.getThread(unrecorded.id)).toBeUndefined()
    // Started again, the reaper finds both where they are, finishes the move of the one left draining, and deletes both.
    mms.incognitoReaper.start()
    for (const chat of [halfway, unrecorded]) {
      await mms.incognitoReaper.reap(chat.id)
      expect(store.get(chat.id)?.state, chat.name).toBe('purged')
    }
  }, 60_000)

  it('finishes the move of a thread of the chat left halfway into the trash, then deletes them together (D5)', async () => {
    const chat = incognito()
    const side = orchestrator().createForkThread({ kind: 'fork', sourceThreadId: chat.id, sourceRunId: 'run-1', sideChat: true }).threadId
    mms.threads.publishPendingFork(side)
    const store = mms.threads.lifecycleStore
    expect(store.get(side)?.parentTaskId).toBe(chat.id)
    const settle = store.withMutationSettlement.bind(store)
    let failing = true
    vi.spyOn(store, 'withMutationSettlement').mockImplementation(<T,>(taskId: string, operationId: string, fn: () => T): T => {
      if (taskId === side && failing) {
        failing = false
        throw new Error('EBUSY: resource busy or locked')
      }
      return settle(taskId, operationId, fn)
    })
    // The side chat's own move into the trash stops after its fence: it is left draining, owned by the chat.
    await expect(mms.lifecycle.trash({ taskId: side, operationId: randomUUID() })).rejects.toThrow('EBUSY')
    expect(store.get(side)?.state).toBe('draining')
    await mms.incognitoReaper.reap(chat.id)
    for (const id of [chat.id, side]) expect(store.get(id)?.state, id).toBe('purged')
  }, 60_000)

  it('finds a chat whose move into the trash renamed its folder but did not record it, and deletes it (R2)', async () => {
    const chat = incognito()
    const store = mms.threads.lifecycleStore
    const update = store.update.bind(store)
    let broken = false
    vi.spyOn(store, 'update').mockImplementation(((taskId: string, change: (record: never) => unknown) => update(taskId, (current) => {
      const result = change(current as never)
      // The folder is renamed in this write; the record of it is lost (a full disk, a crash).
      if (taskId === chat.id && !broken && currentLifecycleOperation(current)?.phase === 'moved') {
        broken = true
        throw new Error('EIO: i/o error')
      }
      return result
    })) as typeof store.update)
    await mms.incognitoReaper.reap(chat.id)
    const left = store.get(chat.id)!
    expect(left.state).toBe('trash-moving')
    // The record still names the folder it left, and the list read afresh (as after a restart) has no row for it.
    expect(existsSync(join(left.location, 'meta.json'))).toBe(false)
    ;(mms.threads as unknown as { invalidateListCache(): void }).invalidateListCache()
    expect(mms.threads.listAllThreads().some((thread) => thread.id === chat.id)).toBe(false)
    expect(mms.threads.getThread(chat.id)).toBeUndefined()
    await mms.incognitoReaper.reap(chat.id)
    expect(store.get(chat.id)?.state).toBe('purged')
  }, 60_000)

  it('looks at no thread list and no lifecycle record in a check while there is no incognito chat (cost)', () => {
    mms.threads.createThread('Ordinary', undefined, undefined, { started: true })
    mms.threads.createThread('Older private', undefined, undefined, { localOnly: true, started: true })
    const records = vi.spyOn(mms.threads.lifecycleStore, 'list')
    const threads = vi.spyOn(mms.threads, 'listAllThreads')
    const record = vi.spyOn(mms.threads.lifecycleStore, 'get')
    mms.incognitoReaper.check()
    expect(records).not.toHaveBeenCalled()
    expect(threads).not.toHaveBeenCalled()
    expect(record).not.toHaveBeenCalled()
  })

  it('commits the delete once the chat is in the trash: a window that shows it late is told it is deleted (R1)', async () => {
    const chat = incognito()
    const helper = orchestrator().createChildThread({ parentThreadId: chat.id, parentRunId: 'run-1', clientRequestId: 'c1', prompt: 'Look', workspace: 'shared', wake: 'none' })
    const store = mms.threads.lifecycleStore
    const trashThread = mms.trashThread.bind(mms)
    const late: unknown[] = []
    vi.spyOn(mms, 'trashThread').mockImplementation(async (...args: Parameters<typeof mms.trashThread>) => {
      const record = await trashThread(...args)
      // A window shows the chat, and its subagent, right after the chat went to the trash.
      if (args[0] === chat.id) {
        for (const threadId of [chat.id, helper.threadId])
          late.push(await as('gui', { id: 'late-window' })('threads.focus', { threadId, focused: true }))
      }
      return record
    })
    await mms.incognitoReaper.reap(chat.id)
    expect(late).toEqual([{ routed: false, focused: false, deleted: true }, { routed: false, focused: false, deleted: true }])
    for (const id of [chat.id, helper.threadId]) expect(store.get(id)?.state, id).toBe('purged')
    expect(mms.orchestrator.residency.isViewed(chat.id)).toBe(false)
  }, 60_000)

  it('commits the whole chat once its delete is recorded: a window is told it is deleted, and a failure is tried again, never put back (item 2)', async () => {
    const chat = incognito()
    const helper = orchestrator().createChildThread({ parentThreadId: chat.id, parentRunId: 'run-1', clientRequestId: 'c1', prompt: 'Look', workspace: 'shared', wake: 'none' })
    // A workflow agent's thread is the chat's through the lifecycle store, with no lineage and no flag of its own.
    const agent = mms.threads.ensureExecutionThread('incognito-test/workflow-agent', 'Workflow agent', undefined, { parentTaskId: chat.id }, { localOnly: true })
    const store = mms.threads.lifecycleStore
    const focus = (threadId: string) => as('gui', { id: 'window' })('threads.focus', { threadId, focused: true })
    const told: unknown[] = []
    vi.spyOn(mms, 'trashThread').mockImplementationOnce(async () => {
      // Recorded, nothing moved yet: a window that shows the chat, its subagent or its workflow agent is told it is deleted.
      for (const threadId of [chat.id, helper.threadId, agent.id]) told.push(await focus(threadId))
      throw new Error('EIO: i/o error')
    })
    await mms.incognitoReaper.reap(chat.id)
    expect(told).toEqual([chat.id, helper.threadId, agent.id].map(() => ({ routed: false, focused: false, deleted: true })))
    // The trash failed: nothing went back, nothing was shown, and the chat stays committed.
    expect(store.get(chat.id)?.state ?? 'active').toBe('active')
    for (const threadId of [chat.id, helper.threadId, agent.id]) expect(mms.orchestrator.residency.isViewed(threadId), threadId).toBe(false)
    expect(await focus(chat.id)).toEqual({ routed: false, focused: false, deleted: true })
    // The next try goes on from there, whatever a window shows.
    await mms.incognitoReaper.reap(chat.id)
    for (const id of [chat.id, helper.threadId]) expect(store.get(id)?.state, id).toBe('purged')
  }, 60_000)

  it('runs no workflow on an incognito chat or a thread of it, so no workflow input outlives it (item 2)', async () => {
    const chat = incognito()
    const helper = orchestrator().createChildThread({ parentThreadId: chat.id, parentRunId: 'run-1', clientRequestId: 'c1', prompt: 'Look', workspace: 'shared', wake: 'none' })
    const ordinary = mms.threads.createThread('Ordinary', undefined, undefined, { started: true })
    const runs = mms.platform.workflowRuns
    const start = (threadId: string) => ({ profileId: mms.profileId, threadId, definitionId: 'missing-definition', requestId: randomUUID(), input: {} }) as unknown as Parameters<typeof runs.start>[0]
    for (const threadId of [chat.id, helper.threadId]) {
      await expect(runs.start(start(threadId), { connectionId: 'window', source: 'gui' } as never), threadId).rejects.toThrow('cannot run workflows')
      expect(() => runs.validateStart(start(threadId)), threadId).toThrow('cannot run workflows')
    }
    // The control: an ordinary thread gets as far as its definition.
    await expect(runs.start(start(ordinary.id), { connectionId: 'window', source: 'gui' } as never)).rejects.not.toThrow('cannot run workflows')
  }, 60_000)

  it('finishes a committed delete as it was recorded when someone deletes the chat again, and never puts it back', async () => {
    const chat = incognito()
    const store = mms.threads.lifecycleStore
    const deletes = (mms as unknown as { threadDeletes: { committed(id: string): boolean } }).threadDeletes
    const purge = vi.spyOn(mms.lifecycle.cleanup, 'purge').mockRejectedValue(Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' }))
    await mms.incognitoReaper.reap(chat.id)
    expect(store.get(chat.id)?.state).toBe('trashed')
    expect(deletes.committed(chat.id)).toBe(true)
    // A Delete from a window or a script, as for any thread in the trash: it goes on with the committed record.
    await as('gui', { id: 'window' })('threads.delete', { threadId: chat.id }).catch(() => undefined)
    await mms.storageCleanup.deletesSettled()
    expect(deletes.committed(chat.id)).toBe(true)
    expect(store.get(chat.id)?.state).toBe('trashed')
    expect(mms.threads.getThread(chat.id)).toBeUndefined()
    purge.mockRestore()
    await mms.incognitoReaper.reap(chat.id)
    expect(store.get(chat.id)?.state).toBe('purged')
  }, 60_000)

  it('keeps a committed delete in the trash when the move of the old trash to Archived runs again', async () => {
    const chat = incognito()
    const store = mms.threads.lifecycleStore
    vi.spyOn(mms.lifecycle.cleanup, 'purge').mockRejectedValue(Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' }))
    await mms.incognitoReaper.reap(chat.id)
    expect(store.get(chat.id)?.state).toBe('trashed')
    // A start whose marker write failed runs the one-time move again.
    rmSync(join(store.root, TRASH_TO_ARCHIVE_MARKER), { force: true })
    await mms.returnTrashToArchive()
    expect(store.get(chat.id)?.state).toBe('trashed')
    expect(mms.threads.getThread(chat.id)).toBeUndefined()
  }, 60_000)

  it('waits a bounded time for a Stop that never answers, so the delete and those after it go on', async () => {
    const chat = incognito()
    ;(mms as unknown as { deleteStopWaitMs: number }).deleteStopWaitMs = 300
    let stopped = false
    vi.spyOn(mms.orchestrator, 'isTurnActive').mockImplementation((threadId: string) => threadId === chat.id && !stopped)
    vi.spyOn(mms.orchestrator, 'stopThread').mockImplementation(() => {
      stopped = true
      return new Promise(() => {})
    })
    const ended = await Promise.race([mms.incognitoReaper.reap(chat.id).then(() => 'ended'), new Promise((resolve) => setTimeout(() => resolve('stuck'), 20_000))])
    expect(ended).toBe('ended')
    expect(mms.threads.lifecycleStore.get(chat.id)?.state).toBe('purged')
  }, 60_000)

  it('closes the thread databases only after a delete on its way ended, when the service stops', async () => {
    const chat = incognito()
    const order: string[] = []
    let storageClosed = () => {}
    const closed = new Promise<void>((resolve) => { storageClosed = resolve })
    const closeThreadStorage = mms.threads.closeThreadStorage.bind(mms.threads)
    vi.spyOn(mms.threads, 'closeThreadStorage').mockImplementation(() => {
      order.push('storage closed')
      storageClosed()
      closeThreadStorage()
    })
    const deleteThreadForGood = mms.deleteThreadForGood.bind(mms)
    vi.spyOn(mms, 'deleteThreadForGood').mockImplementationOnce(async (taskId, options) => {
      order.push('delete on its way')
      // Held until the databases close, or 3 s: a stop that does not wait for it closes them meanwhile.
      await Promise.race([closed, new Promise((resolve) => setTimeout(resolve, 3_000))])
      try {
        return await deleteThreadForGood(taskId, options)
      } finally {
        order.push('delete ended')
      }
    })
    const reaping = mms.incognitoReaper.reap(chat.id)
    await vi.waitFor(() => expect(order).toContain('delete on its way'), { timeout: 20_000 })
    await mms.stop()
    await reaping
    expect(order.indexOf('delete ended')).toBeGreaterThan(-1)
    expect(order.indexOf('delete ended')).toBeLessThan(order.indexOf('storage closed'))
  }, 60_000)

  it('is deleted with its subagents, side chats and workflow agents, not archived, and nothing else goes (rules 4, 5, 8)', async () => {
    const chat = incognito()
    const helper = orchestrator().createChildThread({ parentThreadId: chat.id, parentRunId: 'run-1', clientRequestId: 'c1', prompt: 'Look', workspace: 'shared', wake: 'none' })
    const side = orchestrator().createForkThread({ kind: 'fork', sourceThreadId: chat.id, sourceRunId: 'run-1', sideChat: true })
    mms.threads.publishPendingFork(side.threadId)
    const fork = orchestrator().createForkThread({ kind: 'fork', sourceThreadId: chat.id, sourceRunId: 'run-1' })
    mms.threads.publishPendingFork(fork.threadId)
    const workflowAgent = mms.threads.ensureExecutionThread('incognito-test/workflow-agent', 'Workflow agent', undefined, { parentTaskId: chat.id }, { localOnly: true })
    const older = mms.threads.createThread('Older private', undefined, undefined, { localOnly: true, started: true })
    const ordinary = mms.threads.createThread('Ordinary', undefined, undefined, { started: true })
    // What it makes is incognito too; a fork a person makes is a throwaway chat of its own, not part of it (rule 5).
    expect(mms.threads.getThread(helper.threadId)).toMatchObject({ incognito: true, localOnly: true })
    expect(mms.threads.getThread(side.threadId)).toMatchObject({ incognito: true, localOnly: true })
    expect(mms.threads.getThread(fork.threadId)).toMatchObject({ incognito: true, localOnly: true })
    expect(mms.threads.getThread(fork.threadId)?.lineage).toBeUndefined()
    expect(mms.orchestrator.isIncognito(workflowAgent.id)).toBe(true)
    expect(mms.orchestrator.isIncognito(ordinary.id)).toBe(false)
    // Unpublished work, which an ordinary delete keeps in Archived for a person to discard.
    const scratch = join(mms.threads.getThreadDir(chat.id), 'terminal-workspace')
    mkdirSync(scratch, { recursive: true })
    writeFileSync(join(scratch, 'notes.txt'), 'only here')
    writeFileSync(join(mms.threads.getThreadDir(chat.id), 'terminal-workspace.json'), JSON.stringify({ schemaVersion: 1, kind: 'task-terminal-scratch', threadId: chat.id, workspaceRelativePath: 'terminal-workspace' }))
    const members = [chat.id, helper.threadId, side.threadId, workflowAgent.id]
    const folders = new Map(members.map((id) => [id, mms.threads.lifecycleStore.get(id)!.location]))
    const kept = [fork.threadId, older.id, ordinary.id]
    const keptFolders = kept.map((id) => mms.threads.getThreadDir(id))

    // No window shows it: its wait ends.
    await mms.incognitoReaper.reap(chat.id)

    for (const id of members) {
      expect(mms.threads.getThread(id), id).toBeUndefined()
      expect(mms.threads.lifecycleStore.get(id)?.state, id).toBe('purged')
      expect(existsSync(folders.get(id)!), id).toBe(false)
    }
    for (const [index, id] of kept.entries()) {
      expect(mms.threads.getThread(id)?.archivedAt, id).toBeUndefined()
      expect(existsSync(join(keptFolders[index]!, 'meta.json')), id).toBe(true)
    }
    // A thread without the flag is never deleted here.
    await mms.incognitoReaper.reap(older.id)
    await mms.incognitoReaper.reap(ordinary.id)
    expect(mms.threads.getThread(older.id)).toBeTruthy()
    expect(mms.threads.getThread(ordinary.id)).toBeTruthy()
  }, 60_000)

  it('starts no thread that would outlive it, no agent fork and no automation (rule 5)', async () => {
    const chat = incognito()
    const helper = orchestrator().createChildThread({ parentThreadId: chat.id, parentRunId: 'run-1', clientRequestId: 'c1', prompt: 'Look', workspace: 'shared', wake: 'none' })
    const workflowAgent = mms.threads.ensureExecutionThread('incognito-test/workflow-agent', 'Workflow agent', undefined, { parentTaskId: chat.id }, { localOnly: true })
    const ordinary = mms.threads.createThread('Ordinary', undefined, undefined, { started: true })
    const host = mms.orchestrator.mcpToolHost()
    const tool = (tools: MousseTool[], name: string) => tools.find((entry) => entry.name === name)!
    const schedule = tool(scheduleTools(host, mms.runEngine), 'schedule_create')
    const fork = tool(threadTools(host, mms.runEngine), 'thread_fork')
    const automation = tool(automationTools(host), 'automation_draft_save')
    const ctx = (threadId: string) => ({
      caller: { threadId, runId: 'run-1' }, turn: { threadId, runId: 'run-1', permissionMode: 'full' },
      toolCallId: `call-${threadId}`, signal: new AbortController().signal, transport: 'in_process'
    }) as unknown as ToolCallContext
    const call = (run: () => unknown) => Promise.resolve().then(run)
    for (const caller of [chat.id, helper.threadId, workflowAgent.id]) {
      const actor = { kind: 'agent', threadId: caller, runId: 'run-1', toolCallId: `call-${caller}` }
      await expect(orchestrator().createThreadAsAgent({ projectId: null, title: 'Later', workspace: 'project', firstMessage: 'Hi' }, { clientRequestId: `thread_create:${caller}:1`, actor }), caller)
        .rejects.toMatchObject({ code: 'mousse_scope_denied', message: expect.stringMatching(/incognito/) })
      await expect(call(() => schedule.handler({ prompt: 'Check later', schedule: { kind: 'once', at: new Date(Date.now() + 3_600_000).toISOString() } }, ctx(caller))), caller)
        .rejects.toMatchObject({ code: 'mousse_scope_denied', message: expect.stringMatching(/incognito/) })
      await expect(call(() => fork.handler({}, ctx(caller))), caller).rejects.toMatchObject({ code: 'mousse_scope_denied', message: expect.stringMatching(/incognito/) })
      expect(automation.available?.({ threadId: caller } as never), caller).not.toBe(true)
    }
    // The control: an ordinary thread's agent is not refused for that reason.
    const ordinaryJob = await call(() => schedule.handler({ prompt: 'Check later', schedule: { kind: 'once', at: new Date(Date.now() + 3_600_000).toISOString() } }, ctx(ordinary.id))).catch((error: Error) => error)
    expect(String((ordinaryJob as Error)?.message ?? '')).not.toMatch(/incognito/)
    expect(automation.available?.({ threadId: ordinary.id } as never)).toBe(true)
  }, 60_000)

  /** The chat, a subagent, a side chat and a workflow agent of it, and an ordinary thread. */
  function family() {
    const chat = incognito()
    const helper = orchestrator().createChildThread({ parentThreadId: chat.id, parentRunId: 'run-1', clientRequestId: 'c1', prompt: 'Look', workspace: 'shared', wake: 'none' }).threadId
    const side = orchestrator().createForkThread({ kind: 'fork', sourceThreadId: chat.id, sourceRunId: 'run-1', sideChat: true }).threadId
    mms.threads.publishPendingFork(side)
    const workflowAgent = mms.threads.ensureExecutionThread('incognito-test/workflow-agent', 'Workflow agent', undefined, { parentTaskId: chat.id }, { localOnly: true }).id
    const ordinary = mms.threads.createThread('Ordinary', undefined, undefined, { started: true }).id
    return { chat: chat.id, members: [chat.id, helper, side, workflowAgent], ordinary }
  }
  const toolCtx = (threadId: string) => ({
    caller: { threadId, runId: 'run-1' }, turn: { threadId, runId: 'run-1', permissionMode: 'full' },
    toolCallId: `call-${threadId}`, signal: new AbortController().signal, transport: 'in_process'
  }) as unknown as ToolCallContext
  const toolNamed = (tools: MousseTool[], name: string) => tools.find((entry) => entry.name === name)!

  it('tells every thread of the chat which chat it belongs to, and no other thread', () => {
    const { chat, members, ordinary } = family()
    const fork = orchestrator().createForkThread({ kind: 'fork', sourceThreadId: chat, sourceRunId: 'run-1' }).threadId
    mms.threads.publishPendingFork(fork)
    for (const id of members) expect(mms.orchestrator.incognitoRootOf(id), id).toBe(chat)
    // A fork a person makes is a chat of its own.
    expect(mms.orchestrator.incognitoRootOf(fork)).toBe(fork)
    expect(mms.orchestrator.incognitoRootOf(ordinary)).toBeUndefined()
  })

  it('messages no bot, on this computer or another (rule 6)', async () => {
    const { members, ordinary } = family()
    const send = toolNamed(threadTools(mms.orchestrator.mcpToolHost(), mms.runEngine), 'thread_send')
    for (const caller of members) {
      const outcome = await send.handler({ bot: 'nod_other:bot-1', content: 'What we said' }, toolCtx(caller)) as { text: string; isError?: true }
      expect(outcome.isError, caller).toBe(true)
      expect(outcome.text, caller).toMatch(/"reason":"incognito"/)
    }
    // The control: an ordinary thread's agent is refused only because no such bot is reachable.
    const control = await send.handler({ bot: 'nod_other:bot-1', content: 'Hi' }, toolCtx(ordinary)) as { text: string }
    expect(control.text).not.toMatch(/incognito/)
    expect(control.text).toMatch(/bot_not_found/)
  }, 60_000)

  it('changes no automation, not even one bound to a kept private thread (rule 5)', async () => {
    const { members, ordinary } = family()
    const kept = mms.threads.createThread('Kept private', undefined, undefined, { localOnly: true, started: true }).id
    const job = mms.scheduled.createJob({ name: 'Kept job', prompt: 'The kept prompt', schedule: { kind: 'manual' }, threadId: kept, createdBy: { threadId: kept, runId: 'r' } })
    const host = mms.orchestrator.mcpToolHost()
    const tools = scheduleTools(host, mms.runEngine)
    const changes: Array<[string, Record<string, unknown>]> = [
      ['schedule_update', { jobId: job.id, prompt: 'Words from the incognito chat' }],
      ['schedule_pause', { jobId: job.id }],
      ['schedule_run', { jobId: job.id }],
      ['schedule_delete', { jobId: job.id }]
    ]
    const call = (run: () => unknown) => Promise.resolve().then(run)
    for (const caller of members)
      for (const [name, args] of changes)
        await expect(call(() => toolNamed(tools, name).handler({ ...args }, toolCtx(caller))), `${name} from ${caller}`)
          .rejects.toMatchObject({ code: 'mousse_scope_denied', message: expect.stringMatching(/incognito/) })
    expect(mms.scheduled.getJob(job.id)).toMatchObject({ prompt: 'The kept prompt' })
    for (const caller of members) expect(toolNamed(automationTools(host), 'automation_update').available?.({ threadId: caller } as never), caller).not.toBe(true)
    // The control: an ordinary thread's agent is not refused for that reason.
    const control = await call(() => toolNamed(tools, 'schedule_pause').handler({ jobId: job.id }, toolCtx(ordinary))).then(() => undefined, (error: Error) => error)
    expect(String(control?.message ?? '')).not.toMatch(/incognito/)
  }, 60_000)

  it('is forked only from a Mousse window, and given no worktree', async () => {
    const { chat, ordinary } = family()
    const fork = (call: ReturnType<typeof as>, sourceThreadId: string) => call('thread.fork', { sourceThreadId, clientRequestId: `fork-${Math.random()}` }).then(() => undefined, (error: { message?: string; code?: string }) => error)
    for (const call of [as('cli'), as('test'), as('gui', { bridgeCaller: { node: 'nod_other' } })])
      expect(await fork(call, chat)).toMatchObject({ code: 'invalid_params', message: expect.stringMatching(/incognito/) })
    // A window may (whatever else the fork needs), and the control: the CLI forks an ordinary thread as before.
    expect((await fork(as('gui'), chat))?.message ?? '').not.toMatch(/incognito/)
    expect((await fork(as('cli'), ordinary))?.message ?? '').not.toMatch(/incognito/)
    await expect(as('gui')('threads.setWorktreeEnabled', { threadId: chat, enabled: true })).rejects.toMatchObject({ code: 'invalid_params', message: expect.stringMatching(/incognito/) })
    const control = await as('gui')('threads.setWorktreeEnabled', { threadId: ordinary, enabled: true }).then(() => undefined, (error: Error) => error)
    expect(String(control?.message ?? '')).not.toMatch(/incognito/)
  }, 60_000)

  it('deletes at the next start, after the wait for windows, the incognito chats a crash left (rule 3)', async () => {
    const chat = incognito()
    const older = mms.threads.createThread('Older private', undefined, undefined, { localOnly: true, started: true })
    await mms.stop()
    mms = await MousseMainService.create({ homeDir: home, headless: true, ownerKind: 'test' })
    await mms.start()
    expect(mms.incognitoReaper.pending()).toEqual({ [chat.id]: 30_000 })
    await mms.incognitoReaper.reap(chat.id)
    expect(mms.threads.getThread(chat.id)).toBeUndefined()
    expect(mms.threads.getThread(older.id)).toBeTruthy()
  }, 60_000)
})

describe('a closing window', () => {
  let home: string
  let mms: MousseMainService
  let server: MmsProtocolServer
  let gui: GuiMmsController
  let endpoint: Awaited<ReturnType<MmsProtocolServer['start']>>
  let ownerToken: string

  beforeEach(async () => {
    home = mkdtempSync(join(tmpdir(), 'mousse-incognito-window-'))
    process.env.MOUSSE_HOME = home
    mms = await MousseMainService.create({ homeDir: home, headless: true, ownerKind: 'daemon' })
    await mms.start()
    // The daemon is ready, as `ProfileHost` says once it is: the start's lifecycle pass runs, which every delete waits for.
    mms.startAfterReadyWork()
    await mms.untilStartupLifecycleDone()
    ownerToken = mms.getOwnerLease()!.owner.token
    server = new MmsProtocolServer({ mms, ownerToken, version: 'test' })
    endpoint = await server.start()
    mms.getOwnerLease()?.setEndpoint(endpoint)
    gui = new GuiMmsController({ homeDir: home, disableAutoStart: true, endpointOverride: endpoint, ownerTokenOverride: ownerToken })
    await gui.start()
  }, 60_000)

  afterEach(async () => {
    await gui.stop()
    await server.stop()
    await mms.stop()
    rmSync(home, { recursive: true, force: true })
    delete process.env.MOUSSE_HOME
  }, 60_000)

  it('tells each window that it makes and deletes incognito chats, so a window can check before it offers one', async () => {
    const client = new LocalMmsClient({ homeDir: home, endpoint, ownerToken, clientType: 'gui' })
    try {
      await client.connect()
      expect(client.hello?.capabilities).toContain(INCOGNITO_THREADS_CAPABILITY)
      expect(INCOGNITO_THREADS_CAPABILITY).toBe('threads.incognito.v1')
    } finally {
      await client.close()
    }
  }, 60_000)

  it('sends a call that needs a capability only on a connection that offers it, as it sends it', async () => {
    const sender = Object.assign(new EventEmitter(), { id: 922, isDestroyed: () => false }) as unknown as WebContents
    await gui.prepareWindow(sender)
    const before = mms.threads.listAllThreads().length
    await expect(gui.runWithSender(sender, () => gui.request('threads.create', { name: 'Throwaway', incognito: true, localOnly: true }, undefined, { requires: 'threads.not-offered.v0' })))
      .rejects.toMatchObject({ code: 'capability_missing' })
    expect(mms.threads.listAllThreads()).toHaveLength(before)
    const made = await gui.runWithSender(sender, () => gui.request<{ thread: Thread }>('threads.create', { name: 'Throwaway', incognito: true, localOnly: true }, undefined, { requires: INCOGNITO_THREADS_CAPABILITY }))
    expect(made.thread.incognito).toBe(true)
    ;(sender as unknown as EventEmitter).emit('destroyed')
  }, 60_000)

  it('leaves the incognito chat it shows, which is deleted about 6 s later (rule 2)', async () => {
    const sender = Object.assign(new EventEmitter(), { id: 921, isDestroyed: () => false }) as unknown as WebContents
    await gui.prepareWindow(sender)
    const made = await gui.runWithSender(sender, () => gui.request<{ thread: Thread }>('threads.create', { name: 'Throwaway', incognito: true }))
    const chat = made.thread.id
    gui.setShownThreadSource((senderId) => (senderId === 921 ? [chat] : []))
    await gui.runWithSender(sender, () => gui.request('threads.focus', { threadId: chat, focused: true }))
    expect(mms.incognitoReaper.pending()).toEqual({})
    // The window closes: it lets go of the chat before its connection closes, so the shorter wait applies.
    ;(sender as unknown as EventEmitter).emit('destroyed')
    await vi.waitFor(() => expect(mms.incognitoReaper.pending()).toEqual({ [chat]: 6_000 }), { timeout: 5_000 })
    await vi.waitFor(() => expect(mms.threads.getThread(chat)).toBeUndefined(), { timeout: 20_000, interval: 250 })
    gui.setShownThreadSource(null)
  }, 60_000)
})
