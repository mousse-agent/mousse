import type { GroupMethod, GroupReactions, GroupReceipt, GroupSend } from '../../../src/shared/groups'
import type { GroupDisplayMessage } from '../../../src/renderer/components/groups/GroupConversation'
import type { atlas } from './atlas'

/**
 * `at`: when the server took it. The sample server says so as the Groups client does, in `committed`.
 * `replyTo`: the message that a reply also sent to the channel answers. Replies exist in this sample only.
 */
export type SampleMessage = GroupDisplayMessage & { replyTo?: string }

const asRead = ({ at, ...message }: SampleMessage) => ({ ...message, ...(at === undefined ? {} : { committed: Date.parse(at) }) })

const MINUTE = 60_000
/** Who wrote it, when (minutes before the last message of its day), and the words. */
type Line = [who: 'jo' | 'sam' | 'lee', before: number, text: string]
const YESTERDAY: Line[] = [
  ['sam', 6, 'I put two poster drafts in the folder: one with the big paper crane, one with just the title.'],
  ['sam', 6, 'Both have the new room number.'],
  ['lee', 3, 'The crane caught my eye first. The date is a bit small though.'],
  ['jo', 0, 'Agreed. I can make the date bigger tonight.']
]
/** What Sam asks in #design. */
export const QUESTION = 'Which poster should we use for Saturday?'
const TODAY: Line[] = [
  ['jo', 29, 'Morning! The date is bigger now, and the address sits right under it.'],
  ['sam', 26, 'Much easier to read from across the room.'],
  ['lee', 23, 'Cream paper would suit the crane. I’ll ask what 30 copies cost.'],
  ['lee', 5, '30 copies can be ready on Friday afternoon. They need the file by tomorrow.'],
  ['sam', 2, 'Good to know, thanks.'],
  ['sam', 2, QUESTION],
  ['lee', 0, 'I can put them up on Friday evening once we have picked one.']
]

/** What came back under Sam's question (minutes before now). */
const REPLIES: Line[] = [
  ['lee', 4, 'The crane. My neighbour asked about it when she saw the draft.'],
  ['sam', 3, 'I’d go with the crane too. The plain one looks like a notice.'],
  ['lee', 1, 'Then it’s up to you, Jo. The print shop needs the file by tomorrow.']
]
export const posterReplies = (now: number): SampleMessage[] =>
  REPLIES.map(([memberId, before, text], index) => ({ memberId, text, at: new Date(now - before * MINUTE).toISOString(), messageId: 'reply-' + (index + 1), sequence: String(index + 1) }))

/** The poster talk in Atlas #design: yesterday from 16:38, today until three minutes before `now`. */
export function posterChat(now: number): SampleMessage[] {
  const yesterday = new Date(now)
  yesterday.setDate(yesterday.getDate() - 1)
  const days: [number, Line[]][] = [
    [yesterday.setHours(16, 44, 20, 0), YESTERDAY],
    [now - 3 * MINUTE, TODAY]
  ]
  return days
    .flatMap(([end, lines]) => lines.map(([memberId, before, text]) => ({ memberId, text, at: new Date(end - before * MINUTE).toISOString() })))
    .map((message, index) => ({ ...message, messageId: 'poster-' + (index + 1), sequence: String(index + 1) }))
}

/**
 * Atlas with a chat that works: Jo (you), Sam and Lee in #design. Answers the Group calls the window makes, so its real
 * store, outbox and components run. `sending`: what becomes of a message sent here; those that wait go through one by one on `release`.
 */
export function atlasChat(
  api: ReturnType<typeof atlas>,
  { messages = posterChat(Date.now()), sending = 'ok' }: { messages?: SampleMessage[]; sending?: 'ok' | 'waits' | 'fails' } = {}
) {
  Object.assign(api.group, {
    myMemberId: 'jo',
    members: [
      { memberId: 'jo', name: 'Jo', role: 'owner' },
      { memberId: 'sam', name: 'Sam', role: 'member' },
      { memberId: 'lee', name: 'Lee', role: 'member' }
    ],
    bots: []
  })
  for (const channel of api.group.channels) channel.unread = 0
  const dated = messages.some((m) => m.at)
  const logs = new Map([['atlas/design', messages]])
  /** Messages on their way, the longest waiting first. A channel and its replies each send one at a time. */
  const waiting: (() => void)[] = []
  /** The answer to each message taken, by the ID its sender gave it. */
  const receipts = new Map<string, GroupReceipt>()
  /** Who reacted to each message, and how often that changed. */
  const reacted = new Map<string, { version: number; by: Map<string, string> }>()
  const reactionsOf = (messageId: string): GroupReactions => {
    const { version, by } = reacted.get(messageId) ?? { version: 0, by: new Map<string, string>() }
    return {
      messageId,
      version: String(version),
      reactions: [...new Set(by.values())].map((emoji) => ({ emoji, memberIds: [...by].filter(([, e]) => e === emoji).map(([id]) => id) }))
    }
  }
  const sample = {
    sending,
    reactionsOf,
    /** Sets one person's reaction, as from any of their devices. */
    react(messageId: string, memberId: string, emoji: string | null) {
      const { version, by } = reacted.get(messageId) ?? { version: 0, by: new Map<string, string>() }
      if ((by.get(memberId) ?? null) === emoji) return
      const next = new Map(by)
      next.delete(memberId)
      if (emoji !== null) next.set(memberId, emoji)
      reacted.set(messageId, { version: version + 1, by: next })
    },
    /** Lets the message that waits longest through. */
    release: () => waiting.shift()?.(),
    dated,
    messages: (groupId: string, channelId: string): readonly SampleMessage[] => logs.get(`${groupId}/${channelId}`) ?? [],
    /** This person's ID in a Group, whichever one is open. */
    me: (groupId: string) => (groupId === api.other.groupId ? api.other : api.group).myMemberId,
    /** What the server does with a message on its way: makes it wait, refuses it, or writes it, once however often it comes. */
    async take({ groupId, channelId, clientMessageId }: GroupSend, write: () => Pick<GroupReceipt, 'messageId' | 'sequence'>): Promise<GroupReceipt> {
      if (sample.sending === 'waits') await new Promise<void>((resolve) => waiting.push(resolve))
      if (sample.sending === 'fails') throw Object.assign(new Error(), { code: 'invalid_request' })
      const known = receipts.get(clientMessageId)
      if (known) return known
      const { messageId, sequence } = write()
      const receipt = { groupId, channelId, clientMessageId, messageId, sequence, ...(dated ? { committed: Date.now() } : {}) }
      receipts.set(clientMessageId, receipt)
      return receipt
    },
    /** Writes a message of this member's to the channel. */
    post(groupId: string, channelId: string, text: string, replyTo?: string): SampleMessage {
      const log = sample.messages(groupId, channelId)
      const sequence = String(log.length + 1)
      const message: SampleMessage = {
        messageId: 'sent-' + sequence,
        sequence,
        memberId: sample.me(groupId),
        text,
        ...(dated ? { at: new Date().toISOString() } : {}),
        ...(replyTo ? { replyTo } : {})
      }
      logs.set(`${groupId}/${channelId}`, [...log, message])
      return message
    },
    async request(method: string, input: never): Promise<unknown> {
      const { groupId, channelId } = input as { groupId: string; channelId: string }
      const log = logs.get(`${groupId}/${channelId}`) ?? []
      switch (method as GroupMethod | 'groups.away' | 'groups.capabilities') {
        case 'groups.away':
          return {}
        case 'groups.capabilities':
          return { capabilities: ['groups.list', 'groups.reactions', 'groups.react'] }
        case 'groups.list':
          return api['groups.list'](input)
        case 'groups.info':
          return api['groups.info'](input)
        case 'groups.channels.info': {
          const channel = await api['groups.channels.info'](input)
          return { ...channel, memberIds: (await api['groups.info']({ groupId })).members.map((m) => m.memberId), botIds: (await api['groups.info']({ groupId })).bots.map((b) => b.botId) }
        }
        case 'groups.open': {
          const { after = '0' } = input as { after?: string }
          return { groupId, channelId, head: String(log.length), messages: log.filter((m) => Number(m.sequence) > Number(after)).map(asRead) }
        }
        case 'groups.reactions':
          return { groupId, channelId, messages: (input as { messageIds: string[] }).messageIds.map(reactionsOf) }
        case 'groups.react': {
          const { messageId, emoji } = input as { messageId: string; emoji: string | null }
          sample.react(messageId, sample.me(groupId), emoji)
          return { groupId, channelId, ...reactionsOf(messageId) }
        }
        case 'groups.send': {
          const message = input as GroupSend
          return sample.take(message, () => sample.post(groupId, channelId, message.text))
        }
        default:
          throw Object.assign(new Error('Unavailable in this sample'), { code: 'unavailable' })
      }
    }
  }
  return sample
}
