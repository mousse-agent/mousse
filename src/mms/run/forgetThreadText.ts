import { stableStringify } from './json'
import type { RunStore } from './RunStore'

/**
 * What a thread deleted for good leaves in the run database beside its effects (`EffectOutbox.forgetThread`), blanked
 * the same way: the rows and their ids stay, so records still read, and the text goes.
 * - `delegations.result`: a subagent's result text, where the thread is the parent or the child;
 * - `inbox`: the thread's own notices, and the results its tasks published to a parent (`child_result`);
 * - `context_transfers`: forks and merge-backs from or to it;
 * - the events that repeat each of them (`delegation.status`, `inbox.status`, `transfer.status`).
 * Again is harmless; returns how many rows changed.
 */
export function forgetThreadText(store: RunStore, threadId: string): number {
  const db = store.db
  return db.transaction(() => {
    let changed = 0
    const rewrite = (sql: string, value: string, ...key: Array<string | number>): void => {
      db.statement(sql).run(value, ...key)
      changed++
    }

    // A task's result: on the row, and in the `delegation.status` events of its parent thread.
    const tasks = db.statement('SELECT delegation_id, parent_thread_id, child_thread_id, result FROM delegations WHERE parent_thread_id = ? OR child_thread_id = ?').all(threadId, threadId)
    const delegations = new Set<string>()
    const parents = new Set<string>()
    const childOf = new Map<string, string>()
    for (const row of tasks) {
      const delegationId = String(row.delegation_id)
      delegations.add(delegationId)
      parents.add(String(row.parent_thread_id))
      if (String(row.child_thread_id) === threadId) childOf.set(delegationId, String(row.parent_thread_id))
      const blank = forgotten(row.result)
      if (blank !== undefined) rewrite('UPDATE delegations SET result = ? WHERE delegation_id = ?', blank, delegationId)
    }
    changed += rewriteEvents(store, parents, 'delegation.status', (event) => delegations.has(String(event.delegationId)), 'result')

    // Notices: the thread's own, and the results its tasks published to their parents.
    const notices = db.statement('SELECT inbox_id, thread_id, payload FROM inbox WHERE thread_id = ?').all(threadId)
    for (const [delegationId, parent] of childOf)
      notices.push(...db.statement(`SELECT inbox_id, thread_id, payload FROM inbox WHERE thread_id = ? AND kind = 'child_result' AND json_extract(payload, '$.delegationId') = ?`).all(parent, delegationId))
    const inboxIds = new Set<string>()
    const inboxThreads = new Set<string>()
    for (const row of notices) {
      inboxIds.add(String(row.inbox_id))
      inboxThreads.add(String(row.thread_id))
      const blank = forgotten(row.payload)
      if (blank !== undefined) rewrite('UPDATE inbox SET payload = ? WHERE inbox_id = ?', blank, String(row.inbox_id))
    }
    changed += rewriteEvents(store, inboxThreads, 'inbox.status', (event) => inboxIds.has(String(event.inboxId)), 'payload')

    // Forks and merge-backs: on the row, and in the `transfer.status` events of both its threads.
    const transfers = db.statement('SELECT transfer_id, source_thread_id, target_thread_id, payload FROM context_transfers WHERE source_thread_id = ? OR target_thread_id = ?').all(threadId, threadId)
    const transferIds = new Set<string>()
    const transferThreads = new Set<string>()
    for (const row of transfers) {
      transferIds.add(String(row.transfer_id))
      transferThreads.add(String(row.source_thread_id))
      transferThreads.add(String(row.target_thread_id))
      const blank = forgotten(row.payload)
      if (blank !== undefined) rewrite('UPDATE context_transfers SET payload = ? WHERE transfer_id = ?', blank, String(row.transfer_id))
    }
    changed += rewriteEvents(store, transferThreads, 'transfer.status', (event) => transferIds.has(String(event.transferId)), 'payload')
    return changed
  })
}

/**
 * Blanks `field` of the events of `type` on `threads` that `matches` picks (read by the thread index). An event that
 * cannot be read is left as it is: it names no row of this thread.
 */
function rewriteEvents(store: RunStore, threads: ReadonlySet<string>, type: string, matches: (event: Record<string, unknown>) => boolean, field: string): number {
  let changed = 0
  const read = store.db.statement('SELECT seq, payload FROM thread_events WHERE thread_id = ? AND type = ?')
  const write = store.db.statement('UPDATE thread_events SET payload = ? WHERE seq = ?')
  for (const thread of threads) {
    for (const row of read.all(thread, type)) {
      const event = parsed(row.payload)
      if (!event || typeof event !== 'object' || Array.isArray(event) || !matches(event as Record<string, unknown>)) continue
      const record = event as Record<string, unknown>
      if (record[field] === null || record[field] === undefined || isBlank(record[field])) continue
      write.run(stableStringify({ ...record, [field]: blankOf(record[field]) }), Number(row.seq))
      changed++
    }
  }
  return changed
}

/** The blank of a stored JSON value, or undefined when it is blank already (or empty). */
function forgotten(stored: unknown): string | undefined {
  if (stored === null || stored === undefined) return undefined
  const value = parsed(stored)
  return isBlank(value) ? undefined : stableStringify(blankOf(value))
}

/**
 * Whether `value` is blank already: marked `forgotten`, with nothing `withoutText` would take out. Only a marked value is
 * written out to compare, so a long text is never stringified twice.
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
const KEPT_STRING_KEYS = new Set(['kind', 'type', 'status', 'runStatus', 'change', 'seedFrom', 'sha'])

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

function parsed(text: unknown): unknown {
  try {
    return JSON.parse(String(text)) as unknown
  } catch {
    return undefined
  }
}
