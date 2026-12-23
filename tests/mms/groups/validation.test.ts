import { describe, expect, it } from 'vitest'
import { validHostedInput, validInput, validReply, validWatchAck, watchEvent } from '../../../src/mms/groups/validation'
import { HOSTED_GROUP_METHODS, type GroupSend } from '../../../src/shared/groups'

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
const botB = '2'.repeat(32)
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

describe('Groups v1 validation', () => {
  it('accepts only complete exact calls with bounded canonical wire values', () => {
    expect(validInput('groups.list', {})).toBe(true)
    expect(validInput('groups.send', send)).toBe(true)
    expect(validInput('groups.send', { ...send, mentions: [botA, botB] })).toBe(true)
    for (const patch of [
      { mentions: undefined },
      { mentions: ['not-hex'] },
      { mentions: [botA, botA] },
      { mentions: Array.from({ length: 33 }, (_, i) => i.toString(16).padStart(32, '0')) },
      { mentions: Object.assign([botA], { extra: true }) },
      { parent: null },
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
    const page = { ...channel, head: message.sequence, messages: [message] }
    expect(validReply('groups.open', { ...channel, after: '9007199254740992' }, page)).toBe(true)
    expect(validReply('groups.open', { ...channel, after: '1' }, page)).toBe(false)
    expect(
      validReply('groups.open', channel, {
        ...page,
        messages: [message, { ...message, messageId: memberId }]
      })
    ).toBe(false)
    expect(validReply('groups.open', channel, { ...page, groupId: memberId })).toBe(false)
  })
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
