import type { RunStore } from './RunStore'
import type { ProviderRef } from './types'

/**
 * The provider refs a thread's runs recorded (`run_attempts.provider_ref`), for forgetting the thread on the instances it
 * ran on and removing what their agents kept of its sessions once it is deleted for good (`Harness.forgetDeletedThread`).
 * Each distinct instance, provider and session once. A session another thread's runs name too loses its id here: it is
 * not only this thread's. A ref that cannot be read names nothing.
 */
export function threadSessionRefs(store: RunStore, threadId: string): ProviderRef[] {
  const db = store.db
  const refs = new Map<string, ProviderRef>()
  const rows = db.statement(`SELECT DISTINCT a.provider_ref AS ref FROM run_attempts a JOIN runs r ON r.run_id = a.run_id
    WHERE r.thread_id = ? AND a.provider_ref IS NOT NULL`).all(threadId)
  for (const row of rows) {
    try {
      const ref = JSON.parse(String(row.ref)) as Partial<ProviderRef> | null
      if (!ref || typeof ref.provider !== 'string') continue
      const kept: ProviderRef = {
        provider: ref.provider,
        ...(typeof ref.instanceId === 'string' ? { instanceId: ref.instanceId } : {}),
        ...(typeof ref.sessionId === 'string' && ref.sessionId ? { sessionId: ref.sessionId } : {})
      }
      refs.set(JSON.stringify([kept.provider, kept.instanceId, kept.sessionId]), kept)
    } catch {
      // Not readable: it names nothing.
    }
  }
  if (![...refs.values()].some((ref) => ref.sessionId)) return [...refs.values()]
  const elsewhere = new Set(db.statement(`SELECT DISTINCT CASE WHEN json_valid(a.provider_ref) THEN json_extract(a.provider_ref, '$.sessionId') END AS session
    FROM run_attempts a JOIN runs r ON r.run_id = a.run_id WHERE r.thread_id <> ? AND a.provider_ref IS NOT NULL`).all(threadId).map((row) => row.session))
  return [...refs.values()].map((ref) => {
    if (!ref.sessionId || !elsewhere.has(ref.sessionId)) return ref
    const { sessionId: _shared, ...rest } = ref
    return rest
  })
}
