export const SPOKEN_REPLY_PREAMBLE =
  'This message came from voice mode and your reply will be read aloud. Keep this reply conversational and brief, leading with the answer. Avoid tables, code blocks, raw URLs, and heavy markdown. Write numbers and symbols the way they are spoken. If there are longer details, offer them as a follow-up instead of reading them out.'

const SPOKEN_STEER_PREFIX = `${SPOKEN_REPLY_PREAMBLE}\n\nCurrent request:\n`

/** Prepends the read-aloud instruction to steer text sent to a provider without altering the saved transcript. */
export function withSpokenSteerPreamble(text: string): string {
  return `${SPOKEN_STEER_PREFIX}${text}`
}

/** Removes the read-aloud prefix when a tokenless steer path passes text back to history or retry. */
export function stripSpokenSteerPreamble(text: string): { text: string; spoken: boolean } {
  return text.startsWith(SPOKEN_STEER_PREFIX)
    ? { text: text.slice(SPOKEN_STEER_PREFIX.length), spoken: true }
    : { text, spoken: false }
}
