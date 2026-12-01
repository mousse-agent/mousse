/**
 * Owner-granted file access (docs/bots.md "File access"): the bot asks for a folder with permission_ask, the owner
 * answers its card (Read only / Read and write / Don't allow), and the bot's file check reads that choice on every call,
 * by the real path of what it opens.
 *
 * Inputs listed for the decision (`BotFileAccess.decide`), one row each below:
 * - places: outside every folder, inside a read folder, inside a read-and-write folder, a read-and-write folder nested in
 *   a read folder (the deepest decides), a new file not there yet, a link inside a granted folder that leads out,
 *   Mousse's own data inside a granted folder, the whole computer;
 * - states: the granted folder removed, or replaced by another folder at the same path (unplugged / swapped drive);
 * - actors: the owner's change at a stale revision, two devices answering one card, Don't allow then asking again
 *   (same, inside, wider) before and after the owner writes, a plain Allow from an older window.
 */
import { linkSync, mkdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { BotFileAccess, BotFileAccessError } from '../../src/mms/bots/files/BotFileAccess'
import { BOT_FILE_ACCESS_NONE, type BotFileAccessScope, type BotFileAccessSetting } from '../../src/shared/bots/personal/fileAccess'
import { fileAccessScopeOf } from '../../src/mms/bots/files/fileAccessScope'
import { BOT_ASK_DUPLICATE_TEXT, BOT_FILE_ASK_CHOOSE_TEXT } from '../../src/mms/bots/activation/BotEngine'
import { checkMessage } from '../../src/shared/bots/personal/walls'
import type { NormalisedCall } from '../../src/shared/bots/personal/authority'
import { botFixture, chatOf, createBot, finish, start, type BotFixture } from './botFixture'

const read = (path: string): NormalisedCall => ({ kind: 'builtin', tool: 'read', nativeName: 'read', args: { path } })
const write = (path: string): NormalisedCall => ({ kind: 'builtin', tool: 'write', nativeName: 'write', args: { path } })

/** A store in memory with the one method pair the service uses. */
function memoryStore() {
  const rows = new Map<string, { scope: BotFileAccessScope; revision: number }>()
  return {
    fileAccess: (botId: string): BotFileAccessSetting => rows.get(botId) ?? { scope: BOT_FILE_ACCESS_NONE, revision: 0 },
    setFileAccess<T>(botId: string, expected: number, next: (before: BotFileAccessSetting) => BotFileAccessScope, also?: (setting: BotFileAccessSetting, changed: boolean) => T) {
      const before = this.fileAccess(botId)
      if (expected !== before.revision) return { stale: before }
      const scope = next(before)
      const changed = JSON.stringify(scope) !== JSON.stringify(before.scope)
      const setting = changed ? { scope, revision: before.revision + 1 } : before
      if (changed) rows.set(botId, setting)
      return { setting, changed, ...(also ? { also: also(setting, changed) } : {}) }
    }
  }
}

describe('the decision, by the real path of what is opened', () => {
  let base: string
  let service: BotFileAccess
  let revision = 0
  const add = (path: string, access: 'read' | 'readWrite', scope?: 'folder' | 'drive' | 'wholeComputer') => {
    revision = service.change('b', { add: { path, access, ...(scope ? { scope } : {}) } }, revision).setting.revision
  }
  beforeEach(() => {
    const f = botFixture()
    base = join(f.base, 'owner')
    f.close()
    mkdirSync(join(base, 'docs', 'drafts'), { recursive: true })
    mkdirSync(join(base, 'elsewhere'), { recursive: true })
    mkdirSync(join(base, 'profile'), { recursive: true })
    writeFileSync(join(base, 'docs', 'a.txt'), 'a')
    writeFileSync(join(base, 'elsewhere', 'secret.txt'), 's')
    service = new BotFileAccess({ store: memoryStore(), profileHome: join(base, 'profile'), home: join(base, 'home') })
    revision = 0
  })
  afterEach(() => rmSync(base, { recursive: true, force: true }))

  it('table', () => {
    add(join(base, 'docs'), 'read')
    add(join(base, 'docs', 'drafts'), 'readWrite')
    const rows: Array<[string, string, 'read' | 'write', string | true]> = [
      ['outside every folder', join(base, 'elsewhere', 'secret.txt'), 'read', 'outside'],
      ['inside a read folder', join(base, 'docs', 'a.txt'), 'read', true],
      ['a write in a read folder', join(base, 'docs', 'a.txt'), 'write', 'read_only'],
      ['a new file in a read-and-write folder nested in a read one', join(base, 'docs', 'drafts', 'new', 'b.txt'), 'write', true]
    ]
    for (const [name, path, access, want] of rows) {
      const decided = service.decide('b', path, access)
      expect(decided.ok ? true : decided.reason, name).toBe(want)
    }
    // Where to ask: the folder that holds the file.
    expect(service.decide('b', join(base, 'elsewhere', 'secret.txt'), 'read')).toMatchObject({ folder: join(base, 'elsewhere') })
  })

  it('a link inside a granted folder that leads out is decided by where it leads', () => {
    add(join(base, 'docs'), 'read')
    try {
      symlinkSync(join(base, 'elsewhere'), join(base, 'docs', 'out'), 'junction')
    } catch {
      return // No right to make links here (#2251).
    }
    expect(service.decide('b', join(base, 'docs', 'out', 'secret.txt'), 'read')).toMatchObject({ ok: false, reason: 'outside' })
  })

  it("Mousse's own data stays closed inside a granted folder, and can't be granted", () => {
    add(base, 'readWrite')
    expect(service.decide('b', join(base, 'profile', 'bots', 'bots.db'), 'read')).toMatchObject({ ok: false, reason: 'protected' })
    expect(() => service.change('b', { add: { path: join(base, 'profile'), access: 'read' } }, revision)).toThrow(BotFileAccessError)
  })

  it("Mousse's installation folder and a sign-in folder a tool's own variable moved stay closed in a granted folder", () => {
    mkdirSync(join(base, 'install', 'profiles', 'p1'), { recursive: true })
    mkdirSync(join(base, 'codex'), { recursive: true })
    writeFileSync(join(base, 'install', 'mousse.conf'), 'c')
    writeFileSync(join(base, 'codex', 'auth.json'), 'k')
    service = new BotFileAccess({ store: memoryStore(), profileHome: join(base, 'install', 'profiles', 'p1'), home: join(base, 'home'), env: { CODEX_HOME: join(base, 'codex') } })
    add(base, 'readWrite')
    expect(service.decide('b', join(base, 'install', 'mousse.conf'), 'read')).toMatchObject({ ok: false, reason: 'protected' })
    expect(service.decide('b', join(base, 'codex', 'auth.json'), 'write')).toMatchObject({ ok: false, reason: 'protected' })
    expect(service.decide('b', join(base, 'docs', 'a.txt'), 'write').ok).toBe(true)
  })

  it('a file with other names (a hard link) in a granted folder is not opened', () => {
    add(join(base, 'docs'), 'read')
    linkSync(join(base, 'elsewhere', 'secret.txt'), join(base, 'docs', 'hard.txt'))
    expect(service.decide('b', join(base, 'docs', 'hard.txt'), 'read')).toMatchObject({ ok: false, reason: 'protected' })
  })

  it('a wider folder added gives the folder inside it the access chosen; one inside that keeps more access stays', () => {
    add(join(base, 'docs'), 'read')
    add(base, 'readWrite')
    expect(service.decide('b', join(base, 'docs', 'a.txt'), 'write').ok).toBe(true)
    expect(service.entries('b', {}).map((entry) => entry.path)).toEqual([base])
    add(join(base, 'docs', 'drafts'), 'readWrite')
    add(base, 'read')
    expect(service.decide('b', join(base, 'docs', 'drafts', 'b.txt'), 'write').ok).toBe(true)
    expect(service.decide('b', join(base, 'docs', 'a.txt'), 'write')).toMatchObject({ ok: false, reason: 'read_only' })
  })

  it('a folder removed, or another folder made at its path, is unavailable; the whole computer reaches the rest', () => {
    add(join(base, 'docs'), 'read')
    // Make the replacement while `docs` still exists so it cannot reuse the freed inode on ext4.
    const replacement = join(base, 'replacement')
    mkdirSync(replacement)
    rmSync(join(base, 'docs'), { recursive: true })
    expect(service.decide('b', join(base, 'docs', 'a.txt'), 'read')).toMatchObject({ ok: false, reason: 'unavailable' })
    renameSync(replacement, join(base, 'docs'))
    expect(service.decide('b', join(base, 'docs', 'a.txt'), 'read')).toMatchObject({ ok: false, reason: 'unavailable' })
    expect(service.entries('b', {})).toMatchObject([{ kind: 'folder', unavailable: true }])
    add(base, 'read', 'wholeComputer')
    expect(service.decide('b', join(base, 'elsewhere', 'secret.txt'), 'read').ok).toBe(true)
    expect(service.decide('b', join(base, 'elsewhere', 'secret.txt'), 'write')).toMatchObject({ ok: false, reason: 'read_only' })
    expect(service.decide('b', join(base, 'profile', 'x'), 'read')).toMatchObject({ ok: false, reason: 'protected' })
  })

  it('a change at a revision that is not the current one changes nothing', () => {
    add(join(base, 'docs'), 'read')
    expect(() => service.change('b', { remove: join(base, 'docs') }, revision - 1)).toThrow(expect.objectContaining({ code: 'stale' }))
    expect(service.decide('b', join(base, 'docs', 'a.txt'), 'read').ok).toBe(true)
  })

  it('a stored row this build cannot read gives no folders', () => {
    expect(fileAccessScopeOf('{"v":2,"kind":"wholeComputer","access":"readWrite"}')).toEqual(BOT_FILE_ACCESS_NONE)
    expect(fileAccessScopeOf('{"v":1,"kind":"folders","folders":[{"displayPath":"x","access":"readWrite"}]}')).toEqual({ kind: 'folders', folders: [] })
  })
})

describe('the folder ask, from the bot to the card and back', () => {
  let f: BotFixture
  let botId: string
  let photos: string
  beforeEach(async () => {
    f = botFixture()
    photos = join(f.base, 'Photos')
    mkdirSync(join(photos, '2026'), { recursive: true })
    writeFileSync(join(photos, 'cat.jpg'), 'meow')
    botId = (await createBot(f, { name: 'Penny', reply: 'Hello.', commands: false })).botId
  })
  afterEach(() => f.close())

  async function run(id: string) {
    const activation = await f.bots.activate({ botId, input: 'Sort my photos', clientRequestId: id })
    return { activation, ...(await start(f, activation.id)) }
  }

  it('ask, allow read only from the card, read, write refused, revoke, read refused', async () => {
    const first = await run('r1')
    // Before any grant: refused, and told which folder to ask for.
    const before = first.prepared.authority.check(read(join(photos, 'cat.jpg')))
    expect(before.ok).toBe(false)
    expect(checkMessage(before as Exclude<typeof before, { ok: true }>)).toContain(`Ask with permission_ask, folder ${photos}`)
    first.prepared.authority.escalate!({ permission: { files: { folder: photos, access: 'readWrite' } }, reason: 'To sort them.' })
    await finish(f, first.payload, 'completed', { text: 'Asked.' })
    const ask = f.store.openAsks(botId)[0]!
    expect(ask.permission).toEqual({ files: { folder: photos, access: 'readWrite', real: realpathSync.native(photos) } })
    expect(ask.title).toMatch(/^read and change .*Photos/)
    // An older window's plain Allow grants nothing and says where to answer.
    await expect(f.bots.service.answer(botId, ask.id, 'allow')).rejects.toThrow(BOT_FILE_ASK_CHOOSE_TEXT)
    // The owner allows Read only from the card: the change and the card's answer go together.
    const view = await f.bots.service.fileAccessSet(botId, { add: { path: photos, access: 'read' } }, 0, ask.id)
    expect(view.entries.filter((entry) => entry.kind === 'folder')).toMatchObject([{ path: photos, access: 'read' }])
    expect(f.store.escalation(ask.id)!.status).toBe('allowed_bot')
    // A second device answering the same card is told it was answered; nothing changes twice.
    await expect(f.bots.service.fileAccessSet(botId, { add: { path: photos, access: 'readWrite' } }, view.setting.revision, ask.id)).rejects.toMatchObject({ code: 'ask_answered' })
    expect(f.bots.service.fileAccessGet(botId).setting.revision).toBe(view.setting.revision)

    const second = await run('r2')
    expect(second.prepared.authority.check(read(join(photos, '2026'))).ok).toBe(true)
    const written = second.prepared.authority.check(write(join(photos, 'new.jpg')))
    expect(checkMessage(written as Exclude<typeof written, { ok: true }>)).toContain('access readWrite')
    // Revoked while the turn runs: the next read is refused.
    await f.bots.service.fileAccessSet(botId, { remove: photos }, view.setting.revision)
    expect(second.prepared.authority.check(read(join(photos, 'cat.jpg'))).ok).toBe(false)
    await finish(f, second.payload, 'completed', { text: 'Done.' })
  })

  it("Don't allow blocks the folder, what is inside it and what holds it, until the owner writes", async () => {
    const first = await run('r1')
    first.prepared.authority.escalate!({ permission: { files: { folder: join(photos, '2026'), access: 'read' } }, reason: 'To sort them.' })
    await finish(f, first.payload, 'completed', { text: 'Asked.' })
    await f.bots.service.answer(botId, f.store.openAsks(botId)[0]!.id, 'not_now')
    // A change of file access does not reset it.
    await f.bots.service.fileAccessSet(botId, { add: { path: f.base, access: 'read' } }, 0).catch(() => undefined)
    await f.bots.service.fileAccessSet(botId, { remove: f.base }, f.bots.service.fileAccessGet(botId).setting.revision).catch(() => undefined)
    const second = await run('r2')
    // The same folder and the folder holding it: the repeat guard, in the run as in the chat (no 24-hour hold).
    for (const folder of [join(photos, '2026'), photos])
      expect(second.prepared.authority.escalate!({ permission: { files: { folder, access: 'read' } }, reason: 'Again.' }), folder).toBe(BOT_ASK_DUPLICATE_TEXT)
    await finish(f, second.payload, 'completed', { text: 'Skipped.' })
    expect(f.store.openAsks(botId)).toEqual([])
    await f.bots.service.chatSend({ botId, text: 'ok, try again', clientRequestId: 'm1' })
    f.clock.now += 60_000
    const third = await run('r3')
    third.prepared.authority.escalate!({ permission: { files: { folder: photos, access: 'read' } }, reason: 'Now?' })
    await finish(f, third.payload, 'completed', { text: 'Asked.' })
    expect(f.store.openAsks(botId).map((ask) => ask.permission)).toEqual([{ files: { folder: photos, access: 'read', real: realpathSync.native(photos) } }])
  })

  it("a link to a declined folder is that folder; a link that leads elsewhere since the ask can't be allowed from its card", async () => {
    const link = join(f.base, 'Shortcut')
    try {
      symlinkSync(photos, link, 'junction')
    } catch {
      return // No right to make links here (#2251).
    }
    const first = await run('r1')
    first.prepared.authority.escalate!({ permission: { files: { folder: photos, access: 'read' } }, reason: 'To sort them.' })
    await finish(f, first.payload, 'completed', { text: 'Asked.' })
    await f.bots.service.answer(botId, f.store.openAsks(botId)[0]!.id, 'not_now')
    const second = await run('r2')
    expect(second.prepared.authority.escalate!({ permission: { files: { folder: link, access: 'read' } }, reason: 'Again.' })).toBe(BOT_ASK_DUPLICATE_TEXT)
    await finish(f, second.payload, 'completed', { text: 'Skipped.' })

    // After the owner writes, the bot asks by the link; the link then leads to another folder before the answer.
    await f.bots.service.chatSend({ botId, text: 'ok, try again', clientRequestId: 'm1' })
    f.clock.now += 60_000
    const third = await run('r3')
    third.prepared.authority.escalate!({ permission: { files: { folder: link, access: 'read' } }, reason: 'Now?' })
    await finish(f, third.payload, 'completed', { text: 'Asked.' })
    const ask = f.store.openAsks(botId)[0]!
    const other = join(f.base, 'Other')
    mkdirSync(other)
    rmSync(link)
    symlinkSync(other, link, 'junction')
    await expect(f.bots.service.fileAccessSet(botId, { add: { path: link, access: 'read' } }, 0, ask.id)).rejects.toMatchObject({ code: 'ask_changed' })
    expect(f.bots.service.fileAccessGet(botId).setting.revision).toBe(0)
  })

  it('a folder that is not there, or written with ~, is refused with no card', async () => {
    const first = await run('r1')
    expect(first.prepared.authority.escalate!({ permission: { files: { folder: join(f.base, 'Nope'), access: 'read' } }, reason: 'x' })).toMatch(/is not on .* now/)
    expect(first.prepared.authority.escalate!({ permission: { files: { folder: '~/Photos', access: 'read' } }, reason: 'x' })).toMatch(/full path/)
    await finish(f, first.payload, 'completed', { text: 'Done.' })
    expect(f.store.openAsks(botId)).toEqual([])
    expect(chatOf(f, botId).filter((message) => message.ask)).toEqual([])
  })
})
