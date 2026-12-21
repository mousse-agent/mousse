import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ThreadDbClient } from '../src/mms/data/threadDb/threadDbClient'
import { ThreadDbStore } from '../src/mms/data/threadDb/threadDbStore'
import { messagesAfter, messagesBefore, newestPage } from '../src/mms/protocol/transcriptPaging'
import type { ChatMessage } from '../src/shared/types'

const message = (id: string, content: string, extra: Partial<ChatMessage> = {}): ChatMessage =>
  ({ id, role: 'user', content, timestamp: new Date(Date.parse('2026-01-01T00:00:00Z') + Number(id.replace(/\D/g, '') || 0) * 1000).toISOString(), ...extra }) as ChatMessage

const transcript = (count: number): ChatMessage[] =>
  Array.from({ length: count }, (_, i) => message(`m${i}`, `message ${i}`, i % 10 === 5 ? { hidden: true } : {}))

describe('thread pages from thread.db', () => {
  let dir: string
  let client: ThreadDbClient
  let store: ThreadDbStore

  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), 'mousse-paging-')))
    client = new ThreadDbClient({ script: null })
    store = new ThreadDbStore(client)
    client.callSync('create', dir)
    store.save(dir, { messages: transcript(100) })
  })

  afterEach(async () => {
    await client.close()
    rmSync(dir, { recursive: true, force: true })
  })

  const ids = (payloads: string[]): string[] => payloads.map((payload) => (JSON.parse(payload) as ChatMessage).id)

  it('reads the newest page, and the pages before and after a message, without hidden messages', async () => {
    const visible = transcript(100).filter((m) => !m.hidden).map((m) => m.id)
    const newest = await client.call('page', dir, { limit: 20, maxBytes: 1_000_000 })
    expect(ids(newest.messages)).toEqual(visible.slice(-20))
    expect(newest.earlier).toEqual({ before: visible[70], count: 70 })
    expect(newest.later).toBeUndefined()
    const before = await client.call('page', dir, { before: newest.earlier!.before, limit: 10, maxBytes: 1_000_000 })
    expect(ids(before.messages)).toEqual(visible.slice(60, 70))
    expect(before.earlier?.count).toBe(60)
    const after = await client.call('page', dir, { after: visible[60]!, limit: 3, maxBytes: 1_000_000 })
    expect(ids(after.messages)).toEqual(visible.slice(61, 64))
    expect(after.later?.count).toBe(90 - 64)
    expect((await client.call('page', dir, { before: 'nope', limit: 3, maxBytes: 1 })).missing).toBe(true)
  })

  it('pages through a transcript whose ids repeat, one message at a time, without skipping or cycling', async () => {
    const other = realpathSync(mkdtempSync(join(tmpdir(), 'mousse-paging-dup-')))
    try {
      client.callSync('create', other)
      const list = [message('a', 'a'), message('d', 'first d'), message('x', 'x'), message('d', 'second d'), message('y', 'y')]
      store.save(other, { messages: list })
      const contents = (payloads: string[]) => payloads.map((payload) => (JSON.parse(payload) as ChatMessage).content)
      let page = await client.call('page', other, { limit: 1, maxBytes: 1_000_000 })
      const seen = contents(page.messages)
      for (let step = 0; page.earlier && step < 10; step++) {
        page = await client.call('page', other, { before: page.earlier.before, limit: 1, maxBytes: 1_000_000 })
        seen.unshift(...contents(page.messages))
      }
      expect(seen).toEqual(['a', 'first d', 'x', 'second d', 'y'])
      // Forward from the first copy reaches the second one too.
      let forward = await client.call('page', other, { after: 'a', limit: 1, maxBytes: 1_000_000 })
      const ahead = contents(forward.messages)
      for (let step = 0; forward.later && step < 10; step++) {
        forward = await client.call('page', other, { after: forward.later.after, limit: 1, maxBytes: 1_000_000 })
        ahead.push(...contents(forward.messages))
      }
      expect(ahead).toEqual(['first d', 'x', 'second d', 'y'])
      // The loaded transcript pages the same way.
      const loaded = store.load(other).messages
      let shown = newestPage(loaded, 1, 1_000_000)
      const fromMemory = shown.messages.map((m) => m.content)
      for (let step = 0; shown.earlier && step < 10; step++) {
        shown = messagesBefore(loaded, shown.earlier.before, 1, 1_000_000)!
        fromMemory.unshift(...shown.messages.map((m) => m.content))
      }
      expect(fromMemory).toEqual(['a', 'first d', 'x', 'second d', 'y'])
      expect(messagesAfter(loaded, 'a', 10, 1_000_000)!.messages.map((m) => m.content)).toEqual(['first d', 'x', 'second d', 'y'])
    } finally {
      client.quiesce(other)
      rmSync(other, { recursive: true, force: true })
    }
  })

  it('counts repeated ids among visible messages, so a cursor works in a loaded transcript too', async () => {
    const other = realpathSync(mkdtempSync(join(tmpdir(), 'mousse-paging-hidden-dup-')))
    try {
      client.callSync('create', other)
      store.save(other, { messages: [message('a', 'a'), message('d', 'hidden d', { hidden: true }), message('x', 'x'), message('d', 'shown d'), message('y', 'y')] })
      const newest = await client.call('page', other, { limit: 2, maxBytes: 1_000_000 })
      // Only one visible message has id d, so its cursor is the bare id.
      expect(newest.earlier?.before).toBe('d')
      const cursor = newest.earlier!.before
      const visible = store.load(other).messages.filter((m) => !m.hidden)
      // The same cursor, in the database and in the loaded transcript, names the same message.
      expect(messagesBefore(visible, cursor, 1, 1_000_000)!.messages.map((m) => m.content)).toEqual(['x'])
      const fromDb = await client.call('page', other, { before: cursor, limit: 1, maxBytes: 1_000_000 })
      expect(fromDb.messages.map((payload) => (JSON.parse(payload) as ChatMessage).content)).toEqual(['x'])
      const back = await client.call('page', other, { before: fromDb.earlier!.before, limit: 5, maxBytes: 1_000_000 })
      expect(back.messages.map((payload) => (JSON.parse(payload) as ChatMessage).content)).toEqual(['a'])
    } finally {
      client.quiesce(other)
      rmSync(other, { recursive: true, force: true })
    }
  })

  it('reports a message hidden since as removed, and one removed and written again as present', async () => {
    const seq = store.info(dir).seq
    const loaded = store.load(dir).messages
    loaded[98] = { ...loaded[98]!, hidden: true }
    store.save(dir, { messages: loaded.filter((m) => m.id !== 'm97') })
    const again = store.load(dir).messages
    store.save(dir, { messages: [...again.slice(0, 96), message('m97', 'written again'), ...again.slice(96)] })
    const changes = await client.call('messageChanges', dir, seq)
    expect(changes.removed).toEqual(['m98'])
    expect(changes.messages.map((row) => (JSON.parse(row.payload) as ChatMessage).content)).toEqual(['written again'])
  })

  it('pages a reopened database with all visible messages still in order', async () => {
    client.quiesce(dir)
    const page = await client.call('page', dir, { limit: 1000, maxBytes: 10_000_000 })
    expect(ids(page.messages)).toEqual(transcript(100).filter((entry) => !entry.hidden).map((entry) => entry.id))
    expect(page.earlier).toBeUndefined()
  })

  it('refuses a database of the retired format without changing it', async () => {
    client.quiesce(dir)
    const path = join(dir, 'thread.db')
    const db = new DatabaseSync(path)
    try {
      db.exec('PRAGMA journal_mode=DELETE; DROP INDEX IF EXISTS items_visible_order; ALTER TABLE items DROP COLUMN hidden; ALTER TABLE removed DROP COLUMN msg_id; PRAGMA user_version=1;')
    } finally {
      db.close()
    }
    const before = readFileSync(path)
    await expect(client.call('page', dir, { limit: 20, maxBytes: 1_000_000 })).rejects.toMatchObject({ code: 'format' })
    expect(readFileSync(path)).toEqual(before)
    expect(() => client.callSync('readRecord', dir, 'agents.json')).toThrow(/Unsupported thread database format/)
    expect(readFileSync(path)).toEqual(before)
  })
})
