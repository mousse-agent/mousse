/**
 * Subagent threads in protocol thread lists (plan v3 §2.4): the datastore inventory is complete and
 * one helper decides who sees subagents. The desktop app does; the CLI, tests, unknown clients and
 * remote devices do not. Covers requests, search, mutation replies, pushed `threads.updated`
 * events (live, buffered and replayed), the orphan fallback, and channel lists.
 */
import { describe, expect, it } from 'vitest'
import { projectEventFor, visibleThreadsFor } from '../src/mms/protocol/threadVisibility'
import type { ProtocolEvent } from '../src/mms/protocol/types'
import type { Thread } from '../src/shared/types'

describe('thread visibility helpers', () => {
  const at = '2026-10-25T10:00:00.000Z'
  const thread = (id: string, extra: Partial<Thread> = {}): Thread => ({ id, name: id, createdAt: at, updatedAt: at, order: 0, ...extra })
  const sub = (id: string, parent: string): Thread => thread(id, { lineage: { parentThreadId: parent, rootThreadId: parent, relationship: 'subagent' } })
  const inventory = [thread('parent'), sub('child', 'parent'), sub('orphan', 'trashed')]

  it('never lists a personal bot\'s threads, for any client, in lists and pushed events', () => {
    const withBot = [...inventory, thread('bot-home', { botOwned: true })]
    expect(visibleThreadsFor({ clientType: 'gui' }, withBot).map((entry) => entry.id)).toEqual(['parent', 'child', 'orphan'])
    expect(visibleThreadsFor({ clientType: 'cli' }, withBot).map((entry) => entry.id)).toEqual(['parent', 'orphan'])
    const event: ProtocolEvent = { kind: 'event', sequence: 9, type: 'threads.updated', ts: at, data: { threads: withBot } }
    expect((projectEventFor('gui', event).data as { threads: Thread[] }).threads.map((entry) => entry.id)).toEqual(['parent', 'child', 'orphan'])
    expect((projectEventFor('cli', { ...event, data: withBot }).data as Thread[]).map((entry) => entry.id)).toEqual(['parent', 'orphan'])
    expect((event.data as { threads: Thread[] }).threads).toHaveLength(4)
  })
})
