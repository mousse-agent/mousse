/** Storage-only phase 1: old rows, repeated opens, backups, downgrade, constraints and pending telling. */
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { BOTS_DB_VERSION, BOTS_MIGRATIONS, BotStore } from '../../src/mms/bots/store/BotStore'
import { ProfileDatabase } from '../../src/mms/run/db/ProfileDatabase'

let profile: string
let store: BotStore | undefined
const T = '2026-11-16T08:00:00.000Z'
const tables = ['bot_registry', 'bot_messages', 'bot_reminders'] as const

function buildV9() {
  const db = new ProfileDatabase({ profileHome: profile, name: 'bots' })
  try {
    db.migrate(BOTS_MIGRATIONS.filter((m) => m.version <= 9))
    db.statement('INSERT INTO bot_registry(bot_id, revision, home_thread_id, created_at, model_json) VALUES (?, ?, ?, ?, ?)')
      .run('b', 'revision', 'home', T, '{"selection":{"instanceId":"pi:test"},"activationId":"a"}')
    db.statement(`INSERT INTO bot_messages(id, bot_id, at, author, kind, text, reply_to, owner_reaction, owner_reaction_at, cards_json)
      VALUES ('m', 'b', ?, 'bot', 'text', 'Hello', 'owner-message', '❤️', ?, '[]')`).run(T, T)
    db.statement(`INSERT INTO bot_reminders(id, bot_id, due_at, text, created_at, status, wake, chain, event_json)
      VALUES ('r', 'b', ?, 'Follow up', ?, 'waiting', 1, 2, '{"kind":"thread","threadId":"t"}')`).run(T, T)
    return Object.fromEntries(tables.map((table) => [table, db.statement(`SELECT * FROM ${table}`).all()]))
  } finally {
    db.close()
  }
}

beforeEach(() => { profile = mkdtempSync(join(tmpdir(), 'mousse-bots-v10-')) })
afterEach(() => {
  store?.close()
  store = undefined
  rmSync(profile, { recursive: true, force: true })
})

describe('bots.db v9 → v10', () => {
  it('preserves every old field, defaults new columns, and leaves a second open unchanged', () => {
    const before = buildV9()
    store = new BotStore({ profileHome: profile })
    expect(store.db.userVersion()).toBe(BOTS_DB_VERSION)
    for (const table of tables) {
      const rows = store.all(`SELECT * FROM ${table}`)
      expect(rows).toHaveLength(1)
      expect(rows).toMatchObject(before[table])
    }
    expect(store.get('SELECT snoozed_from, owner_set FROM bot_reminders')).toEqual({ snoozed_from: null, owner_set: null })
    expect(store.get('SELECT tell, tell_at, told_at FROM bot_messages')).toEqual({ tell: null, tell_at: null, told_at: null })
    expect(store.get('SELECT tell_json FROM bot_registry')).toEqual({ tell_json: null })
    expect(store.reminder('r')).toMatchObject({ snoozedFrom: null, ownerSet: null, wake: true, chain: 2 })
    expect(store.message('m')).toMatchObject({ tell: null, tellAt: null, toldAt: null, ownerReaction: { emoji: '❤️', at: T } })
    const rows = tables.map((table) => store!.all(`SELECT * FROM ${table}`))
    const copy = readFileSync(join(profile, 'bots', `bots.db.pre-v${BOTS_DB_VERSION}`))
    store.close()
    store = new BotStore({ profileHome: profile })
    expect(tables.map((table) => store!.all(`SELECT * FROM ${table}`))).toEqual(rows)
    expect(readFileSync(join(profile, 'bots', `bots.db.pre-v${BOTS_DB_VERSION}`))).toEqual(copy)
  })

  it('refuses a newer database with the existing code and words', () => {
    buildV9()
    const db = new DatabaseSync(join(profile, 'bots', 'bots.db'))
    db.exec(`PRAGMA user_version = ${BOTS_DB_VERSION + 1}`)
    db.close()
    expect(() => new BotStore({ profileHome: profile })).toThrowError(expect.objectContaining({
      code: 'downgrade_unsupported', message: `Profile database schema ${BOTS_DB_VERSION + 1} is newer than this build (${BOTS_DB_VERSION}).`
    }))
    expect(existsSync(join(profile, 'bots', `bots.db.pre-v${BOTS_DB_VERSION}`))).toBe(false)
  })

  it('reads reserved fields but existing writers leave them at their defaults', () => {
    buildV9()
    store = new BotStore({ profileHome: profile })
    store.run('UPDATE bot_reminders SET snoozed_from = ?, owner_set = 1', 'original')
    store.run("UPDATE bot_messages SET tell = 'soon', tell_at = ?, told_at = ?", T, T)
    expect(store.reminder('r')).toMatchObject({ snoozedFrom: 'original', ownerSet: true })
    expect(store.message('m')).toMatchObject({ tell: 'soon', tellAt: T, toldAt: T })
    store.insertMessage({
      id: 'm2', botId: 'b', at: T, author: 'bot', kind: 'text', text: 'New message', chips: [],
      askId: null, error: null, activationId: null, attachments: null, clientRequestId: null, replyTo: null
    })
    store.insertReminder({ id: 'r2', botId: 'b', dueAt: T, text: 'New reminder', createdAt: T, work: null, replyTo: null })
    expect(store.message('m2')).toMatchObject({ tell: null, tellAt: null, toldAt: null })
    expect(store.reminder('r2')).toMatchObject({ snoozedFrom: null, ownerSet: null })
  })
})
