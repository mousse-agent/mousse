import { stableStringify } from './json'
import { PARENT_MESSAGE_EVENT } from './ParentMessages'
import type { RunStore } from './RunStore'
import { eventsPass, rowsPass, runForgetPasses, type Blank, type ForgetRun } from './forgetInBatches'

/**
 * What a thread deleted for good leaves in the run database beside its effects (`EffectOutbox.forgetThread`), blanked
 * the same way: the rows and their ids stay, so records still read, and the text goes.
 * - `delegations.result`: a subagent's result text, where the thread is the parent or the child;
 * - `inbox`: the thread's own notices, the results it published to a parent as a task's child (`child_result`), and
 *   what its parent or root was told it lacks (`child_lacks`);
 * - `context_transfers`: forks and merge-backs from or to it;
 * - what it asked the thread on another computer that started it (`ParentMessages`);
 * - the events that repeat each of them (`delegation.status`, `inbox.status`, `transfer.status`).
 * It goes in small batches with a turn for the rest of the service between them (`runForgetPasses`). Again is harmless;
 * resolves to how many rows changed.
 */
export async function forgetThreadText(store: RunStore, threadId: string, run: ForgetRun = {}): Promise<number> {
  const db = store.db
  // What to blank, read first in one short transaction: ids only, never the text.
  const plan = db.transaction(() => {
    const tasks = db.statement('SELECT delegation_id, parent_thread_id, parent_run_id, child_thread_id FROM delegations WHERE parent_thread_id = ? OR child_thread_id = ?').all(threadId, threadId)
    // Its own notices; the results it published to a parent as a task's child (on the parent's run), with any notice there
    // that cannot be read, which nobody can tell apart; and what a parent or root was told it lacks (`child_lacks`).
    // `json_extract` reads only a payload `json_valid` passed (`CASE`): one that cannot be read never stops the delete.
    const notices = db.statement('SELECT inbox_id, thread_id FROM inbox WHERE thread_id = ?').all(threadId)
    for (const task of tasks.filter((row) => String(row.child_thread_id) === threadId))
      notices.push(...db.statement(`SELECT inbox_id, thread_id FROM inbox WHERE thread_id = ? AND run_id = ? AND kind = 'child_result'
        AND CASE WHEN json_valid(payload) THEN json_extract(payload, '$.delegationId') = ? ELSE 1 END`).all(task.parent_thread_id, task.parent_run_id, task.delegation_id))
    notices.push(...db.statement(`SELECT inbox_id, thread_id FROM inbox WHERE kind = 'reconcile_notice' AND thread_id <> ?
      AND CASE WHEN json_valid(payload) THEN json_extract(payload, '$.kind') = 'child_lacks' AND json_extract(payload, '$.childThreadId') = ? ELSE 0 END`).all(threadId, threadId))
    const transfers = db.statement('SELECT transfer_id, source_thread_id, target_thread_id FROM context_transfers WHERE source_thread_id = ? OR target_thread_id = ?').all(threadId, threadId)
    return {
      delegations: tasks.map((row) => String(row.delegation_id)),
      parents: new Set(tasks.map((row) => String(row.parent_thread_id))),
      inboxIds: notices.map((row) => String(row.inbox_id)),
      inboxThreads: new Set(notices.map((row) => String(row.thread_id))),
      transferIds: transfers.map((row) => String(row.transfer_id)),
      transferThreads: new Set(transfers.flatMap((row) => [String(row.source_thread_id), String(row.target_thread_id)]))
    }
  })
  const blank: Blank = (value) => (isBlank(value) ? undefined : blankOf(value))
  // An event that cannot be read is blanked on the deleted thread itself; on another thread nothing ties it to this one.
  const unreadable = (thread: string) => (thread === threadId ? 'blank' as const : 'skip' as const)
  const among = (field: string, ids: readonly string[]) => {
    const set = new Set(ids)
    return (event: Record<string, unknown>) => set.has(String(event[field]))
  }
  // Each kind of row first, then the events that copy it: an event written in between copies the blank.
  return runForgetPasses(db, [
    rowsPass(db, 'delegations', 'delegation_id', 'result', plan.delegations, blank),
    ...[...plan.parents].map((thread) => eventsPass(db, thread, 'delegation.status', 'result', blank, { matches: among('delegationId', plan.delegations), unreadable: unreadable(thread) })),
    rowsPass(db, 'inbox', 'inbox_id', 'payload', plan.inboxIds, blank),
    ...[...plan.inboxThreads].map((thread) => eventsPass(db, thread, 'inbox.status', 'payload', blank, { matches: among('inboxId', plan.inboxIds), unreadable: unreadable(thread) })),
    rowsPass(db, 'context_transfers', 'transfer_id', 'payload', plan.transferIds, blank),
    ...[...plan.transferThreads].map((thread) => eventsPass(db, thread, 'transfer.status', 'payload', blank, { matches: among('transferId', plan.transferIds), unreadable: unreadable(thread) })),
    eventsPass(db, threadId, PARENT_MESSAGE_EVENT, 'text', blank, { unreadable: 'blank' })
  ], run)
}

/**
 * Whether `value` is blank already: marked `forgotten`, with nothing `withoutText` would take out. Only a marked value is
 * written out to compare, so a long text is never written out twice.
 */
function isBlank(value: unknown): boolean {
  if (!value || typeof value !== 'object' || (value as { forgotten?: unknown }).forgotten !== true) return false
  return stableStringify(blankOf(value)) === stableStringify(value)
}

/** `value` with its text taken out (`withoutText`), marked `forgotten`. */
function blankOf(value: unknown): Record<string, unknown> {
  const kept = value && typeof value === 'object' && !Array.isArray(value) ? withoutText(value) as Record<string, unknown> : {}
  return { ...kept, forgotten: true }
}

/** Keys whose string values say what a record is or where it belongs, never what anyone wrote. */
const KEPT_STRING_KEYS = new Set(['kind', 'type', 'status', 'runStatus', 'change', 'sha'])

/**
 * `value` without its free text: a string stays only under an id key (`…Id`, `…Ids`) or one of `KEPT_STRING_KEYS`;
 * numbers, booleans and null stay; objects and lists keep their shape. A key nobody listed loses its text by default.
 */
export function withoutText(value: unknown, key = ''): unknown {
  if (typeof value === 'string') return /Ids?$/.test(key) || KEPT_STRING_KEYS.has(key) ? value : undefined
  if (Array.isArray(value)) return value.map((item) => withoutText(item, key)).filter((item) => item !== undefined)
  if (value && typeof value === 'object') {
    const kept: Record<string, unknown> = {}
    for (const [name, item] of Object.entries(value)) {
      const next = withoutText(item, name)
      if (next !== undefined) kept[name] = next
    }
    return kept
  }
  return value
}
