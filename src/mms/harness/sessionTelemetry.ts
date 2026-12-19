import { logDebug } from '../log/diag'

export type SessionReplacedReason =
  | 'new_thread'
  | 'head_mismatch'
  | 'credential_changed'
  | 'runtime_key_changed'
  | 'bot_authority_changed'
  | 'provider_session_missing'
  | 'cleared'
  | 'undo'
  | 'provider_switched'

export interface SessionReplacedEvent {
  provider: string
  threadId: string
  reason: SessionReplacedReason
  previousSessionId?: string
  detail?: string
}

const counts = new Map<string, number>()

/** Records why a provider session was replaced (or started cold) for cache-stability diagnostics. */
export function recordSessionReplaced(event: SessionReplacedEvent): void {
  const key = `${event.provider}:${event.reason}`
  counts.set(key, (counts.get(key) ?? 0) + 1)
  logDebug('SessionTelemetry', `session replaced, reason ${event.reason}`, undefined, {
    provider: event.provider,
    threadId: event.threadId,
    reason: event.reason,
    ...(event.previousSessionId ? { previousSessionId: event.previousSessionId } : {}),
    ...(event.detail ? { detail: event.detail } : {})
  })
}

export function getSessionReplacedCounts(): Record<string, number> {
  return Object.fromEntries(counts)
}

export function resetSessionReplacedCounts(): void {
  counts.clear()
}
