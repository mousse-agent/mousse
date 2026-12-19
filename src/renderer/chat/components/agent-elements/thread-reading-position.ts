import { deletedThreadIds, useAppStore } from "../../../stores/appStore";

/**
 * Where the person left each thread's transcript: at its end (`pinned`, following new output), or with a turn
 * (`turnKey`, its `data-turn-key`) at `offset` px from the top of the view. The list mounts per thread, so switching
 * away and back reopens the thread where it was read (message-list.tsx). Kept in memory for the app session, for the
 * most recently read threads only; a profile switch forgets them all and a deleted thread's entry goes with it.
 */
export type ReadingPosition = { pinned: boolean; turnKey?: string; offset?: number };

/** How many threads' positions are kept; the one read longest ago goes first. */
export const READING_POSITION_LIMIT = 200;

const positions = new Map<string, ReadingPosition>();

export function noteReadingPosition(threadId: string, position: ReadingPosition): void {
  positions.delete(threadId);
  positions.set(threadId, position.pinned ? { pinned: true } : position);
  while (positions.size > READING_POSITION_LIMIT) positions.delete(positions.keys().next().value!);
}

/** Where `threadId` was left, or null when it was not read this session (it opens at its end). */
export function readingPositionOf(threadId: string | null | undefined): ReadingPosition | null {
  return threadId ? positions.get(threadId) ?? null : null;
}

export function forgetReadingPositions(threadIds?: readonly string[]): void {
  if (!threadIds) positions.clear();
  else for (const id of threadIds) positions.delete(id);
}

useAppStore.subscribe((state, previous) => {
  if (state.profileId !== previous.profileId) {
    forgetReadingPositions();
    return;
  }
  const gone = deletedThreadIds(previous, state);
  if (gone.length) forgetReadingPositions(gone);
});
