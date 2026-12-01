import { str, type Row } from './db/rows'
import type { RunStore } from './RunStore'
import type { DaemonEndCause, DaemonEpochRecord, RestartCause } from './types'

/**
 * Daemon generations (SPEC §12.1, §12.5). Each boot inserts a row; a clean shutdown sets
 * `ended_at`. A previous row without `ended_at` means the previous daemon did not drain (a crash,
 * or a stop forced past its deadline): boot recovery treats it as a crash for tool safety. Why it
 * went down is `end_cause`, written as the shutdown starts (`noteEnding`).
 */
export class DaemonEpoch {
  constructor(readonly store: RunStore) {}

  begin(
    pid: number,
    now: string
  ): { epoch: number; previous: DaemonEpochRecord | null; previousCrashed: boolean; previousCause: RestartCause | null } {
    return this.store.db.transaction(() => {
      const previous = this.current()
      const result = this.store.db
        .statement("INSERT INTO daemon_epochs(pid, started_at, heartbeat_at, end_cause) VALUES(?, ?, ?, 'live')")
        .run(pid, now, now)
      return {
        epoch: Number(result.lastInsertRowid),
        previous,
        previousCrashed: previous !== null && previous.endedAt === null,
        previousCause: previous ? restartCauseOf(previous) : null
      }
    })
  }

  /**
   * Records why epoch `epoch` is going down, as its shutdown starts. The first cause stays: a crash during a stop that
   * was asked for is still that stop. Returns whether this call recorded it.
   */
  noteEnding(epoch: number, cause: DaemonEndCause): boolean {
    return this.store.db.transaction(
      () =>
        Number(
          this.store.db
            .statement("UPDATE daemon_epochs SET end_cause = ? WHERE epoch = ? AND end_cause = 'live'")
            .run(cause, epoch).changes
        ) === 1
    )
  }

  heartbeat(epoch: number, now: string): boolean {
    return this.store.db.transaction(
      () =>
        Number(
          this.store.db
            .statement(
              'UPDATE daemon_epochs SET heartbeat_at = ? WHERE epoch = ? AND ended_at IS NULL'
            )
            .run(now, epoch).changes
        ) === 1
    )
  }

  end(epoch: number, now: string): boolean {
    return this.store.db.transaction(
      () =>
        Number(
          this.store.db
            .statement(
              'UPDATE daemon_epochs SET ended_at = ?, heartbeat_at = ? WHERE epoch = ? AND ended_at IS NULL'
            )
            .run(now, now, epoch).changes
        ) === 1
    )
  }

  /** The newest epoch row, live or not. */
  current(): DaemonEpochRecord | null {
    const row = this.store.db
      .statement('SELECT * FROM daemon_epochs ORDER BY epoch DESC LIMIT 1')
      .get()
    return row ? toEpoch(row) : null
  }
}

function toEpoch(row: Row): DaemonEpochRecord {
  return {
    epoch: Number(row.epoch),
    pid: Number(row.pid),
    startedAt: String(row.started_at),
    heartbeatAt: String(row.heartbeat_at),
    endedAt: str(row.ended_at),
    endCause: endCauseOf(row.end_cause)
  }
}

function endCauseOf(value: unknown): DaemonEpochRecord['endCause'] {
  return value === 'live' || value === 'requested' || value === 'crash' || value === 'storage_full' ? value : null
}

/**
 * Why the daemon of `epoch` went down, read at the next boot: the cause its shutdown recorded; a crash when it never
 * started one (still `live`: it was killed, lost power, or exited abruptly); unknown for a row from before the record.
 */
export function restartCauseOf(epoch: Pick<DaemonEpochRecord, 'endCause'>): RestartCause {
  if (epoch.endCause === 'live') return 'crash'
  return epoch.endCause ?? 'unknown'
}
