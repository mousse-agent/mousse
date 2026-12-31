import type { GroupMessageFile } from './groupFiles'

/**
 * Messages of a Group's channels, as its client gives them. One shape everywhere: on a page, by ID and live. It is always
 * the message as it stands now, so one with a higher `clock` replaces another whole (`groupCopy`).
 */
type Channel = { groupId: string; channelId: string }

export type GroupReaction = { emoji: string; memberIds: string[] }
/** Whom the words call: everyone in the channel, or everyone in it who is online. */
export type GroupEveryone = 'channel' | 'here'

export type GroupReplies = {
  count: number
  lastSequence: string
  lastAt: number
  /** The last people and bots who wrote, newest first. */
  writers: { memberId: string; botId?: string }[]
  /** They count as unread for this person: they wrote the message, wrote there, or were named. */
  following?: true
  unread?: number
}

/** `version`: which choice this is. `message`: the chosen reply as it stands now. */
export type GroupAnswer = {
  version: string
  state: 'chosen' | 'changed' | 'removed' | 'none'
  by?: string
  at?: number
  message?: GroupMessage
}

export type GroupMessage = {
  messageId: string
  /** Its number in the channel. Replies take numbers too, so the main list skips some. */
  sequence: string
  /** The channel's clock when anything about this message last changed. */
  clock: string
  /** The message it replies to. */
  parentId?: string
  /** A reply that stands in the main list too. */
  alsoInChannel?: true
  /** Who wrote it. Of a bot's message: the bot's owner. */
  memberId: string
  botId?: string
  /** When it was written, and when the server took it (Unix ms). */
  created: number
  committed: number
  text: string
  /** Which words these are. Given back as it is, never computed with. */
  version: string
  edited?: number
  /** Bots and people the words name. */
  mentions?: string[]
  people?: string[]
  everyone?: GroupEveryone
  files?: GroupMessageFile[]
  /** The text only stands in for the files, for an app that knows none: it is not shown. */
  fallback?: true
  /** Nothing is left of it but its place and its replies. */
  removed?: { by: string; at: number }
  reactions?: GroupReaction[]
  replies?: GroupReplies
  answer?: GroupAnswer
  /** On a bot's answer: what it answers. `changed`: the question was edited since. */
  question?: { messageId: string; changed?: true }
  /** One of the `clientMessageIds` asked about: the client matched this message to its own record of that send. */
  clientMessageId?: string
  /** Live only: what did not fit. The message is read by its ID. */
  partial?: ('text' | 'files' | 'reactions' | 'answer')[]
}
/** A message that is no longer kept. */
export type ExpiredMessage = { messageId: string; expired: true }
export const isExpired = (message: GroupMessage | ExpiredMessage): message is ExpiredMessage => 'expired' in message

/** A page of the main list, or with `parentId` of the replies of one message. */
export type GroupMessagePage = Channel & {
  parentId?: string
  parent?: GroupMessage | ExpiredMessage
  clock: string
  /** The channel's newest number, replies included. */
  head: string
  /** Messages up to this one are no longer kept. */
  floor?: string
  /** Every message of this list with a number from `from` to `to` is in `messages`. */
  from: string
  to: string
  older?: true
  newer?: true
  messages: GroupMessage[]
  /** On the newest page of the main list: the messages of this channel under which replies are unread, the newest reply first. */
  repliesTo?: string[]
  /** What the replies in the main list answer, where it is not in `messages`. */
  parents?: (GroupMessage | ExpiredMessage)[]
  maxRead?: string
}

/**
 * Sends of this window that may have arrived, at most `GROUP_SENT_IDS`. The Group's client alone compares them with the
 * messages it reads, on this computer. A message without a name says nothing about them.
 */
export type AskSent = { clientMessageIds?: string[] }
export const GROUP_SENT_IDS = 64
/** Messages one `groups.messages.get` may ask for. */
export const GROUP_MESSAGE_IDS = 64
/** Messages a page names in `repliesTo`. */
export const GROUP_REPLIES_TO = 8

type List = Channel & { parentId?: string }
export type GroupPageInput = List & AskSent
export type GroupHistoryInput = GroupPageInput & ({ before: string } | { after: string } | { around: string } | object)

/** A change, saved whole before its first try and repeated unchanged: the server answers it with its first receipt. */
type Change = Channel & { messageId: string; opId: string; createdAt: number }
export type GroupRemoveMessage = Change
export type GroupEditMessage = Change & { seen: string; text: string; mentions: string[]; people?: string[]; everyone?: GroupEveryone }
export type GroupAnswerInput = Change & { seen: string; answer: { messageId: string; version: string } | null }
/** `changed`: somebody was faster, and nothing was written. `gone`: nothing is left of that message to change. */
export type GroupChangeResult =
  | { state: 'saved' | 'changed'; message: GroupMessage }
  | { state: 'gone'; messageId: string; reason: 'removed' | 'expired' }

export type GroupMessageCalls = {
  /** The newest page. That list counts as read. */
  'groups.open': [GroupPageInput, GroupMessagePage]
  /** A page before or after a number, around a message, or the newest one. It marks nothing. */
  'groups.history': [GroupHistoryInput, GroupMessagePage]
  'groups.messages.get': [Channel & { messageIds: string[] }, Channel & { clock: string; messages: GroupMessage[]; gone: string[] }]
  'groups.messages.read': [List & { sequence: string }, List & { maxRead: string; unread: number }]
  'groups.messages.edit': [GroupEditMessage, GroupChangeResult]
  'groups.messages.remove': [GroupRemoveMessage, GroupChangeResult]
  'groups.messages.answer': [GroupAnswerInput, GroupChangeResult]
  /** One emoji of this person, on or off. */
  'groups.react': [Channel & { messageId: string; emoji: string; on: boolean }, Channel & { message: GroupMessage }]
}
export type GroupMessageMethod = keyof GroupMessageCalls
export const GROUP_MESSAGE_METHODS = [
  'groups.open',
  'groups.history',
  'groups.messages.get',
  'groups.messages.read',
  'groups.messages.edit',
  'groups.messages.remove',
  'groups.messages.answer',
  'groups.react'
] as const satisfies readonly GroupMessageMethod[]

/** What happened to messages of a watched channel. Only these move how far a copy of the channel has come. */
export type GroupMessagesEvent =
  /** New and changed messages, each whole. `more`: others are on their way, and until then a list can miss one in between. */
  | (Channel & { reason: 'messages'; place: string; clock: string; messages: GroupMessage[]; more?: true })
  /** Messages up to `floor` are no longer kept. */
  | (Channel & { reason: 'reset'; cause: 'floor'; place: string; floor: string })
  /** This person read a list, on any device. `unread` only with the replies of a message. */
  | (Channel & { reason: 'read'; place: string; parentId?: string; maxRead: string; unread?: number })
