import { EventEmitter } from 'node:events'
import { PassThrough, Writable } from 'node:stream'
import { describe, expect, it, vi } from 'vitest'
import { CHAT_CAPABILITY } from '../../../src/shared/chats'
import {
  GROUP_BOT_METHODS,
  GROUP_CHAT_METHODS,
  GROUP_EDIT_METHODS
} from '../../../src/shared/groups'
import { PLATFORM_REQUEST_METHODS } from '../../../src/main/ipc/registerGuiIpc'
import { GroupService } from '../../../src/mms/groups/GroupService'
import {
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
const publicKey = '04' + '1'.repeat(128)
const all = [...GROUP_CHAT_METHODS, ...GROUP_EDIT_METHODS]

// Shapes of mousse-spaces #60 and #65's stdio frames.
const prepare = { groupId, opId: 'prep-1', name: 'Helper' }
const register = { groupId, opId: 'bot-1', expectedRevision: '4', name: 'Helper' }
const registerFor = { ...register, ownerMemberId: memberId, publicKey }
const approve = { groupId, opId: 'app-1', expectedRevision: '5', botId, publicKey }
const remove = { groupId, opId: 'bot-2', expectedRevision: '5', botId }
const setLook = { groupId, opId: 'look-1', expectedRevision: '5', botId, look: 'v1|teal|glasses|mousse|round|white' }
const feed = { groupId, botId }
const reply = { groupId, botId, opId: 'reply-1', channelId, text: 'On it' }
const replyOp = { groupId, botId, opId: 'reply-1' }
const mention = (cursor: string) => ({
  cursor,
  channelId,
  messageId,
  memberId,
  sequence: '3',
  text: 'help please'
})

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

describe('Group bot ops: inputs', () => {
  it('accepts each exact input and refuses anything more, including a key', () => {
    const good: [string, unknown][] = [
      ['groups.bots.prepare', prepare],
      ['groups.bots.register', register],
      ['groups.bots.register', registerFor],
      ['groups.bots.approve', approve],
      ['groups.bots.remove', remove],
      ['groups.bots.look', setLook],
      ['groups.info', { groupId, includeLook: true }],
      ['groups.open', { groupId, channelId, includeMeta: true }],
      ['groups.history', { groupId, channelId, before: '2', includeMeta: true }],
      ['groups.bots.list', { groupId }],
      ['groups.bots.pending', { groupId }],
      ['groups.bots.mentions', feed],
      ['groups.bots.mentions', { ...feed, after: '12' }],
      ['groups.bots.reply', reply],
      ['groups.bots.reply.status', replyOp]
    ]
    for (const [method, input] of good)
      expect(validInput(method as never, input), method).toBe(true)
    const bad: [string, unknown][] = [
      ['groups.bots.prepare', { ...prepare, publicKey }],
      ['groups.bots.prepare', { ...prepare, name: ' Helper' }],
      ['groups.bots.register', { ...register, key: 'f'.repeat(64) }],
      ['groups.bots.register', { ...register, ownerMemberId: memberId }],
      ['groups.bots.register', { ...register, publicKey }],
      ['groups.bots.register', { ...register, ownerMemberId: memberId, publicKey: 'f'.repeat(64) }],
      ['groups.bots.register', { ...register, name: ' Helper' }],
      ['groups.bots.register', { ...register, opId: 'has space' }],
      ['groups.bots.approve', { ...approve, publicKey: 'f'.repeat(64) }],
      ['groups.bots.approve', { ...approve, secret: 'a'.repeat(64) }],
      ['groups.bots.remove', { ...remove, botId: 'B'.repeat(32) }],
      ['groups.bots.look', { ...setLook, look: 'v2|teal|glasses|mousse|round|white' }],
      ['groups.bots.look', { ...setLook, look: 'v1|Teal|glasses|mousse|round|white' }],
      ['groups.bots.look', { ...setLook, look: 'not-a-look' }],
      ['groups.info', { groupId, includeLook: false }],
      ['groups.open', { groupId, channelId, includeMeta: false }],
      ['groups.bots.list', { groupId, botId }],
      ['groups.bots.mentions', { ...feed, after: '01' }],
      ['groups.bots.mentions', { ...feed, after: 12 }],
      ['groups.bots.reply', { ...reply, text: '   ' }],
      ['groups.bots.reply', { ...reply, mentions: [memberId] }],
      ['groups.bots.reply.status', { ...replyOp, channelId }]
    ]
    for (const [method, input] of bad)
      expect(validInput(method as never, input), JSON.stringify(input)).toBe(false)
  })
})

describe('Group bot ops: replies', () => {
  it('accepts the client replies and refuses any that carry a key or answer something else', () => {
    expect(validReply('groups.bots.prepare', prepare, { groupId, name: 'Helper', publicKey })).toBe(
      true
    )
    expect(validReply('groups.bots.prepare', prepare, { groupId, name: 'Other', publicKey })).toBe(
      false
    )
    expect(
      validReply('groups.bots.prepare', prepare, {
        groupId,
        name: 'Helper',
        publicKey,
        secret: 'a'.repeat(64)
      })
    ).toBe(false)
    expect(validReply('groups.bots.register', register, { revision: '5', botId })).toBe(true)
    expect(validReply('groups.bots.register', registerFor, { revision: '5', botId })).toBe(true)
    expect(
      validReply('groups.bots.register', register, { revision: '5', botId, secret: 'x'.repeat(64) })
    ).toBe(false)
    expect(validReply('groups.bots.approve', approve, { revision: '6' })).toBe(true)
    expect(
      validReply('groups.bots.approve', approve, { revision: '6', secret: 'x'.repeat(64) })
    ).toBe(false)
    expect(validReply('groups.bots.remove', remove, { revision: '6' })).toBe(true)
    expect(validReply('groups.bots.look', setLook, { revision: '6' })).toBe(true)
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
    expect(
      validReply('groups.info', { groupId, includeLook: true }, {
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
        bots: [{ botId, name: 'Helper', ownerMemberId: memberId, online: false, look: setLook.look }]
      })
    ).toBe(true)
    expect(
      validReply('groups.info', { groupId, includeLook: true }, {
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
        bots: [{ botId, name: 'Helper', ownerMemberId: memberId, online: false, look: 'bad' }]
      })
    ).toBe(false)
    const listed = { groupId, bots: [{ botId, name: 'Helper' }] }
    expect(validReply('groups.bots.list', { groupId }, listed)).toBe(true)
    expect(
      validReply(
        'groups.bots.list',
        { groupId },
        { groupId, bots: [{ botId, name: 'Helper', key: 'k' }] }
      )
    ).toBe(false)
    expect(
      validReply('groups.bots.list', { groupId }, { ...listed, groupId: 'f'.repeat(32) })
    ).toBe(false)
    const pending = { groupId, bots: [{ botId, name: 'Helper', ownerMemberId: memberId }] }
    expect(validReply('groups.bots.pending', { groupId }, pending)).toBe(true)
    expect(validReply('groups.bots.reply', reply, { messageId, sequence: '7' })).toBe(true)
    expect(validReply('groups.bots.reply', reply, { messageId, sequence: '0' })).toBe(false)
    for (const status of [
      { state: 'committed', messageId, sequence: '7' },
      { state: 'purged', messageId, sequence: '7' },
      { state: 'not_committed', messageId }
    ])
      expect(validReply('groups.bots.reply.status', replyOp, status), status.state).toBe(true)
    expect(
      validReply('groups.bots.reply.status', replyOp, {
        state: 'not_committed',
        messageId,
        sequence: '7'
      })
    ).toBe(false)
    // A lost registration read back through the journal names the new bot.
    expect(
      validReply(
        'groups.commands.status',
        { groupId, opId: 'bot-1' },
        {
          opId: 'bot-1',
          state: 'committed',
          result: { revision: '5', botId }
        }
      )
    ).toBe(true)
  })

  it('accepts mentions only after the start, in order, up to the head, for this bot', () => {
    const page = {
      groupId,
      botId,
      start: '10',
      head: '12',
      mentions: [mention('11'), mention('12')]
    }
    expect(validReply('groups.bots.mentions', feed, page)).toBe(true)
    expect(
      validReply('groups.bots.mentions', feed, {
        ...page,
        mentions: [{ ...mention('11'), truncated: true }]
      })
    ).toBe(true)
    expect(validReply('groups.bots.mentions', feed, { ...page, mentions: [], head: '10' })).toBe(
      true
    )
    // An `after` past the start reads after it.
    expect(
      validReply(
        'groups.bots.mentions',
        { ...feed, after: '11' },
        { ...page, mentions: [mention('12')] }
      )
    ).toBe(true)
    for (const wrong of [
      { ...page, botId: 'f'.repeat(32) },
      { ...page, mentions: [mention('10')] },
      { ...page, mentions: [mention('12'), mention('11')] },
      { ...page, mentions: [mention('13')] },
      { ...page, head: '9' },
      {
        ...page,
        mentions: Array.from({ length: 13 }, (_, n) => mention(String(11 + n))),
        head: '30'
      },
      { ...page, mentions: [{ ...mention('11'), authorBotId: botId }] },
      { ...page, mentions: [{ ...mention('11'), truncated: false }] }
    ])
      expect(
        validReply('groups.bots.mentions', feed, wrong),
        JSON.stringify(wrong).slice(0, 80)
      ).toBe(false)
    expect(
      validReply(
        'groups.bots.mentions',
        { ...feed, after: '11' },
        { ...page, mentions: [mention('11')] }
      )
    ).toBe(false)
  })
})

describe('Group bot ops: forwarding', () => {
  it('forwards a bot op the client advertises, and never sends one it does not', async () => {
    const child = new Child()
    const groups = new GroupService('p', 'home', vi.fn(), () => child)
    const call = groups.call('groups.bots.register', register)
    child.receive({ re: 1, result: { version: 2, capabilities: [...all, ...GROUP_BOT_METHODS] } })
    await tick()
    expect(child.requests[1]).toEqual({ id: 2, op: 'groups.bots.register', input: register })
    child.receive({ re: 2, result: { revision: '5', botId } })
    await expect(call).resolves.toEqual({ revision: '5', botId })
    expect(await groups.capabilities()).toEqual(expect.arrayContaining([...GROUP_BOT_METHODS]))
    await groups.close()

    const older = new Child()
    const other = new GroupService('p', 'home', vi.fn(), () => older)
    const refused = other.call('groups.bots.mentions', feed)
    older.receive({ re: 1, result: { version: 2, capabilities: all } })
    await expect(refused).rejects.toMatchObject({ code: 'unsupported' })
    expect(older.requests.map((r) => r.op)).toEqual(['hello'])
    expect(await other.capabilities()).not.toContain('groups.bots.list')
    await other.close()
  })

  it('serves the bot ops to local connections only', async () => {
    const domains = new DomainHandlerRegistry()
    const resolve = vi.fn(async () => new GroupService('one', '', vi.fn(), () => undefined))
    registerGroupMethods(domains, resolve)
    for (const method of GROUP_BOT_METHODS) expect(domains.methods()).toContain(method)
    const bridge = {
      connection: {
        id: 'remote',
        clientType: 'bridge',
        capabilities: new Set([CHAT_CAPABILITY]),
        binding: { profileId: 'one', epoch: 1 }
      }
    }
    await expect(
      domains.dispatch(bridge as never, 'groups.bots.list', { groupId })
    ).rejects.toMatchObject({
      code: 'access_denied'
    })
    expect(resolve).not.toHaveBeenCalled()
  })
})

describe('Group bot ops: review fixes', () => {
  it('lets the renderer reach the cross-member bot ops through the platform bridge', () => {
    for (const method of [
      'groups.bots.prepare',
      'groups.bots.register',
      'groups.bots.approve',
      'groups.bots.pending',
      'groups.bots.remove',
      'groups.bots.look'
    ] as const)
      expect(PLATFORM_REQUEST_METHODS.has(method)).toBe(true)
  })

  it('accepts bot lists up to the client limit of 256', () => {
    const bots = (n: number) =>
      Array.from({ length: n }, (_, i) => ({
        botId: i.toString(16).padStart(32, '0'),
        name: `Bot ${i}`
      }))
    expect(validReply('groups.bots.list', { groupId }, { groupId, bots: bots(65) })).toBe(true)
    expect(validReply('groups.bots.list', { groupId }, { groupId, bots: bots(256) })).toBe(true)
    expect(validReply('groups.bots.list', { groupId }, { groupId, bots: bots(257) })).toBe(false)
    const pending = (n: number) => bots(n).map((b) => ({ ...b, ownerMemberId: memberId }))
    expect(validReply('groups.bots.pending', { groupId }, { groupId, bots: pending(256) })).toBe(
      true
    )
    expect(validReply('groups.bots.pending', { groupId }, { groupId, bots: pending(257) })).toBe(
      false
    )
  })

  it('forwards bot ops for hosted Groups to the chat Group client like any other Group', async () => {
    const domains = new DomainHandlerRegistry()
    const groups = new GroupService('one', '', vi.fn(), () => undefined)
    const call = vi.spyOn(groups, 'call').mockResolvedValue({ groupId: 'f'.repeat(32), bots: [] })
    const managed = 'f'.repeat(32)
    registerGroupMethods(domains, async () => groups)
    const local = {
      connection: {
        id: 'w',
        clientType: 'gui',
        capabilities: new Set([CHAT_CAPABILITY]),
        binding: { profileId: 'one', epoch: 1 }
      }
    }
    await expect(domains.dispatch(local as never, 'groups.bots.list', { groupId: managed })).resolves.toEqual({
      groupId: managed,
      bots: []
    })
    expect(call).toHaveBeenCalledWith('groups.bots.list', { groupId: managed }, undefined, true)
  })

  it('offers bot management ops to windows while keeping runner-only ops out', async () => {
    const domains = new DomainHandlerRegistry()
    const groups = new GroupService(
      'one',
      '',
      vi.fn(),
      () => undefined,
      () => true,
      () => true
    )
    vi.spyOn(groups, 'capabilities').mockResolvedValue([...all, ...GROUP_BOT_METHODS])
    registerGroupCapabilities(domains, async () => groups)
    const local = {
      connection: {
        id: 'w',
        clientType: 'gui',
        capabilities: new Set([CHAT_CAPABILITY]),
        binding: { profileId: 'one', epoch: 1 }
      }
    }
    const offered = (await domains.dispatch(local as never, 'groups.capabilities', {})) as {
      capabilities: string[]
    }
    expect(offered.capabilities).toEqual([
      ...all,
      'groups.bots.prepare',
      'groups.bots.register',
      'groups.bots.approve',
      'groups.bots.remove',
      'groups.bots.look',
      'groups.bots.pending'
    ])
  })
})
