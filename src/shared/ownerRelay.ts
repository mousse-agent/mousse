/**
 * An owner's answer a bot relays to a question of a thread it started (docs/plans/owner-answer-relay.md). The owner's
 * words are the saved message of their chat with the bot, exactly; the bot only passes them on. Browser-safe.
 */
import { mousseToolOfName } from './cuaActivity'
import { canonicalToolName } from './toolAliases'

/** How the owner answered: their own words (typed), or a tap on one of the question's options. */
export type OwnerRelayKind = 'typed' | 'option'

/** Where the answer came from, as the asking agent and the transcript are told it. */
export interface OwnerRelaySource {
  kind: OwnerRelayKind
  botId: string
  botName: string
  /** The owner's saved message in the bot's chat. */
  messageId: string
}

/**
 * The row the thread keeps for a relayed answer (`ChatMessage.ownerRelay`). Its words are here only, never in the row's
 * `content`, so Forget can blank them and handoffs and search never carry them.
 */
export interface OwnerRelayRow extends OwnerRelaySource {
  /** The question as the thread asked it (a card's first question). */
  prompt: string
  /** Typed: the owner's words, exactly as saved. */
  text?: string
  /** Option: the option they tapped. */
  option?: { id: string; label: string }
  /**
   * A card of several questions answered at once (docs/plans/owner-answer-relay.md, "Several questions in one card"):
   * each question and the owner's answer to it, in the thread's order. The words are only here then, never in `text`
   * or `option`; `kind` and `prompt` are the first question's.
   */
  parts?: OwnerRelayPart[]
  /** The owner forgot the message: the words are gone. */
  forgotten?: true
}

/** One question of a card the owner answered through their bot, and their answer: their words, or the option they tapped. */
export interface OwnerRelayPart {
  questionId: string
  prompt: string
  kind: OwnerRelayKind
  text?: string
  option?: { id: string; label: string }
}

/** The prefix of a link to one message of a bot's chat. */
const BOT_MESSAGE_LINK = /^mousse:\/\/bot\/((?:nod_[0-9a-hjkmnp-tv-z]{26}:)?[A-Za-z0-9_-]{1,200})\/message\/([A-Za-z0-9_-]{1,200})\/?$/i

/** The link to message `messageId` of bot `botId`'s chat. */
export function botMessageLink(botId: string, messageId: string): string {
  return `mousse://bot/${botId}/message/${messageId}`
}

/** The bot and message a `mousse://bot/<id>/message/<messageId>` link names, else null. */
export function parseBotMessageLink(href: string): { botId: string; messageId: string } | null {
  const match = BOT_MESSAGE_LINK.exec(href.trim())
  return match ? { botId: match[1]!, messageId: match[2]! } : null
}

/** What `question_ask` returns beside the answers, per question id, when the owner answered through their bot. */
export function relayedNote(source: OwnerRelaySource): { from: 'user'; via: string; answered: 'typed' | 'tapped an option'; source: string; note: string } {
  return {
    from: 'user',
    via: `their bot ${source.botName}`,
    answered: source.kind === 'typed' ? 'typed' : 'tapped an option',
    source: botMessageLink(source.botId, source.messageId),
    note: source.kind === 'typed'
      ? 'The user wrote this answer in their chat with their bot; Mousse copied their saved words unchanged. The bot did not write it.'
      : 'The user tapped this option in their chat with their bot.'
  }
}

/** The transcript row's text: who answered and where, never the words (they are in `ownerRelay`). */
export function ownerRelayLine(botName: string): string {
  return `Answered by the user in their chat with ${botName}.`
}

/**
 * `question_ask`'s result when the answers were relayed: `relayed` first, so a result cut to its head still says so.
 * The asking model reads it whole; Mousse keeps it only as `RELAYED_RESULT_KEPT` (`keptToolOutput`).
 */
export function relayedResultText(answers: unknown, relayed: Record<string, unknown>): string {
  return JSON.stringify({ relayed, answers }, null, 2)
}

/** What a tool row keeps of a relayed `question_ask` result: never the words, which only the answered row holds. */
export const RELAYED_RESULT_KEPT = 'The user answered in their chat with their bot. Their answer is in the row that says so, which Forget reaches.'

/** A JSON string literal. */
const STRING = String.raw`"(?:[^"\\]|\\.)*"`
/**
 * The head of a relayed `question_ask` result (`relayedResultText`), whatever its spacing (a runtime may hand it on
 * pretty-printed, compact, or re-serialised from its parsed object): `relayed` first, then its first question's note
 * (`relayedNote`), key by key in its order, up to the link to the owner's message. A result cut to its head still matches.
 */
const RELAYED_RESULT = new RegExp(String.raw`^\s*\{\s*"relayed"\s*:\s*\{\s*${STRING}\s*:\s*\{\s*"from"\s*:\s*"user"\s*,\s*"via"\s*:\s*"their bot (?:[^"\\]|\\.)*"\s*,\s*"answered"\s*:\s*"(?:typed|tapped an option)"\s*,\s*"source"\s*:\s*"mousse://bot/`)

/**
 * Whether a call names Mousse's own `question_ask`: in any runtime's spelling of a Mousse tool (`mousseToolOfName`:
 * `mcp__mousse__question_ask`, `question_ask (mousse MCP Server)`, Pi's bare `question_ask`, …), under its name or an
 * old one the registry still takes for it (`ask_user`, `canonicalToolName`). A relayed tool is never it.
 */
export function isQuestionAskTool(toolName: string | undefined): boolean {
  const own = mousseToolOfName(toolName)
  return own !== undefined && canonicalToolName(own) === 'question_ask'
}

/** Whether `output` is a relayed `question_ask` result (`RELAYED_RESULT`), or its head. */
export function isRelayedResult(output: string): boolean {
  return RELAYED_RESULT.test(output)
}

/**
 * A tool row's output as Mousse keeps it: a relayed `question_ask` result is `RELAYED_RESULT_KEPT`, anything else as is.
 * Only a call of Mousse's own `question_ask` (`isQuestionAskTool`), and only a result of the relayed shape: any other
 * tool's output, a `relayed` field or this very line in it included, is kept as it is.
 */
export function keptToolOutput(toolName: string | undefined, output: string): string {
  return isQuestionAskTool(toolName) && isRelayedResult(output) ? RELAYED_RESULT_KEPT : output
}
