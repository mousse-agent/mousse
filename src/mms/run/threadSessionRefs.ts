import type { RunStore } from './RunStore'
import type { ProviderRef } from './types'

/**
 * The provider refs with a session that a thread's runs recorded (`run_attempts.provider_ref`), for removing what the
 * agents kept of those sessions once the thread is deleted for good (`Harness.forgetDeletedThread`). A session another
 * thread's runs name too is left out: it is not only this thread's. A ref that cannot be read names nothing.
 */
export function threadSessionRefs(store: RunStore, threadId: string): ProviderRef[] {
  const db = store.db
  const refs: ProviderRef[] = []
  const rows = db.statement(`SELECT DISTINCT a.provider_ref AS ref FROM run_attempts a JOIN runs r ON r.run_id = a.run_id
    WHERE r.thread_id = ? AND a.provider_ref IS NOT NULL`).all(threadId)
  for (const row of rows) {
    try {
      const ref = JSON.parse(String(row.ref)) as Partial<ProviderRef> | null
      if (ref && typeof ref.provider === 'string' && typeof ref.sessionId === 'string' && ref.sessionId)
        refs.push({ provider: ref.provider, sessionId: ref.sessionId, ...(typeof ref.instanceId === 'string' ? { instanceId: ref.instanceId } : {}) })
    } catch {
      // Not readable: it names no session.
    }
  }
  if (!refs.length) return refs
  const elsewhere = new Set(db.statement(`SELECT DISTINCT CASE WHEN json_valid(a.provider_ref) THEN json_extract(a.provider_ref, '$.sessionId') END AS session
    FROM run_attempts a JOIN runs r ON r.run_id = a.run_id WHERE r.thread_id <> ? AND a.provider_ref IS NOT NULL`).all(threadId).map((row) => row.session))
  return refs.filter((ref) => !elsewhere.has(ref.sessionId!))
}
