/**
 * A thread's archive time under its old name, `settledAt`, beside `archivedAt`, for the phone app. Every phone release
 * up to mousse-client v0.5.1-rc.10 reads a thread as archived only from `settledAt` (in its lists stream rows and its
 * `threads.list` and `threads.get` replies) and lists every other thread as open. Drop this once the phones people run
 * read `archivedAt`.
 */

/** `thread` with `settledAt` beside its `archivedAt`; the same object when it is not archived. */
export function withLegacySettledAt<T>(thread: T): T {
  if (!thread || typeof thread !== 'object') return thread
  const archivedAt = (thread as { archivedAt?: unknown }).archivedAt
  return typeof archivedAt === 'string' ? { ...thread, settledAt: archivedAt } : thread
}

/** A reply's `thread` and `threads` with `settledAt` (`withLegacySettledAt`); anything else as it is. */
export function withLegacySettledAtIn<T>(result: T): T {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return result
  const record = result as Record<string, unknown>
  let out: Record<string, unknown> | undefined
  if (record.thread && typeof record.thread === 'object' && !Array.isArray(record.thread)) {
    const next = withLegacySettledAt(record.thread)
    if (next !== record.thread) (out ??= { ...record }).thread = next
  }
  if (Array.isArray(record.threads)) {
    const next = record.threads.map(withLegacySettledAt)
    if (next.some((thread, index) => thread !== (record.threads as unknown[])[index])) (out ??= { ...record }).threads = next
  }
  return (out ?? result) as T
}
