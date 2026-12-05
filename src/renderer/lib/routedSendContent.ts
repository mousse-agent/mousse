import { formatAttachedFilesMarker, parseAttachedFilesList, type AttachedFileEntry } from '../../shared/attachedFilesMarker'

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
 * text followed by a marker naming the same files, in the same order, each with its path there.
 */
export function sameSentMessage(shown: string, saved: string): boolean {
  if (shown === saved) return true
  const sent = appendedMarker(shown)
  if (!sent || !sent.entries.length || sent.entries.some((entry) => entry.path)) return false
  const kept = appendedMarker(saved)
  if (!kept || kept.text !== sent.text || kept.entries.length !== sent.entries.length) return false
  return kept.entries.every((entry, index) => Boolean(entry.path) && entry.name === sent.entries[index]!.name)
}
