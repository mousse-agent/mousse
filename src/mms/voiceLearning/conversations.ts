import type { ChatMessage, Thread } from '../../shared/types'
import type { BotMessageRow } from '../bots/store/BotStore'
import { redactSecrets } from '../../shared/errors'
import { redactSensitiveText } from '../integrations/secrets'
import type { LearningExchange } from './learn'

/** One message of a conversation, whichever store it is kept in. */
export interface ConversationMessage {
  /** When the agent got it: how far the reading is goes by this. */
  at: string
  /** When a spoken message that waited was said: what was said before Voice Learning was on is never read. */
  saidAt?: string
  from: 'person' | 'agent'
  text: string
  spoken: boolean
}

/** One thread or bot chat, and how far it was read. */
export interface Conversation {
  id: string
  after: string
  messages: ConversationMessage[]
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
    return [{
      at: message.timestamp,
      ...(message.saidAt ? { saidAt: message.saidAt } : {}),
      from: message.role === 'user' ? 'person' : 'agent',
      text: message.content,
      spoken: message.role === 'user' && message.spoken === true
    }]
  })
}

/** What a bot's chat says between its owner and the bot. */
export function botConversation(rows: readonly BotMessageRow[]): ConversationMessage[] {
  return rows.flatMap((row): ConversationMessage[] =>
    row.kind === 'text' && row.text.trim() ? [{ at: row.at, from: row.author === 'owner' ? 'person' : 'agent', text: row.text, spoken: row.author === 'owner' && row.spoken === true }] : [])
}

interface Stretch {
  /** `text` as it is sent. `id` is only this request's: the model is never told a thread's or bot's. */
  messages: Array<ConversationMessage & { id: string }>
}

/**
 * The stretches of a conversation around what was said, each message in at most one. Every message in them, not only
 * the spoken ones, was written after `since` (Voice Learning was on), was not read before, and is settled (`through`).
 */
function stretches({ after, messages }: Conversation, name: string, since: string, through: string): Stretch[] {
  const open = messages
    .map((message, index) => ({ ...message, id: `${name}.${index}` }))
    .filter((message) => message.at > after && message.at <= through && message.at > since && (message.saidAt ?? message.at) > since)
  const near = new Set(open.flatMap((message, index) => (message.spoken ? Array.from({ length: AFTER + 2 }, (_, step) => index - 1 + step) : [])))
  const found: Stretch[] = []
  for (const [index, full] of open.entries()) {
    if (!near.has(index)) continue
    const message = { ...full, text: clip(full.text) }
    if (near.has(index - 1) && index > 0) found.at(-1)!.messages.push(message)
    else found.push({ messages: [message] })
  }
  return found
}

/**
 * Where a day that is full ends: the index of its last message in `inOrder`, at most `fits`. It cuts no stretch when it
 * can. When it must, it cuts at the longest pause before something said, since a correction follows at once.
 */
function lastOfDay(inOrder: readonly ConversationMessage[], found: readonly Stretch[], fits: number): number {
  let best = { index: -1, pause: -1 }
  for (let index = Math.floor(fits / 2); index <= fits; index += 1) {
    const at = inOrder[index]!.at
    // Messages of the same instant go together: the time reached must not pass over one left behind.
    if (inOrder[index + 1]!.at === at) continue
    const pause = Math.min(...found.map(({ messages }) => {
      const next = messages.findIndex((message) => message.at > at)
      if (next <= 0) return Number.POSITIVE_INFINITY
      return messages[next]!.spoken ? Date.parse(messages[next]!.at) - Date.parse(messages[next - 1]!.at) : -1
    }))
    if (pause >= best.pause) best = { index, pause }
  }
  return best.index < 0 ? fits : best.index
}

/** One day's request: the oldest of what is new, as much as fits, and the time it reaches. The rest waits a day. */
export function oneDay(conversations: readonly Conversation[], since: string, through: string): { exchanges: LearningExchange[]; through: string } {
  const all = (until: string): Stretch[] => conversations.flatMap((conversation, index) => stretches(conversation, `c${index}`, since, until))
  const found = all(through)
  const inOrder = found.flatMap((stretch) => stretch.messages).sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0))
  let chars = 0
  const over = inOrder.findIndex((message) => (chars += message.text.length) > DAY_CHARS)
  const reached = over < 0 ? through : inOrder[lastOfDay(inOrder, found, over - 1)]!.at
  // Only more than a day's worth at one instant can still be too long; it is cut, since it cannot be split.
  let left = DAY_CHARS
  const fit = (text: string): string => {
    const part = text.slice(0, left)
    left -= part.length
    return part
  }
  const exchanges = (over < 0 ? found : all(reached)).map((stretch) => ({ messages: stretch.messages.map(({ id, from, text, spoken }) => ({ id, from, text: fit(text), spoken })) }))
  return { exchanges, through: reached }
}

export interface ConversationSources {
  threads: { listAllThreads(): Thread[]; loadThreadDataAsync(id: string): Promise<{ messages: ChatMessage[] }> }
  /** Whether a thread may be read: false for a private thread, one below it, and a bot's own thread. */
  readable(thread: Thread): boolean
  bots(): Array<{ id: string; messages: BotMessageRow[] }>
}

export interface Collected {
  conversations: Conversation[]
  /** Threads that could not be read this time, and how far each was read: they keep their place. */
  behind: Record<string, string>
}

/**
 * The conversations that may hold something said after `after`. `behind` names the threads that were read less far. A
 * thread not touched since is never opened.
 */
export async function collectConversations(sources: ConversationSources, after: string, behind: Readonly<Record<string, string>>, signal: AbortSignal): Promise<Collected> {
  const conversations: Conversation[] = []
  const unread: Record<string, string> = {}
  for (const thread of sources.threads.listAllThreads()) {
    if (signal.aborted) break
    const from = behind[thread.id] ?? after
    if (thread.updatedAt <= from || !sources.readable(thread)) continue
    try {
      const { messages } = await sources.threads.loadThreadDataAsync(thread.id)
      conversations.push({ id: thread.id, after: from, messages: threadConversation(messages) })
    } catch {
      unread[thread.id] = from
    }
  }
  for (const bot of sources.bots()) conversations.push({ id: bot.id, after, messages: botConversation(bot.messages) })
  return { conversations, behind: unread }
}
