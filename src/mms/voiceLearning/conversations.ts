import type { ChatMessage, Thread } from '../../shared/types'
import type { BotMessageRow } from '../bots/store/BotStore'
import { redactSecrets } from '../../shared/errors'
import { redactSensitiveText } from '../integrations/secrets'
import { correctionOf, type Correction, type LearningExchange } from './learn'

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
/** How far apart, in messages, two things said may be to belong together, and a correction to follow what it corrects. */
const NEAR = 4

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

/** Whether a message was written while Voice Learning was on, is new, and is settled. */
const isNew = (message: ConversationMessage, after: string, since: string, through: string): boolean =>
  message.at > after && message.at <= through && wasOn(message, since)
const wasOn = (message: ConversationMessage, since: string): boolean => message.at > since && (message.saidAt ?? message.at) > since

interface Said {
  at: string
  text: string
  /** Its place in its conversation, and which one that is in this request. */
  index: number
  conversation: number
}

/**
 * The correction the person makes in a message, typed or said, to something said shortly before. Read on this computer
 * only, so it looks back past what was read before: what it finds there is not sent.
 */
function correctionAt({ messages }: Conversation, index: number, since: string): Correction | undefined {
  const message = messages[index]!
  if (message.from !== 'person') return undefined
  const said = messages.slice(Math.max(0, index - NEAR), index).filter((each) => each.spoken && each.from === 'person' && wasOn(each, since)).at(-1)
  return said && correctionOf(message.text, said.text)
}

/**
 * What was said in voice chat and is new, as it is sent: nothing typed, dictated or written by an agent, and no
 * correction that is understood here already.
 */
const newlySaid = (conversations: readonly Conversation[], since: string, through: string): Said[] =>
  conversations.flatMap((each, conversation) => each.messages.flatMap((message, index) =>
    message.spoken && message.from === 'person' && isNew(message, each.after, since, through) && !correctionAt(each, index, since)
      ? [{ at: message.at, text: clip(message.text), index, conversation }]
      : []))
    .sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0))

const corrections = (conversation: Conversation, since: string, through: string): Correction[] =>
  conversation.messages.flatMap((message, index) => (isNew(message, conversation.after, since, through) ? (correctionAt(conversation, index, since) ?? []) : []))

export interface LearningDay {
  /** What the model is sent. */
  exchanges: LearningExchange[]
  corrections: Correction[]
  /** What agents got up to here is done with; the rest waits a day. */
  through: string
}

/** One day: the oldest of what is new, as much as one request holds. */
export function oneDay(conversations: readonly Conversation[], since: string, through: string): LearningDay {
  const all = newlySaid(conversations, since, through)
  let chars = 0
  const over = all.findIndex((said) => (chars += said.text.length) > DAY_CHARS)
  // Said at the same instant goes together: the time reached must not pass over one left behind.
  const last = over < 0 ? undefined : (all.slice(0, over).filter((said) => said.at < all[over]!.at).at(-1) ?? all[over]!)
  const reached = last?.at ?? through
  const exchanges: LearningExchange[] = []
  const latest = new Map<number, { index: number; exchange: LearningExchange }>()
  let left = DAY_CHARS
  for (const { at, text, index, conversation } of all) {
    if (at > reached) break
    // Only more than a day's worth at one instant can still be too long. It cannot be split, so it is cut.
    const message = { id: '', text: text.slice(0, left) }
    left -= message.text.length
    const near = latest.get(conversation)
    const exchange = near && index - near.index <= NEAR ? near.exchange : { messages: [] }
    if (exchange !== near?.exchange) exchanges.push(exchange)
    exchange.messages.push(message)
    latest.set(conversation, { index, exchange })
  }
  // A message with none said near it shows nothing the model could point out, so it is not sent.
  const sent = exchanges.filter((exchange) => exchange.messages.length > 1)
  for (const [count, message] of sent.flatMap((exchange) => exchange.messages).entries()) message.id = String(count + 1)
  return { exchanges: sent, corrections: conversations.flatMap((conversation) => corrections(conversation, since, reached)), through: reached }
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
