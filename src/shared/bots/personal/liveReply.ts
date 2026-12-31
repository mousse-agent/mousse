import { assistantDisplayText } from '../../stoppedReply'
import { withoutNameQuestion } from '../../ownerAddress'
import { liveSilentText } from './wakes'

/** What the runtime writes when it resumes a session a steer cut (`RUNTIME_PLACEHOLDER_REPLY`). */
const PLACEHOLDER = 'no response requested.'

/**
 * What a chat shows of a bot's reply as it is written: the bot's words, without a Stop's mark, the silent marker, the
 * name question from its marker on, an applet's source (its message brings the applet) or the runtime's placeholder.
 * Its end stays as written: white space after a word is what says that word is whole (`useFlowingText`). Unless it is
 * `whole`, an end that may still become the placeholder ("No") waits. `toBot`: the turn answers another bot, and may stay
 * quiet.
 */
export function liveReplyText(content: string, { toBot = false, whole = false }: { toBot?: boolean; whole?: boolean } = {}): string {
  let text = withoutNameQuestion(liveSilentText(assistantDisplayText(content), toBot))
  const applet = text.search(/^ {0,3}(`{3,}|~{3,})[ \t]*mousse-applet/m)
  if (applet >= 0) text = text.slice(0, applet)
  const kept = text.split(/(\n\s*\n)/).filter((part, at, parts) => {
    const paragraph = part.trim().toLowerCase()
    return !paragraph || !(at === parts.length - 1 && !whole ? PLACEHOLDER.startsWith(paragraph) : paragraph === PLACEHOLDER || `${paragraph}.` === PLACEHOLDER)
  }).join('').trimStart()
  return kept.trim() ? kept : ''
}
