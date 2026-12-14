import { formatAttachedFilesMarker, parseAttachedFilesList, type AttachedFileEntry } from '../../shared/attachedFilesMarker'
import { unqualifyId } from '../../shared/threadRef'

/**
 * A message with files to a thread on another computer goes without them in its text: that computer keeps the files and
 * appends one marker naming them by its own paths (`withAttachedFiles` in `bridge/routed/threadFiles.ts`). Until its
 * saved copy arrives, the transcript and the queue show the message with that marker naming the files only
 * (`withSentFileNames`), and the saved copy takes the place of the one shown (`sameSentMessage`). The names are the ones
 * sent (`routedFileName`), which that computer keeps as they are.
 */

const MARKER_START = '[Attached files: '

/** The message as shown while it is on its way: its text, then a marker naming its files without paths. */
export function withSentFileNames(text: string, names: readonly string[]): string {
  if (!names.length) return text
  return [text.trim(), formatAttachedFilesMarker(names.map((name) => ({ name })))].filter(Boolean).join('\n\n')
}

/**
 * The marker appended after a message's text, as its last paragraph, and the text before it. Found from the end, so a
 * marker quoted in the text (in a code block, closed or not) stays part of the text.
 */
function appendedMarker(content: string): { text: string; entries: AttachedFileEntry[] } | undefined {
  if (!content.endsWith(']')) return undefined
  const at = content.lastIndexOf(MARKER_START)
  if (at < 0 || (at > 0 && content.slice(at - 2, at) !== '\n\n')) return undefined
  const list = content.slice(at + MARKER_START.length, -1)
  if (!list || list.includes('\n')) return undefined
  return { text: content.slice(0, Math.max(0, at - 2)), entries: parseAttachedFilesList(list) }
}

/**
 * Whether `saved`, a user message in the transcript, is the message shown as `shown` since it was sent: the same text,
 * or, for a message whose files the other computer names (`shown` ends in a marker naming files without paths), the same
 * text followed by a marker naming the same files, in the same order, each with its path there. A thread link or bot tag
 * matches whether or not it names its computer.
 */
export function sameSentMessage(shown: string, saved: string): boolean {
  if (shown === saved) return true
  if (HAS_MOUSSE_LINK.test(shown) || HAS_MOUSSE_LINK.test(saved)) return sameSentFiles(withPlainLinks(shown), withPlainLinks(saved))
  return sameSentFiles(shown, saved)
}

/** A thread link or bot tag in a message's text: `mousse://thread/<id>` or `mousse://bot/<id>`, `<id>` qualified or not. */
const MOUSSE_LINKS = /(mousse:\/\/(?:thread|bot)\/)([A-Za-z0-9_-]+(?::[A-Za-z0-9_-]+)?)/gi
const HAS_MOUSSE_LINK = /mousse:\/\/(?:thread|bot)\//i

/**
 * The text with each thread link and bot tag naming its thread or bot without its computer. A message sent to a thread
 * on another computer comes back with its plain links naming the computer they point to (`outgoingMessageText` in
 * `bridge/routedIds.ts`), and is still the message sent.
 */
function withPlainLinks(content: string): string {
  return content.replace(MOUSSE_LINKS, (_whole, prefix: string, id: string) => `${prefix}${unqualifyId(id)}`)
}

function sameSentFiles(shown: string, saved: string): boolean {
  if (shown === saved) return true
  const sent = appendedMarker(shown)
  if (!sent || !sent.entries.length || sent.entries.some((entry) => entry.path)) return false
  const kept = appendedMarker(saved)
  if (!kept || kept.text !== sent.text || kept.entries.length !== sent.entries.length) return false
  return kept.entries.every((entry, index) => Boolean(entry.path) && entry.name === sent.entries[index]!.name)
}
