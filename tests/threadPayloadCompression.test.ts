import { createHash } from 'node:crypto'
import { copyFileSync, cpSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { COMPRESS_MIN_BYTES, decodePayload, encodePayload } from '../src/mms/data/threadDb/payloadCodec'
import { blobPath, writeBlob } from '../src/mms/data/threadDb/threadBlobs'
import { ThreadDbClient } from '../src/mms/data/threadDb/threadDbClient'
import { ThreadDbEngine } from '../src/mms/data/threadDb/threadDbEngine'
import { ThreadDbStore } from '../src/mms/data/threadDb/threadDbStore'
import type { ChatMessage } from '../src/shared/types'

const message = (id: string, content: string, extra: Record<string, unknown> = {}): ChatMessage =>
  ({ id, role: 'user', content, timestamp: '2026-01-01T00:00:00.000Z', ...extra }) as ChatMessage
const long = (word: string): string => `${word} é😀\u0000\ud800 "quoted" \\ line\n`.repeat(1000)

describe('encodePayload', () => {
  it.each([
    ['below the threshold', 'a'.repeat(COMPRESS_MIN_BYTES - 1), 'string'],
    ['at the threshold', 'a'.repeat(COMPRESS_MIN_BYTES), 'object'],
    ['at the threshold in bytes, not characters', 'é'.repeat(COMPRESS_MIN_BYTES / 2), 'object'],
    ['text UTF-8 cannot hold', '\ud800' + 'a'.repeat(COMPRESS_MIN_BYTES), 'string'],
    ['empty', '', 'string']
  ])('%s', (_name, text, stored) => {
    const encoded = encodePayload(text)
    expect(typeof encoded).toBe(stored)
    expect(decodePayload(encoded)).toBe(text)
  })

  it('refuses a damaged value and a codec it does not know', () => {
    const packed = encodePayload('abc'.repeat(5000)) as Uint8Array
    const damaged = Uint8Array.from(packed)
    damaged[damaged.length - 1]! ^= 1
    expect(() => decodePayload(damaged)).toThrow()
    expect(() => decodePayload(packed.subarray(0, packed.length - 8))).toThrow()
    expect(() => decodePayload(Uint8Array.of(9, 1, 2))).toThrow('Unknown payload codec 9')
  })
})

describe('a thread database with compressed payloads', () => {
  let dir: string
  let client: ThreadDbClient
  let engine: ThreadDbEngine
  const messages = [
    message('a', long('alpha'), { responseMetadata: { tokensUsed: 7 } }),
    message('b', 'short'),
    message('c', long('gamma'), { hidden: true }),
    message('d', 'x'.repeat(70 * 1024), { toolCall: { response: long('tool') } })
  ]

  const raw = <T>(work: (db: DatabaseSync) => T): T => {
    const db = new DatabaseSync(join(dir, 'thread.db'))
    try { return work(db) } finally { db.close() }
  }
  const format = (): number => raw((db) => (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version)
  const types = (): string[] => raw((db) => (db.prepare("SELECT typeof(payload) AS t FROM items WHERE coll = 'm' ORDER BY ord").all() as Array<{ t: string }>).map((row) => row.t))
  /** Everything the engine answers from rows. */
  const answers = (): unknown => {
    const page = { limit: 2, maxBytes: 1e9 }
    const out = {
      load: engine.load(dir),
      changes: engine.changes(dir, 0),
      newest: engine.page(dir, page),
      before: engine.page(dir, { ...page, before: 'd' }),
      byId: engine.messageById(dir, 'a'),
      gauge: engine.gauge(dir),
      search: engine.searchTranscript(dir, 'GAMMA', 5),
      record: engine.readRecord(dir, 'messages.json', ['alpha']),
      state: engine.state(dir)
    }
    engine.closeAll()
    return out
  }

  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), 'mousse-compress-')))
    client = new ThreadDbClient({ script: null })
    engine = new ThreadDbEngine({ idleCloseMs: 0 })
    client.callSync('create', dir)
    new ThreadDbStore(client).save(dir, { messages, contextState: { version: 1 } } as never)
    client.quiesceAll()
  })

  afterEach(async () => {
    engine.closeAll()
    await client.close()
    rmSync(dir, { recursive: true, force: true })
  })

  it('stays format 2 and uncompressed until it is converted', () => {
    expect(format()).toBe(2)
    expect(types()).toEqual(['text', 'text', 'text', 'text'])
  })

  it('answers every read as before, in a smaller file, and restores to the same rows in format 2', () => {
    const rows = (): unknown => raw((db) => db.prepare('SELECT * FROM items ORDER BY rid').all())
    const original = rows()
    const before = answers()
    const packed = engine.convertPayloads(dir, 'compress')
    expect(packed).toMatchObject({ changed: 3, rebuilt: true })
    expect(packed.bytesAfter).toBeLessThan(packed.bytesBefore)
    expect(statSync(join(dir, 'thread.db')).size).toBe(packed.bytesAfter)
    expect(format()).toBe(4)
    expect(types()).toEqual(['blob', 'text', 'blob', 'blob'])
    expect(answers()).toEqual(before)
    expect(engine.convertPayloads(dir, 'compress').changed).toBe(0)
    expect(engine.convertPayloads(dir, 'restore').changed).toBe(3)
    expect(format()).toBe(2)
    expect(rows()).toEqual(original)
    expect(answers()).toEqual(before)
  })

  it('compresses what later saves write, and a session carries on from it', () => {
    engine.convertPayloads(dir, 'compress')
    const store = new ThreadDbStore(client)
    const loaded = store.load(dir).messages
    const next = [...loaded.map((entry) => entry.id === 'b' ? { ...entry, content: long('beta') } : entry), message('e', long('epsilon'))]
    store.save(dir, { messages: next })
    client.callSync('appendConsumed', dir, { msgId: 'f', transcript: [message('f', long('phi'))] })
    client.quiesceAll()
    expect(types()).toEqual(['blob', 'blob', 'blob', 'blob', 'blob', 'blob'])
    expect(new ThreadDbStore(client).load(dir).messages).toEqual([...next, message('f', long('phi'))])
  })

  it('leaves a thread with nothing large in format 2', () => {
    raw((db) => db.exec("DELETE FROM items WHERE msg_id != 'b'"))
    expect(engine.convertPayloads(dir, 'compress')).toMatchObject({ changed: 0 })
    expect(format()).toBe(2)
  })

  it('changes nothing while another connection has the database open', () => {
    client.callSync('info', dir)
    expect(() => engine.convertPayloads(dir, 'compress')).toThrow(/locked/)
    client.quiesceAll()
    expect(format()).toBe(2)
    expect(engine.convertPayloads(dir, 'compress').changed).toBe(3)
  })

  it.each(['compress', 'restore'] as const)('keeps the next conversion out while a connection opened after %s sits idle', (to) => {
    engine.convertPayloads(dir, 'compress')
    if (to === 'restore') engine.convertPayloads(dir, 'restore')
    const reader = new DatabaseSync(join(dir, 'thread.db'))
    try {
      reader.prepare('PRAGMA user_version').get()
      raw((db) => db.exec("INSERT INTO items(coll, ord, changed_seq, payload) VALUES ('m', 99999, 1, '\"" + 'z'.repeat(9000) + "\"')"))
      expect(() => engine.convertPayloads(dir, to === 'restore' ? 'compress' : 'restore')).toThrow(/locked/)
    } finally {
      reader.close()
    }
    expect(format()).toBe(to === 'restore' ? 2 : 4)
  })

  it('counts and converts what is still in the write-ahead log', () => {
    const writer = new ThreadDbEngine({ idleCloseMs: 0, checkpointOnClose: false })
    const { seq } = writer.info(dir)
    writer.save(dir, { baseSeq: seq, epochBump: false, inserts: [{ tmp: 0, coll: 's:0:h', ord: 1024, payload: JSON.stringify(long('late')) }], updates: [], deletes: [], state: [] })
    // The files as a killed process leaves them: the row is only in the log.
    const killed = mkdtempSync(join(tmpdir(), 'mousse-compress-wal-'))
    try {
      for (const name of ['thread.db', 'thread.db-wal']) copyFileSync(join(dir, name), join(killed, name))
      const bytes = statSync(join(killed, 'thread.db')).size + statSync(join(killed, 'thread.db-wal')).size
      expect(engine.convertPayloads(killed, 'compress')).toMatchObject({ changed: 4, bytesBefore: bytes })
      expect(engine.load(killed).rows.find((row) => row.coll === 's:0:h')!.payload).toBe(JSON.stringify(long('late')))
    } finally {
      engine.closeAll()
      writer.closeAll()
      rmSync(killed, { recursive: true, force: true })
    }
  })

  // What a process killed at that statement leaves on disk, opened again.
  it.each([
    ['compress', 'COMMIT', 2], ['compress', 'VACUUM', 4], ['restore', 'COMMIT', 4], ['restore', 'VACUUM', 2]
  ] as const)('%s killed at %s leaves a whole thread in format %i', (to, at, expected) => {
    if (to === 'restore') engine.convertPayloads(dir, 'compress')
    const before = answers()
    const killed = mkdtempSync(join(tmpdir(), 'mousse-compress-kill-'))
    const exec = DatabaseSync.prototype.exec
    let copied = 0
    const spy = vi.spyOn(DatabaseSync.prototype, 'exec').mockImplementation(function (this: DatabaseSync, sql: string) {
      if (sql === at && !copied++) cpSync(dir, killed, { recursive: true })
      return exec.call(this, sql)
    })
    try {
      engine.convertPayloads(dir, to)
      spy.mockRestore()
      expect(copied).toBeGreaterThan(0)
      const live = dir
      dir = killed
      try {
        expect(answers()).toEqual(before)
        expect(format()).toBe(expected)
        expect(raw((db) => Object.values(db.prepare('PRAGMA integrity_check').get() as object)[0])).toBe('ok')
      } finally { dir = live }
    } finally {
      spy.mockRestore()
      rmSync(killed, { recursive: true, force: true })
    }
  })

  it('keeps the converted rows when there is no room to rebuild the file', () => {
    const before = answers()
    const exec = DatabaseSync.prototype.exec
    const spy = vi.spyOn(DatabaseSync.prototype, 'exec').mockImplementation(function (this: DatabaseSync, sql: string) {
      if (sql === 'VACUUM') throw new Error('database or disk is full')
      return exec.call(this, sql)
    })
    try { expect(engine.convertPayloads(dir, 'compress')).toMatchObject({ changed: 3, rebuilt: false }) } finally { spy.mockRestore() }
    expect(format()).toBe(4)
    expect(answers()).toEqual(before)
    const again = engine.convertPayloads(dir, 'compress')
    expect(again).toMatchObject({ changed: 0, rebuilt: true })
    expect(again.bytesAfter).toBeLessThan(again.bytesBefore)
    expect(engine.convertPayloads(dir, 'compress')).toMatchObject({ changed: 0, rebuilt: false })
    expect(answers()).toEqual(before)
  })

  it('never leaves WAL mode, and refuses a database in another one, where an idle connection holds no lock', () => {
    const mode = (): string => raw((db) => (db.prepare('PRAGMA journal_mode').get() as { journal_mode: string }).journal_mode)
    engine.convertPayloads(dir, 'compress')
    expect(mode()).toBe('wal')
    raw((db) => db.exec('PRAGMA journal_mode=DELETE'))
    expect(() => engine.convertPayloads(dir, 'restore')).toThrow('delete journal mode')
    expect(format()).toBe(4)
    engine.info(dir)
    engine.closeAll()
    expect(engine.convertPayloads(dir, 'restore').changed).toBe(3)
  })

  it('rolls the whole conversion back when a row cannot be written', () => {
    const before = answers()
    raw((db) => db.exec("CREATE TRIGGER stop BEFORE UPDATE ON items WHEN old.msg_id = 'd' BEGIN SELECT RAISE(ABORT, 'disk full'); END"))
    expect(() => engine.convertPayloads(dir, 'compress')).toThrow('disk full')
    raw((db) => db.exec('DROP TRIGGER stop'))
    expect(format()).toBe(2)
    expect(types()).toEqual(['text', 'text', 'text', 'text'])
    expect(answers()).toEqual(before)
  })

  it('refuses a damaged row, on reading and on restoring, and keeps the file as it was', () => {
    engine.convertPayloads(dir, 'compress')
    raw((db) => db.exec("UPDATE items SET payload = CAST(substr(payload, 1, length(payload) - 4) || x'00000000' AS BLOB) WHERE msg_id = 'a'"))
    expect(() => engine.load(dir)).toThrow()
    expect(() => engine.convertPayloads(dir, 'restore')).toThrow()
    expect(format()).toBe(4)
    expect(JSON.parse(engine.messageById(dir, 'd')!).id).toBe('d')
  })

  it('refuses a format it does not know on a connection opened before the change, and removes no blob', () => {
    const open = new ThreadDbEngine({ idleCloseMs: 60_000 })
    try {
      const { seq } = open.info(dir)
      const blob = { sha256: createHash('sha256').update('attached').digest('hex'), kind: 'text' as const, data: 'attached' }
      writeBlob(dir, blob)
      raw((db) => db.exec('PRAGMA user_version=3'))
      const save = { baseSeq: seq, epochBump: false, inserts: [], updates: [], deletes: [], state: [{ key: 'tasks', payload: '[]' }], collectBlobs: true }
      expect(() => open.save(dir, save)).toThrow('Unsupported thread database format 3')
      expect(() => open.collectBlobs(dir, 0)).toThrow('Unsupported thread database format 3')
      expect(existsSync(blobPath(dir, blob.sha256))).toBe(true)
      raw((db) => db.exec('PRAGMA user_version=4'))
      expect(open.save(dir, { ...save, collectBlobs: false, inserts: [{ tmp: 0, coll: 'm', ord: 99999, payload: JSON.stringify(message('z', long('late'))) }] })).toMatchObject({ ok: true })
      expect(types().at(-1)).toBe('blob')
    } finally { open.closeAll() }
  })

  // 3 is reserved for a layout whose blobs this build's clean-up would not know to keep.
  it.each([3, 5])('refuses format %i, which it does not know, without touching the file', (version) => {
    raw((db) => db.exec(`PRAGMA user_version=${version}`))
    const bytes = readFileSync(join(dir, 'thread.db'))
    expect(() => engine.load(dir)).toThrow(`Unsupported thread database format ${version}`)
    expect(() => engine.collectBlobs(dir, 0)).toThrow(`Unsupported thread database format ${version}`)
    expect(() => engine.convertPayloads(dir, 'restore')).toThrow(`Unsupported thread database format ${version}`)
    expect(readFileSync(join(dir, 'thread.db')).equals(bytes)).toBe(true)
    expect(format()).toBe(version)
  })
})
