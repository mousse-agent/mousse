/**
 * bots.db v16 → v17 → now: the device a held call was answered from (`answered_from_json`), and whose a waiting reminder
 * is. v17 kept the device and its limit with a reminder (`device_json`); what a person may do is theirs now, so v31 keeps
 * only that it is theirs. Real SQLite, no engine.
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

const columns = (store: BotStore, table: string) => store.all(`SELECT name FROM pragma_table_info('${table}')`).map((row) => String(row.name))

it('opening a v16 bots.db with reminders keeps them: who started one was not kept then', () => {
  const home = folder()
  buildV16(home)
  const store = open(home)
  expect(store.db.userVersion()).toBe(BOTS_DB_VERSION)
  expect(columns(store, 'bot_actions')).toContain('answered_from_json')
  expect(store.reminder('rem-old')).toMatchObject({ id: 'rem-old', status: 'waiting', text: 'Sort my threads.', starter: 'unknown' })
})

it('a waiting reminder held to a device is that device\'s person\'s, and no limit is kept with it', () => {
  const home = folder()
  const db = new ProfileDatabase({ profileHome: home, name: 'bots' })
  db.migrate(BOTS_MIGRATIONS.filter((m) => m.version <= 30))
  const phone = `nod_${'7'.repeat(26)}`
  const saved = { phone: JSON.stringify({ limit: 'ask', node: phone }), nodeless: '{"limit":"ask"}', broken: '{limit', mine: null }
  for (const [id, device] of Object.entries(saved))
    db.statement("INSERT INTO bot_reminders(id, bot_id, due_at, text, created_at, status, device_json) VALUES(?, 'b', ?, 'Again.', ?, 'waiting', ?)").run(id, T, T, device)
  db.close()
  const store = open(home)
  const before = store.reminder('mine')!.starter
  expect(Object.keys(saved).map((id) => store.reminder(id)!.starter)).toEqual([phone, before, before, before])
  expect(columns(store, 'bot_reminders')).not.toContain('device_json')
  expect(columns(store, 'bot_owner_asks')).not.toContain('permission_limit')
})


it('a bots.db a first build of v17 opened (no answered_from_json) gets it on open, and keeps its rows', () => {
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
  expect(store.all('SELECT id FROM bot_jobs')).toEqual([{ id: 'job-old' }])
  store.close()
  stores.splice(stores.indexOf(store), 1)
  // Opening again adds nothing twice.
  expect(columns(open(home), 'bot_actions').filter((name) => name === 'answered_from_json')).toHaveLength(1)
})
