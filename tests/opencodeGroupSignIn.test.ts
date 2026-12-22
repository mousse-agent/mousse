/**
 * The user's OpenCode sign-in for a turn in a chat Group, which runs on a server with its database in memory: handed
 * over, and saved as theirs when that server renewed it. Their database is a real one; the server is a stand-in for
 * OpenCode's credential calls (checked on OpenCode 2.6.7: `POST` keeps the given id, `GET` lists the values).
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, expect, it } from 'vitest'
import type { OpencodeClient } from '../src/mms/harness/opencode/client'
import { handSignIn } from '../src/mms/harness/opencode/oneShot'

const HOUR = 60 * 60_000
const DAY = 24 * HOUR
/** The n-th grant of an account sign-in. By default it ends in a minute, so a server renews it. */
const account = (n: number, expires = Date.now() + 60_000) => ({ type: 'oauth', methodID: 'm', access: `access-${n}`, refresh: `refresh-${n}`, expires })
let dir: string
let path: string
let first: ReturnType<typeof account>
let held: Array<{ id: string; integrationID: string; value: Record<string, unknown> }>
/** Holds the server's next answer back until it is called. */
let slow: Array<() => void> | undefined
const client = {
  request: async (_method: string, _path: string, { body }: { body: { id?: string; integrationID: string; value: Record<string, unknown> } }) => { held.push({ id: body.id ?? 'made', ...body }) },
  data: async () => {
    const now = structuredClone(held)
    if (slow) await new Promise<void>((resolve) => slow!.push(resolve))
    return now
  }
} as unknown as OpencodeClient
const theirs = () => { const db = new DatabaseSync(path, { readOnly: true }); try { return JSON.parse(String(db.prepare("SELECT value FROM credential WHERE id = 'now'").get()!.value)) as unknown } finally { db.close() } }
const setTheirs = (value: unknown) => { const db = new DatabaseSync(path); db.prepare("UPDATE credential SET value = ? WHERE id = 'now'").run(JSON.stringify(value)); db.close() }
const hand = (integrationID = 'openai', database: string | undefined = path) => handSignIn(client, database, integrationID, 'OpenCode', 'opencode')

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'opencode-group-sign-in-'))
  path = join(dir, 'opencode.db')
  held = []
  slow = undefined
  first = account(1)
  const db = new DatabaseSync(path)
  db.exec('CREATE TABLE credential (id TEXT PRIMARY KEY, integration_id TEXT, value TEXT NOT NULL, active INTEGER, time_created INTEGER, time_updated INTEGER)')
  db.prepare('INSERT INTO credential VALUES (?, ?, ?, 1, 1, 1)').run('now', 'openai', JSON.stringify(first))
  db.prepare('INSERT INTO credential VALUES (?, ?, ?, 1, 1, 1)').run('other', 'elsewhere', JSON.stringify({ type: 'key', key: 'not-for-this-turn' }))
  db.close()
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

it('hands over only the model’s sign-in, and leaves theirs as it is when nothing was renewed', async () => {
  const before = readFileSync(path)
  const handed = await hand()
  expect(held).toEqual([{ id: 'now', integrationID: 'openai', value: first }])
  await handed!.takeBack()
  expect(readFileSync(path).equals(before)).toBe(true)
})

it('has one that lasts for the turn not renewed at all, so that a crash can lose nothing', async () => {
  const lasting = account(1, Date.now() + HOUR)
  setTheirs(lasting)
  const handed = await hand()
  expect(held[0]!.value).toEqual({ ...lasting, expires: expect.any(Number) })
  expect(held[0]!.value.expires).toBeGreaterThan(Date.now() + DAY - 60_000)
  await handed!.takeBack()
  expect(theirs()).toEqual(lasting)
})

it('saves each renewal as theirs, one after the other', async () => {
  const handed = await hand()
  for (const n of [2, 3]) {
    const renewed = account(n)
    held[0]!.value = renewed
    await handed!.takeBack()
    expect(theirs()).toEqual(renewed)
  }
})

it('saves one it could not save before, once their database takes it', async () => {
  const handed = await hand()
  const renewed = account(2)
  held[0]!.value = renewed
  const busy = new DatabaseSync(path)
  busy.exec('BEGIN IMMEDIATE')
  await handed!.takeBack()
  busy.exec('ROLLBACK')
  busy.close()
  expect(theirs()).toEqual(first)
  await handed!.takeBack()
  expect(theirs()).toEqual(renewed)
}, 20_000)

it('never puts an older renewal over a newer one, though its answer comes late', async () => {
  const handed = await hand()
  slow = []
  held[0]!.value = account(2)
  const early = handed!.takeBack()
  await new Promise((resolve) => setTimeout(resolve, 20))
  const newest = account(3)
  held[0]!.value = newest
  const late = handed!.takeBack()
  await new Promise((resolve) => setTimeout(resolve, 20))
  const [answerEarly] = slow
  // The second read has not even been asked: it waits for the first.
  expect(slow).toHaveLength(1)
  slow = undefined
  answerEarly!()
  await Promise.all([early, late])
  expect(theirs()).toEqual(newest)
})

it('keeps the one their own OpenCode renewed meanwhile', async () => {
  const handed = await hand()
  const own = account(9)
  setTheirs(own)
  held[0]!.value = account(2)
  await handed!.takeBack()
  expect(theirs()).toEqual(own)
})

it('hands over a key, which is never written back, and nothing where they have no sign-in', async () => {
  expect(await hand('elsewhere')).toBeUndefined()
  expect(held).toEqual([{ id: 'made', integrationID: 'elsewhere', value: { type: 'key', key: 'not-for-this-turn' } }])
  expect(await hand('nobody')).toBeUndefined()
  expect(await handSignIn(client, undefined, 'openai', 'OpenCode', 'opencode')).toBeUndefined()
  expect(held).toHaveLength(1)
})
