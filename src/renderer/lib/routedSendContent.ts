import { formatAttachedFilesMarker, replaceAttachedFilesMarkers } from '../../shared/attachedFilesMarker'

/**
 * A message with files to a thread on another computer goes without them in its text: that computer keeps the files and
 * names them by its own paths at the end (`withAttachedFiles` in `bridge/routed/threadFiles.ts`). Until its saved copy
 * arrives, the transcript and the queue show the message with the files named only (`withSentFileNames`), and the saved
 * copy takes the place of the one shown (`sameSentMessage`).
 */

/** The message as shown while it is on its way: its text, then a marker naming its files without paths. */
export function withSentFileNames(text: string, names: readonly string[]): string {
  if (!names.length) return text
  return [text.trim(), formatAttachedFilesMarker(names.map((name) => ({ name })))].filter(Boolean).join('\n\n')
}

/** The text without its markers, and how many files they name. */
function withoutMarkers(text: string): { text: string; files: number; unplaced: number } {
  let files = 0
  let unplaced = 0
  const rest = replaceAttachedFilesMarkers(text, (entries) => {
    files += entries.length
    unplaced += entries.filter((entry) => !entry.path).length
    return ''
  })
  return { text: rest.replace(/\n{3,}/g, '\n\n').trim(), files, unplaced }
}

/**
 * Whether `saved`, a user message in the transcript, is the message shown as `shown` since it was sent: the same text,
 * or, for a message whose files the other computer names (`shown` names some without a path), the same text and the
 * same number of files, whatever paths and names that computer gave them.
 */
export function sameSentMessage(shown: string, saved: string): boolean {
  if (shown === saved) return true
  if (!shown.includes('[Attached files: ') || !saved.includes('[Attached files: ')) return false
  const before = withoutMarkers(shown)
  if (!before.unplaced) return false
  const after = withoutMarkers(saved)
  return before.text === after.text && before.files === after.files
}
