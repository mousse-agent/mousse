import { EventEmitter } from 'node:events'
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough, Writable } from 'node:stream'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

// What the disk does: `synced` is every file written through to it, before it took its name.
const disk = vi.hoisted(() => ({ full: false, stuck: false, steps: [] as string[] }))
vi.mock('node:fs', async (original) => {
  const real = await original<typeof import('node:fs')>()
  const ours = (path: unknown) => String(path).includes('unsent')
  return {
    ...real,
    openSync: ((path: string, ...rest: [never]) => {
      if (disk.full && ours(path) && path.endsWith('.tmp')) throw Object.assign(new Error('full'), { code: 'ENOSPC' })
      return real.openSync(path, ...rest)
    }) as typeof real.openSync,
    fsyncSync: (fd: number) => (disk.steps.push('sync'), real.fsyncSync(fd)),
    renameSync: ((from: string, to: string) => (disk.steps.push('rename'), real.renameSync(from, to))) as typeof real.renameSync,
    rmSync: ((path: string, options: never) => {
      if (disk.stuck && ours(path) && path.endsWith('.sealed')) throw Object.assign(new Error('held'), { code: 'EBUSY' })
      real.rmSync(path, options)
    }) as typeof real.rmSync
  }
})
import { GroupService } from '../../../src/mms/groups/GroupService'
import { registerGroupWatch } from '../../../src/mms/groups/registerMethods'
import { UnsentMessages } from '../../../src/mms/groups/unsentMessages'
import { jsonFrame } from '../../../src/mms/netEngine/helper/appChannel'
import { DomainHandlerRegistry, type DomainConnectionContext } from '../../../src/mms/protocol/domainRegistry'
import type { HandlerContext } from '../../../src/mms/protocol/handlers'
import { CHAT_CAPABILITY } from '../../../src/shared/chats'
import { GROUP_UNSENT_METHODS, type GroupReceipt, type GroupUnsentCalls, type GroupUnsentMethod, type KeptGroupSend } from '../../../src/shared/groups'
import { osVault } from './sealedFolder'
import { wireMessage, wirePage } from '../../fixtures/groups/messages'

// What decides whether a message is kept, shown and sent again:
// - when Mousse stops: before the server has it, after it has it but before its answer, after the answer
// - who asks: the account it was written under, another one, none, one not known yet; the profile; the window that has it
// - where to: the enrollment (`groupId`) and channel it was written for, whether they were listed again
// - the disk and the vault: working, full, a file that can't be deleted, no vault, a locked one, a damaged file
const hex = (n: number) => n.toString(16).padStart(32, '0')
const G = hex(0xa1), GENERAL = hex(0xc1), DESIGN = hex(0xc2), ME = hex(0xe1)
const MINA = 'a'.repeat(32), SAM = 'b'.repeat(32)
const text = (n: number) => `Meet at ${n} by the harbour`
const request = (n: number, channelId = GENERAL): KeptGroupSend => ({
  groupId: G, channelId, clientMessageId: hex(n), createdAt: 1_790_000_000_000 + n, text: text(n), mentions: []
})
const message = (n: number, owner = MINA, channelId = GENERAL) => ({
  input: request(n, channelId), owner, myMemberId: ME, groupName: 'Atlas', channelName: 'general', after: '4'
})
const refused = (code: string) => expect.objectContaining({ code })
const codeOf = (run: () => unknown) => {
  try {
    run()
  } catch (error) {
    return (error as { code?: string }).code
  }
}

let home: string
let vault: ReturnType<typeof osVault>, state: { protected: boolean }
let owner: string | undefined
let now: number
const folder = () => join(home, 'unsent')
const kept = (profile = 'p', codec = () => vault as never) => new UnsentMessages(folder(), profile, () => owner, codec, () => now)
const files = () => readdirSync(folder()).filter((name) => name.endsWith('.sealed'))
const ids = (store: UnsentMessages, window = 'w', whose = MINA) => store.list(whose, window).messages.map((m) => m.input.clientMessageId)

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'unsent-'))
  state = { protected: true }
  vault = osVault('me', state)
  owner = MINA
  now = 1_790_000_000_000
  disk.full = disk.stuck = false
  disk.steps = []
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})
afterEach(() => {
  vi.restoreAllMocks()
  rmSync(home, { recursive: true, force: true })
})

it('gives back the very same requests after a restart, in the order they were written', () => {
  const store = kept()
  for (const n of [3, 1, 2]) store.save(message(n), 'w')
  const { messages, unreadable } = kept().list(MINA, 'w')
  expect(messages.map((m) => m.input)).toEqual([request(3), request(1), request(2)])
  expect(messages[0]).toEqual({
    input: request(3), myMemberId: ME, groupName: 'Atlas', channelName: 'general', after: '4', state: 'queued', maybe: false, order: messages[0]!.order
  })
  expect(unreadable).toEqual([])
})

it('is on the disk itself before it says so, and only as the OS vault encrypted it', () => {
  kept().save(message(1), 'w')
  expect(disk.steps.slice(0, 2)).toEqual(['sync', 'rename'])
  for (const name of readdirSync(folder())) {
    const bytes = readFileSync(join(folder(), name)).toString('latin1')
    for (const secret of ['harbour', 'Atlas', G, GENERAL, ME, MINA]) expect(bytes + name).not.toContain(secret)
  }
})

it('says nothing of a message in the logs, whatever goes wrong', () => {
  const said = vi.mocked(console.warn)
  disk.full = true
  expect(codeOf(() => kept().save(message(1), 'w'))).toBe('storage_unavailable')
  disk.full = false
  const store = kept()
  store.save(message(1), 'w')
  disk.stuck = true
  store.confirmed(G, GENERAL, hex(1))
  state.protected = false
  kept().list(MINA, 'w')
  expect(said).toHaveBeenCalledTimes(3)
  expect(JSON.stringify(said.mock.calls)).not.toMatch(new RegExp(['harbour', 'Atlas', G, hex(1), MINA].join('|')))
})

it.each([
  ['there is no vault', () => void (state.protected = false), 'unprotected'],
  ['the vault does not encrypt', () => void (vault.encrypt = () => null), 'storage_unavailable'],
  ['the disk is full', () => void (disk.full = true), 'storage_unavailable']
])('refuses to keep a message, and leaves nothing of it, when %s', (_what, breaks, code) => {
  breaks()
  const store = kept()
  expect(codeOf(() => store.save(message(1), 'w'))).toBe(code)
  expect(ids(store)).toEqual([])
  let left: string[] = []
  try {
    left = readdirSync(folder())
  } catch {
    // Never made.
  }
  expect(left).toEqual([])
})

it('tells only the account it was written under, and keeps it for that one', () => {
  const store = kept()
  store.save(message(1), 'w')
  owner = SAM
  expect(store.list(SAM, 'w')).toEqual({ messages: [], unreadable: [] })
  // The window did not hear of the change yet, or still has the message.
  expect(codeOf(() => store.list(MINA, 'w'))).toBe('stale_revision')
  expect(codeOf(() => store.save(message(2), 'w'))).toBe('stale_revision')
  for (const act of [() => store.request(hex(1), 'w'), () => store.remove(hex(1), 'w'), () => store.mark(hex(1), 'failed', true, 'w')])
    expect(codeOf(act)).toBe('stale_revision')
  expect(store.still(hex(1), 'w')).toBe(false)
  owner = undefined
  expect(codeOf(() => store.list(MINA, 'w'))).toBe('unavailable')
  owner = 'local'
  expect(kept().list('local', 'w').messages).toEqual([])
  owner = MINA
  expect(ids(kept())).toEqual([hex(1)])
})

it('does not open a file of another profile, or one that was damaged or renamed, and deletes none', () => {
  kept().save(message(1), 'w')
  expect(kept('other').list(MINA, 'w')).toEqual({ messages: [], unreadable: [hex(1)] })
  const path = join(folder(), files()[0]!)
  const whole = readFileSync(path)
  writeFileSync(join(folder(), hex(2) + '.sealed'), whole)
  // The vault itself may not notice a damaged text.
  const plain = vault.decrypt(whole)!
  writeFileSync(path, vault.encrypt(plain.replace('harbour', 'station')))
  expect(kept().list(MINA, 'w')).toEqual({ messages: [], unreadable: expect.arrayContaining([hex(1), hex(2)]) })
  expect(files()).toHaveLength(2)
  writeFileSync(path, whole)
  expect(ids(kept())).toEqual([hex(1)])
})

it('waits for a locked vault, and goes on once it opens', () => {
  kept().save(message(1), 'w')
  state.protected = false
  const store = kept()
  expect(store.list(MINA, 'w')).toEqual({ messages: [], unreadable: [hex(1)] })
  expect(codeOf(() => store.request(hex(1), 'w'))).toBe('storage_unavailable')
  state.protected = true
  expect(ids(store)).toEqual([hex(1)])
})

it('says that it can not read the folder, rather than that nothing waits', () => {
  kept().save(message(1), 'w')
  if (process.platform === 'win32' || process.getuid?.() === 0) return
  chmodSync(folder(), 0)
  try {
    expect(codeOf(() => kept().list(MINA, 'w'))).toBe('storage_unavailable')
  } finally {
    chmodSync(folder(), 0o700)
  }
})

it('takes the same save again when its answer was lost, and never another request under its ID', () => {
  const store = kept()
  const first = store.save(message(1), 'w')
  expect(store.save(message(1), 'w')).toEqual(first)
  for (const other of [{ text: 'Another' }, { createdAt: 5 }, { channelId: DESIGN }, { mentions: [hex(7)] }])
    expect(codeOf(() => store.save({ ...message(1), input: { ...request(1), ...other } }, 'w'))).toBe('id_conflict')
  expect(kept().list(MINA, 'w').messages.map((m) => m.input)).toEqual([request(1)])
})

it('keeps every message an account wrote, far above the old limit of 100', () => {
  const store = kept()
  for (let n = 1; n <= 250; n++) store.save(message(n), 'w')
  expect(kept().list(MINA, 'w2').messages).toHaveLength(250)
})

it('remembers what was given up, and its new place once it is sent again', () => {
  const store = kept()
  for (const n of [1, 2]) store.save(message(n), 'w')
  store.mark(hex(1), 'failed', true, 'w')
  expect(kept().list(MINA, 'w').messages.map((m) => [m.input.clientMessageId, m.state, m.maybe])).toEqual([
    [hex(1), 'failed', true],
    [hex(2), 'queued', false]
  ])
  store.mark(hex(1), 'queued', false, 'w')
  expect(kept().list(MINA, 'w').messages.map((m) => [m.input.clientMessageId, m.state, m.maybe])).toEqual([
    [hex(2), 'queued', false],
    [hex(1), 'queued', true]
  ])
})

it('gives a message to one window at a time', () => {
  const store = kept()
  store.save(message(1), 'one')
  expect(ids(store, 'two')).toEqual([])
  for (const act of [() => store.request(hex(1), 'two'), () => store.remove(hex(1), 'two')]) expect(codeOf(act)).toBe('not_found')
  expect(store.release('one')).toBe(true)
  expect(ids(store, 'two')).toEqual([hex(1)])
  // The first one is back, and still thinks it has it.
  expect(codeOf(() => store.request(hex(1), 'one'))).toBe('not_found')
  store.mark(hex(1), 'failed', false, 'two')
  expect(store.release('two')).toBe(false)
})

it('sends the messages of a channel in their order, whichever window has them and however long it takes', () => {
  let store = kept()
  store.save(message(1), 'one')
  store.save(message(2), 'two')
  store.save(message(3, MINA, DESIGN), 'two')
  store.save({ ...message(4), myMemberId: hex(0xe2) }, 'two')
  const second = () => codeOf(() => store.request(hex(2), 'two'))
  expect(second()).toBe('busy')
  // Another channel, and another membership in this one, wait for nothing.
  expect(store.request(hex(3), 'two')).toEqual(request(3, DESIGN))
  expect(store.request(hex(4), 'two')).toEqual(request(4))
  now += 10 * 60_000
  expect(second()).toBe('busy')
  // Nor does a restart let it pass, before any window asked for the first.
  store = kept()
  store.release('one')
  store.save(message(2), 'two')
  expect(second()).toBe('busy')
  // Its window closed: the other one has both now.
  expect(ids(store, 'two').slice(0, 2)).toEqual([hex(1), hex(2)])
  expect(store.request(hex(1), 'two')).toEqual(request(1))
  store.mark(hex(1), 'failed', true, 'two')
  expect(second()).toBeUndefined()
  // Sent again it is the newest.
  store.mark(hex(1), 'queued', true, 'two')
  expect(second()).toBeUndefined()
  expect(codeOf(() => store.request(hex(1), 'two'))).toBe('busy')
  store.remove(hex(2), 'two')
  expect(codeOf(() => store.request(hex(1), 'two'))).toBeUndefined()
})

it('sends nothing that was given up before its owner has it sent again', () => {
  const store = kept()
  store.save(message(1), 'w')
  store.mark(hex(1), 'failed', false, 'w')
  expect(codeOf(() => store.request(hex(1), 'w'))).toBe('held')
  expect(store.still(hex(1), 'w')).toBe(false)
  disk.full = true
  expect(codeOf(() => store.mark(hex(1), 'queued', false, 'w'))).toBe('storage_unavailable')
  expect(codeOf(() => store.request(hex(1), 'w'))).toBe('held')
  disk.full = false
  store.mark(hex(1), 'queued', false, 'w')
  expect(store.request(hex(1), 'w')).toEqual(request(1))
})

it('keeps a message waiting that the Group’s server is too old for, and does not say that it may have arrived', () => {
  const store = kept()
  store.save(message(1), 'w')
  store.answered(hex(1), 'server_update_required')
  expect(store.request(hex(1), 'w')).toEqual(request(1))
  expect(kept().list(MINA, 'w').messages.map((m) => m.state)).toEqual(['queued'])
  store.answered(hex(1), 'access_denied')
  expect(store.list(MINA, 'w').messages).toMatchObject([{ state: 'failed', maybe: false }])
})

it('keeps a message waiting that Mousse is too old for, and does not say that it may have arrived', () => {
  const store = kept()
  store.save(message(1), 'w')
  store.answered(hex(1), 'update_required')
  expect(store.request(hex(1), 'w')).toEqual(request(1))
  expect(kept().list(MINA, 'w').messages.map((m) => m.state)).toEqual(['queued'])
  store.answered(hex(1), 'access_denied')
  expect(store.list(MINA, 'w').messages).toMatchObject([{ state: 'failed', maybe: false }])
})

it('gives a message up here also when the disk does not take that, and says so until it does', () => {
  const store = kept()
  store.save(message(1), 'w')
  disk.full = true
  store.answered(hex(1), 'access_denied')
  expect(codeOf(() => store.request(hex(1), 'w'))).toBe('held')
  expect(codeOf(() => store.mark(hex(1), 'failed', false, 'w'))).toBe('storage_unavailable')
  disk.full = false
  store.mark(hex(1), 'failed', false, 'w')
  expect(kept().list(MINA, 'w').messages.map((m) => m.state)).toEqual(['failed'])
})

it('tells the next window of a refusal that the disk did not take, until that one has it kept', () => {
  const store = kept()
  store.save(message(1), 'one')
  disk.full = true
  store.answered(hex(1), 'access_denied')
  // Another window is told to look.
  expect(store.release('one')).toBe(true)
  const told = () => store.list(MINA, 'two').messages.map((m) => [m.state, m.unwritten])
  expect(told()).toEqual([['failed', true]])
  expect(codeOf(() => store.mark(hex(1), 'failed', false, 'two'))).toBe('storage_unavailable')
  expect(told()).toEqual([['failed', true]])
  disk.full = false
  store.mark(hex(1), 'failed', false, 'two')
  expect(told()).toEqual([['failed', undefined]])
  expect(store.release('two')).toBe(false)
  expect(kept().list(MINA, 'three').messages.map((m) => [m.state, 'unwritten' in m])).toEqual([['failed', false]])
})

it('forgets a removed message only when it is gone from the disk', () => {
  const store = kept()
  store.save(message(1), 'w')
  disk.stuck = true
  expect(codeOf(() => store.remove(hex(1), 'w'))).toBe('storage_unavailable')
  expect(ids(store)).toEqual([hex(1)])
  disk.stuck = false
  store.remove(hex(1), 'w')
  expect(store.still(hex(1), 'w')).toBe(false)
  expect(files()).toEqual([])
  expect(ids(kept())).toEqual([])
})

it('settles a message only for its own Group and channel', () => {
  const store = kept()
  store.save(message(1), 'w')
  store.confirmed(G, DESIGN, hex(1))
  store.confirmed(hex(0xa2), GENERAL, hex(1))
  expect(ids(store)).toEqual([hex(1)])
  store.confirmed(G, GENERAL, hex(1))
  expect(ids(store)).toEqual([])
  expect(files()).toEqual([])
})

/** The Group's client as `GroupService` starts it, and a server that has what reached it. `way`: what gets lost. */
function service() {
  const server = { has: [] as KeptGroupSend[], way: 'good' as 'good' | 'answer' | 'request' | 'access_denied' | 'id_conflict', names: false, asked: 0 }
  const changed = vi.fn()
  const group = { groupId: G, name: 'Atlas', revision: '1', myMemberId: ME, role: 'owner', membersCanAddChannels: true, membersCanInvite: true, channels: [{ channelId: GENERAL, name: 'general', isGeneral: true, unread: 0, unreadReplies: 0 }] }
  const spawn = () => {
    const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stdin: undefined as never as Writable, kill: vi.fn(() => queueMicrotask(() => child.emit('close'))) })
    child.stdin = new Writable({
      write(bytes: Buffer, _encoding, done) {
        const { id, op, input } = JSON.parse(bytes.subarray(5).toString())
        done()
        const out = (value: object) => queueMicrotask(() => child.stdout.emit('data', Buffer.from(jsonFrame({ re: id, ...value }))))
        if (op === 'hello') return out({ result: { version: input.version, capabilities: ['groups.list', 'groups.info', 'groups.channels.info', 'groups.open', 'groups.send', 'groups.send.recoverable'] } })
        if (op === 'groups.list') return out({ result: { groups: [group] } })
        const sequence = (one: KeptGroupSend) => String(server.has.indexOf(one) + 1)
        if (op === 'groups.open')
          return out({ result: wirePage(input, server.has.map((one) => wireMessage({ messageId: hex(0xf00 + one.createdAt % 1000), sequence: sequence(one), memberId: ME, text: one.text, ...(input.clientMessageIds?.includes(one.clientMessageId) ? { clientMessageId: one.clientMessageId } : {}) }))) })
        if (op !== 'groups.send') return out({ error: 'unknown_operation' })
        server.asked++
        if (server.way === 'request') return out({ error: 'unavailable' })
        if (server.way !== 'good' && server.way !== 'answer') return out({ error: server.way })
        let one = server.has.find((m) => m.clientMessageId === input.clientMessageId)
        if (!one) server.has.push((one = input))
        if (server.way === 'answer') return out({ error: 'unavailable' })
        out({ result: { groupId: input.groupId, channelId: input.channelId, clientMessageId: input.clientMessageId, messageId: hex(0xf00 + one!.createdAt % 1000), sequence: sequence(one!), created: one!.createdAt, committed: one!.createdAt } })
      }
    })
    return child as never
  }
  /** One run of Mousse. What it has in memory ends with it. */
  const start = () => {
    const groups = new GroupService('p', home, changed, spawn, () => true, () => true)
    groups.unsent = kept()
    const domains = new DomainHandlerRegistry()
    registerGroupWatch(domains, async () => groups)
    const window = (id: string, more: Partial<DomainConnectionContext> = {}) => {
      const closed = new AbortController()
      const context = {
        connection: { id, clientType: 'gui', capabilities: new Set([CHAT_CAPABILITY]), binding: { profileId: 'p', epoch: 1 }, lifetime: closed.signal, emitConnectionEvent: async () => undefined, ...more }
      } as never as HandlerContext
      const ask = <M extends GroupUnsentMethod>(method: M, input: GroupUnsentCalls[M][0]) => domains.dispatch(context, method, input) as Promise<GroupUnsentCalls[M][1]>
      return { ask, context, list: () => groups.call('groups.list', {}, closed.signal), close: () => closed.abort(), save: (n: number) => ask('groups.unsent.save', message(n)), waiting: async () => (await ask('groups.unsent.list', { owner: MINA })).messages.map((m) => m.input), send: (n: number): Promise<GroupReceipt> => ask('groups.unsent.send', { clientMessageId: hex(n) }) }
    }
    return { groups, window, domains, stop: () => groups.close() }
  }
  return { server, start, changed }
}

it.each([['before the server has it', 'request' as const], ['after the server has it, before its answer', 'answer' as const]])(
  'sends the message once, unchanged, when Mousse stops %s',
  async (_when, way) => {
    const { server, start } = service()
    let run = start()
    let window = run.window('w')
    await window.list()
    const original = { ...request(1), mentions: [hex(7), hex(8)] }
    await window.ask('groups.unsent.save', { ...message(1), input: original })
    server.way = way
    await expect(window.send(1)).rejects.toEqual(refused('unavailable'))
    await run.stop()

    server.way = 'good'
    run = start()
    window = run.window('w')
    expect(await window.waiting()).toEqual([original])
    // Access is confirmed anew first.
    await expect(window.send(1)).rejects.toEqual(refused('unavailable'))
    await window.list()
    expect(await window.send(1)).toEqual({ groupId: G, channelId: GENERAL, clientMessageId: hex(1), messageId: hex(0xf01), sequence: '1', created: original.createdAt, committed: original.createdAt })
    expect(server.has).toEqual([original])
    expect(files()).toEqual([])
    expect(await window.waiting()).toEqual([])
    await run.stop()
  }
)

it.each([
  ['access_denied', false, false],
  ['access_denied', true, true],
  ['id_conflict', false, true]
] as const)('holds a message its server answered with %s, also when Mousse stops before the window hears of it (an answer lost before: %s)', async (code, lost, maybe) => {
  const { server, start } = service()
  let run = start()
  let window = run.window('w')
  await window.list()
  await window.save(1)
  if (lost) {
    server.way = 'request'
    await expect(window.send(1)).rejects.toEqual(refused('unavailable'))
  }
  server.way = code
  await expect(window.send(1)).rejects.toEqual(refused(code))
  await run.stop()
  server.way = 'good'
  run = start()
  window = run.window('w')
  await window.list()
  const { messages } = await window.ask('groups.unsent.list', { owner: MINA })
  expect(messages).toEqual([expect.objectContaining({ input: request(1), state: 'failed', maybe })])
  await expect(window.send(1)).rejects.toEqual(refused('held'))
  expect(server.has).toEqual([])
  await window.ask('groups.unsent.mark', { clientMessageId: hex(1), state: 'queued', maybe })
  await window.send(1)
  expect(server.has).toEqual([request(1)])
  await run.stop()
})

it('settles a message the client matched in the history, and not one it only shows', async () => {
  const { server, start } = service()
  const run = start()
  const window = run.window('w')
  await window.list()
  await window.save(1)
  server.way = 'answer'
  await expect(window.send(1)).rejects.toEqual(refused('unavailable'))
  await run.groups.call('groups.open', { groupId: G, channelId: GENERAL })
  expect(files()).toHaveLength(1)
  await run.groups.call('groups.open', { groupId: G, channelId: GENERAL, clientMessageIds: [hex(1)] })
  expect(files()).toEqual([])
  await run.stop()
})

it('sends nothing any more that was removed, or whose account left, while it waited for its turn', async () => {
  const { server, start } = service()
  const run = start()
  const window = run.window('w')
  await window.list()
  for (const n of [1, 2]) await window.save(n)
  let open = () => {}
  const wait = new Promise<void>((resolve) => (open = resolve))
  let shut = true
  run.groups.setGate(() => (shut ? wait : undefined))
  const removed = window.send(1)
  void removed.catch(() => {})
  await window.ask('groups.unsent.remove', { clientMessageId: hex(1) })
  const left = window.send(2)
  void left.catch(() => {})
  await new Promise(setImmediate)
  owner = SAM
  shut = false
  open()
  await expect(removed).rejects.toEqual(refused('withdrawn'))
  await expect(left).rejects.toEqual(refused('withdrawn'))
  expect(server.asked).toBe(0)
  owner = MINA
  expect(await window.waiting()).toEqual([request(2)])
  await run.stop()
})

it('hands the messages of a closed window to another one, and says so', async () => {
  const { start, changed } = service()
  const run = start()
  const [one, two] = [run.window('one'), run.window('two')]
  await one.save(1)
  expect(await two.waiting()).toEqual([])
  changed.mockClear()
  one.close()
  expect(changed).toHaveBeenCalledWith('list')
  expect(await two.waiting()).toEqual([request(1)])
  await run.stop()
})

it('leaves nothing with a window that closed while its call came in', async () => {
  const run = service().start()
  const two = run.window('two')
  await two.save(99)
  // The call has looked at the connection once by then, and not yet a second time or just so.
  for (let ticks = 0; ticks < 12; ticks++) {
    const one = run.window('one')
    const save = one.save(ticks + 1).catch(() => {})
    const closing = (async () => {
      for (let n = 0; n < ticks; n++) await null
      one.close()
    })()
    await Promise.all([save, closing])
    expect((await two.waiting()).length, `closed after ${ticks} ticks`).toBe(files().length)
  }
  // The same connection is watched again after that.
  const again = run.window('one')
  await again.save(20)
  again.close()
  expect(await two.waiting()).toContainEqual(request(20))
  await run.stop()
})

it('is for a local window alone, takes exact requests, and hides their words from the logs', async () => {
  const { start } = service()
  const run = start()
  const inputs: { [M in GroupUnsentMethod]: GroupUnsentCalls[M][0] } = {
    'groups.unsent.save': message(1),
    'groups.unsent.list': { owner: MINA },
    'groups.unsent.send': { clientMessageId: hex(1) },
    'groups.unsent.mark': { clientMessageId: hex(1), state: 'failed', maybe: true },
    'groups.unsent.remove': { clientMessageId: hex(1) }
  }
  const strangers = [run.window('x', { clientType: 'bridge' }), run.window('x', { clientType: 'cli' as never }), run.window('x', { bridgeCaller: {} as never })].map(({ context }) => context)
  strangers.push({ ...run.window('x').context, routedAgent: true } as never)
  for (const method of GROUP_UNSENT_METHODS) {
    for (const context of strangers) await expect(run.domains.dispatch(context, method, inputs[method])).rejects.toEqual(refused('access_denied'))
    const { context } = run.window('w')
    for (const wrong of [{ ...inputs[method], more: 1 }, {}, null]) await expect(run.domains.dispatch(context, method, wrong)).rejects.toEqual(refused('invalid_params'))
  }
  const { context } = run.window('w')
  for (const wrong of [{ createdAt: 0 }, { createdAt: 1.5 }, { createdAt: undefined }, { clientMessageId: 'A'.repeat(32) }, { mentions: [hex(1), hex(1)] }, { text: ' ' }])
    await expect(run.domains.dispatch(context, 'groups.unsent.save', { ...message(1), input: { ...request(1), ...wrong } })).rejects.toEqual(refused('invalid_params'))
  expect(readdirSync(home)).toEqual([])
  await run.stop()
})
