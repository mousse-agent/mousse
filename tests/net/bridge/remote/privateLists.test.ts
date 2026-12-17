/**
 * The snapshot of a computer's private lists stream: its size with a long list of threads, what leaves it
 * above 256 KiB, and that it is a document the display stream can carry.
 */
import { EventEmitter } from 'node:events'
import { describe, expect, it, vi } from 'vitest'
import { MmsRemoteBackend } from '../../../../src/mms/bridge/remote/MmsBackend'
import { MmsListsSource, type ListsSnapshot } from '../../../../src/mms/bridge/remote/MmsListsSource'
import { refreshProjectOrigin } from '../../../../src/mms/sourceControl/projectOrigin'
import { threadRow } from '../../../../src/mms/bridge/routed/listRows'
import { REMOTE_LISTS_CACHE_MAX_BYTES } from '../../../../src/mms/net/store/remoteLists'
import {
  canonicalJson,
  MAX_DISPLAY_JSON_NODES,
  parseBoundedJsonDocument
} from '../../../../src/mms/net/sync/codec'
import { newId } from '../../../../src/shared/net'
import type { Project, Thread } from '../../../../src/shared/types'

const T0 = 1_700_000_000_000
const iso = (n: number): string => new Date(T0 + n * 1000).toISOString()

describe('the snapshot an owner sends', () => {
  const services = (threads: Thread[]) =>
    ({
      projects: { listProjects: () => [] },
      threads: { listAllThreads: () => threads },
      orchestrator: { getTurnSnapshot: () => ({}) },
      threadRuntimes: { getActivitySnapshot: () => ({}) },
      platform: { chats: { snapshot: () => ({ chats: [] }), onChange: () => () => undefined } }
    }) as never
  const row = (n: number, extra: Partial<Thread> = {}): Thread => ({
    id: `0b1c2d3e-0000-4000-8000-${String(n).padStart(12, '0')}`,
    name: `A conversation about something that took a while ${n}`,
    projectId: `0b1c2d3e-1111-4000-8000-${String(n % 20).padStart(12, '0')}`,
    createdAt: iso(-n),
    updatedAt: iso(-n + 5),
    order: -n,
    startedAt: iso(-n),
    startedFrom: {
      node: newId('node'),
      projectId: `0b1c2d3e-2222-4000-8000-${String(n % 20).padStart(12, '0')}`
    },
    permissionMode: 'accept_edits',
    ...extra
  })

  it('stays within what a computer keeps of another’s lists with 2,000 threads', () => {
    const threads = Array.from({ length: 2000 }, (_, n) => row(n))
    const source = new MmsListsSource(services(threads), undefined, { private: true })
    const bytes = Buffer.byteLength(JSON.stringify(source.snapshot()))
    expect(source.snapshot().threads).toHaveLength(2000)
    // About 430 bytes a thread: 2,000 threads are under a megabyte, half of what a computer keeps of another's.
    expect(bytes).toBeLessThan(1024 * 1024)
    expect(bytes).toBeLessThan(REMOTE_LISTS_CACHE_MAX_BYTES)
  })

  it('is a document the display stream can carry, though not the wire parser: it has far more than 16,384 nodes', () => {
    const threads = Array.from({ length: 2000 }, (_, n) => row(n))
    const value = new MmsListsSource(services(threads), undefined, { private: true }).snapshot()
    expect(() => canonicalJson(value)).toThrow(expect.objectContaining({ code: 'too_large' }))
    const bytes = canonicalJson(value, MAX_DISPLAY_JSON_NODES)
    expect(() => parseBoundedJsonDocument(bytes, 32 * 1024 * 1024)).toThrow(
      expect.objectContaining({ code: 'too_large' })
    )
    expect(parseBoundedJsonDocument(bytes, 32 * 1024 * 1024, MAX_DISPLAY_JSON_NODES)).toMatchObject(
      {
        kind: 'mousse.lists'
      }
    )
    // The larger bound is a bound: a document with more nodes than it is refused.
    expect(() =>
      canonicalJson(
        Array.from({ length: MAX_DISPLAY_JSON_NODES }, () => 1),
        MAX_DISPLAY_JSON_NODES
      )
    ).toThrow(expect.objectContaining({ code: 'too_large' }))
  })

  it('leaves out threads archived more than 30 days ago, and the subagents under them, above 256 KiB', () => {
    const day = 24 * 3600_000
    const old = new Date(Date.now() - 60 * day).toISOString()
    const recent = new Date(Date.now() - 2 * day).toISOString()
    const threads: Thread[] = Array.from({ length: 2000 }, (_, n) =>
      row(n, n < 1500 ? { archivedAt: old } : n < 1600 ? { archivedAt: recent } : {})
    )
    // A subagent under a dropped parent goes with it; one under a kept parent stays.
    threads.push(
      row(5000, {
        lineage: {
          parentThreadId: threads[0]!.id,
          rootThreadId: threads[0]!.id,
          relationship: 'subagent'
        }
      }),
      row(5001, {
        lineage: {
          parentThreadId: threads[1700]!.id,
          rootThreadId: threads[1700]!.id,
          relationship: 'subagent'
        }
      })
    )
    const source = new MmsListsSource(services(threads), undefined, { private: true })
    const snapshot = source.snapshot()
    const ids = new Set(snapshot.threads.map((thread) => thread.id))
    expect(ids.has(threads[0]!.id)).toBe(false)
    expect(ids.has(threads[2000]!.id)).toBe(false)
    expect(ids.has(threads[1550]!.id)).toBe(true)
    expect(ids.has(threads[2001]!.id)).toBe(true)
    expect(snapshot.threads).toHaveLength(500 + 1)
    // A small list is never cut, however old its archive.
    const small = new MmsListsSource(services(threads.slice(0, 50)), undefined, { private: true })
    expect(small.snapshot().threads).toHaveLength(50)
  })

  it('opens a long thread for a phone: past the wire bound, and cut to its newest 8 MiB with a count of the rest', () => {
    const shown = row(1)
    let messages: unknown[] = []
    const fake = {
      projects: { listProjects: () => [] },
      threads: { listAllThreads: () => [shown] },
      orchestrator: { getTurnSnapshot: () => ({}), getTurnState: () => ({}), getMessages: () => messages, listQueue: () => [], isTurnActive: () => false, isActiveTurnRunning: () => false },
      threadRuntimes: { getActivitySnapshot: () => ({}) },
      questions: { listPendingForThread: () => [] },
      platform: { chats: { snapshot: () => ({ chats: [] }), onChange: () => () => undefined } }
    } as never
    const backend = new MmsRemoteBackend(fake)
    // 1,000 messages of about 30 nodes each: the 485-message thread that once failed had 16,384+.
    messages = Array.from({ length: 1000 }, (_, n) => ({
      id: `m${n}`,
      role: 'assistant',
      content: `reply ${n}`,
      timestamp: '2026-11-13T00:00:00.000Z',
      tags: Array.from({ length: 24 }, (_, i) => i)
    }))
    const whole = backend.snapshot(shown.id) as { messages: unknown[]; earlier?: unknown }
    expect(whole.messages).toHaveLength(1000)
    expect(whole.earlier).toBeUndefined()
    // 12 MiB of messages: a phone gets the newest 8 MiB, another computer all of it (its bound is 16 MiB).
    messages = Array.from({ length: 12 }, (_, n) => ({ id: `big${n}`, role: 'assistant', content: 'x'.repeat(1024 * 1024) }))
    const phone = backend.snapshot(shown.id) as { messages: Array<{ id: string }>; earlier?: { count: number } }
    expect(phone.messages.length).toBeLessThan(12)
    expect(phone.messages.at(-1)!.id).toBe('big11')
    expect(phone.earlier?.count).toBe(12 - phone.messages.length)
    const computer = backend.snapshot(shown.id, { newestOnly: true }) as { messages: unknown[]; earlier?: unknown }
    expect(computer.messages).toHaveLength(12)
  })

  it('lists no personal bot thread, nor its state, for a phone or another computer, and reads none', async () => {
    const shown = row(1)
    const bot = row(2, { botOwned: true, name: 'Alpha bot' })
    const fake = {
      projects: { listProjects: () => [] },
      threads: { listAllThreads: () => [shown, bot] },
      orchestrator: { getTurnSnapshot: () => ({}), getTurnState: () => ({}), getMessages: () => [], listQueue: () => [], isTurnActive: () => false, isActiveTurnRunning: () => false },
      threadRuntimes: { getActivitySnapshot: () => ({ [shown.id]: 'processing', [bot.id]: 'processing' }) },
      questions: { listPendingForThread: () => [] },
      platform: { chats: { snapshot: () => ({ chats: [] }), onChange: () => () => undefined } }
    } as never
    for (const options of [{}, { private: true }]) {
      const snapshot = new MmsListsSource(fake, undefined, options).snapshot()
      expect(snapshot.threads.map((thread) => thread.id)).toEqual([shown.id])
      expect(Object.keys(snapshot.status)).toEqual([shown.id])
    }
    const backend = new MmsRemoteBackend(fake)
    expect(backend.snapshot(shown.id)).toMatchObject({ thread: { id: shown.id } })
    expect(() => backend.snapshot(bot.id)).toThrow(expect.objectContaining({ code: 'stream_unknown' }))
    await expect(backend.execute('threads.get', { threadId: bot.id })).rejects.toMatchObject({ code: 'stream_unknown' })
    await expect(backend.stop(bot.id)).rejects.toMatchObject({ code: 'stream_unknown' })
  })

  it('lists a thread a bot keeps out of the sidebar on another computer, marked hidden, with its state; a phone leaves it out; both open it by id', async () => {
    const shown = row(1)
    const hidden = row(2, { hidden: true, startedByBot: { botId: 'b1', name: 'Alpha' }, name: 'Quick check' })
    const below = row(3, { lineage: { parentThreadId: hidden.id, rootThreadId: hidden.id, relationship: 'subagent' } } as Partial<Thread>)
    const fake = {
      projects: { listProjects: () => [] },
      threads: { listAllThreads: () => [shown, hidden, below], getThread: (id: string) => [shown, hidden, below].find((thread) => thread.id === id) },
      orchestrator: { getTurnSnapshot: () => ({}), getTurnState: () => ({}), getMessages: () => [], listQueue: () => [], isTurnActive: () => false, isActiveTurnRunning: () => false },
      threadRuntimes: { getActivitySnapshot: () => ({ [shown.id]: 'processing', [hidden.id]: 'processing', [below.id]: 'processing' }) },
      questions: { listPendingForThread: () => [] },
      platform: { chats: { snapshot: () => ({ chats: [] }), onChange: () => () => undefined } }
    } as never
    // Another computer lists it and the subagent below it, with its lineage.
    const own = new MmsListsSource(fake, undefined, { private: true }).snapshot()
    expect(own.threads.map((thread) => thread.id)).toEqual([shown.id, hidden.id, below.id])
    expect(own.threads.find((thread) => thread.id === hidden.id)).toMatchObject({ hidden: true, startedByBot: { botId: 'b1', name: 'Alpha' } })
    expect(Object.keys(own.status)).toEqual([shown.id, hidden.id, below.id])
    // A phone may not read the mark: its list leaves out the thread and the subagent below it, and their state.
    const phone = new MmsListsSource(fake, undefined, {}).snapshot()
    expect(phone.threads.map((thread) => thread.id)).toEqual([shown.id])
    expect(Object.keys(phone.status)).toEqual([shown.id])
    // Hidden is not private: the bot's chat on any device opens it by id.
    expect(new MmsRemoteBackend(fake).snapshot(hidden.id)).toMatchObject({ thread: { id: hidden.id } })
  })

  it('gives the person\'s other computers a thread an agent keeps out of the sidebar, marked hidden, with its subagents; a phone gets neither', () => {
    const shown = row(1)
    const launched = row(2, { hidden: true, startedFrom: { node: 'n-far', agent: { thread: 't-launcher', run: 'r', title: 'Launcher', hops: 1, mode: 'auto' } }, name: 'Agent check' } as Partial<Thread>)
    const below = row(3, { lineage: { parentThreadId: launched.id, rootThreadId: launched.id, relationship: 'subagent' } } as Partial<Thread>)
    const all = [shown, launched, below]
    const fake = {
      projects: { listProjects: () => [] },
      threads: { listAllThreads: () => all, getThread: (id: string) => all.find((thread) => thread.id === id) },
      orchestrator: { getTurnSnapshot: () => ({}), getTurnState: () => ({}), getMessages: () => [], listQueue: () => [], isTurnActive: () => false, isActiveTurnRunning: () => false },
      threadRuntimes: { getActivitySnapshot: () => ({}) },
      questions: { listPendingForThread: () => [] },
      platform: { chats: { snapshot: () => ({ chats: [] }), onChange: () => () => undefined } }
    } as never
    const own = new MmsListsSource(fake, undefined, { private: true }).snapshot().threads as Array<Record<string, unknown>>
    expect(own.map((thread) => thread.id)).toEqual([shown.id, launched.id, below.id])
    expect(own.find((thread) => thread.id === launched.id)).toMatchObject({ hidden: true, startedFrom: { agent: { thread: 't-launcher' } } })
    expect(own.find((thread) => thread.id === shown.id)).not.toHaveProperty('hidden')
    // The computer that reads it keeps the mark on its row.
    expect(threadRow(own.find((thread) => thread.id === launched.id)!, 0, { node: 'n-far', offline: false })).toMatchObject({ hidden: true, startedFrom: { agent: { thread: 't-launcher' } } })
    expect(threadRow(own.find((thread) => thread.id === shown.id)!, 0, { node: 'n-far', offline: false })).not.toHaveProperty('hidden')
    // A phone may not read the mark: its list leaves it out, as a bot's.
    expect(new MmsListsSource(fake, undefined, {}).snapshot().threads.map((thread) => thread.id)).toEqual([shown.id])
  })

  it('gives the person\'s other computers a title still being named, so its row is dimmed there; a phone does not read it', () => {
    const naming = row(1, { name: 'Fix the login', titleSource: 'provisional' })
    const named = row(2, { name: 'Fix the login page', titleSource: 'auto' })
    const own = new MmsListsSource(services([naming, named]), undefined, { private: true }).snapshot().threads as Array<Record<string, unknown>>
    expect(threadRow(own[0]!, 0, { node: 'n-far', offline: false })).toMatchObject({ name: 'Fix the login', titleSource: 'provisional' })
    expect(threadRow(own[1]!, 1, { node: 'n-far', offline: false })).not.toHaveProperty('titleSource')
    const phone = new MmsListsSource(services([naming]), undefined, {}).snapshot().threads as Array<Record<string, unknown>>
    expect(phone[0]).not.toHaveProperty('titleSource')
  })

  it('gives a phone its whole list past the wire bound: a phone parses it with plain JSON.parse', () => {
    // A phone's list is its own: no trimming. It used to stop at the wire's 16,384 nodes (about 700 threads).
    const many = Array.from({ length: 2000 }, (_, n) => row(n))
    expect(new MmsListsSource(services(many), undefined).snapshot().threads).toHaveLength(2000)
  })

  const watchFixture = (threads: Thread[], projects: Project[] = []) => {
    const threadEmitter = Object.assign(new EventEmitter(), { list: threads, listAllThreads: () => threadEmitter.list })
    const projectStore = { list: projects, listProjects: () => projectStore.list }
    const orchestrator = Object.assign(new EventEmitter(), { getTurnSnapshot: () => ({}) })
    const runtimes = Object.assign(new EventEmitter(), { getActivitySnapshot: () => ({}) })
    const events = new EventEmitter()
    const timeouts = new Map<number, () => void>()
    const intervals = new Map<number, () => void>()
    let next = 1
    const timers = {
      timeouts,
      intervals,
      setTimeout: (run: () => void) => (timeouts.set(next, run), next++),
      clearTimeout: (handle: unknown) => timeouts.delete(handle as number),
      setInterval: (run: () => void) => (intervals.set(next, run), next++),
      clearInterval: (handle: unknown) => intervals.delete(handle as number),
      flush() {
        for (const [handle, run] of [...timeouts.entries()]) {
          timeouts.delete(handle)
          run()
        }
      }
    }
    const fake = {
      projects: projectStore,
      threads: threadEmitter,
      orchestrator,
      threadRuntimes: runtimes,
      questions: new EventEmitter(),
      events,
      platform: { chats: { snapshot: () => ({ chats: [] }), onChange: () => () => undefined } }
    } as never
    return { fake, threadEmitter, projectStore, events, timers }
  }

  it.each([
    { label: 'under 256 KiB', count: 10 },
    { label: 'over 256 KiB with no old archives', count: 2000 }
  ])('reuses the size-check serialization for the watched digest ($label)', ({ count }) => {
    const f = watchFixture(Array.from({ length: count }, (_, n) => row(n)))
    const source = new MmsListsSource(f.fake, f.timers, { private: true })
    const received: ListsSnapshot[] = []
    const stop = source.watch((snapshot) => received.push(snapshot))
    const spy = vi.spyOn(JSON, 'stringify')
    try {
      // Measure a direct snapshot build vs an idle watched reconcile check: digest reuse adds zero stringify calls.
      spy.mockClear()
      source.snapshot()
      const directCalls = spy.mock.calls.length

      spy.mockClear()
      ;[...f.timers.intervals.values()][0]!()
      f.timers.flush()
      expect(spy.mock.calls.length).toBe(directCalls)
      expect(received).toHaveLength(0)

      // A real change still invalidates and publishes.
      f.threadEmitter.list = [row(0, { name: 'Updated title' }), ...f.threadEmitter.list.slice(1)]
      f.threadEmitter.emit('updated')
      f.timers.flush()
      expect(received).toHaveLength(1)
      expect(received[0]!.threads[0]!.name).toBe('Updated title')
    } finally {
      spy.mockRestore()
      stop()
    }
  })

  it('keeps the exact post-trim digest when old archived threads are dropped above 256 KiB', () => {
    const day = 24 * 3600_000
    const old = new Date(Date.now() - 60 * day).toISOString()
    const threads: Thread[] = Array.from({ length: 2000 }, (_, n) =>
      row(n, n < 1500 ? { archivedAt: old } : {})
    )
    const f = watchFixture(threads)
    const source = new MmsListsSource(f.fake, f.timers, { private: true })
    const received: ListsSnapshot[] = []
    const stop = source.watch((snapshot) => received.push(snapshot))
    try {
      // Mutating a dropped old archived thread leaves the trimmed snapshot unchanged, so no update is emitted.
      f.threadEmitter.list[0] = row(0, { archivedAt: old, name: 'Changed dropped archive' })
      f.threadEmitter.emit('updated')
      f.timers.flush()
      expect(received).toHaveLength(0)

      // Mutating a kept thread changes the post-trim digest and emits once.
      f.threadEmitter.list[1700] = row(1700, { name: 'Changed kept thread' })
      f.threadEmitter.emit('updated')
      f.timers.flush()
      expect(received).toHaveLength(1)
      expect(received[0]!.threads.some((thread) => thread.name === 'Changed kept thread')).toBe(true)
    } finally {
      stop()
    }
  })

  it('skips redundant origin-refresh pokes when origins are unchanged, and pokes when an origin resolves', async () => {
    const cached: Project = { id: 'p1', name: 'Cached', path: '/tmp/cached', createdAt: iso(0), order: 0 }
    await refreshProjectOrigin(cached, Promise.resolve(new Map([['origin', 'https://github.com/org/cached.git']])))

    const f1 = watchFixture([row(1)], [cached])
    const stop1 = new MmsListsSource(f1.fake, f1.timers, { private: true }).watch(() => undefined)
    try {
      await new Promise<void>((resolve) => setImmediate(resolve))
      expect(f1.timers.timeouts.size).toBe(0)
    } finally {
      stop1()
    }

    // Concurrent in-flight origin resolution still pokes once the origin changes from undefined to its fingerprint.
    const resolving: Project = { id: 'p2', name: 'Resolving', path: '/tmp/resolving', createdAt: iso(0), order: 1 }
    let finishRemotes!: (remotes: Map<string, string>) => void
    const inFlight = refreshProjectOrigin(
      resolving,
      new Promise<Map<string, string>>((resolve) => {
        finishRemotes = resolve
      })
    )
    const f2 = watchFixture([row(1)], [resolving])
    const received: ListsSnapshot[] = []
    const stop2 = new MmsListsSource(f2.fake, f2.timers, { private: true }).watch((snapshot) => received.push(snapshot))
    try {
      expect(f2.timers.timeouts.size).toBe(0)
      finishRemotes(new Map([['origin', 'https://github.com/org/resolving.git']]))
      await inFlight
      await new Promise<void>((resolve) => setImmediate(resolve))
      expect(f2.timers.timeouts.size).toBe(1)
      f2.timers.flush()
      expect(received).toHaveLength(1)
      expect(received[0]!.projects[0]!.repositoryOrigin).toMatch(/^origin_/)
    } finally {
      stop2()
    }
  })
})
