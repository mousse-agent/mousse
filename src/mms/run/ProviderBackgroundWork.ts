import type { ProviderBackgroundTask } from '../../shared/backgroundWork'
import type { RunStore } from './RunStore'

/** A thread whose provider ran background work when the daemon went down, with the tasks the provider named. */
export interface CutOffBackgroundWork {
  threadId: string
  /** Oldest first; empty when the provider named none. */
  tasks: ProviderBackgroundTask[]
}

/**
 * The provider's own background work per thread (`provider_background_work`, SPEC §12.9): Claude's background agents and
 * shells, Antigravity's tasks, which outlive the thread's turn and live only in the provider's process. A row exists
 * while the provider reports work running for the thread. The process dies with the daemon, so every row the next boot
 * finds is work a restart cut off: boot takes them all (`takeAll`) and tells each thread.
 */
export class ProviderBackgroundWork {
  constructor(private readonly store: RunStore) {}

  /** The provider's background work for `threadId` runs these `tasks` now (possibly none named), or ended (`null`). */
  record(threadId: string, tasks: readonly ProviderBackgroundTask[] | null): void {
    const db = this.store.db
    if (tasks === null) {
      db.statement('DELETE FROM provider_background_work WHERE thread_id = ?').run(threadId)
      return
    }
    db.statement(
      `INSERT INTO provider_background_work(thread_id, tasks, updated_at) VALUES(?, ?, ?)
       ON CONFLICT(thread_id) DO UPDATE SET tasks = excluded.tasks, updated_at = excluded.updated_at`
    ).run(threadId, JSON.stringify(tasks), new Date(db.clock()).toISOString())
  }

  /** Every recorded thread, oldest change first, and the rows are gone. Joins the caller's transaction. */
  takeAll(): CutOffBackgroundWork[] {
    const db = this.store.db
    return db.transaction(() => {
      const rows = db.statement('SELECT thread_id, tasks FROM provider_background_work ORDER BY updated_at, thread_id').all()
      db.statement('DELETE FROM provider_background_work').run()
      return rows.map((row) => ({ threadId: String(row.thread_id), tasks: parseTasks(row.tasks) }))
    })
  }
}

function parseTasks(value: unknown): ProviderBackgroundTask[] {
  try {
    const parsed = JSON.parse(String(value)) as unknown
    return Array.isArray(parsed) ? parsed.filter((task): task is ProviderBackgroundTask => Boolean(task) && typeof task === 'object' && typeof (task as { id?: unknown }).id === 'string') : []
  } catch {
    return []
  }
}
