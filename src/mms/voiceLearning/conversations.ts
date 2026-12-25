import type { ChatMessage, Thread } from '../../shared/types'
import type { BotMessageRow } from '../bots/store/BotStore'
import { redactSecrets } from '../../shared/errors'
import { redactSensitiveText } from '../integrations/secrets'
import type { LearningExchange } from './learn'

/** One message of a conversation, whichever store it is kept in. */
export interface ConversationMessage {
  at: string
  from: 'person' | 'agent'
  text: string
  spoken: boolean
}

export interface CollectedExchange extends LearningExchange {
  /** When its spoken message was said. */
  at: string
}

/** The most of one message, and of one day, that is sent. */
const MESSAGE_CHARS = 1_500
const DAY_CHARS = 60_000
/** Messages after a spoken one that may correct it. */
const AFTER = 3

const clip = (text: string): string => redactSensitiveText(redactSecrets(text)).slice(0, MESSAGE_CHARS)

/** What a thread's transcript says between the person and the agent: no hidden, agent-sent, scheduled or system row. */
export function threadConversation(messages: readonly ChatMessage[]): ConversationMessage[] {
  return messages.flatMap((message): ConversationMessage[] => {
    if (message.role === 'system' || message.hidden || message.notSent || !message.content.trim()) return []
    if (message.role === 'user' && (message.origin || message.scheduled || message.subagentNotice || message.backgroundNotice || message.settleNotice)) return []
    return [{ at: message.timestamp, from: message.role === 'user' ? 'person' : 'agent', text: message.content, spoken: message.role === 'user' && message.spoken === true }]
  })
}

/** What a bot's chat says between its owner and the bot. */
export function botConversation(rows: readonly BotMessageRow[]): ConversationMessage[] {
  return rows.flatMap((row): ConversationMessage[] =>
    row.kind === 'text' && row.text.trim() ? [{ at: row.at, from: row.author === 'owner' ? 'person' : 'agent', text: row.text, spoken: row.author === 'owner' && row.spoken === true }] : [])
}

/** The spoken messages said after `after` up to `through`, each with the message before it and the few after it. */
export function spokenExchanges(messages: readonly ConversationMessage[], after: string, through: string, name: string): CollectedExchange[] {
  return messages.flatMap((message, index): CollectedExchange[] => {
    if (!message.spoken || message.at <= after || message.at > through) return []
    const from = Math.max(0, index - 1)
    const around = messages.slice(from, index + 1 + AFTER)
    return [{ at: message.at, messages: around.map((each, offset) => ({ id: `${name}.${from + offset}`, from: each.from, text: clip(each.text), spoken: each.spoken })) }]
  })
}

/** The oldest exchanges that fit one day's request, and the time they reach: the rest wait for the next day. */
export function oneDay(exchanges: readonly CollectedExchange[], through: string): { exchanges: CollectedExchange[]; through: string } {
  const sorted = [...exchanges].sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0))
  let chars = 0
  for (const [index, exchange] of sorted.entries()) {
    chars += exchange.messages.reduce((sum, message) => sum + message.text.length, 0)
    // Two said at the same instant go together: the time reached must not pass over one left behind.
    if (chars > DAY_CHARS && index > 0 && sorted[index - 1]!.at !== exchange.at) return { exchanges: sorted.slice(0, index), through: sorted[index - 1]!.at }
  }
  return { exchanges: sorted, through }
}

export interface ConversationSources {
  threads: { listAllThreads(): Thread[]; loadThreadDataAsync(id: string): Promise<{ messages: ChatMessage[] }> }
  /** Whether a thread may be read: false for a private thread, one below it, and a bot's own thread. */
  readable(thread: Thread): boolean
  bots(): Array<{ id: string; messages: BotMessageRow[] }>
}

/** Every spoken exchange after `after` this computer may read. Threads not touched since are never opened. */
export async function collectExchanges(sources: ConversationSources, after: string, through: string, signal: AbortSignal): Promise<CollectedExchange[]> {
  const found: CollectedExchange[] = []
  for (const [index, thread] of sources.threads.listAllThreads().entries()) {
    if (signal.aborted) return []
    if (thread.updatedAt <= after || !sources.readable(thread)) continue
    try {
      const { messages } = await sources.threads.loadThreadDataAsync(thread.id)
      found.push(...spokenExchanges(threadConversation(messages), after, through, `t${index}`))
    } catch {
      // A thread that was deleted or cannot be read teaches nothing; the others still do.
    }
  }
  for (const [index, bot] of sources.bots().entries()) found.push(...spokenExchanges(botConversation(bot.messages), after, through, `b${index}`))
  return found
}
