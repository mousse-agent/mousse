import { describe, expect, it } from 'vitest'
import { readChannelAudience, validHostedInput, validInput, validPermissionInput, validPrivateOpenReply, validReply, validWatchAck, watchEvent } from '../../../src/mms/groups/validation'
import { GROUP_SEND_MENTIONS, groupMentionLimit, groupMentionsFit, HOSTED_GROUP_METHODS, type GroupSend } from '../../../src/shared/groups'

const groupId = 'a'.repeat(32)
const memberId = 'b'.repeat(32)
const channelId = 'c'.repeat(32)
const channel = { groupId, channelId }
const message = { messageId: 'd'.repeat(32), memberId, text: 'Hello', sequence: '9007199254740993' }
const send: GroupSend = {
  ...channel,
  text: message.text,
  clientMessageId: 'e'.repeat(32),
  mentions: []
}
const botA = '1'.repeat(32)
const general = { channelId, name: 'general', isGeneral: true, unread: 0 }
const summary = {
  groupId,
  name: 'Studio',
  revision: '2',
  myMemberId: memberId,
  role: 'member',
  membersCanAddChannels: false,
  membersCanInvite: true,
  channels: [general]
}

it('takes the answer to a watch of a Group with private conversations, as the client gives it', () => {
  const answer = { groupId, channels: [{ channelId, head: '2' }], watchId: '1', revision: '5' }
  const valid = (more: object) => validWatchAck({ groupId, channelIds: [channelId] }, { ...answer, ...more })
  expect(valid({ private: true })).toBe(true)
  for (const other of [{ private: false }, { private: 'yes' }, { private: true, conversations: [] }]) expect(valid(other)).toBe(false)
})

describe('Group permissions', () => {
  it('requires explicit readers, safe versions and exact private sends', () => {
    const { channelId: _channel, ...body } = send
    const input = { ...body, conversationId: channelId, audienceVersion: 1 }
    expect(validPermissionInput('groups.private.send', input)).toBe(true)
    for (const patch of [
      { audienceVersion: Number.MAX_SAFE_INTEGER + 1 }, { conversationId: undefined }, { channelId },
      { mentions: new Array(1) }, { mentions: Object.assign([botA], { extra: 'not sent' }) }
    ]) expect(validPermissionInput('groups.private.send', { ...input, ...patch })).toBe(false)
    const role = { groupId, opId: 'id', name: 'Release', memberIds: [memberId], expectedVersion: 0 }
    expect(validPermissionInput('groups.roles.save', role)).toBe(true)
    for (const memberIds of [[memberId, memberId], new Array(1), Object.defineProperty([], 0, { enumerable: true, get: () => memberId })])
      expect(validPermissionInput('groups.roles.save', { ...role, memberIds })).toBe(false)
  })

  it('accepts up to 64 messages only for a private open continuation with after', () => {
    const pages = (n: number) => ({
      ...channel,
      head: String(n),
      floor: '0',
      messages: Array.from({ length: n }, (_, i) => ({
        ...message,
        messageId: i.toString(16).padStart(32, '0'),
        sequence: String(i + 1)
      }))
    })
    expect(validPrivateOpenReply({ ...channel, after: '0' }, pages(13))).toBe(true)
    expect(validPrivateOpenReply({ ...channel, after: '0' }, pages(64))).toBe(true)
    expect(validPrivateOpenReply({ ...channel, after: '0' }, pages(65))).toBe(false)
    expect(validPrivateOpenReply(channel, pages(13))).toBe(false)
    expect(validReply('groups.open', { ...channel, after: '0' }, pages(13))).toBe(false)
  })

  it('counts a channel member who runs two bots once and adds no other reader', () => {
    const reply = {
      ...channel, revision: '12', open: false,
      readers: [{ memberId, name: 'Sam', role: 'member', because: ['member', 'botOwner'] }],
      bots: [botA, '2'.repeat(32)].map((botId) => ({ botId, ownerMemberId: memberId, name: 'Scout' }))
    }
    expect(readChannelAudience(channel, reply)?.readers).toEqual([{ memberId, name: 'Sam', why: 'member' }])
    expect(readChannelAudience(channel, { ...reply, readers: [...reply.readers, ...reply.readers] })).toBeUndefined()
  })
})

describe('Groups v1 validation', () => {
  it('accepts only complete exact calls with bounded canonical wire values', () => {
    expect(validInput('groups.list', {})).toBe(true)
    expect(validInput('groups.send', send)).toBe(true)
    expect(validInput('groups.send', { ...send, expectedRevision: '5' })).toBe(true)
    const bots = Array.from({ length: 32 }, (_, n) => n.toString(16).padStart(32, '0'))
    expect(validInput('groups.send', { ...send, mentions: bots })).toBe(true)
    // How many a Group takes is checked as it is sent (`groupMentionsFit`), not by the shape of the call.
    expect(validInput('groups.send', { ...send, mentions: [...bots, botA] })).toBe(true)
    for (const patch of [
      { mentions: undefined },
      { mentions: ['@Helper'] },
      { mentions: [botA, botA] },
      { mentions: new Array(1) },
      { mentions: Object.defineProperty([], 0, { enumerable: true, get: () => botA }) },
      { mentions: Object.assign([botA], { extra: true }) },
      { parent: null },
      { expectedRevision: 5 },
      { expectedRevision: '05' },
      { clientMessageId: 'A'.repeat(32) },
      { text: 'λ'.repeat(8193) },
      { text: '   ' },
      { groupId: '../studio' }
    ]) {
      expect(validInput('groups.send', { ...send, ...patch })).toBe(false)
    }
    for (const after of ['01', '-1', 1, '9223372036854775808', '1.0', ''])
      expect(validInput('groups.open', { ...channel, after })).toBe(false)
    expect(validInput('groups.info', Object.create({ groupId }))).toBe(false)
    expect(validInput('groups.channels.info', { groupId })).toBe(false)
  })
  it('uses Rust Unicode whitespace without trimming signed data', () => {
    const name = '\uFEFFStudio\uFEFF'
    const text = '\uFEFF'
    expect(validReply('groups.list', {}, { groups: [{ ...summary, name }] })).toBe(true)
    expect(validInput('groups.send', { ...send, text })).toBe(true)
    expect(
      validReply('groups.open', channel, {
        ...channel,
        head: message.sequence,
        messages: [{ ...message, text }]
      })
    ).toBe(true)
    for (const whitespace of ['\u0085', '\u00A0', '\u2003', '\u3000']) {
      expect(validInput('groups.send', { ...send, text: whitespace })).toBe(false)
      for (const name of [whitespace + 'Studio', 'Studio' + whitespace])
        expect(validReply('groups.list', {}, { groups: [{ ...summary, name }] })).toBe(false)
    }
  })
  it('checks nested directory fields, duplicate identities and authority', () => {
    expect(validReply('groups.list', {}, { groups: [summary] })).toBe(true)
    const info = {
      ...summary,
      retentionDays: 7,
      members: [{ memberId, name: 'Lee', role: 'member' }],
      bots: []
    }
    expect(validReply('groups.info', { groupId }, info)).toBe(true)
    for (const patch of [
      { role: 'admin' },
      { members: [] },
      { channels: [general, general] },
      { channels: [{ ...general, unread: -1 }] },
      { channels: [{ ...general, debug: true }] }
    ]) {
      expect(validReply('groups.info', { groupId }, { ...info, ...patch })).toBe(false)
    }
    const detail = {
      ...general,
      groupId,
      revision: '2',
      memberIds: [memberId],
      botIds: [],
      canManage: false,
      adminsOnly: false,
      muted: false
    }
    expect(validReply('groups.channels.info', channel, detail)).toBe(true)
    expect(validReply('groups.channels.info', channel, { ...detail, channelId: memberId })).toBe(
      false
    )
  })
  it('binds receipts and refuses skipped, out-of-order or unscoped history', () => {
    const receipt = {
      ...channel,
      clientMessageId: send.clientMessageId,
      messageId: message.messageId,
      sequence: message.sequence
    }
    expect(validReply('groups.send', send, receipt)).toBe(true)
    expect(validReply('groups.send', send, { ...receipt, clientMessageId: memberId })).toBe(false)
    // A receipt that an older client saved says only when it was written.
    for (const times of [{ created: 1, committed: 2 }, { created: 1 }]) expect(validReply('groups.send', send, { ...receipt, ...times })).toBe(true)
    for (const times of [{ committed: '2' }, { committed: -1 }, { created: 1.5 }]) expect(validReply('groups.send', send, { ...receipt, ...times })).toBe(false)
    const page = { ...channel, head: message.sequence, messages: [message] }
    expect(validReply('groups.open', { ...channel, after: '9007199254740992' }, page)).toBe(true)
    expect(validReply('groups.open', { ...channel, after: '1' }, page)).toBe(false)
    const dated = (times: object) => ({ ...page, messages: [{ ...message, ...times }] })
    expect(validReply('groups.open', channel, dated({ created: 1, committed: 2 }))).toBe(true)
    expect(validReply('groups.open', channel, dated({ committed: null }))).toBe(false)
    expect(
      validReply('groups.open', channel, {
        ...page,
        messages: [message, { ...message, messageId: memberId }]
      })
    ).toBe(false)
    expect(validReply('groups.open', channel, { ...page, groupId: memberId })).toBe(false)
  })
})

describe('Sends found on a page', () => {
  const id = (n: number) => n.toString(16).padStart(32, '0')
  const ids = (count: number) => Array.from({ length: count }, (_, i) => id(i + 1))
  const reads = [['groups.open', {}], ['groups.history', { before: '3' }]] as const

  it.each(reads)('%s asks about at most 64 different sends', (method, more) => {
    for (const [clientMessageIds, valid] of [
      [[], true], [ids(1), true], [ids(64), true], [ids(65), false], [[id(1), id(1)], false], [['x'], false], [null, false], [id(1), false]
    ])
      expect(validInput(method, { ...channel, ...more, clientMessageIds }), JSON.stringify(clientMessageIds)?.slice(0, 80)).toBe(valid)
  })

  it.each(reads)('%s names only what was asked, once, and never a message of a bot', (method, more) => {
    const page = (...named: object[]) => ({
      ...channel, head: '2', messages: named.map((extra, i) => ({ ...message, messageId: id(100 + i), sequence: String(i + 1), ...extra }))
    })
    const asking = { ...channel, ...more, clientMessageIds: ids(2) }
    const one = { clientMessageId: id(1) }
    for (const [name, input, reply, valid] of [
      ['one of them', asking, page(one, {}), true],
      ['both', asking, page(one, { clientMessageId: id(2) }), true],
      ['none', asking, page({}, {}), true],
      ['the same one twice', asking, page(one, one), false],
      ['another one', asking, page({ clientMessageId: id(3) }, {}), false],
      ['without a question', { ...channel, ...more }, page(one, {}), false],
      ['a bot', asking, page({ ...one, botId: botA }, {}), false],
      ['no ID', asking, page({ clientMessageId: null }, {}), false]
    ] as const)
      expect(validReply(method, input as never, reply), name).toBe(valid)
  })
})

it('reads messages with any file the server takes, and none whose list is not whole or in order', () => {
  const file = { index: 0, name: 'plan (1).pdf', type: 'application/pdf', size: '12', sha256: 'a'.repeat(64) }
  const read = (files: unknown, more = {}) =>
    validReply('groups.open', channel, { ...channel, head: '1', messages: [{ ...message, sequence: '1', files, ...more }] })
  expect(read([file, { ...file, index: 1, name: 'é…🏗️', type: 'x-odd/("quoted")' }])).toBe(true)
  expect(read([file], { fallback: true })).toBe(true)
  for (const wrong of [{ index: 1 }, { name: '../a' }, { name: 'a\\b' }, { name: '' }, { type: 'pdf' }, { type: 'a/b/c' }, { type: 'text/plain;charset=x' }, { size: '-1' }, { size: 12 }, { sha256: 'a' }, { path: 'C:/plans' }])
    expect(read([{ ...file, ...wrong }]), JSON.stringify(wrong)).toBe(false)
  expect(read([])).toBe(false)
  expect(read([file], { fallback: false })).toBe(false)
})

it('takes only reactions of the messages asked about, one per person, and only emoji', () => {
  const { messageId } = message
  const mine = { messageId, version: '3', reactions: [{ emoji: '👍🏽', memberIds: [memberId] }] }
  const read = (messages: unknown[]) => validReply('groups.reactions', { ...channel, messageIds: [messageId] }, { ...channel, messages })
  expect(read([mine])).toBe(true)
  expect(read([])).toBe(true)
  // Another client's odd choice, which the server took, must not hide everybody's reactions.
  for (const emoji of ['!', '*️⃣', 'é']) expect(read([{ ...mine, reactions: [{ emoji, memberIds: [memberId] }] }])).toBe(true)
  const other = { messageId: botA, version: '1', reactions: [{ emoji: '*️⃣', memberIds: [memberId] }, { emoji: '❤️', memberIds: [botA] }] }
  const both = (messages: unknown[]) => validReply('groups.reactions', { ...channel, messageIds: [messageId, botA] }, { ...channel, messages })
  expect(both([mine, other])).toBe(true)
  expect(both([mine, { ...other, reactions: [{ emoji: 'ok', memberIds: [memberId] }] }])).toBe(false)
  for (const wrong of [
    { messageId: botA },
    { version: 3 },
    { reactions: [{ emoji: '👍', memberIds: [] }] },
    { reactions: [{ emoji: 'ok', memberIds: [memberId] }] },
    { reactions: [{ emoji: '👍', memberIds: [memberId] }, { emoji: '😂', memberIds: [memberId] }] }
  ])
    expect(read([{ ...mine, ...wrong }])).toBe(false)
  const set = { ...channel, messageId }
  expect(validReply('groups.react', { ...set, emoji: '👍🏽' }, { ...channel, ...mine })).toBe(true)
  expect(validReply('groups.react', { ...set, messageId: botA, emoji: '👍🏽' }, { ...channel, ...mine })).toBe(false)
  for (const emoji of ['❤️', '👩‍👩‍👧', '🇳🇱', null]) expect(validInput('groups.react', { ...set, emoji })).toBe(true)
  for (const emoji of ['', 'a', '1️⃣', '👍 ok', '👍👍', '\u00a0', '👍' + '\u0301'.repeat(15), undefined]) expect(validInput('groups.react', { ...set, emoji })).toBe(false)
  const ids = Array.from({ length: 65 }, (_, i) => i.toString(16).padStart(32, '0'))
  expect(validInput('groups.reactions', { ...channel, messageIds: ids.slice(1) })).toBe(true)
  for (const messageIds of [[], ids]) expect(validInput('groups.reactions', { ...channel, messageIds })).toBe(false)
})

describe('Multi-device & read-sync validation', () => {
  it('accepts optional addedAt on devices, optional maxRead, read watch events, discovered rows, and hosted sync', () => {
    // Devices with and without addedAt.
    const deviceList = {
      groupId,
      group: 'f'.repeat(32),
      memberId,
      devices: [
        { deviceId: '1'.repeat(32), current: true, revoked: false, addedAt: 1_700_000_000_000 },
        { deviceId: '2'.repeat(32), current: false, revoked: false }
      ],
      requests: []
    }
    expect(validReply('groups.devices', { groupId, action: 'list' }, deviceList)).toBe(true)
    expect(
      validReply('groups.devices', { groupId, action: 'list' }, {
        ...deviceList,
        devices: [{ deviceId: '1'.repeat(32), current: true, revoked: false, addedAt: -1 }]
      })
    ).toBe(false)

    // Optional maxRead on summary, channel info, open page, and watch ack.
    const generalRead = { ...general, maxRead: '5' }
    expect(validReply('groups.list', {}, { groups: [{ ...summary, channels: [generalRead] }] })).toBe(true)
    expect(
      validReply('groups.channels.info', channel, {
        ...generalRead,
        groupId,
        revision: '2',
        memberIds: [memberId],
        botIds: [],
        canManage: false,
        adminsOnly: false,
        muted: false
      })
    ).toBe(true)
    expect(
      validReply('groups.open', channel, { ...channel, head: '10', maxRead: '5', messages: [] })
    ).toBe(false) // empty page still must match head === 0 when no floor/after
    expect(
      validReply('groups.open', { ...channel, after: '10' }, { ...channel, head: '10', maxRead: '5', messages: [] })
    ).toBe(true)
    expect(
      validWatchAck(
        { groupId, channelIds: [channelId] },
        { groupId, channels: [{ channelId, head: '10', maxRead: '5' }], watchId: '1' }
      )
    ).toBe(true)

    // Read watch event.
    expect(
      watchEvent({ ev: 'groups.changed', groupId, channelId, reason: 'read', maxRead: '5', watchId: '1' })
    ).toEqual({ event: { groupId, channelId, reason: 'read', maxRead: '5' }, watchId: '1' })
    expect(
      watchEvent({ ev: 'groups.changed', groupId, channelId, reason: 'read', maxRead: -1 })
    ).toBeNull()

    // Discovered-only list row + enrolled handle acceptance on groups.info.
    const discovered = {
      groupId,
      spaceId: 'f'.repeat(32),
      name: 'Atlas',
      discovered: true,
      owned: true,
      epoch: 1,
      channels: []
    }
    expect(validReply('groups.list', {}, { groups: [discovered] })).toBe(true)
    expect(validReply('groups.list', {}, { groups: [{ ...discovered, channels: [general] }] })).toBe(false)
    const enrolledInfo = {
      ...summary,
      groupId: 'f'.repeat(32),
      retentionDays: 0,
      members: [{ memberId, name: 'Ana', role: 'member' }],
      bots: []
    }
    expect(validReply('groups.info', { groupId }, enrolledInfo)).toBe(false)
    expect(validReply('groups.info', { groupId }, enrolledInfo, true)).toBe(true)

    // Hosted sync inputs.
    expect(validHostedInput('groups.hosted.sync', {})).toBe(true)
    expect(validHostedInput('groups.hosted.sync', { extra: true })).toBe(false)
    // Clearing deletes this device's Group keys: MMS decides it, and no window can ask for it.
    expect(HOSTED_GROUP_METHODS).not.toContain('groups.hosted.clear')
  })

  it('accepts optional inactive: true on bots in groups.info and rejects any other value', () => {
    const baseInfo = {
      ...summary,
      retentionDays: 7,
      members: [{ memberId, name: 'Lee', role: 'member' }]
    }
    const baseBot = { botId: botA, name: 'Helper', ownerMemberId: memberId, online: false }
    expect(validReply('groups.info', { groupId }, { ...baseInfo, bots: [baseBot] })).toBe(true)
    expect(
      validReply('groups.info', { groupId }, { ...baseInfo, bots: [{ ...baseBot, inactive: true }] })
    ).toBe(true)
    expect(
      validReply(
        'groups.info',
        { groupId },
        { ...baseInfo, bots: [{ ...baseBot, inactive: true, online: true }] }
      )
    ).toBe(false)
    for (const bad of [false, 'true', 1, null, undefined, {}]) {
      expect(
        validReply('groups.info', { groupId }, { ...baseInfo, bots: [{ ...baseBot, inactive: bad }] })
      ).toBe(false)
    }
  })
})

describe('what is read back, at any size', () => {
  const ids = (n: number, digit: string) => Array.from({ length: n }, (_, i) => digit.repeat(24) + i.toString(16).padStart(8, '0'))

  it('takes a message longer than 16K with more than 32 mentions, though a send keeps both limits', () => {
    const long = { ...message, text: 'x'.repeat(40_000), botId: botA, mentions: ids(40, 'f') }
    expect(validReply('groups.open', channel, { ...channel, head: message.sequence, messages: [long] })).toBe(true)
    expect(watchEvent({ ev: 'groups.changed', ...channel, reason: 'message', head: '9', mentions: ids(40, 'f') })).not.toBeNull()
    // What this computer writes stays within what every reader takes: long bodies are a later stage.
    expect(validInput('groups.send', { ...send, text: long.text })).toBe(false)
    // Mentions past 32 only where the Group takes them (`GroupService.call` checks), and when that stage is on.
    expect(validInput('groups.send', { ...send, mentions: ids(33, 'f') })).toBe(true)
    expect(groupMentionLimit()).toBe(GROUP_SEND_MENTIONS)
    expect(groupMentionLimit({ unbounded: true, longBody: true }, false)).toBe(GROUP_SEND_MENTIONS)
    expect(groupMentionLimit({ unbounded: true, longBody: false }, true)).toBeUndefined()
    expect(groupMentionLimit({ unbounded: true, longBody: true })).toBeUndefined()
    expect(groupMentionLimit({ unbounded: false, longBody: true }, true)).toBe(GROUP_SEND_MENTIONS)
    expect(groupMentionLimit(undefined, true)).toBe(GROUP_SEND_MENTIONS)
    expect(groupMentionsFit(32)).toBe(true)
    expect(groupMentionsFit(33)).toBe(false)
    expect(groupMentionsFit(40, { unbounded: true, longBody: true }, false)).toBe(false)
    expect(groupMentionsFit(40, { unbounded: true, longBody: true })).toBe(true)
    expect(groupMentionsFit(40, { unbounded: true, longBody: false }, true)).toBe(true)
    expect(groupMentionsFit(40, { unbounded: false, longBody: true }, true)).toBe(false)
    expect(groupMentionsFit(40, undefined, true)).toBe(false)
  })

  it('takes a Group with more than 256 channels, and a watch of all of them', () => {
    const channels = ids(300, 'c').map((channelId, i) => ({ ...general, channelId, name: i ? `c${i}` : 'general', isGeneral: i === 0 }))
    expect(validReply('groups.list', {}, { groups: [{ ...summary, channels }] })).toBe(true)
    const channelIds = channels.map((c) => c.channelId)
    const watch = { groupId, channels: channelIds.map((channelId) => ({ channelId, head: '1' })) }
    expect(validWatchAck({ groupId, channelIds }, watch)).toBe(true)
  })

  it('lifts about and revise text caps only when the matching uncapped flag is true', () => {
    const baseRights = {
      groupId, botId: botA, expectedVersion: 1, rolesVersion: 1, opId: 'save-1', skills: [],
      abilities: [{ abilityId: 'answer', version: 1, to: [{ kind: 'everyone' as const }] }]
    }
    const longAbout = 'a'.repeat(2001)
    expect(validPermissionInput('groups.rights.save', { ...baseRights, about: longAbout })).toBe(false)
    expect(validPermissionInput('groups.rights.save', { ...baseRights, about: longAbout }, { botText: false })).toBe(false)
    expect(validPermissionInput('groups.rights.save', { ...baseRights, about: longAbout }, { botText: true })).toBe(true)
    expect(validPermissionInput('groups.rights.save', { ...baseRights, about: longAbout + '\u0000' }, { botText: true })).toBe(false)

    const baseRevise = { approvalId: 'ap-1', opId: 'rev-1', digest: 'a'.repeat(64) }
    const longText = 'x'.repeat(4001)
    expect(validPermissionInput('groups.approvals.revise', { ...baseRevise, text: longText })).toBe(false)
    expect(validPermissionInput('groups.approvals.revise', { ...baseRevise, text: longText }, { approvals: false })).toBe(false)
    expect(validPermissionInput('groups.approvals.revise', { ...baseRevise, text: longText }, { approvals: true })).toBe(true)
  })
})
