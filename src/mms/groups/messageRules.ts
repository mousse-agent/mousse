import { isGroupFileName, isGroupFileSize, isGroupFileType } from '../../shared/groupFiles'
import { isInList, MAIN_LIST, type PackedGroupCopy } from '../../shared/groupCopy'
import { isGroupMessageBody } from '../../shared/groups'
import {
  GROUP_MESSAGE_IDS,
  GROUP_REPLIES_TO,
  GROUP_SENT_IDS,
  type GroupHistoryInput,
  type GroupMessage,
  type GroupMessageCalls,
  type GroupMessageMethod,
  type GroupMessagePage
} from '../../shared/groupMessages'
import { ANY, count, exact, id, inputList, list, millis, sequence, type Fields, type Rule } from './rules'

/**
 * The messages of channels as the Group's client and the windows exchange them (`groupMessages`). What is read is taken
 * at any size, as a newer writer may send more than this one does.
 */
const channel = { groupId: id, channelId: id }
export const yes: Rule = (v) => v === true
const words: Rule = (v) => typeof v === 'string' && !/\p{Cs}/u.test(v)
/** An opaque name of a state of something, given back as it is. */
const version: Rule = (v) => typeof v === 'string' && /^[\x21-\x7e]{1,256}$/.test(v)
const some = (rule: Rule): Rule => (v) => list(rule, undefined, ANY)(v) && (v as unknown[]).length > 0

export const sha256: Rule = (v) => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v)
export const index: Rule = (v) => Number.isSafeInteger(v) && (v as number) >= 0
export const fileInfo = { name: isGroupFileName, type: isGroupFileType, size: isGroupFileSize }
/** The files of a message, in their order. */
export const validMessageFiles: Rule = (v) =>
  Array.isArray(v) && v.length > 0 && v.every((file, at) => exact({ ...fileInfo, index, sha256 })(file) && file.index === at)

/** What Spaces takes as a reaction: at most 32 bytes, without ASCII letters or digits, spaces or control characters. */
const emoji: Rule = (v) => typeof v === 'string' && v.length > 0 && Buffer.byteLength(v) <= 32 && !/[A-Za-z0-9\s\p{Cc}\p{Cs}]/u.test(v)
const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' })
// Only for what is sent: a server that knows newer emoji than this app must not make a whole page unreadable.
const oneEmoji: Rule = (v) => emoji(v) && [...graphemes.segment(v as string)].length === 1

const everyone: Rule = (v) => v === 'channel' || v === 'here'
const facts = { messageId: id, sequence, clock: count, memberId: id, created: millis, committed: millis, text: words, version }
const details = {
  parentId: id,
  alsoInChannel: yes,
  botId: id,
  edited: millis,
  mentions: list(id, undefined, ANY),
  people: list(id, undefined, ANY),
  everyone,
  files: validMessageFiles,
  fallback: yes,
  removed: exact({ by: id, at: millis }),
  reactions: list(exact({ emoji, memberIds: some(id) }), 'emoji', ANY),
  question: exact({ messageId: id }, { changed: yes }),
  clientMessageId: id
}
const partial = some((v) => v === 'text' || v === 'files' || v === 'reactions' || v === 'answer')
const replies = exact(
  { count: index, lastSequence: sequence, lastAt: millis, writers: list(exact({ memberId: id }, { botId: id }), undefined, 5) },
  { following: yes, unread: index }
)
const answerWith = (message: Rule) =>
  exact({ version, state: (v) => ['chosen', 'changed', 'removed', 'none'].includes(v as string) }, { by: id, at: millis, message })
const whole = (optional: Fields): Rule => {
  const chosen = exact(facts, { ...details, ...optional })
  const rule = exact(facts, { ...details, ...optional, replies, answer: answerWith(chosen) })
  return (v) => rule(v) && (!(v as GroupMessage).alsoInChannel || !!(v as GroupMessage).parentId)
}
/** A message read, and one that came live, which can lack a part that did not fit. */
export const message = whole({})
const liveMessage = whole({ partial })
const expired = exact({ messageId: id, expired: yes })
const messageOrExpired: Rule = (v) => message(v) || expired(v)

const page = exact(
  { ...channel, clock: count, head: count, from: count, to: count, messages: list(message, 'messageId', ANY) },
  { parentId: id, parent: messageOrExpired, floor: count, older: yes, newer: yes, parents: list(messageOrExpired, 'messageId', ANY), repliesTo: list(id, undefined, GROUP_REPLIES_TO), maxRead: count }
)
const ascending = (messages: readonly GroupMessage[]) => messages.every((m, i) => !i || BigInt(m.sequence) > BigInt(messages[i - 1].sequence))
function validPage(input: GroupHistoryInput, value: GroupMessagePage): boolean {
  const { parentId, parent, clock, head, floor = '0', from, to, messages } = value
  const at = { before: undefined, after: undefined, around: undefined, ...input } as { before?: string; after?: string; around?: string }
  // Only a link to a message can lead into replies that were not named.
  if (parentId !== input.parentId && (at.around === undefined || input.parentId !== undefined)) return false
  if (parent && (parentId === undefined || parent.messageId !== parentId)) return false
  if (BigInt(floor) > BigInt(head) || !ascending(messages)) return false
  // Who reads back page by page has to come to an end.
  if (value.older && at.before !== undefined && BigInt(from) >= BigInt(at.before)) return false
  const named = messages.flatMap((m) => m.clientMessageId ?? [])
  return (
    named.every((one) => !!input.clientMessageIds?.includes(one)) &&
    new Set(named).size === named.length &&
    messages.every((m) => {
      const n = BigInt(m.sequence)
      return isInList(m, parentId ?? MAIN_LIST) && n >= BigInt(from) && n <= BigInt(to) && n > BigInt(floor) && n <= BigInt(head) && BigInt(m.clock) <= BigInt(clock) &&
        (at.before === undefined || n < BigInt(at.before)) && (at.after === undefined || n > BigInt(at.after)) && !(m.botId && m.clientMessageId)
    }) &&
    (at.around === undefined || messages.some((m) => m.messageId === at.around))
  )
}

/** When somebody wrote or did it (Unix ms). */
export const written: Rule = (v) => Number.isSafeInteger(v) && (v as number) >= 1
const askSent = { clientMessageIds: list(id, undefined, GROUP_SENT_IDS) }
const place = exact(channel, { parentId: id, ...askSent })
const change = { ...channel, messageId: id, opId: id, createdAt: written }
/** The people the words name, and whether they call everyone. */
export const addressed = { people: inputList(id, undefined, ANY), everyone }
const historyFrom = ([{}, { before: sequence }, { after: count }, { around: id }] as Fields[]).map((from) => exact({ ...channel, ...from }, { parentId: id, ...askSent }))
export const messageInputs: Record<GroupMessageMethod, Rule> = {
  'groups.open': place,
  'groups.history': (v) => historyFrom.some((rule) => rule(v)),
  'groups.messages.get': exact({ ...channel, messageIds: (v) => list(id, undefined, GROUP_MESSAGE_IDS)(v) && (v as unknown[]).length > 0 }),
  'groups.messages.read': exact({ ...channel, sequence }, { parentId: id }),
  // Blank text is for a message with files: only the server knows whether it has any.
  'groups.messages.edit': exact({ ...change, seen: version, text: (v) => isGroupMessageBody(v, [true]), mentions: inputList(id, undefined, ANY) }, addressed),
  'groups.messages.remove': exact(change),
  'groups.messages.answer': exact({ ...change, seen: version, answer: (v) => v === null || exact({ messageId: id, version })(v) }),
  'groups.react': exact({ ...channel, messageId: id, emoji: oneEmoji, on: (v) => typeof v === 'boolean' })
}
const changed: Rule = (v) =>
  exact({ state: (s) => s === 'saved' || s === 'changed', message })(v) ||
  exact({ state: (s) => s === 'gone', messageId: id, reason: (r) => r === 'removed' || r === 'expired' })(v)
export const messageOutputs: Record<GroupMessageMethod, Rule> = {
  'groups.open': page,
  'groups.history': page,
  'groups.messages.get': exact({ ...channel, clock: count, messages: list(message, 'messageId', GROUP_MESSAGE_IDS), gone: list(id, undefined, GROUP_MESSAGE_IDS) }),
  'groups.messages.read': exact({ ...channel, maxRead: count, unread: index }, { parentId: id }),
  'groups.messages.edit': changed,
  'groups.messages.remove': changed,
  'groups.messages.answer': changed,
  'groups.react': exact({ ...channel, message })
}
/** Whether an answer is one to this very question. Its shape was checked before. */
export function answersMessages(method: GroupMessageMethod, input: unknown, value: unknown): boolean {
  if (method === 'groups.open' || method === 'groups.history') return validPage(input as GroupHistoryInput, value as GroupMessagePage)
  if (method === 'groups.messages.get') {
    const asked = (input as GroupMessageCalls['groups.messages.get'][0]).messageIds
    const { messages, gone } = value as GroupMessageCalls['groups.messages.get'][1]
    const named = [...messages.map((m) => m.messageId), ...gone]
    return new Set(named).size === named.length && named.every((one) => asked.includes(one))
  }
  if (method === 'groups.messages.read') return (value as { parentId?: string }).parentId === (input as { parentId?: string }).parentId
  const { message: now } = value as { message?: GroupMessage }
  return !now || now.messageId === (input as { messageId: string }).messageId
}

/** What a message to be sent can say beside its words. */
export const sendDetails = { parentId: id, alsoInChannel: yes, ...addressed }
/** Only a reply can stand in the channel too. */
export const validPlacement = (v: unknown) => !(v as { alsoInChannel?: true }).alsoInChannel || !!(v as { parentId?: string }).parentId

/** The three events that tell what happened to messages of a channel. */
export const messageEvents = (tag: Fields): Rule[] => {
  const event = { ev: (v: unknown) => v === 'groups.changed', ...channel }
  return [
    exact({ ...event, reason: (v) => v === 'messages', place: version, clock: count, messages: list(liveMessage, 'messageId', ANY) }, { ...tag, more: yes }),
    exact({ ...event, reason: (v) => v === 'reset', cause: (v) => v === 'floor', place: version, floor: count }, tag),
    exact({ ...event, reason: (v) => v === 'read', place: version, maxRead: count }, { ...tag, parentId: id, unread: index })
  ]
}
export const validPlace = version

const stretch = exact({ from: count, to: count }, { live: yes, older: yes, maxRead: count })
/** A copy of a channel as it is kept on this computer. */
export const packedCopy = {
  required: {
    clock: count,
    head: count,
    lists: (v: unknown) => !!v && typeof v === 'object' && !Array.isArray(v) && Object.entries(v).every(([name, one]) => (name === MAIN_LIST || id(name)) && stretch(one)),
    messages: list(liveMessage, 'messageId', ANY)
  },
  optional: { place: version, floor: count }
}
export const isWholeCopy = ({ head, floor = '0', messages }: PackedGroupCopy) =>
  messages.every((m) => BigInt(m.sequence) > BigInt(floor) && BigInt(m.sequence) <= BigInt(head))
