import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { PassThrough, Writable } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// A file another program holds: the system refuses to delete it.
let heldOpen = false
// It refuses to change it, too.
let locked = false
vi.mock('node:fs', async (original) => {
  const real = await original<typeof import('node:fs')>()
  const rmSync: typeof real.rmSync = (path, options) => {
    if (heldOpen && String(path).includes('cache')) throw Object.assign(new Error('held'), { code: 'EBUSY' })
    real.rmSync(path, options)
  }
  const truncateSync: typeof real.truncateSync = (path, size) => {
    if (locked) throw Object.assign(new Error('held'), { code: 'EBUSY' })
    real.truncateSync(path, size)
  }
  // Everything any file of the cache is given, temporary ones too.
  const writeFileSync = ((target: unknown, data: unknown, options: never) => {
    written.push(Buffer.isBuffer(data) ? data : Buffer.from(String(data)))
    real.writeFileSync(target as never, data as never, options)
  }) as typeof real.writeFileSync
  return { ...real, rmSync, truncateSync, writeFileSync }
})
const written: Buffer[] = []
const vaultOfThisUser = vi.hoisted(() => ({ codec: undefined as unknown }))
vi.mock('../../../src/mms/providers/secretCodec', async (original) => ({
  ...(await original<typeof import('../../../src/mms/providers/secretCodec')>()),
  createSecretCodec: () => vaultOfThisUser.codec
}))
import { CACHED_CHANNEL_BYTES, CACHED_CHANNELS, GroupMessageCache } from '../../../src/mms/groups/messageCache'
import { MessageVault } from '../../../src/mms/groups/messageVault'
import { osVault, readable } from './sealedFolder'
import { MousseConfigStore } from '../../../src/mms/config/MousseConfigStore'
import { MmsProfileServices } from '../../../src/mms/MmsProfileServices'
import { ProviderAuthService } from '../../../src/mms/providers/ProviderAuthService'
import { GroupService } from '../../../src/mms/groups/GroupService'
import type { SecretCodec } from '../../../src/mms/providers/secretCodec'
import { registerGroupWatch } from '../../../src/mms/groups/registerMethods'
import { validCached } from '../../../src/mms/groups/validation'
import { jsonFrame } from '../../../src/mms/netEngine/helper/appChannel'
import { DomainHandlerRegistry, type DomainConnectionContext } from '../../../src/mms/protocol/domainRegistry'
import type { HandlerContext } from '../../../src/mms/protocol/handlers'
import { CHAT_CAPABILITY } from '../../../src/shared/chats'
import { GROUP_CHAT_METHODS, type GroupForgotten, type GroupPage } from '../../../src/shared/groups'

// The inputs that decide what is kept and shown again:
// - order: an answer to a call made before access or the account was lost
// - access: listed, not listed, another member, channel taken away, offered but not joined, refused, left, watch ended
// - account: same, signed out, another, not known yet; profile: another home
// - messages: next page, gap, older page, retention, a server restored from a backup, a re-read, with and without details
// - disk: restart, damaged file, too many channels, too many bytes, too old, unencrypted from an earlier build
// - OS vault: there, not there, gone since, another OS account's
const hex = (n: number) => n.toString(16).padStart(32, '0')
const G = hex(0xa1), G2 = hex(0xa2), GENERAL = hex(0xc1), DESIGN = hex(0xc2), ME = hex(0xe1), JO = hex(0xe2)
const DAY = 86_400_000

/** A Groups server with the paging rules of mousse-spaces-client: 12 messages a page, `limit` past that. */
function server() {
  const texts = (count: number, tag = 'm') => Array.from({ length: count }, (_, i) => `${tag}${i + 1}`)
  return {
    me: ME,
    retentionDays: 0,
    floor: 0,
    denied: new Set<string>(),
    discovered: new Set<string>(),
    unreachable: new Map<string, string>(),
    groups: new Map([[G, [GENERAL, DESIGN]], [G2, [GENERAL]]]),
    messages: new Map([[`${G}/${GENERAL}`, texts(3)], [`${G}/${DESIGN}`, texts(2, 'd')], [`${G2}/${GENERAL}`, texts(1, 'x')]]),
    texts,
    ids: 0x1000,
    asked: [] as string[],
    /** Runs when a call reaches the server, before it answers. */
    reached: undefined as ((op: string) => void) | undefined
  }
}
type Server = ReturnType<typeof server>

function reply(s: Server, op: string, input: Record<string, string>): unknown {
  const refuse = (code: string) => ({ error: code })
  const channel = (id: string) => ({ channelId: id, name: id === GENERAL ? 'general' : `c${id.slice(-4)}`, isGeneral: id === GENERAL, unread: 0 })
  const summary = (groupId: string) => ({
    groupId, name: 'Team', revision: '1', myMemberId: s.me, role: 'member', membersCanAddChannels: true, membersCanInvite: false,
    channels: s.groups.get(groupId)!.map(channel)
  })
  if (op === 'hello')
    return { result: { version: 2, capabilities: [...GROUP_CHAT_METHODS, 'groups.history', 'groups.leave', 'groups.watch'] } }
  s.asked.push(op)
  s.reached?.(op)
  if (s.denied.has(op)) return refuse('access_denied')
  if (op === 'groups.list') {
    // One Group a page, as the client lists them.
    const ids = [...s.groups.keys()]
    const at = input.cursor ? ids.indexOf(input.cursor) + 1 : 0
    const id = ids[at]
    if (!id) return { result: { groups: [] } }
    const row = s.unreachable.has(id) ? { groupId: id, name: 'Team', unreachable: s.unreachable.get(id), channels: [] } : s.discovered.has(id) ? { groupId: id, spaceId: id, name: 'Team', discovered: true, owned: false, epoch: 0, channels: [] } : summary(id)
    return { result: { groups: [row], ...(at + 1 < ids.length ? { next: id } : {}) } }
  }
  if (op === 'groups.info')
    return {
      result: {
        ...summary(input.groupId), retentionDays: s.retentionDays, bots: [],
        members: [{ memberId: s.me, name: 'Mina', role: 'member' }, { memberId: JO, name: 'Jo', role: 'owner' }, { memberId: hex(0xe9), name: 'Silent', role: 'member' }]
      }
    }
  if (op === 'groups.leave') return { result: { revision: '2' } }
  if (op === 'groups.watch') return { result: { groupId: input.groupId, channels: (input.channelIds as unknown as string[]).map((channelId) => ({ channelId, head: '0' })) } }
  const all = (s.messages.get(`${input.groupId}/${input.channelId}`) ?? []).map((text, i) => ({ messageId: hex(s.ids + i), sequence: String(i + 1), memberId: JO, text, created: i + 1, committed: i + 1001 }))
  const head = all.length
  const kept = all.slice(s.floor)
  const floor = s.floor ? { floor: String(s.floor) } : {}
  // The newest message is the first send asked about.
  const [sent] = (input.clientMessageIds as string[] | undefined) ?? []
  const page = (messages: typeof all) => ({
    result: { groupId: input.groupId, channelId: input.channelId, head: String(head), ...floor, messages: messages.map((m, i) => (sent && i === messages.length - 1 ? { ...m, clientMessageId: sent } : m)) }
  })
  if (op === 'groups.history') return page(kept.filter((m) => Number(m.sequence) < Number(input.before)).slice(-12))
  if (input.after === undefined) return page(kept.slice(-12))
  if (Number(input.after) > head) return refuse('invalid_request')
  const next = kept.filter((m) => Number(m.sequence) > Number(input.after))
  return next.length > 12 ? refuse('limit') : page(next)
}

let home: string
const open: GroupService[] = []
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'groups-cache-'))
  vaultOfThisUser.codec = osVault()
  written.length = 0
})
afterEach(async () => {
  await Promise.all(open.splice(0).map((g) => g.close()))
  rmSync(home, { recursive: true, force: true })
})

function clientOf(s: Server) {
  const child = Object.assign(new EventEmitter(), {
    stdout: new PassThrough(),
    kill: vi.fn(() => child.emit('close')),
    stdin: new Writable({
      write(bytes: Buffer, _encoding, done) {
        const { id, op, input } = JSON.parse(bytes.subarray(5).toString())
        done()
        queueMicrotask(() => child.stdout.emit('data', Buffer.from(jsonFrame({ re: id, ...(reply(s, op, input) as object) }))))
      }
    })
  }) as never as EventEmitter & { stdout: PassThrough; stdin: Writable; kill: () => boolean }
  return child
}

/** Mousse started once more on the same profile folder. */
function start(s: Server, options: { folder?: string; now?: () => number; codec?: SecretCodec } = {}) {
  const folder = options.folder ?? home
  const child = clientOf(s)
  const groups = new GroupService('p', folder, vi.fn(), () => child)
  const cache = new GroupMessageCache(new MessageVault(join(folder, 'cache'), () => options.codec ?? (vaultOfThisUser.codec as SecretCodec)), options.now)
  groups.setMessageCache(cache)
  const told: GroupForgotten[] = []
  cache.onForgotten = (what) => told.push(what)
  open.push(groups)
  return {
    told,
    groups,
    cache,
    push: (event: object) => child.stdout.emit('data', Buffer.from(jsonFrame(event))),
    async list() {
      let cursor: string | undefined
      do cursor = (await groups.call('groups.list', cursor ? { cursor } : {})).next
      while (cursor)
    },
    read: (channelId = GENERAL, groupId = G, after?: string) => groups.call('groups.open', { groupId, channelId, ...(after ? { after } : {}) }),
    texts: (channelId = GENERAL, groupId = G) => groups.cached({ groupId, channelId }).page?.messages.map((m) => m.text) ?? null
  }
}
/** Reads #general and #design of the first Group and #general of the second. */
async function readAll(s: Server, options?: Parameters<typeof start>[1]) {
  const app = start(s, options)
  await app.list()
  await app.groups.call('groups.info', { groupId: G })
  await app.read()
  await app.read(DESIGN)
  await app.read(GENERAL, G2)
  return app
}
/** The channels that can be read on disk, and every file there but the key. */
const readableNow = (folder = home) => readable(join(folder, 'cache'), vaultOfThisUser.codec as SecretCodec)
const files = () => readableNow().map((file) => file.path)
const filesOf = (groupId: string, channelId = '') => readableNow().filter((file) => file.id.startsWith(`${groupId}.${channelId}`)).map((file) => file.path)
const present = () => (existsSync(join(home, 'cache')) ? readdirSync(join(home, 'cache')).filter((name) => name !== 'key') : [])

describe('kept Group messages', () => {
  it('answer after a restart, once the server listed the Group again, without asking it for messages', async () => {
    const s = server()
    await readAll(s)
    s.asked.length = 0
    const again = start(s)
    expect(again.texts()).toBeNull()
    await again.list()
    expect(again.groups.cached({ groupId: G, channelId: GENERAL }).page).toMatchObject({
      myMemberId: ME,
      head: '3',
      members: [{ memberId: JO, name: 'Jo' }]
    })
    expect(again.texts()).toEqual(['m1', 'm2', 'm3'])
    expect(again.groups.cached({ groupId: G, channelId: GENERAL }).page?.messages.map((m) => m.committed)).toEqual([1001, 1002, 1003])
    expect(s.asked).toEqual(['groups.list', 'groups.list'])
    // Someone who wrote nothing here is not written to disk.
    expect(readableNow().map((file) => file.text).join()).not.toContain('Silent')
  })

  it.each(['groups.open', 'groups.history'] as const)('tell only the window that asked which send a message of %s was', async (method) => {
    const app = await readAll(server())
    const sent = hex(0x5e)
    const page = await app.groups.call(method, { groupId: G, channelId: GENERAL, clientMessageIds: [sent], ...(method === 'groups.history' ? { before: '4' } : {}) } as never)
    expect((page as GroupPage).messages.map((m) => m.clientMessageId)).toEqual([undefined, undefined, sent])
    expect(app.texts()).toEqual(['m1', 'm2', 'm3'])
    expect(JSON.stringify(app.groups.cached({ groupId: G, channelId: GENERAL }))).not.toContain(sent)
    expect(readableNow().map((file) => file.text).join()).not.toContain(sent)
  })

  const loseGroup = { [G]: null, [G2]: ['x1'] }
  it.each<[string, (s: Server, app: ReturnType<typeof start>) => unknown, Record<string, string[] | null>]>([
    ['is no longer listed', (s, app) => (s.groups.delete(G), app.list()), loseGroup],
    ['is only offered to this device', (s, app) => (s.discovered.add(G), app.list()), loseGroup],
    ['cannot be read because this device was refused', (s, app) => (s.unreachable.set(G, 'access_denied'), app.list()), loseGroup],
    ['lists another member', (s, app) => ((s.me = hex(0xe7)), app.list()), { [G]: null, [G2]: null }],
    ['refuses its details', (s, app) => (s.denied.add('groups.info'), app.groups.call('groups.info', { groupId: G })), loseGroup],
    ['refuses the list', (s, app) => (s.denied.add('groups.list'), app.list()), { [G]: null, [G2]: null }],
    ['was left', (_s, app) => app.groups.call('groups.leave', { groupId: G, opId: 'op', expectedRevision: '1' }), loseGroup],
    ['ended its live updates for lost access', async (_s, app) => {
      await app.groups.watch({ groupId: G, channelIds: [GENERAL] }, 'w', vi.fn())
      app.push({ ev: 'groups.changed', groupId: G, reason: 'ended', error: 'access_denied' })
    }, loseGroup]
  ])('are deleted from disk when a Group %s', async (_name, lose, left) => {
    const s = server()
    const app = await readAll(s)
    expect(files()).toHaveLength(3)
    await Promise.resolve(lose(s, app)).catch((error) => expect(error).toMatchObject({ code: 'access_denied' }))
    for (const [groupId, texts] of Object.entries(left)) {
      expect(app.texts(GENERAL, groupId)).toEqual(texts)
      expect(filesOf(groupId)).toHaveLength(texts ? 1 : 0)
    }
    // Access given back starts from nothing.
    s.denied.clear()
    s.discovered.clear()
    s.unreachable.clear()
    s.me = ME
    s.groups.set(G, [GENERAL, DESIGN])
    const again = start(s)
    await again.list()
    expect(again.texts()).toBeNull()
  })

  it('forgets a Group when its watch starts, loses access and disconnects in the same turn', async () => {
    const s = server()
    const app = await readAll(s)
    expect(app.texts()).toEqual(['m1', 'm2', 'm3'])
    s.reached = (op) => {
      if (op !== 'groups.watch') return
      // Just after the reply, before the promise for it resumes.
      queueMicrotask(() => {
        app.push({ ev: 'groups.changed', groupId: G, reason: 'ended', error: 'access_denied' })
        app.push({ ev: 'groups.changed', groupId: G, reason: 'message' }) // malformed, stops the client
      })
    }
    const changes = vi.fn()
    await expect(app.groups.watch({ groupId: G, channelIds: [GENERAL] }, 'w', changes)).rejects.toMatchObject({ code: 'unavailable' })
    expect(app.texts()).toBeNull()
    expect(filesOf(G)).toHaveLength(0)
    expect(changes).toHaveBeenCalledWith({ groupId: G, reason: 'ended', error: 'access_denied' })
    expect(app.texts(GENERAL, G2)).toEqual(['x1'])
  })

  it.each(['groups.open', 'groups.channels.info', 'the list'])('forget only the channel taken away, told by %s', async (by) => {
    const s = server()
    const app = await readAll(s)
    if (by === 'the list') {
      s.groups.set(G, [GENERAL])
      await app.list()
    } else {
      s.denied.add(by)
      await expect(app.groups.call(by as 'groups.open', { groupId: G, channelId: DESIGN })).rejects.toMatchObject({ code: 'access_denied' })
    }
    expect([app.texts(DESIGN), filesOf(G, DESIGN)]).toEqual([null, []])
    expect(app.texts()).toEqual(['m1', 'm2', 'm3'])
  })

  it('stay through failures that say nothing about access, and an unfinished list', async () => {
    const s = server()
    const app = await readAll(s)
    await expect(app.read(GENERAL, G, '99')).rejects.toMatchObject({ code: 'invalid_request' })
    s.unreachable.set(G, 'no_capacity')
    await app.list()
    expect(app.texts()).toEqual(['m1', 'm2', 'm3'])
    s.unreachable.clear()
    s.groups = new Map([[G2, [GENERAL]], [hex(0xa3), [GENERAL]]])
    await app.groups.call('groups.list', {})
    expect(app.texts()).toEqual(['m1', 'm2', 'm3'])
  })

  it('belong to one account and one profile', async () => {
    const s = server()
    const other = mkdtempSync(join(tmpdir(), 'groups-cache-other-'))
    try {
      const app = start(s)
      app.cache.setAccount('mina@example.com')
      await app.list()
      await app.read()
      // Another profile of the same person, in the same Group.
      const profile = start(s, { folder: other })
      await profile.list()
      expect(profile.texts()).toBeNull()

      // Restarted: signed in before the account is known, nothing is shown, kept or deleted.
      const again = start(s)
      again.cache.setAccount(undefined)
      await again.list()
      await again.read(DESIGN)
      expect(again.texts()).toBeNull()
      again.cache.setAccount('mina@example.com')
      await again.list()
      expect([again.texts(), again.texts(DESIGN)]).toEqual([['m1', 'm2', 'm3'], null])

      again.cache.setAccount('jo@example.com')
      expect(files()).toEqual([])
      await again.list()
      expect(again.texts()).toBeNull()
      await again.read()
      again.cache.setAccount(null)
      expect(files()).toEqual([])
      expect(again.texts()).toBeNull()
    } finally {
      rmSync(other, { recursive: true, force: true })
    }
  })

  it.each<[string, (s: Server, app: ReturnType<typeof start>) => void]>([
    ['switching accounts', (_s, app) => app.cache.setAccount('jo@example.com')],
    ['losing access while live', (_s, app) => app.push({ ev: 'groups.changed', groupId: G, reason: 'ended', error: 'access_denied' })]
  ])('are not given back by answers to calls made before %s', async (_name, lose) => {
    const s = server()
    const app = start(s)
    app.cache.setAccount('mina@example.com')
    await app.list()
    await app.groups.watch({ groupId: G, channelIds: [GENERAL] }, 'w', vi.fn())
    // The list, the details and the messages were all asked for with the access that is lost while they are answered.
    const calls = [app.groups.call('groups.list', {}), app.groups.call('groups.info', { groupId: G }), app.read()]
    lose(s, app)
    await Promise.all(calls)
    expect([app.texts(), filesOf(G)]).toEqual([null, []])
  })

  it('keep nothing from a read that answers after signing out', async () => {
    const s = server()
    const app = start(s)
    app.cache.setAccount('mina@example.com')
    await app.list()
    const late = app.read()
    app.cache.setAccount(null)
    await late
    expect([app.texts(), files()]).toEqual([null, []])
  })

  it.each<[string, (s: Server, app: ReturnType<typeof start>) => Promise<unknown>, string[] | null]>([
    ['the next messages', (s, app) => (s.messages.get(`${G}/${GENERAL}`)!.push('m4'), app.read(GENERAL, G, '3')), ['m1', 'm2', 'm3', 'm4']],
    ['the same page again', (_s, app) => app.read(), ['m1', 'm2', 'm3']],
    ['the latest page after a gap', (s, app) => (s.messages.set(`${G}/${GENERAL}`, s.texts(30)), app.read()), server().texts(30).slice(18)],
    ['older pages that close a gap', async (s, app) => {
      s.messages.set(`${G}/${GENERAL}`, s.texts(30))
      await app.read()
      await app.groups.call('groups.history', { groupId: G, channelId: GENERAL, before: '19' })
      await app.groups.call('groups.history', { groupId: G, channelId: GENERAL, before: '7' })
    }, server().texts(30)],
    ['nothing of the run before a gap, also when a page of it comes late', async (s, app) => {
      s.messages.set(`${G}/${GENERAL}`, s.texts(100))
      await app.read()
      s.messages.get(`${G}/${GENERAL}`)!.push(...s.texts(300).slice(100))
      await app.read()
      await app.groups.call('groups.history', { groupId: G, channelId: GENERAL, before: '89' })
    }, server().texts(300).slice(288)],
    ['retention', (s, app) => ((s.floor = 2), app.read(GENERAL, G, '3')), ['m3']],
    ['retention of everything', (s, app) => ((s.floor = 3), app.read(GENERAL, G, '3')), []],
    ['a server restored to an earlier message', (s, app) => (s.messages.set(`${G}/${GENERAL}`, ['m1', 'm2']), app.read()), ['m1', 'm2']],
    ['nothing that retention removed, also from a server restored to before that', async (s, app) => {
      s.floor = 2
      await app.read()
      s.floor = 0
      s.messages.set(`${G}/${GENERAL}`, ['m1', 'm2'])
      await app.read()
    }, []],
    ['a server with another history', (s, app) => ((s.ids = 0x9000), s.messages.set(`${G}/${GENERAL}`, ['n1', 'n2']), app.read()), ['n1', 'n2']]
  ])('join %s', async (_name, change, expected) => {
    const s = server()
    await change(s, await readAll(s))
    const again = start(s)
    await again.list()
    expect(again.texts()).toEqual(expected)
  })

  it('miss no removal when two windows list at the same time', async () => {
    const s = server()
    s.groups.set(hex(0xa3), [GENERAL])
    const app = await readAll(s)
    const page = (cursor?: string) => app.groups.call('groups.list', cursor ? { cursor } : {})
    const [one, two] = [await page(), await page()]
    await page((await page(one.next)).next)
    // The second window reads on after the first one finished, and the second Group is gone by then.
    s.groups.delete(G2)
    await page(two.next)
    expect([app.texts(GENERAL, G2), filesOf(G2)]).toEqual([null, []])
  })

  it('miss no removal when an older listing reaches the same Group last', async () => {
    const s = server()
    s.groups = new Map([[G, [GENERAL]], [G2, [GENERAL]], [hex(0xa3), [GENERAL]]])
    const app = await readAll(s)
    const page = (cursor?: string) => app.groups.call('groups.list', cursor ? { cursor } : {})
    const older = await page()
    // The first Group goes, a second window lists without it, and the first window reads on from where it was.
    const rest = new Map([...s.groups].filter(([id]) => id !== G))
    const all = s.groups
    s.groups = rest
    const newer = await page()
    s.groups = all
    await page(older.next)
    s.groups = rest
    await page(newer.next)
    expect([app.texts(), filesOf(G)]).toEqual([null, []])
  })

  it('keep working when a server is restored to before everything still within its time', async () => {
    const s = server()
    s.retentionDays = 1
    let now = Date.now()
    s.messages.set(`${G}/${GENERAL}`, ['m1', 'm2'])
    const app = await readAll(s, { now: () => now })
    now += 0.75 * DAY
    s.messages.get(`${G}/${GENERAL}`)!.push('m3')
    await app.read(GENERAL, G, '2')
    now += 0.5 * DAY
    expect(app.texts()).toEqual(['m3'])
    s.messages.set(`${G}/${GENERAL}`, ['m1', 'm2'])
    await app.read()
    // Their day was over: the backup does not bring them back.
    expect(app.texts()).toBeNull()
    s.messages.get(`${G}/${GENERAL}`)!.push('n3')
    expect((await app.read(GENERAL, G, '2')).messages).toHaveLength(1)
    expect(app.texts()).toEqual(['n3'])
    const again = start(s, { now: () => now })
    await again.list()
    expect(again.texts()).toEqual(['n3'])
  })

  it('never fail a read by a fault of their own, and are not used after one', async () => {
    const app = await readAll(server())
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.spyOn(app.cache, 'answered').mockImplementationOnce(() => {
      throw new Error('fault')
    })
    expect((await app.read()).messages).toHaveLength(3)
    expect([app.texts(), files(), app.told]).toEqual([null, [], [{}]])
    warn.mockRestore()
  })

  it('are not kept for a member who was replaced while the read was answered', async () => {
    const s = server()
    const app = start(s)
    await app.list()
    // Both are asked for as Mina. The list already answers for who came after; the messages come last.
    s.reached = (op) => {
      if (op === 'groups.list') s.me = hex(0xe7)
    }
    await Promise.all([app.groups.call('groups.list', {}), app.read()])
    expect([app.texts(), filesOf(G)]).toEqual([null, []])
  })

  it('never return after a restart when their file could not be deleted', async () => {
    const s = server()
    const app = await readAll(s)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    heldOpen = true
    try {
      s.denied.add('groups.info')
      await expect(app.groups.call('groups.info', { groupId: G })).rejects.toMatchObject({ code: 'access_denied' })
      expect([filesOf(G), filesOf(G2).length, present().length]).toEqual([[], 1, 3])
    } finally {
      heldOpen = false
      warn.mockRestore()
    }
    s.denied.clear()
    const again = start(s)
    await again.list()
    expect(again.texts()).toBeNull()
    expect(again.texts(GENERAL, G2)).toEqual(['x1'])
    app.cache.sweep()
    expect(present()).toHaveLength(1)
  })

  it('keep what an account reads again after its folder could not be deleted', async () => {
    const s = server()
    const app = start(s)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    app.cache.setAccount('mina@example.com')
    await app.list()
    await app.read()
    heldOpen = true
    try {
      app.cache.setAccount('jo@example.com')
      expect(files()).toEqual([])
      app.cache.setAccount('mina@example.com')
      await app.list()
      await app.read()
    } finally {
      heldOpen = false
      warn.mockRestore()
    }
    app.cache.sweep()
    expect(app.texts()).toEqual(['m1', 'm2', 'm3'])
    expect(filesOf(G)).toHaveLength(1)
  })

  it('cannot be read when a file can be neither deleted nor emptied, and the others stay', async () => {
    const s = server()
    const app = await readAll(s)
    const [locked1] = filesOf(G, GENERAL), before = readFileSync(locked1)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    heldOpen = locked = true
    try {
      s.denied.add('groups.info')
      await expect(app.groups.call('groups.info', { groupId: G })).rejects.toMatchObject({ code: 'access_denied' })
    } finally {
      heldOpen = locked = false
      warn.mockRestore()
    }
    // Its bytes are still there, and nothing on this computer opens them any more.
    expect(readFileSync(locked1)).toEqual(before)
    expect([filesOf(G), filesOf(G2).length]).toEqual([[], 1])
    s.denied.clear()
    const again = start(s)
    await again.list()
    expect([again.texts(), again.texts(DESIGN), again.texts(GENERAL, G2)]).toEqual([null, null, ['x1']])
    expect(present()).toHaveLength(1)
  })

  it('of another account cannot be read when nothing could be deleted, and the account came back', async () => {
    const s = server()
    const app = start(s)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    app.cache.setAccount('mina@example.com')
    await app.list()
    await app.read()
    await app.read(DESIGN)
    heldOpen = locked = true
    try {
      app.cache.setAccount('jo@example.com')
      await app.list()
      expect(app.texts()).toBeNull()
      app.cache.setAccount('mina@example.com')
      await app.list()
      await app.read()
    } finally {
      heldOpen = locked = false
      warn.mockRestore()
    }
    expect([app.texts(), app.texts(DESIGN), filesOf(G).length]).toEqual([['m1', 'm2', 'm3'], null, 1])
    app.cache.sweep()
    expect(present()).toHaveLength(1)
  })

  it('are emptied by a fault of their own when they cannot be deleted', async () => {
    const app = await readAll(server())
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.spyOn(app.cache, 'answered').mockImplementationOnce(() => {
      throw new Error('fault')
    })
    heldOpen = true
    try {
      await app.read()
      expect([present().length, files()]).toEqual([3, []])
    } finally {
      heldOpen = false
      warn.mockRestore()
    }
  })

  it('tell the windows of a channel that is no longer kept because others are', async () => {
    const s = server()
    const channels = Array.from({ length: CACHED_CHANNELS }, (_, i) => hex(0xf000 + i))
    s.groups.set(G, [GENERAL, ...channels])
    const app = start(s)
    await app.list()
    await app.read()
    for (const id of channels) await app.read(id)
    expect(app.told).toEqual([{ groupId: G, channelId: GENERAL }])
  })

  it('tell the windows of an answer that came too late to be kept', async () => {
    const s = server()
    const app = await readAll(s)
    s.reached = (op) => {
      if (op === 'groups.info') s.denied.add('groups.info')
    }
    // Another Group is refused while this read waits its turn.
    await Promise.allSettled([app.groups.call('groups.info', { groupId: G2 }), app.read()])
    expect(app.told).toEqual([{ groupId: G2 }, { groupId: G, channelId: GENERAL }])
    app.told.length = 0
    await app.read()
    expect(app.told).toEqual([])
  })

  it.each<[string, (s: Server, app: ReturnType<typeof start>) => unknown, GroupForgotten[]]>([
    ['a Group is refused', (s, app) => (s.denied.add('groups.info'), app.groups.call('groups.info', { groupId: G })), [{ groupId: G }]],
    ['a channel is refused', (s, app) => (s.denied.add('groups.open'), app.read(DESIGN)), [{ groupId: G, channelId: DESIGN }]],
    ['a Group is no longer listed', (s, app) => (s.groups.delete(G), app.list()), [{ groupId: G }]],
    ['a channel is no longer listed', (s, app) => (s.groups.set(G, [GENERAL]), app.list()), [{ groupId: G, channelId: DESIGN }]],
    ['another account signs in', (_s, app) => app.cache.setAccount('jo@example.com'), [{}]],
    ['nothing changes', (_s, app) => app.list(), []]
  ])('tell every window once when %s', async (_name, lose, told) => {
    const s = server()
    const app = await readAll(s)
    for (let i = 0; i < 2; i++) await Promise.resolve(lose(s, app)).catch((error) => expect(error).toMatchObject({ code: 'access_denied' }))
    expect(app.told).toEqual(told)
  })

  it('tell every window which messages are past the retention, within ten minutes', async () => {
    const s = server()
    s.retentionDays = 1
    let now = Date.now()
    const app = await readAll(s, { now: () => now })
    now += DAY / 2
    s.messages.get(`${G}/${GENERAL}`)!.push('m4')
    await app.read(GENERAL, G, '3')
    now += DAY / 2
    app.cache.sweep()
    expect(app.told).toEqual(expect.arrayContaining([{ groupId: G, channelId: GENERAL, before: '4' }, { groupId: G, channelId: DESIGN, before: '3' }, { groupId: G, channelId: DESIGN }]))
    expect(app.texts()).toEqual(['m4'])
  })

  it('leave a window to read the latest ones when their copy went before the time of each was over', async () => {
    const s = server()
    s.retentionDays = 1
    s.floor = 1
    s.messages.set(`${G}/${GENERAL}`, s.texts(2))
    let now = Date.now()
    const app = await readAll(s, { now: () => now })
    now += DAY / 48
    s.messages.get(`${G}/${GENERAL}`)!.push('m3')
    await app.read(GENERAL, G, '2')
    expect(app.texts()).toEqual(['m2', 'm3'])
    // The time of 2 is over, and 3 has half an hour left. The two share one mark, so neither is kept.
    now += (DAY * 47) / 48
    s.floor = 2
    // An empty page up to 3 would have the window ask only for what comes after it.
    expect(app.groups.cached({ groupId: G, channelId: GENERAL }).page).toBeNull()
    expect(app.told.filter((what) => what.channelId === GENERAL)).toEqual([])
    expect((await app.read()).messages.map((m) => m.text)).toEqual(['m3'])
    now += DAY / 48
    app.cache.sweep()
    expect(app.told).toContainEqual({ groupId: G, channelId: GENERAL, before: '4' })
    // Also when the server still has it.
    await app.read()
    expect(app.texts()).toBeNull()
  })

  it('are not mixed between reads with and without message details', async () => {
    const app = await readAll(server())
    expect(app.groups.cached({ groupId: G, channelId: GENERAL, includeMeta: true }).page).toBeNull()
  })

  it('are dropped once the Group would have removed them, or nobody opened the channel for a month', async () => {
    const s = server()
    s.retentionDays = 7
    let now = Date.now()
    await readAll(s, { now: () => now })
    now += 7 * DAY
    const week = start(s, { now: () => now })
    await week.list()
    expect([week.texts(), week.texts(GENERAL, G2)]).toEqual([null, ['x1']])
    expect(files()).toHaveLength(1)
    now += 23 * DAY
    await week.list()
    expect([week.texts(GENERAL, G2), files()]).toEqual([null, []])
  })

  it('are not kept longer because the Group was read before its retention was known', async () => {
    const s = server()
    s.retentionDays = 7
    let now = Date.now()
    await readAll(s, { now: () => now })
    now += 6 * DAY
    s.messages.get(`${G}/${GENERAL}`)!.push('m4')
    const again = start(s, { now: () => now })
    await again.list()
    await again.read(GENERAL, G, '3')
    expect(again.texts()).toHaveLength(4)
    now += DAY
    again.cache.sweep()
    // Read on the sixth day: still within its own seven.
    expect(again.texts()).toEqual(['m4'])
    expect(readableNow().map((file) => file.text).join()).not.toContain('m1')
    now += 6 * DAY
    again.cache.sweep()
    expect([again.texts(), filesOf(G)]).toEqual([null, []])
  })

  it('follow a shorter retention as soon as it is read', async () => {
    const s = server()
    let now = Date.now()
    const app = await readAll(s, { now: () => now })
    now += 2 * DAY
    s.retentionDays = 1
    await app.groups.call('groups.info', { groupId: G })
    expect([app.texts(), filesOf(G)]).toEqual([null, []])
    expect(app.texts(GENERAL, G2)).toEqual(['x1'])
  })

  it('are in a folder no other account of this computer can read', async () => {
    await readAll(server())
    const [path] = files()
    if (process.platform === 'win32') {
      const names = (target: string) =>
        execFileSync('powershell.exe', ['-NoProfile', '-Command', `(Get-Acl -LiteralPath '${target}').Access | ForEach-Object { $_.IdentityReference.Translate([Security.Principal.SecurityIdentifier]).Value }`], { encoding: 'utf8' }).trim().split(/\r?\n/)
      const me = execFileSync('powershell.exe', ['-NoProfile', '-Command', '[Security.Principal.WindowsIdentity]::GetCurrent().User.Value'], { encoding: 'utf8' }).trim()
      for (const target of [join(home, 'cache'), path]) expect(new Set(names(target))).toEqual(new Set([me, 'S-1-5-18']))
    } else {
      expect(statSync(path).mode & 0o777).toBe(0o600)
      expect(statSync(dirname(path)).mode & 0o777).toBe(0o700)
      expect(statSync(join(home, 'cache')).mode & 0o777).toBe(0o700)
    }
  }, 30_000)

  it('stay the newest 240 of a channel read back to its start, and say only which messages are past their time', async () => {
    const s = server()
    s.retentionDays = 1
    let now = Date.now()
    const app = await readAll(s, { now: () => now })
    now += DAY / 2
    s.messages.set(`${G}/${GENERAL}`, s.texts(300))
    await app.read()
    for (let before = 289; before > 1; before -= 12) await app.groups.call('groups.history', { groupId: G, channelId: GENERAL, before: String(before) })
    expect(app.texts()).toEqual(s.texts(300).slice(60))
    const again = start(s, { now: () => now })
    await again.list()
    expect(again.texts()).toEqual(s.texts(300).slice(60))
    now += DAY / 2
    app.cache.sweep()
    // A window shows 4 to 60 too, which are not kept here: they were read half a day ago.
    expect(app.told).toContainEqual({ groupId: G, channelId: GENERAL, before: '4' })
  })

  // What makes room here says nothing about the messages: `before` would take them off every screen.
  it.each<[string, (s: Server, app: ReturnType<typeof start>) => Promise<unknown>, GroupForgotten[]]>([
    ['too many messages', async (s, app) => {
      s.messages.set(`${G}/${GENERAL}`, s.texts(300))
      await app.read()
      for (let before = 289; before > 1; before -= 12) await app.groups.call('groups.history', { groupId: G, channelId: GENERAL, before: String(before) })
      expect(app.texts()).toHaveLength(240)
    }, []],
    ['too many bytes', async (s, app) => {
      s.messages.set(`${G}/${GENERAL}`, Array.from({ length: 24 }, () => 'x'.repeat(16_000)))
      await app.read()
      await app.groups.call('groups.history', { groupId: G, channelId: GENERAL, before: '13' })
      expect(app.texts()!.length).toBeLessThan(24)
    }, []],
    // Nobody watches the channel any more, so windows read it again.
    ['too many channels', async (s, app) => {
      const channels = Array.from({ length: CACHED_CHANNELS }, (_, i) => hex(0xf000 + i))
      s.groups.set(G, [GENERAL, ...channels])
      await app.list()
      for (const id of channels) await app.read(id)
      expect(app.texts()).toBeNull()
    }, [{ groupId: G, channelId: GENERAL }]]
  ])('go for %s without a word that their time is over', async (_name, press, told) => {
    const s = server()
    s.retentionDays = 30
    s.groups = new Map([[G, [GENERAL]]])
    const app = start(s)
    await app.list()
    await app.groups.call('groups.info', { groupId: G })
    await app.read()
    await press(s, app)
    expect(app.told).toEqual(told)
  })

  it.each([
    // A message an hour for longer than there are marks: some marks stand for several hours.
    ['read every hour for 300 hours', 300, 60],
    // All under one mark.
    ['read every 10 minutes for an hour', 5, 10]
  ])('are named as over only once each of them is, and soon after that: %s', async (_name, reads, minutes) => {
    const DAYS = 20, STEP = minutes * 60_000, HOUR = 3_600_000
    const s = server()
    s.retentionDays = DAYS
    s.groups = new Map([[G, [GENERAL]]])
    s.messages.set(`${G}/${GENERAL}`, ['m1'])
    const began = Date.now()
    let now = began
    // In memory only: this is about time, not about the disk.
    const app = start(s, { now: () => now, codec: osVault('me', { protected: false }) })
    await app.list()
    await app.groups.call('groups.info', { groupId: G })
    await app.read()
    // Message n + 1 was read n steps after the first.
    for (let n = 1; n <= reads; n++) {
      now = began + n * STEP
      s.messages.get(`${G}/${GENERAL}`)!.push(`m${n + 1}`)
      await app.read(GENERAL, G, String(n))
    }
    expect(app.told).toEqual([])
    const early: number[] = [], late: number[] = []
    for (let step = 0; step * STEP <= reads * STEP + 6 * HOUR; step++) {
      now = began + DAYS * DAY + step * STEP
      app.cache.sweep()
      const over = Number(app.told.findLast((what) => what.before)?.before ?? 1) - 1
      // Messages 1 to step + 1 are past their time now.
      if (over > Math.min(step, reads) + 1) early.push(step)
      const first = began + over * STEP + DAYS * DAY
      if (over <= reads && now - first > 6 * HOUR) late.push(step)
      // The copy here never outlasts a message's own time.
      const kept = app.cache.read(G, GENERAL, false)?.messages[0]
      if (kept && Number(kept.sequence) <= Math.min(step, reads) + 1) late.push(step)
    }
    expect({ early, late }).toEqual({ early: [], late: [] })
    // How far their time is over, and then that nothing of the channel is watched here any more.
    expect(app.told.slice(-2)).toEqual([{ groupId: G, channelId: GENERAL, before: String(reads + 2) }, { groupId: G, channelId: GENERAL }])
  }, 30_000)

  it.each<[string, (s: Server, app: ReturnType<typeof start>, pass: () => void) => unknown]>([
    ['their time was over', (_s, app, pass) => (pass(), app.cache.sweep())],
    ['the server removed them', async (s, app) => {
      s.floor = 2
      await app.read(DESIGN)
      s.floor = 0
    }],
    // Every Group keeps #general, so it is another channel that can be lost alone.
    ['the channel was lost', (s, app) => (s.groups.set(G, [GENERAL]), app.list())],
    ['the Group was lost', (s, app) => (s.groups.delete(G), app.list())],
    ['another account signed in', (_s, app) => app.cache.setAccount('jo@example.com')]
  ])('go from memory and disk when %s, and a server that still answers with them brings none back', async (_name, lose) => {
    const s = server()
    s.retentionDays = 1
    let now = Date.now()
    const app = start(s, { now: () => now })
    app.cache.setAccount('mina@example.com')
    await app.list()
    await app.groups.call('groups.info', { groupId: G })
    await app.read(DESIGN)
    const onDisk = () => readableNow().map((file) => file.text).join()
    expect([app.texts(DESIGN), onDisk().includes('"d1"')]).toEqual([['d1', 'd2'], true])
    await lose(s, app, () => (now += DAY))
    for (let i = 0; i < 2; i++) {
      expect(app.texts(DESIGN) ?? []).toEqual([])
      expect(onDisk()).not.toContain('"d1"')
      await app.read(DESIGN)
      await app.groups.call('groups.history', { groupId: G, channelId: DESIGN, before: '2' })
    }
  })

  it('stay within a number of channels and a size', async () => {
    const s = server()
    const channels = Array.from({ length: CACHED_CHANNELS + 2 }, (_, i) => hex(0xf000 + i))
    s.groups.set(G, [GENERAL, ...channels])
    // Each message is as large as the server takes, so the byte limit cuts before the count does.
    s.messages.set(`${G}/${channels.at(-1)}`, Array.from({ length: 12 }, () => 'x'.repeat(16_000)))
    for (const id of channels.slice(0, -1)) s.messages.set(`${G}/${id}`, ['hi'])
    const app = start(s)
    await app.list()
    for (const id of channels) await app.read(id)
    expect(files()).toHaveLength(CACHED_CHANNELS)
    expect(channels.map((id) => !!app.texts(id))).toEqual(channels.map((_, i) => i >= 2))
    s.messages.get(`${G}/${channels.at(-1)}`)!.push(...Array.from({ length: 12 }, () => 'y'.repeat(16_000)))
    await app.read(channels.at(-1), G, '12')
    const kept = app.texts(channels.at(-1))!
    expect(kept.length).toBeLessThan(24)
    expect(Buffer.byteLength(kept.join(''))).toBeLessThanOrEqual(CACHED_CHANNEL_BYTES)
    expect(kept.at(-1)).toMatch(/^y/)
  })

  it.each<[string, (path: string, other: string) => void]>([
    ['cut short', (path) => writeFileSync(path, readFileSync(path).subarray(0, 40))],
    ['empty', (path) => writeFileSync(path, '')],
    ['changed in one bit', (path) => {
      const bytes = readFileSync(path)
      bytes[30] ^= 1
      writeFileSync(path, bytes)
    }],
    ['a copy of another channel’s', (path, other) => writeFileSync(path, readFileSync(other))],
    ['not encrypted', (path) => writeFileSync(path, JSON.stringify([`${G}.${GENERAL}`, '{}']))]
  ])('ignore and delete a file that is %s, and keep the others', async (_name, damage) => {
    const s = server()
    await readAll(s)
    const [path] = filesOf(G, GENERAL)
    damage(path, filesOf(G, DESIGN)[0])
    const again = start(s)
    await again.list()
    expect([again.texts(), again.texts(DESIGN), existsSync(path)]).toEqual([null, ['d1', 'd2'], false])
    await again.read()
    expect(again.texts()).toEqual(['m1', 'm2', 'm3'])
  })

  it('never reach the disk unencrypted, not in a temporary file or a name either', async () => {
    const s = server()
    const app = start(s)
    app.cache.setAccount('mina@example.com')
    await app.list()
    await app.groups.call('groups.info', { groupId: G })
    s.messages.set(`${G}/${GENERAL}`, ['Lunch at the harbour'])
    await app.read()
    s.messages.get(`${G}/${GENERAL}`)!.push('The code is 4711')
    await app.read(GENERAL, G, '1')
    expect(app.texts()).toEqual(['Lunch at the harbour', 'The code is 4711'])
    // The decoder reads them, so they were written.
    expect(readableNow()[0].text).toContain('harbour')
    expect(written.length).toBeGreaterThanOrEqual(3)
    const disk = Buffer.concat([...written, Buffer.from(readdirSync(join(home, 'cache')).join())])
    const account = createHash('sha256').update('mina@example.com').digest('hex').slice(0, 32)
    const forms = (text: string) => [text, Buffer.from(text).toString('base64').replace(/=+$/, '')]
    expect(['harbour', 'code is 4711', '"name":"Jo"', 'mina@example', '"sequence"', G, GENERAL, JO, account].filter((text) => forms(text).some((form) => disk.includes(form)))).toEqual([])
  })

  it.each<[string, () => SecretCodec]>([
    ['there is none', () => ({ canEncrypt: () => false, encrypt: () => null, decrypt: () => null })],
    ['it only has a fixed password (Linux without a keyring)', () => osVault('me', { protected: false })],
    ['this build keeps secrets in plain files (an unsigned Mac build)', () => ({ plainAtRest: true, canEncrypt: () => false, encrypt: () => null, decrypt: () => null })],
    ['it fails', () => ({ ...osVault(), encrypt: () => null })]
  ])('stay in memory when the OS vault cannot protect them: %s', async (_name, codec) => {
    const s = server()
    s.retentionDays = 1
    let now = Date.now()
    const app = await readAll(s, { codec: codec(), now: () => now })
    expect(app.texts()).toEqual(['m1', 'm2', 'm3'])
    expect([present(), written]).toEqual([[], []])
    const again = start(s, { codec: codec() })
    await again.list()
    expect(again.texts()).toBeNull()
    // The same limits hold in memory, and the windows are told.
    now += DAY
    app.cache.sweep()
    expect(app.texts()).toBeNull()
    expect(app.told).toContainEqual({ groupId: G, channelId: GENERAL })
  })

  it('leave the disk with the next message when the OS vault goes while Mousse runs, and stay in memory', async () => {
    const s = server(), state = { protected: true }
    const app = await readAll(s, { codec: osVault('me', state) })
    expect(present()).toHaveLength(3)
    state.protected = false
    written.length = 0
    s.messages.get(`${G}/${GENERAL}`)!.push('m4')
    await app.read(GENERAL, G, '3')
    expect([existsSync(join(home, 'cache', 'key')), present(), written]).toEqual([false, [], []])
    expect([app.texts(), app.texts(DESIGN)]).toEqual([['m1', 'm2', 'm3', 'm4'], ['d1', 'd2']])
    // Back again: the next message is kept on disk with a new key.
    state.protected = true
    s.messages.get(`${G}/${GENERAL}`)!.push('m5')
    await app.read(GENERAL, G, '4')
    expect(filesOf(G, GENERAL)).toHaveLength(1)
  })

  it.each<[string, () => SecretCodec]>([['on disk', () => osVault()], ['in memory only', () => osVault('me', { protected: false })]])(
    'stay, and stay watched, when Mousse ID first says that nobody is signed in: %s',
    async (_name, codec) => {
      const s = server()
      s.retentionDays = 1
      let now = Date.now()
      const app = await readAll(s, { codec: codec(), now: () => now })
      app.cache.setAccount(null)
      expect([app.texts(), app.told]).toEqual([['m1', 'm2', 'm3'], []])
      now += DAY
      app.cache.sweep()
      expect(app.told).toContainEqual({ groupId: G, channelId: GENERAL })
    }
  )

  it('tell every window at once which messages the server removed', async () => {
    const s = server()
    const app = await readAll(s)
    s.floor = 2
    await app.read(GENERAL, G, '3')
    expect(app.told).toEqual([{ groupId: G, channelId: GENERAL, before: '3' }])
    await app.read(GENERAL, G, '3')
    expect(app.told).toHaveLength(1)
  })

  it.each<[string, string, number, string[]]>([
    ['next to what is kept, without any message', '29', 34, server().texts(40).slice(34)],
    ['far before what is kept', '20', 5, server().texts(40).slice(28)]
  ])('go with what an older page says was removed, and stay away when a later answer knows less: a page %s', async (_name, before, floor, left) => {
    const s = server()
    s.messages.set(`${G}/${GENERAL}`, s.texts(40))
    const app = await readAll(s)
    const older = () => app.groups.call('groups.history', { groupId: G, channelId: GENERAL, before })
    expect(app.texts()).toEqual(s.texts(40).slice(28))
    s.floor = floor
    await older()
    expect(app.texts()).toEqual(left)
    expect(app.told).toEqual([{ groupId: G, channelId: GENERAL, before: String(floor + 1) }])
    s.floor = 0
    await older()
    await app.read()
    expect(app.texts()).toEqual(left)
    // Told once: what was known before raises nothing again.
    s.floor = floor
    await app.read()
    expect(app.told).toHaveLength(1)
    const again = start(s)
    await again.list()
    expect(again.texts()).toEqual(left)
  })

  it('tell every window of a removal, also of messages a long gap replaced here', async () => {
    const s = server()
    const app = await readAll(s)
    s.messages.set(`${G}/${GENERAL}`, s.texts(30))
    await app.read()
    expect(app.told).toEqual([])
    s.floor = 3
    await app.read(GENERAL, G, '30')
    await app.read(GENERAL, G, '30')
    expect(app.told).toEqual([{ groupId: G, channelId: GENERAL, before: '4' }])
    expect(app.texts()).toEqual(s.texts(30).slice(18))
  })

  it('are still watched for a window that shows them after a long gap replaced them', async () => {
    const s = server()
    s.retentionDays = 1
    let now = Date.now()
    const app = await readAll(s, { now: () => now })
    now += DAY / 2
    s.messages.set(`${G}/${GENERAL}`, s.texts(30))
    await app.read()
    expect(app.texts()).toEqual(s.texts(30).slice(18))
    now += DAY / 2
    app.cache.sweep()
    // Messages 1 to 3 are not kept any more, and their day is over on every screen. The others still have half a day.
    expect(app.told).toContainEqual({ groupId: G, channelId: GENERAL, before: '4' })
    expect(app.texts()).toEqual(s.texts(30).slice(18))
  })

  it.each<[string, () => SecretCodec]>([
    ['no OS vault', () => osVault('me', { protected: false })],
    ['another OS account or computer', () => osVault('someone else')]
  ])('are destroyed, not shown, when they are opened with %s', async (_name, codec) => {
    const s = server()
    await readAll(s)
    const again = start(s, { codec: codec() })
    await again.list()
    expect(again.texts()).toBeNull()
    expect(existsSync(join(home, 'cache', 'key'))).toBe(false)
    expect(present()).toEqual([])
  })

  it('do not ask the OS vault while there is nothing to protect', async () => {
    const codec = osVault()
    const app = start(server(), { codec })
    app.cache.setAccount('mina@example.com')
    await app.list()
    app.cache.sweep()
    expect(app.texts()).toBeNull()
    expect(codec.asked).toBe(0)
  })

  it('of a build that kept no times are not used: they are read again, with their times', () => {
    const message = { messageId: hex(1), sequence: '1', memberId: JO, text: 'm1' }
    const kept = { groupId: G, channelId: GENERAL, myMemberId: ME, meta: false, days: 0, keptUntil: 1, seen: [{ from: '0', at: 1, last: 1 }], head: '1', members: [], bots: [] }
    expect(validCached({ ...kept, v: 2, messages: [{ ...message, created: 1, committed: 2 }] })).toBe(true)
    expect(validCached({ ...kept, v: 1, messages: [message] })).toBe(false)
  })

  it('left unencrypted by an earlier build are deleted at once, never read', async () => {
    const s = server()
    const old = join(home, 'cache', 'local', `${G}.${GENERAL}.json`)
    mkdirSync(dirname(old), { recursive: true })
    writeFileSync(old, '{"messages":[{"text":"old"}]}')
    writeFileSync(join(home, 'cache', 'x.sealed.1.tmp'), 'cut short')
    const app = start(s)
    expect(present()).toEqual([])
    await app.list()
    expect(app.texts()).toBeNull()
  })

  it('of an account that is not back yet are left alone, not read, and still expire', async () => {
    const s = server()
    let now = Date.now()
    const app = start(s, { now: () => now })
    app.cache.setAccount('mina@example.com')
    await app.list()
    await app.read()
    // Restarted, and Mousse ID has not said who is signed in.
    const again = start(s, { now: () => now })
    await again.list()
    await again.read(DESIGN)
    expect([again.texts(), again.texts(DESIGN), filesOf(G).length]).toEqual([null, ['d1', 'd2'], 1])
    now += 30 * DAY
    again.cache.sweep()
    expect(present()).toEqual([])
  })

  it('never fail a read when they cannot be written', async () => {
    writeFileSync(join(home, 'cache'), 'a file where the folder goes')
    const app = await readAll(server())
    expect((await app.read()).messages).toHaveLength(3)
    // In memory it still works, under the same limits.
    expect(app.texts()).toEqual(['m1', 'm2', 'm3'])
  })

  it('are kept by a real profile, and deleted when it signs out of Plus', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    // Left unencrypted by an earlier build.
    const left = join(home, 'groups', 'message-cache', 'f'.repeat(32), `${G2}.${GENERAL}.json`)
    mkdirSync(dirname(left), { recursive: true })
    writeFileSync(left, JSON.stringify({ v: 1, groupId: G2, channelId: GENERAL, myMemberId: ME, meta: false, keptUntil: Date.now() - 1, head: '0', members: [], bots: [], messages: [] }))
    const auth = new ProviderAuthService(join(home, 'provider-auth.json'))
    const services = new MmsProfileServices(
      MousseConfigStore.loadProfile(home),
      { homeDir: home, repoRoot: home, headless: true },
      null,
      home,
      { providerAuth: auth, domains: new DomainHandlerRegistry(), installationHome: home, profileId: randomUUID() }
    )
    try {
      Object.assign(services.groups, { start: () => clientOf(server()) })
      const plus = services.netEngine.plus as unknown as { status(reply: object): void }
      expect(existsSync(left)).toBe(false)
      const sweep = vi.spyOn(GroupMessageCache.prototype, 'sweep')
      vi.advanceTimersByTime(10 * 60_000)
      expect(sweep).toHaveBeenCalledOnce()
      const root = join(home, 'groups', 'message-cache')
      const kept = () => readable(root, vaultOfThisUser.codec as SecretCodec).map((file) => file.id)
      plus.status({ state: 'connected', linked_account: 'mina@example.com' })
      await services.groups.call('groups.info', { groupId: G })
      await services.groups.call('groups.open', { groupId: G, channelId: GENERAL })
      expect(kept()).toEqual([`${G}.${GENERAL}`])
      const told: unknown[] = []
      services.events.on('protocol:event', (event) => told.push((event as { data?: unknown }).data))
      plus.status({ state: 'unlinked' })
      expect(told).toContainEqual({ kind: 'groups.forgotten', profileId: services.profileId })
      expect([kept(), existsSync(root) ? readdirSync(root) : []]).toEqual([[], []])
      expect(services.groups.cached({ groupId: G, channelId: GENERAL }).page).toBeNull()
    } finally {
      vi.useRealTimers()
      await services.stop()
      auth.stop()
    }
  }, 60_000)

  it('are read by a local window only', async () => {
    const app = await readAll(server())
    const domains = new DomainHandlerRegistry()
    registerGroupWatch(domains, async () => app.groups)
    const ask = (connection: Partial<DomainConnectionContext>, more: Partial<HandlerContext> = {}) =>
      domains.dispatch({
        connection: {
          id: 'w', clientType: 'gui', capabilities: new Set([CHAT_CAPABILITY]), binding: { profileId: 'p', epoch: 1 },
          emitConnectionEvent: async () => undefined, ...connection
        },
        ...more
      } as HandlerContext, 'groups.cached', { groupId: G, channelId: GENERAL })
    await expect(ask({})).resolves.toMatchObject({ page: { head: '3' } })
    for (const refused of [ask({ clientType: 'cli' as never }), ask({ bridgeCaller: {} as never }), ask({}, { routedAgent: {} as never })])
      await expect(refused).rejects.toMatchObject({ code: 'access_denied' })
  })
})
