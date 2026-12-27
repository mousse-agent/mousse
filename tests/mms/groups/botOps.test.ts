/**
 * What is left of a bot in a Group: its revocation, and the withdrawal of a request that waits. Personal bots act in no
 * Group (issue #4247), so everything else a window or a caller of an earlier version could ask is refused, whatever the
 * Group client offers: no bot is added, bound, approved, shown differently, given a tool, asked or posts there.
 */
import { EventEmitter } from 'node:events'
import { PassThrough, Writable } from 'node:stream'
import { describe, expect, it, vi } from 'vitest'
import { CHAT_CAPABILITY } from '../../../src/shared/chats'
import {
  GROUP_BOT_METHODS,
  GROUP_BOT_NOTES_METHODS,
  GROUP_CHAT_METHODS,
  GROUP_EDIT_METHODS
} from '../../../src/shared/groups'
import { PLATFORM_REQUEST_METHODS } from '../../../src/main/ipc/registerGuiIpc'
import { GroupService } from '../../../src/mms/groups/GroupService'
import {
  registerGroupBotNotes,
  registerGroupCapabilities,
  registerGroupMethods
} from '../../../src/mms/groups/registerMethods'
import { validInput, validReply } from '../../../src/mms/groups/validation'
import { jsonFrame } from '../../../src/mms/netEngine/helper/appChannel'
import { DomainHandlerRegistry } from '../../../src/mms/protocol/domainRegistry'

const groupId = 'a'.repeat(32)
const botId = 'b'.repeat(32)
const channelId = 'c'.repeat(32)
const messageId = 'd'.repeat(32)
const memberId = 'e'.repeat(32)
const all = [...GROUP_CHAT_METHODS, ...GROUP_EDIT_METHODS]

// Shapes of mousse-spaces #60 and #65's stdio frames.
const remove = { groupId, opId: 'bot-2', expectedRevision: '5', botId }
/** What the Group client still offers, and an earlier version of Mousse asked, by the shape it had. */
const publicKey = '04' + '1'.repeat(128)
const retired: [string, unknown][] = [
  ['groups.bots.prepare', { groupId, opId: 'prep-1', name: 'Helper' }],
  ['groups.bots.register', { groupId, opId: 'bot-1', expectedRevision: '4', name: 'Helper' }],
  ['groups.bots.approve', { groupId, opId: 'app-1', expectedRevision: '5', botId, publicKey }],
  ['groups.bots.look', { groupId, opId: 'look-1', expectedRevision: '5', botId, look: 'v1|teal|glasses|mousse|round|white' }],
  ['groups.bots.mentions', { groupId, botId }],
  ['groups.bots.reply', { groupId, botId, opId: 'reply-1', channelId, text: 'On it' }],
  ['groups.bots.reply.status', { groupId, botId, opId: 'reply-1' }],
  ['groups.bots.list', { groupId }],
  ['groups.bots.bindings', { groupId }],
  ['groups.bots.bindings.set', { groupId, botId, mousseBotId: 'inv', allowed: [memberId] }],
  ['groups.bots.bindings.remove', { groupId, botId }],
  ['groups.bots.bindings.tools', { groupId, botId, tools: ['web'] }],
  ['groups.bots.presence', { groupId }],
  ['groups.bots.own.remove', remove],
  ['groups.bots.memory.list', { groupId, mousseBotId: 'inv' }],
  ['groups.bots.memory.clear', { groupId, mousseBotId: 'inv' }]
]
const forwarded = retired.slice(0, 8).map(([method]) => method)
const local = {
  connection: { id: 'w', clientType: 'gui', capabilities: new Set([CHAT_CAPABILITY]), binding: { profileId: 'one', epoch: 1 } }
} as never

class Child extends EventEmitter {
  requests: { id: number; op: string; input: unknown }[] = []
  stdin = new Writable({
    write: (bytes: Buffer, _encoding, done) => {
      this.requests.push(JSON.parse(bytes.subarray(5).toString()))
      done()
    }
  })
  stdout = new PassThrough()
  kill = vi.fn((_signal?: NodeJS.Signals) => this.emit('close'))
  receive(value: unknown) {
    this.stdout.emit('data', Buffer.from(jsonFrame(value)))
  }
}
const tick = () => new Promise((resolve) => setTimeout(resolve, 0))

describe('Group bot ops', () => {
  it('accept each exact input and refuse anything more', () => {
    for (const [method, input] of [
      ['groups.bots.remove', remove],
      ['groups.info', { groupId, includeLook: true }],
      ['groups.open', { groupId, channelId, includeMeta: true }],
      ['groups.history', { groupId, channelId, before: '2', includeMeta: true }],
      ['groups.bots.pending', { groupId }]
    ] as const)
      expect(validInput(method, input), method).toBe(true)
    for (const [method, input] of [
      ['groups.bots.remove', { ...remove, botId: 'B'.repeat(32) }],
      ['groups.bots.remove', { ...remove, opId: 'has space' }],
      ['groups.bots.remove', { groupId, opId: 'bot-2', botId }],
      ['groups.info', { groupId, includeLook: false }],
      ['groups.open', { groupId, channelId, includeMeta: false }],
      ['groups.bots.pending', { groupId, botId }]
    ] as const)
      expect(validInput(method, input), JSON.stringify(input)).toBe(false)
  })

  it('accept the client replies and refuse any that carry a key or answer something else', () => {
    expect(validReply('groups.bots.remove', remove, { revision: '6' })).toBe(true)
    // Who wrote an old message and whom it named, and how an old bot looks, are still read.
    expect(
      validReply('groups.open', { groupId, channelId, includeMeta: true }, {
        groupId,
        channelId,
        head: '2',
        messages: [
          { messageId, sequence: '1', memberId, text: 'hi', mentions: [botId] },
          { messageId: 'f'.repeat(32), sequence: '2', memberId, text: 'hey', botId }
        ]
      })
    ).toBe(true)
    const info = (look: string) => ({
      groupId,
      name: 'Atlas',
      revision: '6',
      myMemberId: memberId,
      role: 'owner',
      membersCanAddChannels: true,
      membersCanInvite: true,
      retentionDays: 30,
      channels: [{ channelId, name: 'general', isGeneral: true, unread: 0 }],
      members: [{ memberId, name: 'Mina', role: 'owner' }],
      bots: [{ botId, name: 'Helper', ownerMemberId: memberId, online: false, look }]
    })
    expect(validReply('groups.info', { groupId, includeLook: true }, info('v1|teal|glasses|mousse|round|white'))).toBe(true)
    expect(validReply('groups.info', { groupId, includeLook: true }, info('bad'))).toBe(false)
    const waiting = { botId, name: 'Helper', ownerMemberId: memberId }
    const listed = { groupId, bots: [waiting] }
    expect(validReply('groups.bots.pending', { groupId }, listed)).toBe(true)
    expect(validReply('groups.bots.pending', { groupId }, { groupId, bots: [{ ...waiting, key: 'k' }] })).toBe(false)
    expect(validReply('groups.bots.pending', { groupId }, { ...listed, groupId: 'f'.repeat(32) })).toBe(false)
    // However many wait.
    const many = Array.from({ length: 2570 }, (_, i) => ({ ...waiting, botId: i.toString(16).padStart(32, '0') }))
    expect(validReply('groups.bots.pending', { groupId }, { groupId, bots: many })).toBe(true)
  })

  it('are sent only when the client advertises them, and to local connections only', async () => {
    const child = new Child()
    const groups = new GroupService('p', 'home', vi.fn(), () => child)
    const call = groups.call('groups.bots.remove', remove)
    child.receive({ re: 1, result: { version: 2, capabilities: [...all, ...GROUP_BOT_METHODS] } })
    await tick()
    expect(child.requests[1]).toEqual({ id: 2, op: 'groups.bots.remove', input: remove })
    child.receive({ re: 2, result: { revision: '6' } })
    await expect(call).resolves.toEqual({ revision: '6' })
    await groups.close()

    const older = new Child()
    const other = new GroupService('p', 'home', vi.fn(), () => older)
    const refused = other.call('groups.bots.pending', { groupId })
    older.receive({ re: 1, result: { version: 2, capabilities: all } })
    await expect(refused).rejects.toMatchObject({ code: 'unsupported' })
    expect(older.requests.map((r) => r.op)).toEqual(['hello'])
    expect(await other.capabilities()).not.toContain('groups.bots.pending')
    await other.close()

    const domains = new DomainHandlerRegistry()
    const resolve = vi.fn(async () => new GroupService('one', '', vi.fn(), () => undefined))
    registerGroupMethods(domains, resolve)
    for (const method of GROUP_BOT_METHODS) expect(domains.methods()).toContain(method)
    const bridge = { connection: { id: 'remote', clientType: 'bridge', capabilities: new Set([CHAT_CAPABILITY]), binding: { profileId: 'one', epoch: 1 } } }
    await expect(domains.dispatch(bridge as never, 'groups.bots.pending', { groupId })).rejects.toMatchObject({ code: 'access_denied' })
    expect(resolve).not.toHaveBeenCalled()
  })
})

describe('a window or caller of an earlier version', () => {
  /** The whole local surface, over a client that offers everything it ever did. */
  function surface(inChannel: string[] = []) {
    const child = new Child()
    const answer = (request: { id: number; op: string }) => child.receive({
      re: request.id,
      ...(request.op === 'hello' ? { result: { version: 2, capabilities: [...all, ...GROUP_BOT_METHODS, ...forwarded, 'groups.send.mentions'] } }
        : request.op === 'groups.channels.info' ? { result: { channelId, groupId, name: 'design', isGeneral: false, unread: 0, revision: '5', memberIds: [memberId], botIds: inChannel, canManage: true, adminsOnly: false, muted: false } }
          : request.op === 'groups.channels.update' ? { result: { revision: '6', channelId } } : { error: 'unavailable' })
    })
    const write = child.stdin.write.bind(child.stdin)
    child.stdin.write = ((bytes: Buffer, ...rest: never[]) => {
      const sent = write(bytes, ...rest)
      queueMicrotask(() => answer(JSON.parse(bytes.subarray(5).toString())))
      return sent
    }) as never
    const groups = new GroupService('one', 'home', vi.fn(), () => child, () => true, () => true)
    const domains = new DomainHandlerRegistry()
    registerGroupMethods(domains, async () => groups)
    registerGroupCapabilities(domains, async () => groups)
    registerGroupBotNotes(domains, async () => ({ localBot: () => true, notes: () => undefined }))
    return { child, groups, domains, asked: () => child.requests.map((request) => request.op) }
  }

  it.each(retired)('reaches nothing with %s: not in the app, not in the service, not in the client', async (method, input) => {
    const { groups, domains, asked } = surface()
    expect(PLATFORM_REQUEST_METHODS.has(method as never)).toBe(false)
    expect(domains.methods()).not.toContain(method)
    await expect(domains.dispatch(local, method, input)).rejects.toThrow()
    await expect(groups.call(method as never, input as never)).rejects.toMatchObject({ code: expect.stringMatching(/invalid|unsupported/) })
    expect(asked().filter((op) => op !== 'hello')).toEqual([])
    await groups.close()
  })

  it('is not told of what is retired, though the client offers it', async () => {
    const { groups, domains } = surface()
    const { capabilities } = (await domains.dispatch(local, 'groups.capabilities', {})) as { capabilities: string[] }
    expect([...capabilities].sort()).toEqual([...all, ...GROUP_BOT_METHODS].sort())
    await groups.close()
  })

  it('names no bot in a message, and gives no new channel one', async () => {
    const { groups, domains, asked } = surface()
    const post = { groupId, channelId, text: 'hey', clientMessageId: messageId, mentions: [botId] }
    await expect(domains.dispatch(local, 'groups.send', post)).rejects.toMatchObject({ code: 'invalid_params' })
    await expect(groups.call('groups.send', post)).rejects.toMatchObject({ code: expect.stringMatching(/invalid/) })
    const channel = { groupId, opId: 'c1', expectedRevision: '5', name: 'design', memberIds: [memberId], botIds: [botId] }
    await expect(domains.dispatch(local, 'groups.channels.create', channel)).rejects.toMatchObject({ code: 'invalid_params' })
    expect(asked()).toEqual([])
    await groups.close()
  })

  it.each([
    ['a bot that is not in it', ['7'.repeat(32)], [botId, '7'.repeat(32)], false],
    ['any bot, when none is in it', [], [botId], false],
    ['the bots that are in it, as an edit of its people does', [botId], [botId], true],
    ['fewer, which takes one out', [botId, '7'.repeat(32)], [botId], true],
    ['none', [botId], [], true]
  ])('edits a channel with %s', async (_what, inChannel, botIds, allowed) => {
    const { groups, domains, asked } = surface(inChannel)
    const edit = domains.dispatch(local, 'groups.channels.update', { groupId, channelId, opId: 'u1', expectedRevision: '5', name: 'design', memberIds: [memberId], botIds })
    if (allowed) await expect(edit).resolves.toEqual({ revision: '6', channelId })
    else await expect(edit).rejects.toMatchObject({ code: 'access_denied' })
    expect(asked().includes('groups.channels.update')).toBe(allowed)
    await groups.close()
  })
})

/** What the owner's own bots noted in a Group: listed, and deleted (`registerGroupBotNotes`). */
describe('notes your bots kept in a Group', () => {
  const account = '1'.repeat(32)
  type Kept = NonNullable<ReturnType<Awaited<ReturnType<Parameters<typeof registerGroupBotNotes>[1]>>['notes']>>
  function open(kept?: Partial<Kept>) {
    const domains = new DomainHandlerRegistry()
    const clear = vi.fn()
    const notes = kept ? { account, bots: () => ['inv', 'gone'], count: () => 2, clear, ...kept } : undefined
    registerGroupBotNotes(domains, async () => ({ localBot: (id) => id !== 'gone', notes: () => notes }))
    return { clear, ask: (method: string, input: unknown, context = local) => domains.dispatch(context, method, input) }
  }

  it('lists the notes of this computer’s bots for the account signed in, those it can’t read as unknown, and none that are empty', async () => {
    const ask = (kept?: Partial<Kept>) => open(kept).ask('groups.bots.notes', { groupId })
    expect(await ask({})).toEqual({ account, bots: [{ mousseBotId: 'inv', notes: 2 }] })
    expect(await ask({ count: () => { throw new Error('locked') } })).toEqual({ account, bots: [{ mousseBotId: 'inv', notes: null }] })
    expect(await ask({ count: () => 0 })).toEqual({ account, bots: [] })
    expect(await ask()).toEqual({ bots: [] })
  })

  it('deletes the notes its owner saw, and nobody else’s', async () => {
    const own = open({})
    const input = { groupId, mousseBotId: 'inv', account }
    await expect(own.ask('groups.bots.notes.clear', input)).resolves.toEqual({})
    expect(own.clear.mock.calls).toEqual([['inv', groupId]])
    await expect(own.ask('groups.bots.notes.clear', { ...input, account: '2'.repeat(32) })).rejects.toMatchObject({ code: 'stale_revision' })
    await expect(own.ask('groups.bots.notes.clear', { ...input, mousseBotId: 'gone' })).rejects.toMatchObject({ code: 'access_denied' })
    await expect(own.ask('groups.bots.notes.clear', { groupId, mousseBotId: 'inv' })).rejects.toMatchObject({ code: 'invalid_params' })
    await expect(open().ask('groups.bots.notes.clear', input)).rejects.toMatchObject({ code: 'unavailable' })
    expect(own.clear).toHaveBeenCalledTimes(1)
  })

  it('is for a local window only', async () => {
    const own = open({})
    const from = (connection: object, more: object = {}) => ({ connection: { id: 'x', clientType: 'gui', capabilities: new Set([CHAT_CAPABILITY]), binding: { profileId: 'one', epoch: 1 }, ...connection }, ...more }) as never
    for (const context of [from({ clientType: 'bridge' }), from({ clientType: 'cli' }), from({ bridgeCaller: { node: 'n' } }), from({}, { routedAgent: true })])
      for (const [method, input] of [['groups.bots.notes', { groupId }], ['groups.bots.notes.clear', { groupId, mousseBotId: 'inv', account }]] as const)
        await expect(own.ask(method, input, context)).rejects.toMatchObject({ code: 'access_denied' })
    expect(own.clear).not.toHaveBeenCalled()
  })

  it('is reached by the window through the app, as the withdrawal of a request is', () => {
    for (const method of [...GROUP_BOT_NOTES_METHODS, 'groups.bots.pending', 'groups.bots.remove']) expect(PLATFORM_REQUEST_METHODS.has(method as never), method).toBe(true)
  })
})
