/**
 * A computer's lists as its user's other devices follow them (`ListsSource`): which threads they hold, what a change
 * costs with a long list of threads, and when a Git remote moves them.
 */
import { EventEmitter } from 'node:events'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ARCHIVE_KEEP_MS, ListsSource, type ListsServices } from '../../../../src/mms/bridge/live/lists'
import { MmsRemoteBackend } from '../../../../src/mms/bridge/remote/MmsBackend'
import { GroupsMark } from '../../../../src/mms/groups/groupsMark'
import type { EnginePeerRow } from '../../../../src/mms/netEngine/store'
import { threadRow } from '../../../../src/mms/bridge/routed/listRows'
import { refreshProjectOrigin } from '../../../../src/mms/sourceControl/projectOrigin'
import { applyLists, type ListsState } from '../../../../src/shared/bridge/liveLists'
import { newId } from '../../../../src/shared/net'
import type { Project, Thread, ThreadActivityState } from '../../../../src/shared/types'
import { readLists, watchSource } from './readSource'

const NOW = Date.UTC(2026, 5, 1)
const iso = (seconds: number): string => new Date(NOW + seconds * 1000).toISOString()

const row = (n: number, extra: Partial<Thread> = {}): Thread => ({
  id: `0b1c2d3e-0000-4000-8000-${String(n).padStart(12, '0')}`,
  name: `A conversation about something that took a while ${n}`,
  projectId: `0b1c2d3e-1111-4000-8000-${String(n % 20).padStart(12, '0')}`,
  createdAt: iso(-n),
  updatedAt: iso(-n + 5),
  order: -n,
  startedAt: iso(-n),
  startedFrom: { node: newId('node'), projectId: `0b1c2d3e-2222-4000-8000-${String(n % 20).padStart(12, '0')}` },
  permissionMode: 'accept_edits',
  ...extra
})

/** A profile's services as the lists read them, over `threads` and `projects` the test changes. */
function profile(threads: Thread[], projects: Project[] = []) {
  const at = (id: string) => threads.findIndex((thread) => thread.id === id)
  const activity: Record<string, ThreadActivityState> = {}
  const store = Object.assign(new EventEmitter(), {
    listAllThreads: vi.fn(() => threads.filter((thread) => !thread.botOwned)),
    getThread: (id: string) => threads[at(id)],
    listedThreadVersioned: (id: string) => ({ thread: threads[at(id)] })
  })
  const services = {
    projects: { listProjects: () => projects },
    threads: store,
    orchestrator: Object.assign(new EventEmitter(), {
      getTurnState: () => ({}),
      getMessages: () => [],
      listQueue: () => [],
      isTurnActive: () => false,
      isActiveTurnRunning: () => false
    }),
    threadRuntimes: Object.assign(new EventEmitter(), { knownActivity: vi.fn((id: string) => activity[id]), getActivitySnapshot: () => activity }),
    questions: Object.assign(new EventEmitter(), { listPendingForThread: () => [] }),
    events: new EventEmitter()
  }
  return {
    services: services as unknown as ListsServices,
    activity,
    /** Replaces a thread as the store does, with a new object, and says so. */
    change(id: string, patch: Partial<Thread>) {
      threads[at(id)] = { ...threads[at(id)]!, ...patch }
      store.emit('updated', threads[at(id)])
    },
    /** Deletes threads as the store does. */
    remove(ids: string[]) {
      for (const id of ids) {
        threads.splice(at(id), 1)
        store.emit('list-changed', { threadId: id })
      }
    }
  }
}

beforeEach(() => {
  vi.useFakeTimers({ now: NOW, toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] })
})
afterEach(() => {
  vi.useRealTimers()
})

describe('the mark of changed Groups', () => {
  it('goes to a device on the same Mousse ID and to no other, in the whole state and as a change', () => {
    const [own, other] = [newId('node'), newId('node')]
    const rows = [
      { localId: own, computerBinding: 'b' },
      { localId: other, source: 'ssh' }
    ] as EnginePeerRow[]
    let linked = true
    const mark = new GroupsMark(() => linked, () => rows)
    const first = mark.revision()
    const p = profile([row(1)])
    const readers = [own, other].map((node) => watchSource(new ListsSource(p.services, { groups: mark }), node))
    const held = readers.map((reader) => reader.full() as ListsState)
    expect(held.map((state) => state.groups)).toEqual([first, undefined])
    expect(JSON.stringify(held[1])).not.toContain(first)
    mark.moved()
    vi.advanceTimersByTime(200)
    expect(applyLists(held[0]!, readers[0]!.changes).groups).toBe(mark.revision())
    expect(mark.revision()).not.toBe(first)
    expect(JSON.stringify(readers[1]!.changes)).not.toContain(mark.revision())
    // One that joins the Mousse ID after it first read the lists is told without a new change.
    readers[1]!.changes.length = 0
    rows[1]!.source = 'account'
    vi.advanceTimersByTime(20_000)
    expect(applyLists(held[1]!, readers[1]!.changes).groups).toBe(mark.revision())
    // Signed out here, or no longer on the account there: nobody is told.
    linked = false
    expect((readers[0]!.full() as ListsState).groups).toBeUndefined()
    linked = true
    delete rows[0]!.computerBinding
    expect((readers[0]!.full() as ListsState).groups).toBeUndefined()
    for (const reader of readers) reader.stop()
  })
})

describe('the messages that wait for a thread on another device', () => {
  it('are named to that device alone, for a thread archived too long ago to be listed as well, and never for a private one', () => {
    const [asked, other] = [newId('node'), newId('node')]
    const old = row(1, { archivedAt: new Date(NOW - ARCHIVE_KEEP_MS - 1000).toISOString() })
    const secret = row(2, { localOnly: true })
    const kept = [{ threadId: old.id, messageId: 'm1' }, { threadId: secret.id, messageId: 'm2' }]
    const told: Array<(node: string) => void> = []
    const messages = {
      waiting: (node: string) => (node === asked ? kept : []),
      onChange: (listener: (node: string) => void) => {
        told.push(listener)
        return () => undefined
      }
    }
    const p = profile([old, secret])
    const readers = [asked, other].map((node) => watchSource(new ListsSource(p.services, { messages }), node))
    const held = readers.map((reader) => reader.full() as ListsState)
    expect(held[0]!.threads).toEqual([])
    expect(held.map((state) => state.waiting)).toEqual([[kept[0]], undefined])
    kept.shift()
    for (const tell of told) tell(asked)
    expect(applyLists(held[0]!, readers[0]!.changes).waiting).toEqual([])
    expect(readers[1]!.changes.map((change) => change.data)).toEqual([undefined])
    for (const reader of readers) reader.stop()
  })
})

describe('the threads another device lists', () => {
  it('lists no personal bot thread, nor its state, and reads none', async () => {
    const shown = row(1),
      bot = row(2, { botOwned: true, name: 'Alpha bot' })
    const p = profile([shown, bot])
    Object.assign(p.activity, { [shown.id]: 'processing', [bot.id]: 'processing' })
    const watched = watchSource(new ListsSource(p.services))
    expect((watched.full() as ListsState).threads.map((thread) => thread.id)).toEqual([shown.id])
    p.change(bot.id, { name: 'Renamed bot' })
    p.services.threadRuntimes.emit('activity', { threadId: bot.id, state: 'idle' })
    vi.advanceTimersByTime(20_000)
    expect(watched.changes).toEqual([])
    watched.stop()
    const backend = new MmsRemoteBackend(p.services as never)
    expect(backend.snapshot(shown.id)).toMatchObject({ thread: { id: shown.id } })
    expect(() => backend.snapshot(bot.id)).toThrow(expect.objectContaining({ code: 'stream_unknown' }))
    await expect(backend.execute('threads.get', { threadId: bot.id })).rejects.toMatchObject({ code: 'stream_unknown' })
    await expect(backend.stop(bot.id)).rejects.toMatchObject({ code: 'stream_unknown' })
  })

  it('takes a thread away when it becomes private, with the one below it, and gives them back', () => {
    const top = row(1),
      below = row(2, { lineage: { parentThreadId: top.id, rootThreadId: top.id, relationship: 'subagent' } } as Partial<Thread>)
    const p = profile([top, below])
    const watched = watchSource(new ListsSource(p.services))
    const before = watched.full() as ListsState
    const listed = () => applyLists(before, watched.changes).threads.map((thread) => thread.id)
    expect(listed()).toEqual([top.id, below.id])
    p.change(top.id, { localOnly: true })
    vi.advanceTimersByTime(200)
    expect(listed()).toEqual([])
    p.change(top.id, { localOnly: undefined })
    vi.advanceTimersByTime(200)
    expect(listed()).toEqual([top.id, below.id])
    watched.stop()
  })

  it.each([
    ['a bot', { startedByBot: { botId: 'b1', name: 'Alpha' } }],
    ['an agent', { startedFrom: { node: 'n-far', agent: { thread: 't-launcher', run: 'r', title: 'Launcher', hops: 1, mode: 'auto' } } }]
  ])('lists a thread %s keeps out of the sidebar marked hidden, with its state and the subagents below it', (_who, by) => {
    const shown = row(1),
      hidden = row(2, { hidden: true, ...by } as Partial<Thread>),
      below = row(3, { lineage: { parentThreadId: hidden.id, rootThreadId: hidden.id, relationship: 'subagent' } } as Partial<Thread>)
    const p = profile([shown, hidden, below])
    Object.assign(p.activity, { [hidden.id]: 'processing', [below.id]: 'processing' })
    const { threads } = readLists(p.services)
    expect(threads.map((thread) => thread.id)).toEqual([shown.id, hidden.id, below.id])
    const row2 = threads.find((thread) => thread.id === hidden.id)!
    expect(row2).toMatchObject({ hidden: true, status: { state: 'processing' } })
    // The computer that reads it keeps the mark on its row, and an open thread has none.
    const listed = (thread: object) => threadRow(thread as never, 0, { node: 'n-far', offline: false } as never)
    expect(listed(row2)).toMatchObject({ hidden: true })
    expect(listed(threads[0]!)).not.toHaveProperty('hidden', true)
    // Hidden is not private: it opens by id.
    expect(new MmsRemoteBackend(p.services as never).snapshot(hidden.id)).toMatchObject({ thread: { id: hidden.id } })
  })

  it('leaves out a thread archived over 30 days ago with the subagents below it, when it is read and when it grows old', () => {
    const old = row(1, { archivedAt: new Date(NOW - ARCHIVE_KEEP_MS - 1000).toISOString() }),
      belowOld = row(2, { lineage: { parentThreadId: old.id, rootThreadId: old.id, relationship: 'subagent' } } as Partial<Thread>),
      aging = row(3, { archivedAt: new Date(NOW - ARCHIVE_KEEP_MS + 5_000).toISOString() }),
      belowAging = row(4, { lineage: { parentThreadId: aging.id, rootThreadId: aging.id, relationship: 'subagent' } } as Partial<Thread>),
      open = row(5)
    const p = profile([old, belowOld, aging, belowAging, open])
    const watched = watchSource(new ListsSource(p.services))
    const before = watched.full() as ListsState
    expect(before.threads.map((thread) => thread.id)).toEqual([aging.id, belowAging.id, open.id])
    p.change(old.id, { name: 'Renamed in the Archive' })
    vi.advanceTimersByTime(1_000)
    expect(watched.changes).toEqual([])
    // Nothing says so when a thread turns 30 days old: the regular look finds it.
    vi.advanceTimersByTime(15_000)
    expect(applyLists(before, watched.changes).threads.map((thread) => thread.id)).toEqual([open.id])
    // Taken out of the Archive, it is back with the ones below it.
    p.change(old.id, { archivedAt: undefined })
    vi.advanceTimersByTime(1_000)
    expect(applyLists(before, watched.changes).threads.map((thread) => thread.id).sort()).toEqual([old.id, belowOld.id, open.id])
    watched.stop()
  })
})

it('sends a thread’s pull requests with its row, again as their checks go on, and not the ones the person unlinked', () => {
  const counted = (pending: number) => [{ number: 7, url: 'https://github.com/acme/app/pull/7', nameWithOwner: 'acme/app', state: 'open' as const, checkCounts: { passed: 8 - pending, failed: 0, pending, waiting: 0, total: 8 } }]
  const thread = row(1, { pullRequests: counted(3), unlinkedPullRequests: ['https://github.com/acme/app/pull/6'] })
  const p = profile([thread])
  const reader = watchSource(new ListsSource(p.services), newId('node'))
  const held = reader.full() as ListsState
  const listed = () => threadRow(applyLists(held, reader.changes).threads[0] as unknown as Record<string, unknown>, 0, { node: newId('node'), offline: false }).pullRequests
  expect(listed()).toEqual(counted(3))
  expect(JSON.stringify(held)).not.toContain('pull/6')
  p.change(thread.id, { pullRequests: counted(1) })
  vi.advanceTimersByTime(200)
  expect(listed()).toEqual(counted(1))
  reader.stop()
})

describe('the end of a thread’s work', () => {
  it('says the thread finished though a window here showed it and it was seen at once, until it works again', () => {
    const thread = row(1)
    const p = profile([thread])
    const reader = watchSource(new ListsSource(p.services), newId('node'))
    const held = reader.full() as ListsState
    /** The states the thread goes through before the lists are read again, and what they say of it then. */
    const goes = (...states: ThreadActivityState[]) => {
      for (const state of states) {
        p.activity[thread.id] = state
        ;(p.services.threadRuntimes as unknown as EventEmitter).emit('activity', { threadId: thread.id, state })
      }
      vi.advanceTimersByTime(200)
      const { status, marks } = applyLists(held, reader.changes).threads[0]!
      return { state: status?.state, marks }
    }
    expect(goes('processing')).toEqual({ state: 'processing', marks: undefined })
    expect(goes('completed', 'idle')).toEqual({ state: undefined, marks: { finished: true } })
    // The next turn fails or is stopped: nothing finished.
    expect(goes('processing')).toEqual({ state: 'processing', marks: undefined })
    expect(goes('idle')).toEqual({ state: undefined, marks: undefined })
    reader.stop()
  })
})

describe('what a change of the lists costs', () => {
  it('sends and reads the one row that changed among 2,000, and nothing when nothing did', () => {
    const threads = Array.from({ length: 2_000 }, (_, n) => row(n))
    const p = profile(threads)
    const watched = watchSource(new ListsSource(p.services))
    const stringify = vi.spyOn(JSON, 'stringify')
    try {
      p.change(threads[700]!.id, { name: 'A new title' })
      vi.advanceTimersByTime(100)
      expect(watched.changes).toEqual([
        { type: 'lists.thread', data: { id: threads[700]!.id, thread: expect.objectContaining({ name: 'A new title' }) } }
      ])
      // The row's own text and no other's.
      expect(stringify.mock.calls.length).toBeLessThanOrEqual(2)
      // The regular look at everything makes no row again whose thread is the same.
      stringify.mockClear()
      vi.advanceTimersByTime(15_000)
      expect(stringify.mock.calls.length).toBeLessThan(10)
      expect(watched.changes).toHaveLength(1)
    } finally {
      stringify.mockRestore()
      watched.stop()
    }
  })

  it('reads what the changed thread does and no other, and the list of threads not once for each one that goes', () => {
    const threads = Array.from({ length: 500 }, (_, n) => row(n))
    const ids = threads.map((thread) => thread.id)
    const p = profile(threads)
    const watched = watchSource(new ListsSource(p.services))
    const known = vi.mocked(p.services.threadRuntimes.knownActivity).mockClear()
    const list = vi.mocked(p.services.threads.listAllThreads).mockClear()
    p.change(ids[7]!, { name: 'A new title' })
    vi.advanceTimersByTime(100)
    expect(known.mock.calls).toEqual([[ids[7]]])
    p.remove(ids.slice(100, 300))
    vi.advanceTimersByTime(100)
    expect(watched.changes).toHaveLength(201)
    expect(list.mock.calls.length).toBeLessThanOrEqual(1)
    watched.stop()
  })

  it('sends a project again when its Git remote is found, and not when it is the same', async () => {
    const project: Project = { id: 'p1', name: 'Mousse', path: '/tmp/lists-origin', createdAt: iso(0), order: 0 }
    const remotes = (url: string) => refreshProjectOrigin(project, Promise.resolve(new Map([['origin', url]])))
    const p = profile([row(1)], [project])
    const watched = watchSource(new ListsSource(p.services))
    const origin = () => (watched.full() as ListsState).projects[0]!.repositoryOrigin
    expect(origin()).toBeUndefined()
    await remotes('https://github.com/org/lists.git')
    vi.advanceTimersByTime(15_100)
    expect(watched.changes.map((change) => change.type)).toEqual(['lists.projects'])
    expect(origin()).toMatch(/^origin_/)
    await remotes('https://github.com/org/lists.git')
    vi.advanceTimersByTime(15_100)
    expect(watched.changes).toHaveLength(1)
    watched.stop()
  })
})
