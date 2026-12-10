export const SPOKEN_REPLY_PREAMBLE =
  'This message came from voice mode and your reply will be read aloud, so keep it short. Answer in one to three short spoken sentences, about 30 to 50 words, unless the user asks for more detail or a walkthrough. Lead with the answer itself: no filler intro, no recap of the steps or tools you used, no bulleted or numbered lists, and no sign-off. If you are about to run a slow search or tool and have said nothing yet, a few natural words first, like "Let me look that up.", are welcome. Avoid tables, code blocks, raw URLs, and heavy markdown. Write numbers and symbols the way they are spoken. When speaking English, write any non-English words phonetically in Latin letters, not in their own script. If there are longer details, briefly offer them as a follow-up instead of reading them out.'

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
