import { HEARD_PARTS_MAX, heardText, type HeardPart } from '../../shared/heardReply'

/** A sentence given to the voice, and how much of it came out of the speakers. */
export interface SpokenSentence {
  /** As the chat shows it. */
  text: string
  heard: 'whole' | 'cut' | 'none'
}

/** The stretches of one reply that were not heard, in order; none when all of it was. */
function unheardParts(sentences: readonly SpokenSentence[]): HeardPart[] {
  const parts: HeardPart[] = []
  let part: HeardPart | undefined
  let whole: string | undefined
  for (const { text, heard } of sentences) {
    if (heard === 'whole') {
      whole = text
      part = undefined
      continue
    }
    // A sentence begun after ones that were not heard is another place the voice stopped at.
    if (!part || heard === 'cut') parts.push((part = whole ? { heard: heardText(whole) } : {}))
    whole = undefined
    if (heard === 'cut') part.cut = heardText(text)
    else part.missed = heardText(part.missed ? `${part.missed} ${text}` : text)
  }
  return parts
}

/**
 * The note of what was not heard of `replies`, each its sentences in order; empty when all of it was. `more`: the last
 * one is still being written, and what it adds is not read aloud.
 */
export function heardNote(replies: ReadonlyArray<readonly SpokenSentence[]>, more = false): HeardPart[] {
  const parts = replies.flatMap(unheardParts)
  if (more) {
    const last = replies.at(-1)?.at(-1)
    if (!last || last.heard === 'whole') parts.push({ ...(last ? { heard: heardText(last.text) } : {}), more: true })
    else parts.at(-1)!.more = true
  }
  return parts.slice(-HEARD_PARTS_MAX)
}
