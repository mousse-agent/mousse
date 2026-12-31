/** bots.db: a newer database is refused, and the reserved reminder and message fields read back and stay at their defaults. */
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { BOTS_DB_VERSION, BotStore } from '../../src/mms/bots/store/BotStore'

let profile: string
let store: BotStore | undefined
const T = '2026-11-16T08:00:00.000Z'
beforeEach(() => { profile = mkdtempSync(join(tmpdir(), 'mousse-bots-fields-')) })
afterEach(() => {
  store?.close()
  store = undefined
  rmSync(profile, { recursive: true, force: true })
})

describe('bots.db', () => {
  it('refuses a newer database with the existing code and words', () => {
    new BotStore({ profileHome: profile }).close()
    const db = new DatabaseSync(join(profile, 'bots', 'bots.db'))
    db.exec(`PRAGMA user_version = ${BOTS_DB_VERSION + 1}`)
    db.close()
    expect(() => new BotStore({ profileHome: profile })).toThrowError(expect.objectContaining({
      code: 'downgrade_unsupported', message: `Profile database schema ${BOTS_DB_VERSION + 1} is newer than this build (${BOTS_DB_VERSION}).`
    }))
    expect(existsSync(join(profile, 'bots', `bots.db.pre-v${BOTS_DB_VERSION}`))).toBe(false)
  })

  it('reads reserved fields but existing writers leave them at their defaults', () => {
    store = new BotStore({ profileHome: profile })
    store.insertMessage({
      id: 'm', botId: 'b', at: T, author: 'bot', kind: 'text', text: 'Hello', chips: [],
      askId: null, error: null, activationId: null, attachments: null, clientRequestId: null, replyTo: null
    })
    store.insertReminder({ starter: 'local', id: 'r', botId: 'b', dueAt: T, text: 'Follow up', createdAt: T, work: null, replyTo: null })
    store.run('UPDATE bot_reminders SET snoozed_from = ?, owner_set = 1', 'original')
    store.run("UPDATE bot_messages SET tell = 'soon', tell_at = ?, told_at = ?", T, T)
    expect(store.reminder('r')).toMatchObject({ snoozedFrom: 'original', ownerSet: true })
    expect(store.message('m')).toMatchObject({ tell: 'soon', tellAt: T, toldAt: T })
    store.insertMessage({
      id: 'm2', botId: 'b', at: T, author: 'bot', kind: 'text', text: 'New message', chips: [],
      askId: null, error: null, activationId: null, attachments: null, clientRequestId: null, replyTo: null
    })
    store.insertReminder({ starter: 'local', id: 'r2', botId: 'b', dueAt: T, text: 'New reminder', createdAt: T, work: null, replyTo: null })
    expect(store.message('m2')).toMatchObject({ tell: null, tellAt: null, toldAt: null })
    expect(store.reminder('r2')).toMatchObject({ snoozedFrom: null, ownerSet: null })
  })
})
