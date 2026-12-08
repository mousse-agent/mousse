import { useSyncExternalStore } from 'react'
import type { TurnFileResult } from '../../../shared/turnFiles'

/**
 * What a click in a turn's changed-files summary already read (`review.turnFile`): a diff, or a plain file's content,
 * handed to the Documents tab it opens so the tab does not read the same file again: on another computer that read
 * carries the file across the network. Only the latest open is kept, for a few seconds, and only one read takes it. A
 * tab already open on the file hears of each handoff (`useTurnFileHandoffs`) and shows it.
 */
const HANDOFF_MS = 10_000

let handed: { threadId: string; path: string; result: TurnFileResult; at: number } | null = null
/** How many handoffs each file has had, by thread and path. */
const handoffs = new Map<string, number>()
const listeners = new Set<() => void>()

const keyOf = (threadId: string, path: string) => `${threadId}\n${path}`

export function handOverTurnFile(threadId: string, path: string, result: TurnFileResult): void {
  handed = { threadId, path, result, at: Date.now() }
  const key = keyOf(threadId, path)
  handoffs.set(key, (handoffs.get(key) ?? 0) + 1)
  for (const listener of listeners) listener()
}

/** What was handed over for this file, once; undefined when there is none or it is too old. */
export function takeTurnFile(threadId: string, path: string): TurnFileResult | undefined {
  const found = handed
  if (!found || found.threadId !== threadId || found.path !== path) return undefined
  handed = null
  return Date.now() - found.at <= HANDOFF_MS ? found.result : undefined
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/** A number that changes each time something is handed over for this file. */
export function useTurnFileHandoffs(threadId: string, path: string): number {
  const key = keyOf(threadId, path)
  return useSyncExternalStore(subscribe, () => handoffs.get(key) ?? 0)
}
