/**
 * The incognito chats (`Thread.incognito`, issue #3164) main has seen, per profile, by id. It learns them from every
 * thread list and row main hands a window, and from a create's answer. An id stays known for the rest of the app's run
 * after its row goes, so a late message, state or selection of a deleted chat is still known as one. Kept in memory
 * only. Everything main keeps or sends on asks it (`has`): the warm start file, notifications, and what one window's
 * selection shows the others.
 */

/** How many incognito ids a profile keeps; the oldest go first. */
const MAX_IDS = 2_000

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** The rows `data` carries: a list (`[...]` or `{ threads }`), a row event (`{ thread }`), or one thread. */
function rowsIn(data: unknown): unknown[] {
  if (Array.isArray(data)) return data
  if (!isRecord(data)) return []
  if (Array.isArray(data.threads)) return data.threads
  if (isRecord(data.thread)) return [data.thread]
  return typeof data.id === 'string' ? [data] : []
}

export class IncognitoThreadIds {
  private readonly byProfile = new Map<string, Set<string>>()

  /** Learns the incognito chats among the rows `data` carries (any of the shapes `rowsIn` reads). */
  note(profileId: string | undefined, data: unknown): void {
    if (!profileId) return
    for (const row of rowsIn(data)) {
      if (!isRecord(row) || row.incognito !== true || typeof row.id !== 'string') continue
      let ids = this.byProfile.get(profileId)
      if (!ids) this.byProfile.set(profileId, (ids = new Set()))
      ids.delete(row.id)
      ids.add(row.id)
      if (ids.size > MAX_IDS) ids.delete(ids.values().next().value as string)
    }
  }

  /** Whether `threadId` is an incognito chat of `profileId` (or a subagent or side chat of one), now or before. */
  has(profileId: string | undefined, threadId: unknown): boolean {
    return Boolean(profileId) && typeof threadId === 'string' && this.byProfile.get(profileId!)?.has(threadId) === true
  }
}

/** The app's one registry, shared by everything main keeps or sends. */
export const incognitoThreads = new IncognitoThreadIds()
