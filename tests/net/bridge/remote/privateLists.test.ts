/**
 * The snapshot of a computer's private lists stream: its size with a long list of threads, what leaves it
 * above 256 KiB, and that it is a document the display stream can carry.
 */
import { describe, expect, it } from 'vitest'
import { MmsRemoteBackend } from '../../../../src/mms/bridge/remote/MmsBackend'
import { MmsListsSource } from '../../../../src/mms/bridge/remote/MmsListsSource'
import { threadRow } from '../../../../src/mms/bridge/routed/listRows'
import {
  canonicalJson,
  MAX_DISPLAY_JSON_NODES,
  parseBoundedJsonDocument
} from '../../../../src/mms/net/sync/codec'
import { newId } from '../../../../src/shared/net'
import type { Thread } from '../../../../src/shared/types'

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
})
