import type { TurnFileResult } from '../../../shared/turnFiles'

/**
 * What a click in a turn's changed-files summary already read (`review.turnFile`): a diff, or a plain file's content,
 * handed to the Documents tab it opens so the tab does not read the same file again: on another computer that read
 * carries the file across the network. Only the latest open is kept, for a few seconds, and only the tab's first read
 * takes it.
 */
const HANDOFF_MS = 10_000

let handed: { threadId: string; path: string; result: TurnFileResult; at: number } | null = null

export function handOverTurnFile(threadId: string, path: string, result: TurnFileResult): void {
  handed = { threadId, path, result, at: Date.now() }
}

/** What was handed over for this file, once; undefined when there is none or it is too old. */
export function takeTurnFile(threadId: string, path: string): TurnFileResult | undefined {
  const found = handed
  if (!found || found.threadId !== threadId || found.path !== path) return undefined
  handed = null
  return Date.now() - found.at <= HANDOFF_MS ? found.result : undefined
}
