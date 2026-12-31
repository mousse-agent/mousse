import { assistantDisplayText } from '../../stoppedReply'
import { withoutNameQuestion } from '../../ownerAddress'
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
