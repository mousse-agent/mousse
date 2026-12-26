/** Storage inputs: a populated bots.db at the starting schema, reopen, duplicate call, invalid domains,
 * purge, another bot, and masked export. No provider or daemon is started. */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { BOTS_DB_VERSION, BOTS_MIGRATIONS, BotStore } from '../../src/mms/bots/store/BotStore'
import { ProfileDatabase } from '../../src/mms/run/db/ProfileDatabase'
import { BotMemoryStore } from '../../src/mms/bots/memory/BotMemoryStore'
import { createBotMemoryAdmin } from '../../src/mms/bots/memory/admin'
import { botFixture, createBot } from './botFixture'

const dirs: string[] = []
const stores: BotStore[] = []
const T = '2026-11-16T08:00:00.000Z'
function folder() { const dir = mkdtempSync(join(tmpdir(), 'bots-actions-')); dirs.push(dir); return dir }
function open(profileHome: string) { const store = new BotStore({ profileHome }); stores.push(store); return store }
function action(store: BotStore, botId = 'b', id = botId) {
  store.run(`INSERT INTO bot_actions(id, call_key, bot_id, activation_id, lane, kind, target_json,
    exec_args, args_json, args_digest, binding_json, status, created_at, expires_at)
    VALUES (?, ?, ?, 'a', 'run', 'mcp', '{}', 'private exact arguments', '{"masked":true}', 'digest', '{}', 'open', ?, ?)`, id, id, botId, T, T)
}
afterEach(() => { for (const s of stores.splice(0)) s.close(); for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }) })

function buildOldest(profileHome: string) {
  const db = new ProfileDatabase({ profileHome, name: 'bots' })
  db.migrate(BOTS_MIGRATIONS.slice(0, 1))
  // Seed every ordinary table, including all optional columns. Respect each closed set in the schema.
  const tables = db.statement("SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name LIKE 'bot_%' AND sql LIKE '%STRICT%'").all()
  for (const table of tables) {
    const columns = db.statement(`PRAGMA table_info(${table.name})`).all()
    const values = columns.map((c) => {
      const domain = String(table.sql).match(new RegExp(`\\b${c.name}\\b[^,\\n]*?IN \\(('([^']+)')`))
      if (domain) return domain[2]!
      if (c.type === 'INTEGER' || c.type === 'REAL') return 1
      if (String(c.name).endsWith('_json')) return '{}'
      return 'old bytes\r\n café 🐈'
    })
    db.statement(`INSERT INTO ${table.name}(${columns.map((c) => c.name).join(',')}) VALUES (${columns.map(() => '?').join(',')})`).run(...values)
  }
  const before = Object.fromEntries(tables.map((t) => [String(t.name), db.statement(`SELECT * FROM ${t.name}`).all()]))
  db.close()
  return before
}

describe('bots.db from its starting schema', () => {
  it('copies the database first, preserves every old field in every table, matches a fresh schema, and reopens without changes', () => {
    const home = folder(), before = buildOldest(home), store = open(home)
    expect(store.db.userVersion()).toBe(BOTS_DB_VERSION)
    for (const [table, rows] of Object.entries(before)) {
      const columns = Object.keys(rows[0]!).join(',')
      // v25 clears the reminder counts of questions and held actions; every other field stays as it was.
      const expected = table === 'bot_questions' || table === 'bot_actions' ? rows.map((row) => ({ ...row, nudges: 0 })) : rows
      expect(store.all(`SELECT ${columns} FROM ${table}`)).toEqual(expected)
    }
    const schema = (s: BotStore) => s.all("SELECT name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY name")
    expect(schema(store)).toEqual(schema(open(folder())))
    const copyPath = join(home, 'bots', `bots.db.pre-v${BOTS_DB_VERSION}`)
    const copied = new DatabaseSync(copyPath)
    try {
      expect(copied.prepare('PRAGMA user_version').get()).toEqual({ user_version: BOTS_MIGRATIONS[0]!.version })
      for (const [table, rows] of Object.entries(before)) expect(copied.prepare(`SELECT * FROM ${table}`).all()).toEqual(rows)
    } finally { copied.close() }
    const copy = readFileSync(copyPath)
    store.close()
    const again = open(home)
    expect(again.db.userVersion()).toBe(BOTS_DB_VERSION)
    expect(readFileSync(join(home, 'bots', `bots.db.pre-v${BOTS_DB_VERSION}`))).toEqual(copy)
    expect(again.get('PRAGMA integrity_check')).toEqual({ integrity_check: 'ok' })
  })

  it('enforces call identity and closed domains and permits cleared arguments and absent lifecycle fields', () => {
    const store = open(folder())
    action(store)
    expect(() => store.run("INSERT INTO bot_actions SELECT 'second', call_key, bot_id, activation_id, lane, kind, target_json, exec_args, args_json, args_digest, binding_json, place_json, card_json, bot_note, status, result_json, message_id, next_at, nudges, expires_at, answered_at, answered_device, created_at, ran_at FROM bot_actions")).toThrow()
    for (const [column, value] of [['kind', 'unknown'], ['status', 'unknown'], ['lane', 'unknown']])
      expect(() => store.run(`UPDATE bot_actions SET ${column} = ?`, value!)).toThrow()
    for (const kind of ['mcp', 'secret_fetch']) store.run('UPDATE bot_actions SET kind = ?', kind)
    for (const status of ['open', 'approved', 'running'])
      store.run('UPDATE bot_actions SET status = ?', status)
    for (const status of ['declined', 'expired', 'withdrawn', 'done', 'failed', 'uncertain']) {
      expect(() => store.run('UPDATE bot_actions SET status = ?', status)).toThrow()
      store.run('UPDATE bot_actions SET status = ?, exec_args = NULL', status)
      expect(() => store.run("UPDATE bot_actions SET exec_args = 'exact arguments'")).toThrow()
      store.run("UPDATE bot_actions SET status = 'running', exec_args = 'exact arguments'")
    }
    store.run('UPDATE bot_actions SET exec_args = NULL, expires_at = NULL')
    expect(store.get('SELECT exec_args, nudges, message_id, expires_at FROM bot_actions')).toEqual({ exec_args: null, nudges: 0, message_id: null, expires_at: null })
    store.insertReminder({ starter: 'local', id: 'r', botId: 'b', dueAt: T, text: 'Timer', createdAt: T, work: null, replyTo: null })
    expect(store.reminder('r')?.workId).toBeNull()
    expect(store.all('PRAGMA foreign_key_list(bot_actions)')).toEqual([])
    expect(store.all('PRAGMA index_list(bot_actions)').map((r) => r.name)).toEqual(expect.arrayContaining(['bot_actions_due', 'bot_actions_bot', 'bot_actions_activation']))
  })

  it('the 30-day purge removes only that bot’s actions through its public path', async () => {
    const f = botFixture()
    try {
      const { botId } = await createBot(f)
      await f.bots.service.delete(botId, 'local')
      action(f.store, botId); action(f.store, 'other')
      await f.bots.sweepDeleted(f.clock.now + 31 * 24 * 60 * 60_000)
      expect(f.store.all('SELECT bot_id FROM bot_actions')).toEqual([{ bot_id: 'other' }])
    } finally { f.close() }
  })

  it('exports masked actions without executable arguments and includes them in whole-database backups', async () => {
    const store = open(folder()), memory = new BotMemoryStore({ db: store.db })
    action(store); action(store, 'other')
    const result = await createBotMemoryAdmin({ store: memory }).export('b', folder())
    const file = result.files.find((p) => p.endsWith('actions.jsonl'))!
    const text = readFileSync(file, 'utf8')
    expect(JSON.parse(text)).toMatchObject({ id: 'b', args_json: '{"masked":true}' })
    expect(text).not.toContain('private exact arguments')
    expect(JSON.parse(text)).not.toHaveProperty('exec_args')
    const path = join(folder(), 'backup.db')
    store.db.database.exec(`VACUUM INTO '${path}'`)
    const backup = new DatabaseSync(path)
    try { expect(backup.prepare('SELECT * FROM bot_actions').all()).toEqual(store.all('SELECT * FROM bot_actions')) }
    finally { backup.close() }
  })
})
