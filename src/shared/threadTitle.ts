/** Lower case: phone builds up to 2026-11-13 created threads named "New thread". */
const DEFAULT_THREAD_NAMES = new Set(['new thread', 'new chat'])

/** True when the thread still has the auto-created empty-thread label, in any letter case. */
export function isDefaultThreadName(name: string): boolean {
  return DEFAULT_THREAD_NAMES.has(name.trim().toLowerCase())
}

/**
 * True once a chat belongs in the sidebar.
 * Prefer `startedAt` (set when the user commits the first send). Fall back to a
 * non-default title so older threads with real names stay visible even before
 * startedAt is backfilled.
 */
export function isThreadStarted(thread: { startedAt?: string; name?: string }): boolean {
  if (thread.startedAt) return true
  if (thread.name && !isDefaultThreadName(thread.name)) return true
  return false
}

/**
 * Return the newest empty draft for a sidebar context. New-chat actions reuse
 * this hidden thread so its composer draft and per-thread model survive while
 * the user visits another thread or project. Only this computer's own drafts (rows without `node`) count: an empty
 * thread listed from another computer is someone's draft there, so a new chat, in a project there too, starts fresh.
 * So is an empty thread here that another computer made (`startedFrom`): a chat its person is still typing.
 */
export function findUnstartedThread<T extends {
  projectId?: string
  node?: string
  startedFrom?: unknown
  archivedAt?: string
  startedAt?: string
  name?: string
  updatedAt: string
}>(threads: T[], projectId?: string): T | undefined {
  return threads
    .filter(
      (thread) =>
        !thread.archivedAt &&
        !thread.node &&
        !thread.startedFrom &&
        thread.projectId === projectId &&
        !isThreadStarted(thread)
    )
    .reduce<T | undefined>((newest, thread) => {
      if (!newest) return thread
      return thread.updatedAt > newest.updatedAt ? thread : newest
    }, undefined)
}
