import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { botManifestDigest } from '../../src/mms/bots/grants/compile'
import { BOTS_MIGRATIONS, BotStore } from '../../src/mms/bots/store/BotStore'
import { ProfileDatabase } from '../../src/mms/run/db/ProfileDatabase'
import type { BotManifest } from '../../src/shared/bots/personal/definition'

let base: string
let profile: string
let root: string
let store: BotStore | undefined

const T = '2026-11-01T08:00:00.000Z'

const manifest = (): BotManifest => ({
  tools: ['read', 'search'],
  appTools: ['web_search'],
  mcp: [],
  skills: [],
  workspace: { roots: [root], access: 'read' },
  budget: { maxActiveMs: 10 * 60_000 },
  audience: 'owner'
})

/** A v3 `bots.db` as the form editor's build left it: one published, approved bot with an open wall. */
function buildV3(): { revision: string; digest: string } {
  const db = new ProfileDatabase({ profileHome: profile, name: 'bots' })
  db.migrate(BOTS_MIGRATIONS.slice(0, 3))
  const permissions = manifest()
  const revision = 'published-before-v4'
  const digest = botManifestDigest(permissions)
  const run = (sql: string, ...params: Array<string | number | null>) => db.statement(sql).run(...params)
  run('INSERT INTO bot_registry(bot_id, revision, home_thread_id, created_at) VALUES(?, ?, ?, ?)', 'site-editor', revision, 'thread:bot:site-editor', T)
  run('INSERT INTO bot_grants(bot_id, digest, manifest_json, approved_at) VALUES(?, ?, ?, ?)', 'site-editor', digest, JSON.stringify(permissions), T)
  run("INSERT INTO bot_activations(id, bot_id, revision, grant_digest, trigger_json, idempotency_key, status, created_at) VALUES(?, ?, ?, ?, ?, ?, 'waiting_grant', ?)",
    'act_1', 'site-editor', revision, digest, JSON.stringify({ kind: 'manual', input: 'go' }), 'manual:c1', T)
  run("INSERT INTO bot_escalations(id, activation_id, dispatch_n, kind, permission_json, reason, status, created_at, expires_at) VALUES(?, ?, 1, 'gate', ?, 'needs it', 'open', ?, ?)",
    'esc_1', 'act_1', JSON.stringify({ tool: 'edit' }), T, '2026-11-01T08:30:00.000Z')
  run("INSERT INTO bot_escalations(id, activation_id, dispatch_n, kind, permission_json, reason, status, created_at, expires_at, answered_at) VALUES(?, ?, 1, 'gate', ?, 'old', 'denied', ?, ?, ?)",
    'esc_0', 'act_1', JSON.stringify({ tool: 'write' }), T, '2026-11-01T08:30:00.000Z', T)
  db.close()
  return { revision, digest }
}

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'mousse-bots-v4-')))
  profile = join(base, 'profile')
  root = join(base, 'site')
  mkdirSync(profile, { recursive: true })
  mkdirSync(root, { recursive: true })
  store = undefined
})

afterEach(() => {
  store?.close()
  rmSync(base, { recursive: true, force: true })
})

describe('bots.db v3 → v4', () => {
  it('copies the database first, withdraws open escalations, and adds the Phase 1 tables', () => {
    buildV3()
    store = new BotStore({ profileHome: profile })
    const copy = join(profile, 'bots', `bots.db.pre-v${BOTS_MIGRATIONS.at(-1)!.version}`)
    expect(existsSync(copy)).toBe(true)
    const old = new DatabaseSync(copy)
    try {
      expect(Number(old.prepare('PRAGMA user_version').get()!.user_version)).toBe(3)
      expect(old.prepare("SELECT status FROM bot_escalations WHERE id = 'esc_1'").get()).toEqual({ status: 'open' })
    } finally {
      old.close()
    }
    expect(store.db.userVersion()).toBe(BOTS_MIGRATIONS.at(-1)!.version)
    expect(store.escalation('esc_1')).toMatchObject({ botId: 'site-editor', status: 'withdrawn', mode: 'wall', answeredAt: expect.any(String) })
    expect(store.escalation('esc_0')).toMatchObject({ status: 'denied' })
    expect(store.activation('act_1')).toMatchObject({ status: 'cancelled', endReason: 'bots_upgraded', lane: 'run' })
    expect(store.registry('site-editor')).toMatchObject({ pausedReason: null, failureStreak: 0, error: null, readSeq: 0, model: null })
    expect(store.all('SELECT * FROM bot_messages')).toEqual([])
  })
})

describe('bots.db v2 → v4', () => {
  it('a populated v2 database migrates and keeps its activations; a wait on a withdrawn wall ends', () => {
    const home = join(base, 'v2-profile')
    mkdirSync(home, { recursive: true })
    const v2 = new ProfileDatabase({ profileHome: home, name: 'bots' })
    v2.migrate(BOTS_MIGRATIONS.slice(0, 2))
    v2.statement("INSERT INTO bot_registry(bot_id, revision, created_at) VALUES('site-editor', 'r1', 'x')").run()
    for (const [id, status] of [['act_done', 'done'], ['act_wait', 'waiting_grant']])
      v2.statement("INSERT INTO bot_activations(id, bot_id, revision, grant_digest, trigger_json, idempotency_key, status, created_at, result) VALUES(?, 'site-editor', 'r1', 'g', ?, ?, ?, 'x', 'Done.')")
        .run(id, JSON.stringify({ kind: 'manual', input: 'Fix it' }), 'manual:' + id, status)
    v2.statement("INSERT INTO bot_escalations(id, activation_id, dispatch_n, kind, permission_json, reason, status, created_at, expires_at) VALUES('esc_1', 'act_wait', 1, 'gate', '{}', 'r', 'open', 'x', 'y')").run()
    v2.close()
    const v4 = new BotStore({ profileHome: home })
    try {
      expect(v4.activation('act_done')).toMatchObject({ status: 'done', result: 'Done.', lane: 'run', trigger: { kind: 'manual', input: 'Fix it' } })
      expect(v4.activation('act_wait')).toMatchObject({ status: 'cancelled', endReason: 'bots_upgraded' })
      expect(v4.escalation('esc_1')).toMatchObject({ status: 'withdrawn', botId: 'site-editor', mode: 'wall', expiresAt: 'y' })
      // `reply_status` stays in the schema (the removed Channels feature wrote it).
      expect(v4.all("SELECT reply_status FROM bot_activations WHERE id = 'act_done'")).toEqual([{ reply_status: null }])
    } finally {
      v4.close()
    }
  })
})

describe('bots.db v7 → v8', () => {
  it('keeps every chat row and reaction, copies the database first, and adds the questions table', () => {
    const v7 = new ProfileDatabase({ profileHome: profile, name: 'bots' })
    v7.migrate(BOTS_MIGRATIONS.filter((migration) => migration.version <= 7))
    v7.statement("INSERT INTO bot_messages(id, bot_id, at, author, kind, text, reply_to, owner_reaction, owner_reaction_at) VALUES('bm_1', 'site-editor', ?, 'bot', 'text', 'Which flat?', NULL, '❤️', ?)").run(T, T)
    v7.statement("INSERT INTO bot_messages(id, bot_id, at, author, kind, text, reply_to) VALUES('bm_2', 'site-editor', ?, 'owner', 'text', 'The second one', 'bm_1')").run(T)
    v7.close()
    store = new BotStore({ profileHome: profile })
    // The copy is named for the newest version this build migrates to.
    const copy = new DatabaseSync(join(profile, 'bots', `bots.db.pre-v${BOTS_MIGRATIONS.at(-1)!.version}`))
    try {
      expect(Number(copy.prepare('PRAGMA user_version').get()!.user_version)).toBe(7)
      expect(copy.prepare('SELECT COUNT(*) AS n FROM bot_messages').get()).toEqual({ n: 2 })
    } finally {
      copy.close()
    }
    expect(store.db.userVersion()).toBe(BOTS_MIGRATIONS.at(-1)!.version)
    expect(store.message('bm_1')).toMatchObject({ text: 'Which flat?', ownerReaction: { emoji: '❤️', at: T } })
    expect(store.message('bm_1')).not.toHaveProperty('questionId')
    expect(store.message('bm_2')).toMatchObject({ text: 'The second one', replyTo: 'bm_1' })
    // The new table takes a question, and a message can carry it.
    store.insertQuestion({ id: 'q_1', botId: 'site-editor', activationId: 'act_1', dispatchN: 1, lane: 'chat', spec: { question: 'Which flat?', choices: [{ label: 'A' }, { label: 'B' }], other: true }, createdAt: T })
    store.setQuestionMessage('q_1', 'bm_1')
    expect(store.question('q_1')).toMatchObject({ status: 'open', messageId: 'bm_1', answer: null })
  })
})

describe('bots.db v8 → v9', () => {
  it('keeps a waiting reminder as it was (not a wake), and the table then takes a wake on an event', () => {
    const v8 = new ProfileDatabase({ profileHome: profile, name: 'bots' })
    v8.migrate(BOTS_MIGRATIONS.filter((migration) => migration.version <= 8))
    v8.statement("INSERT INTO bot_reminders(id, bot_id, due_at, text, created_at, status) VALUES('rem_1', 'site-editor', ?, 'Call mum.', ?, 'waiting')").run(T, T)
    v8.close()
    store = new BotStore({ profileHome: profile })
    expect(store.db.userVersion()).toBe(BOTS_MIGRATIONS.at(-1)!.version)
    expect(store.reminder('rem_1')).toMatchObject({ text: 'Call mum.', status: 'waiting', wake: false, event: null, fired: null, chain: 0 })
    store.insertReminder({ id: 'rem_2', botId: 'site-editor', dueAt: T, text: 'Tell them it shipped.', work: null, replyTo: null, createdAt: T, wake: true, event: { kind: 'pr', repo: 'acme/app', number: 12 }, chain: 2 })
    expect(store.reminder('rem_2')).toMatchObject({ wake: true, event: { kind: 'pr', repo: 'acme/app', number: 12 }, fired: null, chain: 2 })
    expect(store.waitingEventWakes().map((row) => row.id)).toEqual(['rem_2'])
  })
})
