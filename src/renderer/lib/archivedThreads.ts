import { knownAppError, normalizeAppError, parseErrorInfo, type AppErrorShape } from '../../shared/errors'
import { DELETE_TOO_LONG } from '../../shared/resourceLifecycle'

/**
 * Deleting archived threads: a thread is archived first, and only an archived thread is deleted, for good. No React
 * in here, so the words and the Clear all loop run in plain tests.
 */

export interface ArchivedThreadRef {
  id: string
  name: string
}

/**
 * What the confirmation asks about: one archived thread, or every archived thread listed. A thread of another
 * computer is deleted on that computer, like one of this computer's here.
 */
export type DeleteRequest =
  | { kind: 'one'; thread: ArchivedThreadRef }
  | { kind: 'all'; threads: ArchivedThreadRef[] }

export interface DeleteDialogCopy {
  title: string
  body: string
  confirm: string
}

/** The threads go; their worktrees are saved (changes included) and come back with Restore on the Storage page. */
const WORKTREES_SAVED = { one: 'Its worktrees are saved, and you can restore them from Storage.', many: 'Their worktrees are saved, and you can restore them from Storage.' }

export function deleteDialogCopy(request: DeleteRequest): DeleteDialogCopy {
  if (request.kind === 'one') {
    return {
      title: `Delete “${request.thread.name}”?`,
      body: `Deletes this chat, its attachments and subagent chats. ${WORKTREES_SAVED.one}`,
      confirm: 'Delete'
    }
  }
  const count = request.threads.length
  const threads = count === 1 ? 'thread' : 'threads'
  return {
    title: `Delete ${count} archived ${threads}?`,
    body: count === 1
      ? 'Deletes this chat, its attachments and subagent chats. ' + WORKTREES_SAVED.one
      : 'Deletes these chats, their attachments and subagent chats. ' + WORKTREES_SAVED.many,
    confirm: count === 1 ? 'Delete' : `Delete ${count}`
  }
}


/**
 * How long the dialog waits for one thread's delete. The service answers a delete well inside its requests' 60 s, and
 * the app gives up on a request then; this is the last bound, for an answer that never comes back at all.
 */
export const DELETE_TIME_LIMIT_MS = 75_000

export { DELETE_TOO_LONG }

/** Why a delete did not go through, in the daemon's words when it gave them. */
export function deleteErrorMessage(cause: unknown): string {
  const shape = cause as Partial<AppErrorShape> | null
  if (shape && typeof shape.code === 'string' && typeof shape.message === 'string' && parseErrorInfo(shape.errorInfo)) return knownAppError(shape as AppErrorShape).message
  if (shape && typeof shape.message === 'string' && shape.message.trim()) return shape.message
  return normalizeAppError(cause, 'storage_request_failed').message
}

/** `work`, or a rejection with {@link DELETE_TOO_LONG} once `limitMs` has passed without an answer. */
function withinTimeLimit<T>(work: Promise<T>, limitMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(DELETE_TOO_LONG)), limitMs) })
  return Promise.race([work, late]).finally(() => clearTimeout(timer))
}

/**
 * Deletes the threads one after another; one that fails does not stop the rest. Says which failed and why, in a
 * single line when there are any. A delete that does not answer within `limitMs` counts as failed, so the dialog
 * never waits forever.
 */
export async function deleteThreads(
  threads: readonly ArchivedThreadRef[],
  remove: (threadId: string) => Promise<unknown>,
  limitMs = DELETE_TIME_LIMIT_MS
): Promise<{ deleted: string[]; error?: string }> {
  const deleted: string[] = []
  const failed: Array<{ thread: ArchivedThreadRef; message: string }> = []
  for (const thread of threads) {
    try {
      await withinTimeLimit(remove(thread.id), limitMs)
      deleted.push(thread.id)
    } catch (cause) {
      failed.push({ thread, message: deleteErrorMessage(cause) })
    }
  }
  if (!failed.length) return { deleted }
  if (threads.length === 1) return { deleted, error: failed[0]!.message }
  const first = failed[0]!
  const others = failed.length - 1
  return { deleted, error: `“${first.thread.name}” was not deleted: ${first.message}${others ? ` (and ${others} more)` : ''}` }
}
