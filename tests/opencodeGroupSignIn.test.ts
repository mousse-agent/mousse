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
import { handSignIn, takeBackSignIn } from '../src/mms/harness/opencode/oneShot'

const account = (n: number) => ({ type: 'oauth', methodID: 'm', access: `access-${n}`, refresh: `refresh-${n}`, expires: n })
let dir: string
let path: string
let held: Array<{ id: string; integrationID: string; value: Record<string, unknown> }>
const client = {
  request: async (_method: string, _path: string, { body }: { body: { id?: string; integrationID: string; value: Record<string, unknown> } }) => { held.push({ id: body.id ?? 'made', ...body }) },
  data: async () => structuredClone(held)
} as unknown as OpencodeClient
const theirs = () => { const db = new DatabaseSync(path, { readOnly: true }); try { return JSON.parse(String(db.prepare("SELECT value FROM credential WHERE id = 'now'").get()!.value)) as unknown } finally { db.close() } }
const setTheirs = (value: unknown) => { const db = new DatabaseSync(path); db.prepare("UPDATE credential SET value = ? WHERE id = 'now'").run(JSON.stringify(value)); db.close() }
const takeBack = (handed: Awaited<ReturnType<typeof handSignIn>>) => takeBackSignIn(client, handed, 'OpenCode', 'opencode')

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'opencode-group-sign-in-'))
  path = join(dir, 'opencode.db')
  held = []
  const db = new DatabaseSync(path)
  db.exec('CREATE TABLE credential (id TEXT PRIMARY KEY, integration_id TEXT, value TEXT NOT NULL, active INTEGER, time_created INTEGER, time_updated INTEGER)')
  db.prepare('INSERT INTO credential VALUES (?, ?, ?, 1, 1, 1)').run('now', 'openai', JSON.stringify(account(1)))
  db.prepare('INSERT INTO credential VALUES (?, ?, ?, 1, 1, 1)').run('other', 'elsewhere', JSON.stringify({ type: 'key', key: 'not-for-this-turn' }))
  db.close()
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

it('hands over only the model’s sign-in, and leaves theirs as it is when nothing was renewed', async () => {
  const before = readFileSync(path)
  const handed = await handSignIn(client, path, 'openai')
  expect(held).toEqual([{ id: 'now', integrationID: 'openai', value: account(1) }])
  await takeBack(handed)
  expect(readFileSync(path).equals(before)).toBe(true)
})

it('saves each renewal as theirs, one after the other', async () => {
  const handed = await handSignIn(client, path, 'openai')
  for (const n of [2, 3]) {
    held[0]!.value = account(n)
    await takeBack(handed)
    expect(theirs()).toEqual(account(n))
  }
})

it('keeps the one their own OpenCode renewed meanwhile', async () => {
  const handed = await handSignIn(client, path, 'openai')
  setTheirs(account(9))
  held[0]!.value = account(2)
  await takeBack(handed)
  expect(theirs()).toEqual(account(9))
})

it('hands over a key, which is never written back, and nothing where they have no sign-in', async () => {
  expect(await handSignIn(client, path, 'elsewhere')).toBeUndefined()
  expect(held).toEqual([{ id: 'made', integrationID: 'elsewhere', value: { type: 'key', key: 'not-for-this-turn' } }])
  expect(await handSignIn(client, path, 'nobody')).toBeUndefined()
  expect(await handSignIn(client, undefined, 'openai')).toBeUndefined()
  expect(held).toHaveLength(1)
})
