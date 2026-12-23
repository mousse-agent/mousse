import type { NodeId } from '../../../shared/net'
import type { Clock } from '../contracts'
import type { NetDatabase } from './database'

/** What is kept of a computer's lists, or of one of its threads, for when it is offline: at most this much as JSON. */
export const REMOTE_COPY_MAX_BYTES = 2 * 1024 * 1024
/** Threads a copy is kept of, on all computers together; the one saved longest ago gives way. */
const THREAD_COPIES_MAX = 64
/** A thread opened on this computer notifies for this long. */
export const REMOTE_THREAD_OPENED_KEEP_MS = 7 * 24 * 60 * 60 * 1000

/** A transaction may touch only so many rows (`STORE_TXN_MAX_ROWS`), so a long list is written in batches. */
const BATCH_ROWS = 400

const TABLES = ['remote_thread_order', 'remote_thread_opened', 'remote_copies']

/** What a copy is of: a computer's lists, or one of its threads by the thread's id there. */
export type RemoteCopyOf = 'lists' | { thread: string }
const subjectOf = (of: RemoteCopyOf): string => (of === 'lists' ? 'lists' : `thread:${of.thread}`)

/**
 * What this computer remembers about the threads of its other computers, in the Net database:
 * - `remote_thread_order`: where a thread of another computer sits among the rows of its group here, so
 *   a row never moves unless a person moves it or sends in it;
 * - `remote_thread_opened`: when a thread was last opened here, for the notification rule;
 * - `remote_copies`: the lists a computer last sent, and the newest page of threads opened here, to show while that
 *   computer is offline (`docs/plans/live-views.md`, Saved copies).
 *
 * Kept on this computer only, never sent anywhere. A write can fail (a full disk); the caller treats
 * that as best effort and keeps its in-memory state.
 */
export class SqliteRemoteLists {
  constructor(
    private readonly db: NetDatabase,
    private readonly clock: Clock
  ) {
    db.database.exec(
      'CREATE TABLE IF NOT EXISTS remote_copies(node TEXT NOT NULL, subject TEXT NOT NULL, saved_at INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY(node,subject)) STRICT'
    )
  }

  positions(node: NodeId): Map<string, number> {
    const rows = this.db.database
      .prepare('SELECT thread,position FROM remote_thread_order WHERE node=?')
      .all(node)
    return new Map(rows.map((row) => [String(row.thread), Number(row.position)]))
  }

  setPositions(node: NodeId, entries: ReadonlyArray<readonly [string, number]>): void {
    for (let at = 0; at < entries.length; at += BATCH_ROWS) {
      const batch = entries.slice(at, at + BATCH_ROWS)
      this.db.transaction(() => {
        this.db.charge(batch.length, batch.length * 64)
        const write = this.db.database.prepare(
          'INSERT INTO remote_thread_order(node,thread,position) VALUES(?,?,?) ON CONFLICT(node,thread) DO UPDATE SET position=excluded.position'
        )
        for (const [thread, position] of batch) write.run(node, thread, position)
      })
    }
  }

  /** Forgets the positions of the threads of `node` that are not in `keep`. */
  forgetPositions(node: NodeId, keep: ReadonlySet<string>): void {
    const stored = [...this.positions(node).keys()].filter((thread) => !keep.has(thread))
    for (let at = 0; at < stored.length; at += BATCH_ROWS) {
      const batch = stored.slice(at, at + BATCH_ROWS)
      this.db.transaction(() => {
        this.db.charge(batch.length, batch.length * 64)
        const remove = this.db.database.prepare(
          'DELETE FROM remote_thread_order WHERE node=? AND thread=?'
        )
        for (const thread of batch) remove.run(node, thread)
      })
    }
  }

  markOpened(node: NodeId, thread: string): void {
    this.db.transaction(() => {
      this.db.charge(1, 64)
      this.db.database
        .prepare(
          'INSERT INTO remote_thread_opened(node,thread,opened_at) VALUES(?,?,?) ON CONFLICT(node,thread) DO UPDATE SET opened_at=excluded.opened_at'
        )
        .run(node, thread, this.clock.now())
    })
  }

  /** Threads opened here within the last seven days, by `<node>|<thread>`; older rows are dropped. */
  opened(): Map<string, number> {
    const cutoff = this.clock.now() - REMOTE_THREAD_OPENED_KEEP_MS
    this.db.transaction(() => {
      this.db.charge(1, 16)
      this.db.database.prepare('DELETE FROM remote_thread_opened WHERE opened_at < ?').run(cutoff)
    })
    const rows = this.db.database
      .prepare('SELECT node,thread,opened_at FROM remote_thread_opened')
      .all()
    return new Map(rows.map((row) => [`${row.node}|${row.thread}`, Number(row.opened_at)]))
  }

  /** Keeps `data` (JSON) as the copy of `of`, in place of the one before. One that is too large is not kept. */
  saveCopy(node: NodeId, of: RemoteCopyOf, data: string): void {
    if (Buffer.byteLength(data) > REMOTE_COPY_MAX_BYTES) return
    this.db.transaction(() => {
      // One row; its size is bounded above, and is larger than the bytes a transaction is otherwise allowed.
      this.db.charge(2)
      this.db.database
        .prepare(
          'INSERT INTO remote_copies(node,subject,saved_at,data) VALUES(?,?,?,?) ON CONFLICT(node,subject) DO UPDATE SET saved_at=excluded.saved_at, data=excluded.data'
        )
        .run(node, subjectOf(of), this.clock.now(), data)
      if (of !== 'lists')
        this.db.database
          .prepare(
            "DELETE FROM remote_copies WHERE rowid IN (SELECT rowid FROM remote_copies WHERE subject<>'lists' ORDER BY saved_at DESC LIMIT -1 OFFSET ?)"
          )
          .run(THREAD_COPIES_MAX)
    })
  }

  /** The copy of `of`, and when it was saved. */
  copy(node: NodeId, of: RemoteCopyOf): { savedAt: number; data: string } | undefined {
    const row = this.db.database
      .prepare('SELECT saved_at,data FROM remote_copies WHERE node=? AND subject=?')
      .get(node, subjectOf(of))
    return row && { savedAt: Number(row.saved_at), data: String(row.data) }
  }

  /** The threads of `node` a copy is kept of. */
  copiedThreads(node: NodeId): string[] {
    return this.db.database
      .prepare("SELECT subject FROM remote_copies WHERE node=? AND subject<>'lists'")
      .all(node)
      .map((row) => String(row.subject).slice('thread:'.length))
  }

  dropCopy(node: NodeId, of: RemoteCopyOf): void {
    this.dropRows('DELETE FROM remote_copies WHERE node=? AND subject=?', node, subjectOf(of))
  }

  /** Forgets every copy of one computer, or of all of them (routing went off); positions and openings stay. */
  dropCopies(node?: NodeId): void {
    if (node === undefined) this.dropRows('DELETE FROM remote_copies')
    else this.dropRows('DELETE FROM remote_copies WHERE node=?', node)
  }

  private dropRows(sql: string, ...params: string[]): void {
    this.db.transaction(() => {
      this.db.charge(1)
      this.db.database.prepare(sql).run(...params)
    })
  }

  /** Forgets everything kept about computers that are not in `keep` (they left the roster, or were blocked). */
  dropOthers(keep: readonly NodeId[]): void {
    const kept = new Set<string>(keep)
    const known = new Set<string>()
    for (const table of TABLES)
      for (const row of this.db.database.prepare(`SELECT DISTINCT node FROM ${table}`).all())
        known.add(String(row.node))
    for (const node of known) if (!kept.has(node)) this.dropComputer(node as NodeId)
  }

  /** Forgets everything kept about a computer (it was removed from the user's computers). */
  dropComputer(node: NodeId): void {
    this.db.transaction(() => {
      this.db.charge(3, 48)
      for (const table of TABLES)
        this.db.database.prepare(`DELETE FROM ${table} WHERE node=?`).run(node)
    })
  }
}
