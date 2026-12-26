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

  /** The same, with every text it gives as `write` makes it. */
  written(write: (text: string) => string): MissingSpeech {
    return new MissingSpeech(this, write(this.heard), () => writtenAs(this.retry(), write))
  }
}

/** The text of a recording once it is there, as `write` makes it, also when part of it is missing. */
export async function writtenAs(text: Promise<string>, write: (text: string) => string): Promise<string> {
  try {
    return write(await text)
  } catch (error) {
    throw error instanceof MissingSpeech ? error.written(write) : error
  }
}

/** Tries once more: the text there is now, and what is still missing of it. */
export async function hearAgain(missing: MissingSpeech): Promise<{ text: string; still?: MissingSpeech }> {
  try {
    return { text: (await missing.retry()).trim() }
  } catch (error) {
    const still = error instanceof MissingSpeech ? error : new MissingSpeech(error, missing.heard, missing.retry)
    return { text: still.heard, still }
  }
}

/** Where `instead` was last written in `text`, or null when it is not in it any more. */
export function findWords(text: string, instead: string | undefined): { start: number; end: number } | null {
  const start = instead ? text.lastIndexOf(instead) : -1
  return start < 0 ? null : { start, end: start + instead!.length }
}
