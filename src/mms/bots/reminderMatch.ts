/**
 * Whether two reminders of a bot are the same one, set twice: due within `SAME_REMINDER_WITHIN_MS` of each other and
 * saying the same thing. Wording may differ between the two calls ("Call mom" and "Reminder: call Mom!"), so the words
 * are compared without case, punctuation or the reminder's own framing words; two reminders for different things at
 * the same time ("call mom", "call dad") stay two, as do one and a fuller one ("Call mom", "Call mom back about dinner"),
 * unless both were set for the same ask of the owner's (`fuller`): then they are one, said in the fuller words.
 */
export const SAME_REMINDER_WITHIN_MS = 15 * 60_000

const FRAMING = new Set(['a', 'an', 'the', 'to', 'me', 'you', 'your', 'my', 'i', 'reminder', 'remind', 'from', 'about', 'please', 'hey', 'just', 'quick'])

function words(text: string): Set<string> {
  return new Set(text.toLowerCase().normalize('NFKC').split(/[^\p{L}\p{N}]+/u).filter((word) => word && !FRAMING.has(word)))
}

/**
 * `fuller`: the two were set for the same ask of the owner's, so one that says all the other does and more is the same
 * reminder worded fuller ("Call the bank", "Reminder from you: call the bank before they close").
 */
/** How many words a reminder says, its framing words left out: the fuller of two wordings says more. */
export function reminderWords(text: string): number {
  return words(text).size
}

export function sameReminder(a: { dueAt: string; text: string }, b: { dueAt: string; text: string }, options: { fuller?: boolean } = {}): boolean {
  if (Math.abs(Date.parse(a.dueAt) - Date.parse(b.dueAt)) > SAME_REMINDER_WITHIN_MS) return false
  const left = words(a.text)
  const right = words(b.text)
  if (!left.size || !right.size) return a.text.trim().toLowerCase() === b.text.trim().toLowerCase()
  let shared = 0
  for (const word of left) if (right.has(word)) shared++
  // Most of their words are the same. Unless they were set for the same ask, one that adds to the other ("Take
  // medicine", "Take medicine and call the doctor") is another reminder.
  return (options.fuller === true && shared === Math.min(left.size, right.size)) || shared / (left.size + right.size - shared) >= 0.6
}
