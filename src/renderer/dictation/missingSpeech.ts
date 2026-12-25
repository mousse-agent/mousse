import { errorText } from '../lib/errorText'

/** Part of a recording is not text yet, because every try failed. Its sound is kept here, to be tried again. */
export class MissingSpeech extends Error {
  /**
   * `heard` is the text of the rest, in order. `retry` hears only what is missing and gives the whole text, or throws
   * another `MissingSpeech`.
   */
  constructor(cause: unknown, readonly heard: string, readonly retry: () => Promise<string>) {
    super(errorText(cause))
  }
}

/** Tries once more: the text there is now, and what is still missing of it. */
export async function hearAgain(missing: MissingSpeech): Promise<{ text: string; still?: MissingSpeech }> {
  try {
    return { text: (await missing.retry()).trim() }
  } catch (error) {
    const still = error instanceof MissingSpeech ? error : missing
    return { text: still.heard, still }
  }
}

/** Where `instead` was last written in `text`, or null when it is not in it any more. */
export function findWords(text: string, instead: string | undefined): { start: number; end: number } | null {
  const start = instead ? text.lastIndexOf(instead) : -1
  return start < 0 ? null : { start, end: start + instead!.length }
}
