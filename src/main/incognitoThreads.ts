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

  private readonly chatOfDraftByProfile = new Map<string, Map<string, string>>()

  /**
   * A new chat's draft (`incognito-draft-…`) made incognito chat `chatId` by its send: the draft's browser session is
   * that chat's from now on. Once only: a draft that made a chat makes no other. False when it did already.
   */
  bindDraft(profileId: string | undefined, draftKey: string, chatId: string): boolean {
    if (!profileId) return false
    let drafts = this.chatOfDraftByProfile.get(profileId)
    if (!drafts) this.chatOfDraftByProfile.set(profileId, (drafts = new Map()))
    if (drafts.has(draftKey)) return drafts.get(draftKey) === chatId
    drafts.set(draftKey, chatId)
    if (drafts.size > MAX_IDS) drafts.delete(drafts.keys().next().value as string)
    return true
  }

  /** The incognito chat a new chat's draft made by its send, if it did. */
  chatOfDraft(profileId: string | undefined, draftKey: string): string | undefined {
    return profileId ? this.chatOfDraftByProfile.get(profileId)?.get(draftKey) : undefined
  }
}

/** The app's one registry, shared by everything main keeps or sends. */
export const incognitoThreads = new IncognitoThreadIds()
