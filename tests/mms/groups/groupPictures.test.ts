import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { serve } from '../../../scripts/groups-bench/client-standin.mjs'
import { idOf, World } from '../../../scripts/groups-bench/world.mjs'
import { GroupService } from '../../../src/mms/groups/GroupService'
import { GroupMessageCache } from '../../../src/mms/groups/messageCache'
import { MessageVault } from '../../../src/mms/groups/messageVault'
import { GroupPictures } from '../../../src/mms/groups/pictures/groupPictures'
import { markOf, MousseIdPicture } from '../../../src/mms/groups/pictures/mousseIdPicture'
import { registerGroupWatch } from '../../../src/mms/groups/registerMethods'
import { ENGINE_PLUS_VARIABLE, EnginePlus } from '../../../src/mms/netEngine/plus'
import type { EngineHelper } from '../../../src/mms/netEngine/helper/connections'
import { DomainHandlerRegistry, type DomainConnectionContext } from '../../../src/mms/protocol/domainRegistry'
import type { HandlerContext } from '../../../src/mms/protocol/handlers'
import { CHAT_CAPABILITY } from '../../../src/shared/chats'
import { NetError } from '../../../src/shared/net'
import { osVault, readable } from './sealedFolder'

/**
 * Pictures of people in Groups, with the real cache, Groups client session and Mousse ID reader, in front of a made-up
 * Groups server and a made-up networking helper. Inputs:
 * - kept: a restart, a new picture, somebody who left, a Group that is gone, another account, no OS vault
 * - following: no picture there, the same, another one of mine, one chosen for the Group, one that follows another Mousse
 *   ID, the picture of who chose none, nobody signed in, Mousse ID away, an old server, an old client, a Group that
 *   changes meanwhile, a profile that changed while the Groups were read
 * - presses: another picture, the main one, none, each while the Group changes
 * - speed: many pictures waiting before a message
 */
const ACCOUNT = '000102030405060708090a0b0c0d0e0f'
const ORIGIN = 'https://id.test'
const bytesOf = (name: string) => Buffer.from('RIFF....WEBPVP8 ' + name)
const base64 = (name: string) => bytesOf(name).toString('base64')
const print = (name: string) => createHash('sha256').update(bytesOf(name)).digest('hex')
const urlOf = (name: string) => `${ORIGIN}/v1/avatars/${print(name)}.webp`
const MINE = markOf(ACCOUNT)

let home: string, world: InstanceType<typeof World>, codec: ReturnType<typeof osVault>
let running: ReturnType<typeof start>[]
/** What Mousse ID says now. `picture`: by name, `away`: it can't be reached. */
let id: { linked: boolean; picture: string; away: boolean; revision: number }
beforeEach(() => {
  process.env[ENGINE_PLUS_VARIABLE] = '1'
  home = mkdtempSync(join(tmpdir(), 'group-pictures-'))
  codec = osVault()
  running = []
  id = { linked: true, picture: 'jo', away: false, revision: 1 }
  world = new World()
  world.addGroup({ name: 'Atlas', people: ['Jo', 'Sam', 'Lee'] })
  world.addGroup({ name: 'Birds', people: ['Sam', 'Jo'] })
  world.by('Sam', 'Atlas #general', 'say', { text: 'hello' })
  vi.stubGlobal('fetch', async (url: string) => {
    if (id.away) throw new TypeError('fetch failed')
    const name = ['jo', 'jo-2', 'lilac'].find((one) => urlOf(one) === url)
    return name ? new Response(bytesOf(name)) : new Response('', { status: 404 })
  })
})
afterEach(async () => {
  for (const app of running) await app.stop()
  vi.unstubAllGlobals()
  delete process.env[ENGINE_PLUS_VARIABLE]
  rmSync(home, { recursive: true, force: true })
})
const group = (name = 'Atlas') => world.state.groups.find((g: { name: string }) => g.name === name)
const general = (name = 'Atlas') => ({ groupId: group(name).groupId as string, channelId: group(name).channels[0].channelId as string })
const rowOf = (who: string, name = 'Atlas') => group(name).members.find((m: { name: string }) => m.name === who)
/** `[picture, follows]` as the server has them, by name. */
const has = (who: string, name = 'Atlas') => {
  const { picture, follows } = rowOf(who, name)
  return [['jo', 'jo-2', 'cat', 'dog', 'lilac', 'sam'].find((one) => print(one) === picture) ?? picture, ...(follows ? [follows === MINE ? 'mine' : follows] : [])]
}
/** Somebody's own device puts a picture there. */
const puts = (who: string, name: string | null, follows?: string, where = 'Atlas') =>
  world.ask(idOf(who), 'groups.picture.set', {
    groupId: group(where).groupId, opId: createHash('sha256').update(String(Math.random())).digest('hex').slice(0, 32), expectedRevision: String(group(where).revision),
    picture: name === null ? null : { data: base64(name), ...(follows ? { follows } : {}) }
  })

const profile = () => ({ username: 'jo', avatarUrl: urlOf(id.picture), revision: id.revision })
/** The networking helper of a computer that is signed in, or not. */
async function helperSays(op: string): Promise<Record<string, unknown>> {
  if (op === 'plus.refresh' && id.away) throw new NetError('unreachable', '')
  if (op === 'plus.status' || op === 'plus.refresh') return { configured: true, url: ORIGIN, ...(id.linked ? { state: 'connected', linked_account: 'jo@example.com', profile: profile() } : { state: 'unlinked' }) }
  if (op === 'plus.profile.defaults') return { defaults: [{ id: 'lilac', url: urlOf('lilac') }] }
  return op === 'account.status' ? { account: ACCOUNT } : {}
}
/** Mousse started once more on the same folder. */
function start({ capabilities }: { capabilities?: string[] } = {}) {
  let holding: ((op: string, input: any) => unknown) | undefined
  const asked: { op: string; input: any }[] = []
  const pipe = { in: new PassThrough(), out: new PassThrough() }
  const client = serve(world, idOf('Jo'), pipe.in, pipe.out, { capabilities, heard: (op: string, input: unknown) => void asked.push({ op, input }), refuses: (op: string, input: unknown) => holding?.(op, input) })
  const child = Object.assign(new EventEmitter(), { stdin: pipe.in, stdout: pipe.out, kill: vi.fn(() => (client.stop(), child.emit('close'))) })
  const groups = new GroupService('p', home, vi.fn(), () => child as never, () => true, () => true)
  const cache = new GroupMessageCache(new MessageVault(join(home, 'cache'), () => codec), undefined, new MessageVault(join(home, 'pictures'), () => codec))
  groups.setMessageCache(cache)
  cache.setAccount('jo@example.com')
  const listeners = new Set<(event: Record<string, unknown>) => void>()
  const helper = {
    request: helperSays,
    onEvent: (listener: (event: Record<string, unknown>) => void) => (listeners.add(listener), () => listeners.delete(listener))
  }
  const plus = new EnginePlus(() => undefined)
  const pictures = new GroupPictures(groups, cache, new MousseIdPicture(plus, helperSays), 0)
  groups.pictures = pictures
  cache.onListed = (groupId) => pictures.listed(groupId)
  plus.onPicture(() => pictures.again())
  plus.attach(helper as unknown as EngineHelper)
  const app = {
    groups, cache, pictures, plus, asked,
    sets: () => asked.filter((one) => one.op === 'groups.picture.set'),
    hold: (hold?: typeof holding) => void (holding = hold),
    list: () => groups.call('groups.list', {}),
    read: (who: string, where = 'Atlas') => pictures.read({ groupId: group(where).groupId, memberId: idOf(who), picture: rowOf(who, where).picture }),
    /** The fingerprints of the faces that come with the kept messages of Atlas. */
    faces: () => Object.keys(groups.cached(general()).page?.pictures ?? {}),
    /** Everything that follows by itself is done. */
    quiet: () => vi.waitFor(async () => {
      const before = asked.length
      await new Promise((resolve) => setTimeout(resolve, 25))
      if (asked.length !== before || (pictures as unknown as { running: boolean }).running) throw new Error('busy')
    }, { interval: 1 }),
    say: (event: Record<string, unknown>) => listeners.forEach((listener) => listener(event)),
    /** The helper started again: it is asked who is signed in. */
    signIn: () => plus.attach(helper as unknown as EngineHelper),
    stop: () => groups.close()
  }
  running.push(app)
  return app
}
const files = () => readable(join(home, 'pictures'), codec).filter((file) => file.id !== 'index').map((file) => file.id)

it('come with the kept messages after a restart, and are asked for once per picture', async () => {
  id.linked = false
  puts('Sam', 'sam')
  const first = start()
  await first.list()
  await first.groups.call('groups.info', { groupId: group().groupId })
  await first.groups.call('groups.open', general())
  expect(first.faces()).toEqual([])
  expect(await Promise.all([first.read('Sam'), first.read('Sam')])).toEqual([{ data: base64('sam') }, { data: base64('sam') }])
  expect(await first.read('Sam')).toEqual({ data: base64('sam') })
  expect(first.asked.filter((one) => one.op === 'groups.picture.read')).toHaveLength(1)
  await first.stop()
  const again = start()
  await again.list()
  expect(again.faces()).toEqual([print('sam')])
  expect(await again.read('Sam')).toEqual({ data: base64('sam') })
  expect(again.asked.map((one) => one.op)).not.toContain('groups.picture.read')
})

it('leave this computer when nobody in a Group has them any more, when the Group goes, and with the account', async () => {
  id.linked = false
  puts('Sam', 'sam')
  puts('Sam', 'sam', undefined, 'Birds')
  puts('Lee', 'cat')
  const app = start()
  const info = (name = 'Atlas') => app.groups.call('groups.info', { groupId: group(name).groupId })
  await app.list()
  await Promise.all([info(), info('Birds')])
  await Promise.all([app.read('Sam'), app.read('Sam', 'Birds'), app.read('Lee')])
  expect(files().sort()).toEqual([print('sam'), print('cat')].sort())
  puts('Lee', 'dog')
  await info()
  expect(files()).toEqual([print('sam')])
  // Birds still has it.
  puts('Sam', null)
  await info()
  expect(files()).toEqual([print('sam')])
  world.state.groups.pop()
  await app.list()
  expect(files()).toEqual([])
  await app.read('Lee')
  expect(files()).toEqual([print('dog')])
  app.cache.setAccount('somebody@else')
  expect(files()).toEqual([])
})

it('are in memory only without an OS vault, and nothing readable is on the disk', async () => {
  id.linked = false
  puts('Sam', 'sam')
  codec = osVault('me', { protected: false })
  const app = start()
  await app.list()
  await app.groups.call('groups.info', { groupId: group().groupId })
  await app.read('Sam')
  expect(await app.read('Sam')).toEqual({ data: base64('sam') })
  expect(app.asked.filter((one) => one.op === 'groups.picture.read')).toHaveLength(1)
  expect(files()).toEqual([])
})

it('that do not have the bytes their row names are not shown or kept', async () => {
  id.linked = false
  puts('Sam', 'sam')
  world.state.bytes[`picture/${group().groupId}/${print('sam')}`] = base64('cat')
  const app = start()
  await app.list()
  await expect(app.read('Sam')).rejects.toMatchObject({ code: 'unavailable' })
  expect(files()).toEqual([])
})

it('never hold up a message: whatever else waits goes first', async () => {
  id.linked = false
  const people = ['Sam', 'Lee']
  people.forEach((who, i) => puts(who, ['cat', 'dog'][i]!))
  puts('Sam', 'sam', undefined, 'Birds')
  const app = start()
  await app.list()
  const { promise, resolve } = Promise.withResolvers<void>()
  app.hold((op) => (op === 'groups.info' ? promise : undefined))
  const from = app.asked.length
  const running = app.groups.call('groups.info', { groupId: group().groupId })
  const reading = [app.read('Sam'), app.read('Lee'), app.read('Sam', 'Birds')]
  await new Promise((done) => setTimeout(done, 5))
  const page = app.groups.call('groups.history', general())
  resolve()
  await Promise.all([running, page, ...reading])
  expect(app.asked.slice(from).map((one) => one.op)).toEqual(['groups.info', 'groups.history', 'groups.picture.read', 'groups.picture.read', 'groups.picture.read'])
})

it('mark whose they are the same on every device', () => {
  expect(markOf(ACCOUNT)).toBe('24ba86c73d0d8d906644c7d1870b82d89962a77e14d143e7927eeb28abf93859')
})

it('of a Mousse ID are in every Group by themselves, and in a new one', async () => {
  const app = start()
  await app.list()
  await app.quiet()
  expect([has('Jo'), has('Jo', 'Birds')]).toEqual([['jo', 'mine'], ['jo', 'mine']])
  expect(app.sets()[0]!.input.picture).toEqual({ data: base64('jo'), follows: MINE })
  world.addGroup({ name: 'Cooks', people: ['Lee', 'Jo'] })
  await app.list()
  await app.quiet()
  expect(has('Jo', 'Cooks')).toEqual(['jo', 'mine'])
  // The next start has nothing to do.
  await app.stop()
  const again = start()
  await again.list()
  await again.quiet()
  expect(again.sets()).toEqual([])
})

it('of a Mousse ID change in every Group with it, but not where another one was chosen', async () => {
  puts('Jo', 'cat')
  puts('Jo', 'jo', MINE, 'Birds')
  const app = start()
  // Nobody has used Groups since the start.
  await app.quiet()
  expect(app.asked).toEqual([])
  await app.list()
  await app.quiet()
  expect(app.sets()).toEqual([])
  id = { ...id, picture: 'jo-2', revision: 2 }
  app.say({ ev: 'plus.profile', ...profile() })
  await app.quiet()
  expect([has('Jo'), has('Jo', 'Birds')]).toEqual([['cat'], ['jo-2', 'mine']])
})

it('of a Mousse ID that changes while the Groups are being looked at change in all of them', async () => {
  puts('Jo', 'jo', MINE)
  puts('Jo', 'jo', MINE, 'Birds')
  const app = start()
  app.hold((op, input) => {
    if (op !== 'groups.info' || input.groupId !== group('Birds').groupId || id.revision === 2) return undefined
    id = { ...id, picture: 'jo-2', revision: 2 }
    app.say({ ev: 'plus.profile', ...profile() })
    return undefined
  })
  await app.list()
  await app.quiet()
  expect([has('Jo'), has('Jo', 'Birds')]).toEqual([['jo-2', 'mine'], ['jo-2', 'mine']])
})

it('that follow another Mousse ID are left alone', async () => {
  const other = markOf('f'.repeat(32))
  puts('Jo', 'dog', other)
  const app = start()
  await app.list()
  await app.quiet()
  expect(has('Jo')).toEqual(['dog', other])
})

it('are none for a Mousse ID that chose none, and the one that followed it goes', async () => {
  id.picture = 'lilac'
  puts('Jo', 'jo', MINE)
  const app = start()
  await app.list()
  await app.quiet()
  expect([has('Jo'), has('Jo', 'Birds')]).toEqual([[undefined], [undefined]])
  expect(app.sets()).toHaveLength(1)
  expect(await app.pictures.main()).toEqual({ mark: null })
})

it('go by what Mousse ID says after the Group was read, and what somebody chose meanwhile stays', async () => {
  puts('Jo', 'jo-2', MINE, 'Birds')
  const app = start()
  // Birds has the new picture from another device already. This one still knows the old.
  let late = false
  app.hold((op) => {
    if (op !== 'groups.features' || late) return undefined
    late = true
    id = { ...id, picture: 'jo-2', revision: 2 }
    app.say({ ev: 'plus.profile', ...profile() })
    // Chosen on the phone while this device is about to put the main one there.
    puts('Jo', 'cat')
    return undefined
  })
  await app.list()
  await app.quiet()
  expect(late).toBe(true)
  expect([has('Jo'), has('Jo', 'Birds')]).toEqual([['cat'], ['jo-2', 'mine']])
  expect(app.sets().filter((one) => one.input.groupId === group('Birds').groupId)).toEqual([])
})

it.each([
  ['nobody is signed in', () => void (id.linked = false), 'account'],
  ['Mousse ID can’t be reached', () => void (id.away = true), 'network']
])('stay as they are while %s, and follow once that is over', async (_when, happens, back) => {
  happens()
  puts('Jo', 'dog', MINE)
  const app = start()
  await app.list()
  await app.quiet()
  expect(app.sets()).toEqual([])
  id = { ...id, linked: true, away: false }
  if (back === 'account') app.signIn()
  else app.pictures.wake()
  await app.quiet()
  expect(has('Jo')).toEqual(['jo', 'mine'])
})

it('are not put on a server or asked of a client from before them, and nothing is asked again and again', async () => {
  group().old = true
  group('Birds').oldFeatures = true
  const app = start()
  await app.list()
  await app.quiet()
  const count = app.asked.length
  await new Promise((resolve) => setTimeout(resolve, 60))
  expect(app.asked.length).toBe(count)
  expect(app.sets()).toEqual([])
  await app.stop()
  const older = start({ capabilities: ['groups.list', 'groups.info', 'groups.channels.info', 'groups.open', 'groups.send'] })
  await older.list()
  await older.quiet()
  expect(older.asked.map((one) => one.op).filter((op) => op !== 'hello')).toEqual(['groups.list'])
  await expect(older.pictures.main()).rejects.toMatchObject({ code: 'unsupported' })
})

it('are what this person presses, also when the Group changes at that moment', async () => {
  const app = start()
  await app.list()
  await app.quiet()
  const groupId = group().groupId
  let changes = 2
  app.hold((op) => {
    if (op === 'groups.picture.set' && changes-- > 0) puts('Lee', changes ? 'dog' : 'cat')
    return undefined
  })
  const chosen = await app.pictures.choose({ groupId, picture: { data: base64('cat') } })
  expect(chosen).toEqual({ revision: String(group().revision), picture: print('cat') })
  expect(has('Jo')).toEqual(['cat'])
  expect(await app.pictures.main()).toEqual({ mark: MINE, data: base64('jo') })
  await app.pictures.choose({ groupId, picture: 'main' })
  expect(has('Jo')).toEqual(['jo', 'mine'])
  await app.pictures.choose({ groupId, picture: 'none' })
  expect(has('Jo')).toEqual([undefined])
  // A picture of one's own is there at once, without asking the Group for it.
  await app.pictures.choose({ groupId, picture: { data: base64('cat') } })
  await app.read('Jo')
  expect(app.asked.map((one) => one.op)).not.toContain('groups.picture.read')
})

it('say why they were not changed', async () => {
  const app = start()
  await app.list()
  await app.quiet()
  const groupId = group().groupId
  app.hold((op) => (op === 'groups.picture.set' ? 'limit' : undefined))
  await expect(app.pictures.choose({ groupId, picture: { data: base64('cat') } })).rejects.toMatchObject({ code: 'limit' })
  app.hold()
  id.away = true
  await expect(app.pictures.choose({ groupId, picture: 'main' })).rejects.toMatchObject({ code: 'unreachable' })
  expect(has('Jo')).toEqual(['jo', 'mine'])
})

it('are given to a window of this computer only, and are asked for in one way', async () => {
  puts('Sam', 'sam')
  const app = start()
  await app.list()
  const domains = new DomainHandlerRegistry()
  registerGroupWatch(domains, async () => app.groups)
  const ask = (method: string, input: unknown, connection: Partial<DomainConnectionContext> = {}, more: Partial<HandlerContext> = {}) =>
    domains.dispatch({
      connection: { id: 'w', clientType: 'gui', capabilities: new Set([CHAT_CAPABILITY]), binding: { profileId: 'p', epoch: 1 }, emitConnectionEvent: async () => undefined, ...connection },
      ...more
    } as HandlerContext, method, input as never)
  const sam = { groupId: group().groupId, memberId: idOf('Sam'), picture: print('sam') }
  await expect(ask('groups.pictures.read', sam)).resolves.toEqual({ data: base64('sam') })
  for (const refused of [ask('groups.pictures.read', sam, { clientType: 'cli' as never }), ask('groups.pictures.choose', { groupId: sam.groupId, picture: 'none' }, { bridgeCaller: {} as never }), ask('groups.pictures.main', {}, {}, { routedAgent: {} as never })])
    await expect(refused).rejects.toMatchObject({ code: 'access_denied' })
  const large = Buffer.alloc(100 * 1024 + 3).toString('base64')
  for (const [method, wrong] of [
    ['read', { ...sam, picture: 'x' }], ['read', { ...sam, more: 1 }], ['main', { more: 1 }],
    ...['mine', { data: '' }, { data: 'a b' }, { data: large }, { data: base64('cat'), follows: MINE }].map((picture) => ['choose', { groupId: sam.groupId, picture }])
  ] as [string, unknown][])
    await expect(ask('groups.pictures.' + method, wrong), JSON.stringify(wrong).slice(0, 80)).rejects.toMatchObject({ code: 'invalid_params' })
})
