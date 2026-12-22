/**
 * The user's OpenCode sign-in for a turn in a chat Group, which runs on a server with its database in memory: handed
 * over, and saved as theirs when that server renewed it. Their database is a real one; the server is a stand-in for
 * OpenCode's credential calls (checked on OpenCode 2.6.7: `POST` adds one and names it, `GET` lists the values, `DELETE` takes one away).
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { OpencodeClient } from '../src/mms/harness/opencode/client'
import { handSignIn } from '../src/mms/harness/opencode/oneShot'

const HOUR = 60 * 60_000
const DAY = 24 * HOUR
/** The n-th grant of an account sign-in. By default it is about to end, so a server renews it. */
const account = (n: number, expires = Date.now() + 30_000) => ({ type: 'oauth', methodID: 'm', access: `access-${n}`, refresh: `refresh-${n}`, expires })
let dir: string
let path: string
let first: ReturnType<typeof account>
let held: Array<{ id: string; integrationID: string; value: Record<string, unknown> }>
/** Holds the server's next answer back until it is called. */
let slow: Array<() => void> | undefined
let made = 0
const client = {
  request: async (method: string, at: string, more?: { body?: { integrationID: string; value: Record<string, unknown> } }) => { if (method === 'POST') held.push({ id: `made_${++made}`, ...more!.body! }); if (method === 'DELETE') held = held.filter((one) => !at.endsWith(`/${one.id}`)) },
  data: async (method: string, _path: string, { body }: { body?: { integrationID: string; value: Record<string, unknown> } }) => {
    if (method === 'POST') { const one = { id: `made_${++made}`, ...structuredClone(body!) }; held.push(one); return one }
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
  made = 0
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
  expect(held).toEqual([{ id: 'made_1', integrationID: 'openai', value: first }])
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
  expect(await handed!.takeBack()).toBe(false)
  busy.exec('ROLLBACK')
  busy.close()
  expect(theirs()).toEqual(first)
  expect(await handed!.takeBack()).toBe(true)
  expect(theirs()).toEqual(renewed)
}, 20_000)

it('never puts an older renewal over a newer one, and never asks twice at once, though an answer comes late', async () => {
  const handed = await hand()
  slow = []
  held[0]!.value = account(2)
  const early = handed!.takeBack()
  await new Promise((resolve) => setTimeout(resolve, 20))
  const newest = account(3)
  held[0]!.value = newest
  const joined = [handed!.takeBack(), handed!.takeBack(), handed!.takeBack()]
  expect(slow).toHaveLength(1)
  const [answer] = slow
  slow = undefined
  answer!()
  await Promise.all([early, ...joined])
  await handed!.takeBack()
  expect(theirs()).toEqual(newest)
})

it.each([['renewed by their own OpenCode meanwhile', true], ['not renewed yet', false]] as const)('gives the server the real one shortly before it ends, in a long turn: %s', async (_how, renewed) => {
  vi.useFakeTimers({ now: Date.now(), toFake: ['Date'] })
  try {
    const lasting = account(1, Date.now() + 16 * 60_000)
    setTheirs(lasting)
    const handed = await hand()
    vi.setSystemTime(Date.now() + 14 * 60_000)
    await handed!.takeBack()
    expect(held.map((one) => one.id)).toEqual(['made_1'])
    const own = account(2, Date.now() + HOUR)
    if (renewed) setTheirs(own)
    vi.setSystemTime(Date.now() + 61_000)
    await handed!.takeBack()
    expect(held.map((one) => [one.id, one.value.access, (one.value.expires as number) > Date.now() + HOUR])).toEqual([['made_2', renewed ? 'access-2' : 'access-1', renewed]])
    if (renewed) return expect(theirs()).toEqual(own)
    // Now the server renews it, and that is theirs.
    const next = account(3, Date.now() + HOUR)
    held[0]!.value = next
    await handed!.takeBack()
    expect(theirs()).toEqual(next)
  } finally {
    vi.useRealTimers()
  }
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
  expect(held).toEqual([{ id: 'made_1', integrationID: 'elsewhere', value: { type: 'key', key: 'not-for-this-turn' } }])
  expect(await hand('nobody')).toBeUndefined()
  expect(await handSignIn(client, undefined, 'openai', 'OpenCode', 'opencode')).toBeUndefined()
  expect(held).toHaveLength(1)
})
