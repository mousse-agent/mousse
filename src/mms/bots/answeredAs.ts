import type { BotDefinition } from '../../shared/bots/personal/definition'
import { dataFrame } from '../../shared/bots/personal/dataFrames'
import type { BotMemoryEntry } from '../../shared/bots/personal/memory'
import { threadLink } from '../../shared/threadLink'
import type { Thread } from '../../shared/types'
import { maskMemoryEntry } from './memory/guard'
import type { BotJournalInput } from './seams'

/** The bot's current role and kept memories, without an activation or bot tools. */
export function answeredAsPreamble(
  bot: Pick<BotDefinition, 'name' | 'role'>,
  memories: readonly BotMemoryEntry[],
  now: number
): string {
  // The thread's agent has no way to look an entry up, so a password in one is only marked as held back.
  const kept = memories.flatMap(({ text, status, until }) =>
    status === 'active' && text && (!until || Date.parse(until) > now)
      ? [dataFrame('kept bot memory (read only)', maskMemoryEntry(text))]
      : [])
  return [
    'Answer this thread as the bot described below. Use the thread’s usual tools and permissions.',
    dataFrame('the bot definition', `Name: ${bot.name}\nRole: ${bot.role}`),
    ...kept
  ].join('\n\n')
}

const answerKind = { quick_chat: 'Quick chat', meeting_notes: 'Meeting notes' } as const

/** A stable source key lets later turn endings retry the same journal entry. */
export function answeredAsJournalRow(thread: Pick<Thread, 'id' | 'name'>, answer: NonNullable<Thread['answeredAs']>): BotJournalInput {
  const link = threadLink(thread.id)
  return {
    botId: answer.botId,
    kind: 'notice',
    who: 'mousse',
    sourceKey: `answered-as:${thread.id}`,
    threadId: thread.id,
    text: `${answerKind[answer.kind]}: ${thread.name}\n${link}`,
    json: { v: 1, kind: answer.kind, title: thread.name, link }
  }
}
