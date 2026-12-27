import type { GroupMethod, GroupSend } from '../../../src/shared/groups'
import type { GroupDisplayMessage } from '../../../src/renderer/components/groups/GroupConversation'
import type { atlas } from './atlas'

/** `at` is part of this sample only: Spaces sends no times yet. */
export type SampleMessage = GroupDisplayMessage

const MINUTE = 60_000
/** Who wrote it, when (minutes before the last message of its day), and the words. */
type Line = [who: 'jo' | 'sam' | 'lee', before: number, text: string]
const YESTERDAY: Line[] = [
  ['sam', 6, 'I put two poster drafts in the folder: one with the big paper crane, one with just the title.'],
  ['sam', 6, 'Both have the new room number.'],
  ['lee', 3, 'The crane caught my eye first. The date is a bit small though.'],
  ['jo', 0, 'Agreed. I can make the date bigger tonight.']
]
const TODAY: Line[] = [
  ['jo', 29, 'Morning! The date is bigger now, and the address sits right under it.'],
  ['sam', 26, 'Much easier to read from across the room.'],
  ['lee', 23, 'Cream paper would suit the crane. I’ll ask what 30 copies cost.'],
  ['lee', 5, '30 copies can be ready on Friday afternoon. They need the file by tomorrow.'],
  ['sam', 2, 'Good to know, thanks.'],
  ['sam', 2, 'Which poster should we use for Saturday?'],
  ['lee', 0, 'I can put them up on Friday evening once we have picked one.']
]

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
 * store, outbox and components run. `sending`: what becomes of a message sent here; one that waits goes through on `release`.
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
  const sample = {
    sending,
    /** Lets the message that waits through. */
    release: () => {},
    async request(method: string, input: never): Promise<unknown> {
      const { groupId, channelId } = input as { groupId: string; channelId: string }
      const log = logs.get(`${groupId}/${channelId}`) ?? []
      switch (method as GroupMethod | 'groups.away') {
        case 'groups.away':
          return {}
        case 'groups.capabilities':
          return { capabilities: ['groups.list'] }
        case 'groups.list':
          return api['groups.list'](input)
        case 'groups.info':
          return api['groups.info'](input)
        case 'groups.channels.info': {
          const channel = await api['groups.channels.info'](input)
          return { ...channel, memberIds: (await api['groups.info']({ groupId })).members.map((m) => m.memberId), botIds: [] }
        }
        case 'groups.open': {
          const { after = '0' } = input as { after?: string }
          return { groupId, channelId, head: String(log.length), messages: log.filter((m) => Number(m.sequence) > Number(after)) }
        }
        case 'groups.send': {
          const { clientMessageId, text } = input as GroupSend
          if (sample.sending === 'waits') await new Promise<void>((resolve) => (sample.release = resolve))
          if (sample.sending === 'fails') throw Object.assign(new Error(), { code: 'invalid_request' })
          const sequence = String(log.length + 1)
          const message: SampleMessage = { messageId: 'sent-' + sequence, sequence, memberId: api.group.myMemberId, text, ...(dated ? { at: new Date().toISOString() } : {}) }
          logs.set(`${groupId}/${channelId}`, [...log, message])
          return { groupId, channelId, clientMessageId, messageId: message.messageId, sequence }
        }
        default:
          throw Object.assign(new Error('Unavailable in this sample'), { code: 'unavailable' })
      }
    }
  }
  return sample
}
