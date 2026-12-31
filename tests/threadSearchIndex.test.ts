import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ProjectManager } from '../src/mms/data/ProjectManager'
import { ThreadDataStore } from '../src/mms/data/ThreadDataStore'
import { ThreadDbClient } from '../src/mms/data/threadDb/threadDbClient'
import { quoteSourcesNote } from '../src/shared/quoteSources'
import type { ChatMessage } from '../src/shared/types'

const homes: string[] = []
const stores: ThreadDataStore[] = []
afterEach(async () => {
  vi.restoreAllMocks()
  // As a profile closes: nothing in the folder stays open, so it can be removed on Windows too.
  for (const store of stores.splice(0)) { store.closeThreadStorage(); await store.closeSearchIndex() }
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true })
})

function open(home: string): ThreadDataStore {
  const threads = new ThreadDataStore(new ProjectManager(home), home, { profileId: 'index-test' })
  stores.push(threads)
  return threads
}

function home(): string {
  const path = realpathSync(mkdtempSync(join(tmpdir(), 'mousse-index-')))
  homes.push(path)
  return path
}

const message = (id: string, content: string): ChatMessage =>
  ({ id, role: 'user', content, timestamp: '2026-01-01T00:00:00.000Z' }) as ChatMessage

function thread(store: ThreadDataStore, name: string, messages: ChatMessage[]): string {
  const created = store.createThread(name, undefined, undefined, { started: true })
  store.mutateThreadData(created.id, () => ({ messages }))
  return created.id
}

const messageIds = (results: Array<{ matchType: string; messageId?: string }>): string[] =>
  results.filter((result) => result.matchType === 'message').map((result) => result.messageId!)

const setUpdatedAt = (store: ThreadDataStore, id: string, iso: string): void => {
  const spy = vi.spyOn(Date.prototype, 'toISOString').mockReturnValue(iso)
  try {
    store.updateThreadMeta(id, {})
  } finally {
    spy.mockRestore()
  }
}

describe('thread search index', () => {
  it('matches substrings literally, short queries included', async () => {
    const store = open(home())
    thread(store, 'Literal', [message('pct', 'progress 100% done'), message('under', 'snake_case name'), message('plain', 'percent done')])
    expect(messageIds(await store.searchThreadsAsync('100%'))).toEqual(['pct'])
    expect(messageIds(await store.searchThreadsAsync('e_c'))).toEqual(['under'])
    expect(messageIds(await store.searchThreadsAsync('%'))).toEqual(['pct'])
    expect(messageIds(await store.searchThreadsAsync('DONE')).sort()).toEqual(['pct', 'plain'])
  })

  it('shows a chat-only block as its text in the hit', async () => {
    const store = open(home())
    thread(store, 'Voice', [{ ...message('mail', 'In chat.\n\n```chat-only\nDear Sam\n```'), role: 'assistant' } as ChatMessage])
    const [hit] = (await store.searchThreadsAsync('dear')).filter((result) => result.matchType === 'message')
    expect(hit!.snippet).toContain('Dear Sam')
    expect(hit!.snippet).not.toContain('chat-only')
  })

  it('neither finds nor shows the words around a quote, which only the agent is told', async () => {
    const folder = home()
    const store = open(folder)
    const words = '> retry the build\n\nwhy?'
    const note = quoteSourcesNote(words, [{ quote: 0, messageId: 'said', part: 0, start: 12, end: 27, before: 'the harbour ', after: ' at noon' }])
    thread(store, 'Quotes', [message('said', 'the harbour retry the build at noon'), message('asks', `${words}\n\n${note}`)])
    expect(messageIds(await store.searchThreadsAsync('harbour'))).toEqual(['said'])
    const hit = (await store.searchThreadsAsync('why?')).find((result) => result.matchType === 'message')!
    expect(hit).toMatchObject({ messageId: 'asks' })
    expect(JSON.stringify(hit)).not.toContain('Mousse references')

    // A phone sent the note to an older daemon. Its v2 index contains the raw body and is otherwise current.
    store.closeThreadStorage()
    await store.closeSearchIndex()
    const db = new DatabaseSync(join(folder, 'thread-index.db'))
    try {
      db.exec("UPDATE info SET value = '2' WHERE key = 'version'")
      const raw = words + '\n\n' + note
      const row = db.prepare("DELETE FROM msg WHERE message_id='asks' RETURNING thread_id, rid, ord").get()!
      db.prepare("INSERT INTO msg(thread_id,rid,ord,message_id,body,folded) VALUES (?,?,?,'asks',?,?)").run(row.thread_id!, row.rid!, row.ord!, raw, raw.toLowerCase())
    } finally { db.close() }
    const upgraded = open(folder)
    expect(messageIds(await upgraded.searchThreadsAsync('retry'))).toContain('asks')
    const checked = new DatabaseSync(join(folder, 'thread-index.db'), { readOnly: true })
    try {
      expect(checked.prepare("SELECT body FROM msg WHERE message_id='asks'").get()?.body).toBe(words)
    } finally { checked.close() }
  })

  it('decides who may be matched before the limit', async () => {
    const store = open(home())
    const hidden = thread(store, 'A hidden', [message('h1', 'shared word'), message('h2', 'shared word again')])
    thread(store, 'B shown', [message('s1', 'shared word')])
    const results = await store.searchThreadsAsync('shared word', 1, { allow: (t) => t.id !== hidden })
    expect(messageIds(results)).toEqual(['s1'])
  })

  // A profile's folder can be moved or removed once it closes. Windows refuses to move a folder with a file open in
  // it, and Linux lists what is open in /proc/self/fd. macOS has neither check.
  it('closing leaves no file in the profile folder open, the search index included', async () => {
    const path = home()
    const store = open(path)
    const id = thread(store, 'Closing', [message('m1', 'searched before closing')])
    expect(messageIds(await store.searchThreadsAsync('searched'))).toEqual(['m1'])
    // A notice the close itself sends: the index must not open again for it once closed.
    store.mutateThreadData(id, (current) => ({ messages: [...current.messages, message('m2', 'saved while closing')] }))
    store.closeThreadStorage()
    await store.closeSearchIndex()
    if (process.platform === 'linux') {
      const open = readdirSync('/proc/self/fd').flatMap((fd) => { try { return [readlinkSync(`/proc/self/fd/${fd}`)] } catch { return [] } })
      expect(open.filter((file) => file.startsWith(path))).toEqual([])
    }
    const moved = `${path}-moved`
    renameSync(path, moved)
    homes.push(moved)
  })

  it('answers each search from its own threads only, in their order, for long and short queries', async () => {
    // The index's own answers: the store drops a hit of a thread it did not ask for, which would hide a leak.
    const answers: Array<{ asked: string[]; got: string[] }> = []
    const callIndex = ThreadDbClient.prototype.callIndex
    vi.spyOn(ThreadDbClient.prototype, 'callIndex').mockImplementation(async function (this: ThreadDbClient, ...args: Parameters<ThreadDbClient['callIndex']>) {
      const result = await (callIndex as (...a: unknown[]) => Promise<unknown>).apply(this, args)
      if (args[0] === 'indexSearch') {
        const request = args[2] as { threads: Array<{ id: string }> }
        answers.push({ asked: request.threads.map((t) => t.id), got: (result as Array<{ threadId: string }>).map((hit) => hit.threadId) })
      }
      return result
    } as never)
    const store = open(home())
    const many = thread(store, 'A many', Array.from({ length: 60 }, (_, i) => message(`a${i}`, `needle ${i}`)))
    const hidden = thread(store, 'B hidden', [message('b1', 'needle hidden')])
    const last = thread(store, 'C last', [message('c0', 'nothing'), message('c1', 'one needle')])
    // Give deterministic recency timestamps via a controlled clock so ordering is newest-first (`last`, `hidden`, `many`).
    setUpdatedAt(store, many, '2026-01-01T00:00:01.000Z')
    setUpdatedAt(store, hidden, '2026-01-01T00:00:02.000Z')
    setUpdatedAt(store, last, '2026-01-01T00:00:03.000Z')
    const fromMany = Array.from({ length: 60 }, (_, i) => `a${i}`)
    for (const query of ['needle', 'ne']) {
      // Every thread first, so the searches that hide one run right after one that listed it.
      const all = await store.searchThreadsAsync(query, 100)
      expect(messageIds(all)).toEqual(['c1', 'b1', ...fromMany])
      expect(messageIds(await store.searchThreadsAsync(query, 100, { allow: (t) => t.id !== hidden }))).toEqual(['c1', ...fromMany])
      const perThread = (await store.searchThreadsAsync(query, 100, { allow: (t) => t.id !== many, perThread: true })).filter((hit) => hit.matchType === 'message')
      expect(perThread.map((hit) => [hit.threadId, hit.messageId])).toEqual([[last, 'c1'], [hidden, 'b1']])
    }
    expect(answers.length).toBe(6)
    for (const { asked, got } of answers) expect(got.filter((id) => !asked.includes(id))).toEqual([])
  })

  it('matches multi-word queries within a message, across messages, and across title plus message', async () => {
    const store = open(home())
    const inOne = thread(store, 'Trip ideas', [message('m1', 'Thinking about going skydiving in Dubai next month')])
    const split = thread(store, 'Weekend plan', [message('s1', 'Book skydiving tickets'), message('s2', 'Hotel near Dubai marina')])
    const titlePlusMsg = thread(store, 'Personal bucket list', [message('t1', 'First tandem skydiving jump')])
    const onlyOneWord = thread(store, 'Unrelated', [message('u1', 'Skydiving gear review')])
    setUpdatedAt(store, onlyOneWord, '2026-01-01T00:00:01.000Z')
    setUpdatedAt(store, titlePlusMsg, '2026-01-01T00:00:02.000Z')
    setUpdatedAt(store, split, '2026-01-01T00:00:03.000Z')
    setUpdatedAt(store, inOne, '2026-01-01T00:00:04.000Z')

    // Both words in one message and split across messages match; thread with only one word does not.
    const hits = await store.searchThreadsAsync('skydiving dubai', 20)
    expect(hits.map((h) => h.threadId)).toEqual([inOne, split])

    // Sidebar perThread search also matches split-across-messages and title+message combinations.
    const perThread = await store.searchThreadsAsync('skydiving dubai', 20, { perThread: true })
    expect(perThread.map((h) => h.threadId)).toEqual([inOne, split])

    const combined = await store.searchThreadsAsync('personal skydiving', 20, { perThread: true })
    expect(combined.map((h) => h.threadId)).toEqual([titlePlusMsg])

    // Multi-word title match works even when words are not adjacent.
    const titleHits = await store.searchThreadsAsync('personal list', 20, { titlesOnly: true })
    expect(titleHits.map((h) => h.threadId)).toEqual([titlePlusMsg])
  })

  it('prefers newer threads over older alphabetically-earlier ones when limit is reached', async () => {
    const store = open(home())
    const oldAlpha = thread(store, 'AAA old thread', [message('o1', 'skydiving old')])
    const newerZeta = thread(store, 'ZZZ recent thread', [message('n1', 'skydiving recent')])
    setUpdatedAt(store, oldAlpha, '2026-01-01T00:00:01.000Z')
    setUpdatedAt(store, newerZeta, '2026-01-02T00:00:01.000Z')

    const topOne = await store.searchThreadsAsync('skydiving', 1)
    expect(topOne.map((h) => h.threadId)).toEqual([newerZeta])
  })

  it('never answers for a thread that is being moved, even from a warm cache', async () => {
    const store = open(home())
    const id = thread(store, 'Fenced', [message('m1', 'hidden needle')])
    expect(messageIds(await store.searchThreadsAsync('needle'))).toEqual(['m1'])
    store.lifecycleStore.update(id, (record) => { record.state = 'draining' as never })
    expect(messageIds(await store.searchThreadsAsync('needle'))).toEqual([])
  })
})
