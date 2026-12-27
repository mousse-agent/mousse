/**
 * The ask-complete marker: a line the report of work on a saved owner request ends with when it fully resolves that
 * request. Mousse reads it as that signal and never shows or keeps it.
 */

/** The line the report of work on a saved owner request ends with when it fully resolves that request. */
export const ASK_COMPLETE_MARKER = '[ASK_COMPLETE]'

/** What work on a saved owner request is told about the marker, with its request. */
export const ASK_COMPLETE_REPORT_LINE = `This job works on a request your owner saved. If your report fully resolves it, end the report with ${ASK_COMPLETE_MARKER} on its own line: that closes its item. Leave that line out if work remains or you need anything more from your owner.`

/** A line that is the marker alone, in any case, with surrounding spaces. */
const ASK_COMPLETE_LINE = /^[ \t]*\[ask_complete\][ \t]*$/i

/**
 * A bot's reply without the ask-complete marker (`ASK_COMPLETE_MARKER`): every line that is the marker alone goes,
 * wherever it stands. `complete` says the reply ended with it, which is the signal.
 */
export function readAskComplete(text: string): { text: string; complete: boolean } {
  const lines = text.split(/\r?\n/)
  if (!lines.some((line) => ASK_COMPLETE_LINE.test(line))) return { text, complete: false }
  const complete = ASK_COMPLETE_LINE.test(lines.filter((line) => line.trim()).at(-1) ?? '')
  return { text: lines.filter((line) => !ASK_COMPLETE_LINE.test(line)).join('\n').replace(/\n{3,}/g, '\n\n').trim(), complete }
}
