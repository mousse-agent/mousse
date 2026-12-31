import { assistantDisplayText } from '../../stoppedReply'
import { withoutNameQuestion } from '../../ownerAddress'
import type { BotChatMessage } from './chat'
import { liveSilentText } from './wakes'

/** What the runtime writes when it resumes a session a steer cut (`RUNTIME_PLACEHOLDER_REPLY`), whole or its first characters. */
const PLACEHOLDER = 'no response requested.'
const isPlaceholder = (paragraph: string): boolean => paragraph !== '' && PLACEHOLDER.startsWith(paragraph.toLowerCase())

/**
 * What a chat shows of a bot's reply as it is written: the bot's words, without a Stop's mark, the silent marker, the
 * name question from its marker on, an applet's source (its message brings the applet) or the runtime's placeholder.
 * Its end stays as written: white space after a word is what says that word is whole (`useFlowingText`). `toBot`: the turn
 * answers another bot, and may stay quiet.
 */
export function liveReplyText(content: string, toBot = false): string {
  let text = withoutNameQuestion(liveSilentText(assistantDisplayText(content), toBot))
  const applet = text.search(/^ {0,3}(`{3,}|~{3,})[ \t]*mousse-applet/m)
  if (applet >= 0) text = text.slice(0, applet)
  const kept = text.split(/(\n\s*\n)/).filter((part) => !isPlaceholder(part.trim())).join('').trimStart()
  return kept.trim() ? kept : ''
}

/**
 * Whether `message` is what the bot's words in its thread's row `rowId` were posted as: said as it posts
 * (`streamedAs`), and by its id in every read (`bm_<activation>_s_<row>`, `_c_`).
 */
export const postedFrom = (message: Pick<BotChatMessage, 'id' | 'streamedAs'>, rowId: string): boolean =>
  message.streamedAs === rowId || message.id.endsWith(`_s_${rowId}`) || message.id.endsWith(`_c_${rowId}`)
