/**
 * bots.db v16 → v17: the device a reminder is held to (`device_json`) and the device a held call was answered from
 * (`answered_from_json`). A reminder an older build wrote has none and stays this computer's own; one this build writes
 * keeps its device across a reopen. Real SQLite, no engine.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { BOTS_DB_VERSION, BOTS_MIGRATIONS, BotStore } from '../../src/mms/bots/store/BotStore'
import { ProfileDatabase } from '../../src/mms/run/db/ProfileDatabase'

const dirs: string[] = []
const stores: BotStore[] = []
const T = '2026-11-24T08:00:00.000Z'
afterEach(() => { for (const s of stores.splice(0)) s.close(); for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }) })
function folder() { const dir = mkdtempSync(join(tmpdir(), 'bots-v17-')); dirs.push(dir); return dir }
function open(profileHome: string) { const store = new BotStore({ profileHome }); stores.push(store); return store }

/** A v16 database with a waiting reminder and an open held call, written as v16 wrote them. */
function buildV16(profileHome: string) {
  const db = new ProfileDatabase({ profileHome, name: 'bots' })
  db.migrate(BOTS_MIGRATIONS.filter((m) => m.version <= 16))
  db.statement('INSERT INTO bot_reminders(id, bot_id, due_at, text, work_title, work_brief, created_at, status) VALUES(?, ?, ?, ?, ?, ?, ?, ?)')
    .run('rem-old', 'b', T, 'Sort my threads.', 'Sort', 'Sort the threads.', T, 'waiting')
  db.close()
}

it('opening a v16 bots.db with reminders adds both columns empty; an older reminder is held to no device, a new one keeps its device', () => {
  const home = folder()
  buildV16(home)
  let store = open(home)
  expect(store.db.userVersion()).toBe(BOTS_DB_VERSION)
  expect(BOTS_DB_VERSION).toBeGreaterThanOrEqual(17)
  expect(store.all('SELECT device_json FROM bot_reminders')).toEqual([{ device_json: null }])
  expect(store.all("SELECT name FROM pragma_table_info('bot_actions') WHERE name = 'answered_from_json'")).toEqual([{ name: 'answered_from_json' }])
  const old = store.reminder('rem-old')!
  expect(old).toMatchObject({ id: 'rem-old', status: 'waiting', text: 'Sort my threads.' })
  expect(old.device).toBeUndefined()
  expect(old.starter, 'who started it was not kept then').toBe('unknown')

  store.insertReminder({ starter: 'local', id: 'rem-new', botId: 'b', dueAt: T, text: 'Again.', workTitle: 'Sort', workBrief: 'Sort again.', replyTo: null, createdAt: T, device: { limit: 'ask', node: 'n_phone' } })
  store.close()
  stores.splice(stores.indexOf(store), 1)
  store = open(home)
  expect(store.reminder('rem-new')).toMatchObject({ device: { limit: 'ask', node: 'n_phone' }, starter: 'local' })
  expect(store.reminder('rem-old')!.device).toBeUndefined()
})

const columns = (store: BotStore, table: string) => store.all(`SELECT name FROM pragma_table_info('${table}')`).map((row) => String(row.name))

it('a bots.db a first build of v17 opened (no answered_from_json, no job device) gets both on open, and keeps its rows', () => {
  const home = folder()
  const db = new ProfileDatabase({ profileHome: home, name: 'bots' })
  // That build's v17 added the reminder's device only.
  db.migrate(BOTS_MIGRATIONS.filter((m) => m.version <= 17))
  expect(db.database.prepare("SELECT name FROM pragma_table_info('bot_actions') WHERE name = 'answered_from_json'").all()).toEqual([])
  db.statement("INSERT INTO bot_jobs(id, bot_id, activation_id, thread_id, title, request, asked_by, state, created_at, updated_at) VALUES('job-old', 'b', 'act-1', 't1', 'Fix it', 'Fix it', 'owner', 'running', ?, ?)").run(T, T)
  db.close()
  const store = open(home)
  expect(store.db.userVersion()).toBe(BOTS_DB_VERSION)
  expect(columns(store, 'bot_actions')).toContain('answered_from_json')
  expect(columns(store, 'bot_jobs')).toContain('device_json')
  // A job that build opened has none saved: its turn's device holds (`BotEngine.jobDevice`).
  expect(store.jobDevice('job-old')).toBeUndefined()
  const joined = store.openJob({ id: 'job-new', botId: 'b', activationId: 'act-2', threadId: 't1', title: 'Fix it too', request: 'Fix it too', askedBy: 'owner', device: { limit: 'ask', node: 'n_phone' } })
  expect(joined.id).toBe('job-old')
  expect(store.jobDevice('job-old')).toEqual({ limit: 'ask', node: 'n_phone' })
  store.close()
  stores.splice(stores.indexOf(store), 1)
  // Opening again adds nothing twice.
  expect(columns(open(home), 'bot_jobs').filter((name) => name === 'device_json')).toHaveLength(1)
})
