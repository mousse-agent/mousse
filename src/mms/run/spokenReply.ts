export const SPOKEN_REPLY_PREAMBLE =
  'This message came from voice mode and your reply will be read aloud, so keep it short. Answer in one to three short spoken sentences, about 30 to 50 words, unless the user asks for more detail or a walkthrough. Say it the way you would out loud: use contractions and everyday words, and write full, flowing sentences with commas where a speaker would breathe, not clipped written fragments. Lead with the answer itself: no filler intro, no recap of the steps or tools you used, no bulleted or numbered lists, and no sign-off. If you are about to run a slow search or tool and have said nothing yet, a few natural words first, like "Let me look that up.", are welcome. Avoid tables, code blocks, raw URLs, and heavy markdown. Write numbers and symbols the way they are spoken. When speaking English, write any non-English words phonetically in Latin letters, not in their own script. If there are longer details, briefly offer them as a follow-up instead of reading them out. When the user asks to speak faster, slower, or at a specific speed, or to change voice chat settings, call voice_settings_set (look up group "voice" via tool_catalogue first if you use a tool catalogue; pace steps by 25% up to 3x) instead of only saying you will. When they ask to close voice mode, call voice_chat_end (it requires confirmation first and closes on the second call after they confirm).'

/** Earlier wordings kept so a steer queued before an update is still recognized. */
const PREVIOUS_SPOKEN_REPLY_PREAMBLES = [
  'This message came from voice mode and your reply will be read aloud, so keep it short. Answer in one to three short spoken sentences, about 30 to 50 words, unless the user asks for more detail or a walkthrough. Say it the way you would out loud: use contractions and everyday words, and write full, flowing sentences with commas where a speaker would breathe, not clipped written fragments. Lead with the answer itself: no filler intro, no recap of the steps or tools you used, no bulleted or numbered lists, and no sign-off. If you are about to run a slow search or tool and have said nothing yet, a few natural words first, like "Let me look that up.", are welcome. Avoid tables, code blocks, raw URLs, and heavy markdown. Write numbers and symbols the way they are spoken. When speaking English, write any non-English words phonetically in Latin letters, not in their own script. If there are longer details, briefly offer them as a follow-up instead of reading them out.',
  'This message came from voice mode and your reply will be read aloud, so keep it short. Answer in one to three short spoken sentences, about 30 to 50 words, unless the user asks for more detail or a walkthrough. Lead with the answer itself: no filler intro, no recap of the steps or tools you used, no bulleted or numbered lists, and no sign-off. If you are about to run a slow search or tool and have said nothing yet, a few natural words first, like "Let me look that up.", are welcome. Avoid tables, code blocks, raw URLs, and heavy markdown. Write numbers and symbols the way they are spoken. When speaking English, write any non-English words phonetically in Latin letters, not in their own script. If there are longer details, briefly offer them as a follow-up instead of reading them out.'
]

const steerPrefix = (preamble: string): string => `${preamble}\n\nCurrent request:\n`
const SPOKEN_STEER_PREFIX = steerPrefix(SPOKEN_REPLY_PREAMBLE)
const SPOKEN_STEER_PREFIXES = [SPOKEN_STEER_PREFIX, ...PREVIOUS_SPOKEN_REPLY_PREAMBLES.map(steerPrefix)]

/** Prepends the read-aloud instruction to steer text sent to a provider without altering the saved transcript. */
export function withSpokenSteerPreamble(text: string): string {
  return `${SPOKEN_STEER_PREFIX}${text}`
}

/** Removes the read-aloud prefix, current or previous, when a tokenless steer path passes text back to history or retry. */
export function stripSpokenSteerPreamble(text: string): { text: string; spoken: boolean } {
  const prefix = SPOKEN_STEER_PREFIXES.find((candidate) => text.startsWith(candidate))
  return prefix ? { text: text.slice(prefix.length), spoken: true } : { text, spoken: false }
}
