/**
 * What the person did not hear of a reply read aloud in voice chat, measured from the audio that really played. The
 * window sends it before their next words (`threads.noteHeard`, `bots.chat.heard`); the service tells the agent with
 * its next turn, or with the message that joins the turn running now (`src/mms/run/heardReply.ts`).
 *
 * One part is one stretch that was not heard. Its texts are sentences as the chat shows them.
 */
export interface HeardPart {
  /** The last sentence heard whole before the stretch; absent when nothing was. */
  heard?: string
  /** The sentence the voice stopped in the middle of. */
  cut?: string
  /** The sentences not heard at all, from their start; clipped when long. */
  missed?: string
  /** The reply was still being written: nothing written after this is read aloud either. */
  more?: true
}

/** Parts one note holds; the latest are kept. */
export const HEARD_PARTS_MAX = 4
/** Characters of each text of a part. */
export const HEARD_TEXT_MAX = 400

/** `text` on one line, cut to `HEARD_TEXT_MAX`. */
export function heardText(text: string): string {
  const line = text.replace(/\s+/g, ' ').trim()
  return line.length <= HEARD_TEXT_MAX ? line : `${line.slice(0, HEARD_TEXT_MAX - 1).trimEnd()}…`
}

/** The parts a window sent, or null when they are not that. */
export function heardPartsOf(value: unknown): HeardPart[] | null {
  if (!Array.isArray(value) || value.length === 0 || value.length > HEARD_PARTS_MAX) return null
  const parts: HeardPart[] = []
  for (const entry of value as unknown[]) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) return null
    const part: HeardPart = {}
    for (const [key, field] of Object.entries(entry)) {
      if (key === 'more') {
        if (field !== true) return null
        part.more = true
      } else if (key === 'heard' || key === 'cut' || key === 'missed') {
        if (typeof field !== 'string' || !field.trim() || field.length > HEARD_TEXT_MAX) return null
        part[key] = heardText(field)
      } else return null
    }
    if (!part.cut && !part.missed && !part.more) return null
    parts.push(part)
  }
  return parts
}
