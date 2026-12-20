import { describe, expect, it } from 'vitest'
import { validInput, validReply } from '../../../src/mms/groups/validation'
import type { GroupSend } from '../../../src/shared/groups'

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
