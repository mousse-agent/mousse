import type { ReviewFileResult } from '../../../shared/review'

/**
 * The diff a click in a turn's changed-files summary already read (`review.turnFile`), handed to the Documents tab it
 * opens so the tab does not read the same file again: on another computer that read carries the whole file across the
 * network. Only the latest open is kept, for a few seconds, and only the tab's first read takes it.
 */
const HANDOFF_MS = 10_000

let handed: { threadId: string; path: string; version: ReviewFileResult; at: number } | null = null

export function handOverTurnFileDiff(threadId: string, path: string, version: ReviewFileResult): void {
  handed = { threadId, path, version, at: Date.now() }
}

/** The diff handed over for this file, once; undefined when there is none or it is too old. */
export function takeTurnFileDiff(threadId: string, path: string): ReviewFileResult | undefined {
  const found = handed
  if (!found || found.threadId !== threadId || found.path !== path) return undefined
  handed = null
  return Date.now() - found.at <= HANDOFF_MS ? found.version : undefined
}
