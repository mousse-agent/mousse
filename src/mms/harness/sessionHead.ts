/**
 * How far a thread's history a saved native session reaches. A turn resumes the session only when it holds exactly the
 * thread's history (`holdsHead`); otherwise a new session gets the history in its prompt.
 */
export interface SessionHead {
  /** The last entry of the history the session holds (`latestModelHeadEntryId`). Absent while a turn runs in it. */
  headEntryId?: string | null
  /**
   * The session holds the request of a turn whose end is not recorded yet. It is on disk with the session, so
   * `commitConversation` records the end of a turn that finished, was stopped, or was cut off by a restart alike.
   */
  midTurn?: true
}

/** Whether the session holds exactly the history the turn starts from. A cleared history (`null`) never resumes one. */
export function holdsHead(saved: SessionHead | undefined, headNow: string | null): boolean {
  return headNow !== null && saved?.headEntryId === headNow
}

/** A turn runs in the session: whether the session `holds` the turn's request, or that is not known (nothing resumes it then). */
export function withTurn<T extends SessionHead>(saved: T, holds: boolean): T {
  const { headEntryId: _head, midTurn: _midTurn, ...rest } = saved
  return { ...rest, ...(holds ? { midTurn: true } : {}) } as T
}

/** The session with the end of the turn it holds recorded at `headEntryId`; undefined when it holds none. */
export function withTurnEnd<T extends SessionHead>(saved: T | undefined, headEntryId: string | null): T | undefined {
  return saved?.midTurn ? { ...withTurn(saved, false), headEntryId } : undefined
}
