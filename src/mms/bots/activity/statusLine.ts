import type { ChatMessage } from '../../../shared/types'

/**
 * What a bot says before a step of its turn ("Checking prices at Indian stores now"). In its owner's chat it is a message
 * of its own (`BotEngine.stepStarted`). Work's is its status line, beside the typing dots in its bubble until its report
 * comes. Its reply is written after its last step, so it is never either.
 */

/** The steps of a turn: a status line is the bot's words before one. */
const STEP_KINDS: ReadonlySet<string> = new Set(['tool_call', 'mcp_tool_call', 'build_tool_call'])

/**
 * The longest status line sent. The bot is asked for one short line; this only bounds what a long paragraph sends to
 * every window, and the app shows what comes in full, wrapping it.
 */
export const BOT_STATUS_MAX_CHARS = 280

export function isStepMessage(message: Pick<ChatMessage, 'kind'>): boolean {
  return message.kind !== undefined && STEP_KINDS.has(message.kind)
}

/**
 * The bot's latest words in a turn whose last message is a step. Undefined when the last message is no step, or the bot
 * said nothing in this turn before it, or its latest words are in the chat as a message already (`posted`).
 */
export function wordsBeforeStep(messages: readonly ChatMessage[], posted: (messageId: string) => boolean): ChatMessage | undefined {
  const last = messages.at(-1)
  if (!last || !isStepMessage(last)) return undefined
  for (let index = messages.length - 2; index >= 0; index--) {
    const message = messages[index]!
    // The turn began here: anything older is an earlier turn's.
    if (message.role === 'user' || (last.turnId && message.turnId && message.turnId !== last.turnId)) return undefined
    if (message.role !== 'assistant' || (message.kind !== undefined && message.kind !== 'message') || !message.content.trim()) continue
    return posted(message.id) ? undefined : message
  }
  return undefined
}

/** `words` as a status line: one line (whitespace folded), at most `BOT_STATUS_MAX_CHARS`. */
export function statusLine(words: string): string {
  const text = words.replace(/\s+/g, ' ').trim()
  if (text.length <= BOT_STATUS_MAX_CHARS) return text
  // Never cut through a character: half of an emoji makes the whole lists snapshot unsendable.
  let cut = BOT_STATUS_MAX_CHARS - 1
  const end = text.charCodeAt(cut - 1)
  if (end >= 0xd800 && end <= 0xdbff) cut--
  return `${text.slice(0, cut).trimEnd()}…`
}
