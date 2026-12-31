import { EventEmitter } from 'node:events'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough, Writable } from 'node:stream'
import { afterEach, expect, it, vi } from 'vitest'
import { GroupService } from '../../../src/mms/groups/GroupService'
import { encodeCbor, type CborValue } from '../../../src/mms/groups/hosted/cbor'
import { ManagedHosted, UNREAD_GROUP_NAME } from '../../../src/mms/groups/hosted/ManagedHosted'
import { jsonFrame } from '../../../src/mms/netEngine/helper/appChannel'

/**
 * Groups of the account's other devices, against a client that does what mousse-spaces-client does at the pinned
 * commit: it lists a Space this device has no key for as `Group <first of its id>`, and `groups.info` with that row's
 * id saves a key first, then logs in, and answers under the id of the joined Group.
 *
 * Inputs: the server lets this device in, refuses it, or does not answer; another account signs in while a join is on
 * its way; the Space has a key here already (made here, asked for by an invitation) or was just left.
 */
type Req = { id: number; op: string; input: Record<string, unknown> }
const [A, B, C] = ['a1b2c3', 'b1b2c3', 'c1b2c3'].map((start) => start.padEnd(32, '0'))
const NAMES: Record<string, string> = { [A]: 'Design', [B]: 'Launch', [C]: 'Support' }
const found = (space: string) => space.slice(0, -1) + 'f'
const own = (space: string) => space.slice(0, -1) + 'e'
const DEVICE = '04' + '3'.repeat(128)
const ISSUER = '046b17d1f2e12c4247f8bce6e563a440f277037d812deb33a0f4a13945d898c2964fe342e2fe1a7f9b8ee7eb4a7c0f9e162bce33576b315ececbb6406837bf51f5'

const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
  vi.restoreAllMocks()
  for (const clean of cleanups.splice(0)) await clean()
})

function world(spaces = [A, B]) {
  const dir = mkdtempSync(join(tmpdir(), 'group-names-'))
  const w = {
    spaces,
    server: new Map<string, 'refuses' | 'down'>(),
    hold: undefined as Promise<void> | undefined,
    gen: 1,
    enrollment: true,
    // Plus's stream is not there, so MMS asks Plus itself each time a window lists the Groups.
    asks: false,
    seq: 0,
    requests: [] as Req[],
    keys: new Set<string>(),
    stored: [] as string[]
  }
  const placeholder = (s: string) => ({ groupId: found(s), spaceId: s, name: `Group ${s.slice(0, 6)}`, discovered: true, owned: true, epoch: 0, channels: [] })
  const summary = (s: string) => ({
    groupId: own(s), name: NAMES[s], revision: '1', myMemberId: '7'.repeat(32), role: 'member',
    membersCanAddChannels: true, membersCanInvite: true,
    channels: [{ channelId: '6'.repeat(32), name: 'general', isGeneral: true, unread: 0, unreadReplies: 0 }]
  })
  const pass = (s: string) => ({ ev: 'pass.needed', purpose: 'open', groupId: own(s), spaceId: s, devicePublicKey: DEVICE })
  async function answer({ op, input }: Req): Promise<{ events?: unknown[]; result?: unknown; error?: string }> {
    if (op === 'groups.issuers.set') return { result: { generation: input.generation } }
    if (op === 'groups.pass.supply') return { result: {} }
    if (op === 'groups.hosted.clear') {
      w.stored = []
      w.keys.clear()
      return { result: {} }
    }
    if (op === 'groups.hosted.sync') {
      const next = (input.spaces as { spaceId: string }[]).map((each) => each.spaceId)
      const pruned = w.stored.filter((s) => !next.includes(s) && !w.keys.has(s)).length
      w.stored = [...new Set([...next, ...w.stored.filter((s) => w.keys.has(s))])]
      return { result: { active: next.length, pruned } }
    }
    if (op === 'groups.list') {
      const mine = w.stored.filter((s) => w.keys.has(s))
      return {
        events: mine.map(pass),
        result: {
          groups: [
            ...mine.map((s) =>
              w.server.get(s) === 'down'
                ? { groupId: own(s), name: `Group ${s.slice(0, 6)}`, unreachable: 'unavailable', channels: [] }
                : w.server.get(s) === 'refuses' ? placeholder(s) : summary(s)
            ),
            ...w.stored.filter((s) => !w.keys.has(s)).map(placeholder)
          ]
        }
      }
    }
    if (op === 'groups.info') {
      const space = w.stored.find((s) => found(s) === input.groupId || own(s) === input.groupId)
      if (!space) return { error: 'access_denied' }
      w.keys.add(space)
      await w.hold
      const server = w.server.get(space)
      if (server) return { error: server === 'down' ? 'unavailable' : 'access_denied' }
      return { result: { ...summary(space), retentionDays: 0, members: [{ memberId: '7'.repeat(32), name: 'Mina', role: 'member' }], bots: [] } }
    }
    return { error: 'unsupported' }
  }
  class Child extends EventEmitter {
    stdout = new PassThrough()
    out = (value: unknown) => this.stdout.emit('data', Buffer.from(jsonFrame(value)))
    stdin = new Writable({
      write: (bytes: Buffer, _encoding, done) => {
        const req = JSON.parse(bytes.subarray(5).toString()) as Req
        w.requests.push(req)
        done()
        queueMicrotask(async () => {
          if (req.op === 'hello') return this.out({ re: req.id, result: { version: req.input.version, capabilities: CAPS } })
          const { events = [], result, error } = await answer(req)
          for (const event of events) this.out(event)
          this.out(error ? { re: req.id, error } : { re: req.id, result })
        })
      }
    })
    kill = () => this.emit('close')
  }
  const transport = {
    available: async () => true,
    linked: () => true,
    account: () => 'acc',
    linkGeneration: () => w.gen,
    post: async (route: string) => {
      if (route !== 'list') return { status: 404, body: encodeCbor(new Map([[1, 'not_found']])) }
      const items = w.enrollment ? w.spaces.map((s) => new Map<number, CborValue>([[1, Buffer.from(s, 'hex')], [2, 'active'], [3, 'owner']])) : []
      return { status: 200, body: encodeCbor(new Map<number, CborValue>([[1, items], ...(w.enrollment ? [[3, 1] as [number, CborValue]] : [])])) }
    }
  }
  const path = join(dir, 'managed.json')
  // Every name a window was ever given.
  const shown = new Set<string>()
  const list = async () => {
    const names = (await groups.call('groups.list', {})).groups.map((g) => g.name)
    for (const name of names) shown.add(name)
    return names
  }
  // As a window does: it reads its list again when it is told to.
  let reads = Promise.resolve()
  const told = vi.fn((reason: string) => {
    if (reason === 'list') reads = reads.then(async () => {
      if (w.asks) managed.requestSync()
      await list().catch(() => undefined)
    })
  })
  const groups = new GroupService('p', dir, told, () => new Child() as never, () => true, () => true)
  const managed = new ManagedHosted(path, transport as never, groups, dir, async () => ({ generation: 1, issuers: [ISSUER] }))
  /** Until nothing more is asked of the client. */
  const quiet = async () => {
    for (let last = -1; last !== w.requests.length; ) {
      last = w.requests.length
      await new Promise((resolve) => setTimeout(resolve, 15))
      await reads
    }
  }
  cleanups.push(async () => {
    managed.dispose()
    await groups.close()
    rmSync(dir, { recursive: true, force: true })
  })
  return Object.assign(w, {
    groups, managed, list, quiet, told, shown,
    journal: () => JSON.parse(readFileSync(path, 'utf8')) as { applied?: string[] },
    /** The Spaces a join was tried for, in order. */
    joins: () => w.requests.filter((r) => r.op === 'groups.info').map((r) => [A, B, C].find((s) => found(s) === r.input.groupId)),
    word: async () => {
      managed.heardFromPlus({ live: true, seq: ++w.seq })
      await quiet()
    }
  })
}
const CAPS = [
  'groups.list', 'groups.info', 'groups.channels.info', 'groups.open', 'groups.send', 'groups.join', 'groups.create',
  'groups.create.status', 'groups.pass.supply', 'groups.issuers.set', 'groups.hosted.sync', 'groups.hosted.clear'
]

it('shows the names of the Groups of another device without opening one, and never the id', async () => {
  const w = world()
  await w.list()
  await w.word()
  expect(await w.list()).toEqual(['Design', 'Launch'])
  // Read once each, and nothing was opened: that would mark messages as read.
  expect(w.joins()).toEqual([A, B])
  expect(w.requests.some((r) => r.op === 'groups.open')).toBe(false)
  // One made there later shows up the same way.
  w.spaces = [A, B, C]
  await w.word()
  expect(await w.list()).toEqual(['Design', 'Launch', 'Support'])
  expect([...w.shown].filter((name) => /[abc]1b2c3/.test(name))).toEqual([])
})

it('goes on after a refusal, and names a refused Group without its id', async () => {
  const w = world()
  w.server.set(A, 'refuses')
  await w.word()
  await w.list()
  await w.quiet()
  expect((await w.list()).sort()).toEqual([UNREAD_GROUP_NAME, 'Launch'])
  await w.quiet()
  // Listing again and again asks for nothing more.
  expect(w.joins()).toEqual([A, B])
  w.server.clear()
  await w.word()
  expect(await w.list()).toEqual(['Design', 'Launch'])
})

it('asks no other server while one does not answer, and goes on when Plus says something', async () => {
  const w = world()
  w.server.set(A, 'down')
  await w.word()
  await w.list()
  await w.quiet()
  expect(w.joins()).toEqual([A])
  expect(await w.list()).toEqual([UNREAD_GROUP_NAME, UNREAD_GROUP_NAME])
  // The one that failed goes last.
  await w.word()
  expect(w.joins()).toEqual([A, B, A])
  expect(await w.list()).toEqual([UNREAD_GROUP_NAME, 'Launch'])
})

it('goes on with the others when a window comes back, while Plus stays connected with nothing new to say', async () => {
  const w = world()
  w.server.set(A, 'down')
  await w.word()
  await w.list()
  await w.quiet()
  expect(w.joins()).toEqual([A])
  // What `groups.hosted.sync` of a window that comes back calls. Right away it asks nothing.
  await w.managed.syncShared()
  await w.quiet()
  expect(w.joins()).toEqual([A])
  const later = Date.now() + 61_000
  vi.spyOn(Date, 'now').mockImplementation(() => later)
  await w.managed.syncShared()
  await w.quiet()
  expect(w.joins()).toEqual([A, B, A])
  expect(await w.list()).toEqual([UNREAD_GROUP_NAME, 'Launch'])
})

it('tries a Group that refused this device again when a window comes back, and then shows its name', async () => {
  const w = world([A])
  w.server.set(A, 'refuses')
  await w.word()
  await w.list()
  await w.quiet()
  w.server.clear()
  w.told.mockClear()
  await w.managed.syncShared()
  await w.quiet()
  // Not right away, and the windows were told nothing.
  expect(w.joins()).toEqual([A])
  expect(w.told).not.toHaveBeenCalledWith('list')
  const later = Date.now() + 61_000
  vi.spyOn(Date, 'now').mockImplementation(() => later)
  w.shown.clear()
  await w.managed.syncShared()
  await w.quiet()
  // Read by the window itself, which was told to.
  expect([...w.shown]).toEqual(['Design'])
})

it('waits a minute after a slow pass too, and never starts it over while it runs', async () => {
  const w = world([A])
  let now = Date.now()
  vi.spyOn(Date, 'now').mockImplementation(() => now)
  w.server.set(A, 'refuses')
  let release!: () => void
  w.hold = new Promise((resolve) => (release = resolve))
  w.managed.heardFromPlus({ live: true, seq: ++w.seq })
  await vi.waitFor(() => expect(w.joins()).toEqual([A]))
  now += 61_000
  await w.managed.syncShared()
  release()
  await w.quiet()
  await w.managed.syncShared()
  await w.quiet()
  expect(w.joins()).toEqual([A])
  now += 61_000
  await w.managed.syncShared()
  await w.quiet()
  expect(w.joins()).toEqual([A, A])
})

it('does not ask over and over while a server is down and Plus can tell nothing', async () => {
  const w = world()
  w.asks = true
  w.server.set(A, 'down')
  w.server.set(B, 'refuses')
  // Never quiet while it goes round.
  w.managed.requestSync()
  await w.quiet()
  expect(w.joins()).toEqual([A])
  w.told('list')
  await w.quiet()
  expect(w.joins()).toEqual([A])
})

it('drops a name that comes in after another account signed in, and joins none of the Groups listed before', async () => {
  const w = world()
  let release!: () => void
  w.hold = new Promise((resolve) => (release = resolve))
  await w.managed.onLinkChanged(w.gen, true, 'account-a')
  await w.list()
  await vi.waitFor(() => expect(w.joins()).toEqual([A]))
  w.spaces = [C]
  w.gen++
  const switched = w.managed.onLinkChanged(w.gen, true, 'account-b')
  release()
  await switched
  w.shown.clear()
  await w.list()
  await w.quiet()
  expect(await w.list()).toEqual(['Support'])
  expect(w.joins()).toEqual([A, C])
  expect([...w.shown].filter((name) => name === 'Design' || name === 'Launch')).toEqual([])
})

it('joins nothing it only knows from before, until Plus lists it for this sign-in', async () => {
  const w = world([A])
  w.stored = [A, B]
  w.managed['write']({ v: 1, creations: {}, enrollment: true })
  expect(await w.list()).toEqual([UNREAD_GROUP_NAME, UNREAD_GROUP_NAME])
  await w.quiet()
  expect(w.joins()).toEqual([])
  await w.word()
  await w.quiet()
  expect(w.joins()).toEqual([A])
  expect(await w.list()).toEqual(['Design'])
})

it('joins nothing while Plus lets no new device in', async () => {
  const w = world()
  w.stored = [A]
  w.enrollment = false
  await w.list()
  await w.word()
  expect(await w.list()).toEqual([])
  expect(w.joins()).toEqual([])
})

it.each(['asked for by an invitation', 'made here', 'just left'] as const)('leaves a Group %s to the key it has', async (how) => {
  const w = world(how === 'just left' ? [A, B] : [A])
  if (how === 'made here') {
    const load = w.managed as unknown as { save(opId: string, creation: object): void }
    load.save('1'.repeat(32), { name: 'Design', displayName: 'Mina', state: 'reserved', devicePublicKey: DEVICE, spaceId: A })
  } else if (how === 'asked for by an invitation') {
    const supply = w.managed as unknown as { supplyAll(events: object[]): Promise<void> }
    await supply
      .supplyAll([{ ev: 'pass.needed', purpose: 'join', joinOpId: 'op', inviteId: '9'.repeat(32), spaceId: A, devicePublicKey: DEVICE }])
      .catch(() => undefined)
    // Also after a restart, when the approval comes.
    expect(w.journal().applied).toEqual([A])
  } else {
    await w.word()
    await w.list()
    await w.quiet()
    await w.list()
    w.managed.left(own(A))
    w.keys.delete(A)
    w.requests.length = 0
  }
  await w.word()
  await w.list()
  await w.quiet()
  expect(w.joins()).toEqual([])
  expect((await w.list()).at(how === 'just left' ? 1 : 0)).toBe(UNREAD_GROUP_NAME)
})
