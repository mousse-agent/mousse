import { closeSync, openSync, readFileSync, writeFileSync, writeSync } from 'node:fs'
import { join } from 'node:path'
import { str, type Row } from './db/rows'
import type { RunStore } from './RunStore'
import { isDaemonEndCause, type DaemonEndCause, type DaemonEpochRecord, type RestartCause } from './types'

/** The file beside the run database that keeps why each daemon went down when the database cannot (`DaemonEpoch`). */
export const END_CAUSE_FILE = 'daemon-end-cause'
const END_CAUSE_FILE_BYTES = 64

/**
 * Daemon generations (SPEC §12.1, §12.5). Each boot inserts a row; a clean shutdown sets
 * `ended_at`. A previous row without `ended_at` means the previous daemon did not drain (a crash,
 * or a stop forced past its deadline): boot recovery treats it as a crash for tool safety. Why it
 * went down is `end_cause`, written as the shutdown starts (`noteEnding`).
 *
 * The cause is also kept in a small file beside the database (`daemon-end-cause`), written at boot at its full size and
 * overwritten in place: that needs no new disk space, so it still records a full disk when the database itself can no
 * longer commit on it. The next boot reads it only for an epoch the database left `live`.
 */
export class DaemonEpoch {
  constructor(readonly store: RunStore) {}

  private get causeFile(): string | undefined {
    const directory = (this.store.db as { directory?: string }).directory
    return directory ? join(directory, END_CAUSE_FILE) : undefined
  }

  begin(
    pid: number,
    now: string
  ): { epoch: number; previous: DaemonEpochRecord | null; previousCrashed: boolean; previousCause: RestartCause | null } {
    const begun = this.store.db.transaction(() => {
      const previous = this.current()
      const result = this.store.db
        .statement("INSERT INTO daemon_epochs(pid, started_at, heartbeat_at, end_cause) VALUES(?, ?, ?, 'live')")
        .run(pid, now, now)
      // An epoch the database left live may have recorded why in the file, when the database could not commit it.
      const filed = previous?.endCause === 'live' ? this.readCauseFile(previous.epoch) : undefined
      return {
        epoch: Number(result.lastInsertRowid),
        previous,
        previousCrashed: previous !== null && previous.endedAt === null,
        previousCause: previous ? filed ?? restartCauseOf(previous) : null
      }
    })
    this.writeCauseFile(begun.epoch, 'live', false)
    return begun
  }

  /**
   * Records why epoch `epoch` is going down, as its shutdown starts. The first cause stays: a crash during a stop that
   * was asked for is still that stop. Returns whether this call recorded it.
   */
  noteEnding(epoch: number, cause: DaemonEndCause): boolean {
    // The file first: overwriting it in place still works on a full disk, where the database may refuse to commit.
    this.writeCauseFile(epoch, cause, true)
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

  /**
   * Whether every daemon that ran since `time`, before epoch `current`, shut down cleanly: each had then stopped every
   * agent it started. One that crashed may have left some running, which no later daemon can tell.
   */
  cleanSince(time: string, current: number): boolean {
    return !this.store.db
      .statement(
        `SELECT 1 FROM daemon_epochs WHERE epoch < ? AND ended_at IS NULL
         AND epoch >= COALESCE((SELECT MAX(epoch) FROM daemon_epochs WHERE started_at <= ?), 0) LIMIT 1`
      )
      .get(current, time)
  }

  /** `<epoch> <cause>`, padded to the file's fixed size; `inPlace` overwrites the bytes already there. Never throws. */
  private writeCauseFile(epoch: number, cause: DaemonEndCause | 'live', inPlace: boolean): void {
    const file = this.causeFile
    if (!file) return
    const content = Buffer.from(`${epoch} ${cause}`.padEnd(END_CAUSE_FILE_BYTES, ' '))
    try {
      if (!inPlace) {
        writeFileSync(file, content, { mode: 0o600 })
        return
      }
      const fd = openSync(file, 'r+')
      try {
        writeSync(fd, content, 0, content.length, 0)
      } finally {
        closeSync(fd)
      }
    } catch {
      // Best effort: the database row is the record; the file only covers a database that cannot commit.
    }
  }

  /** The cause the file records for `epoch`, when it records one other than `live`. */
  private readCauseFile(epoch: number): DaemonEndCause | undefined {
    const file = this.causeFile
    if (!file) return undefined
    try {
      const [filedEpoch, cause] = readFileSync(file, 'utf8').trim().split(/\s+/)
      if (Number(filedEpoch) !== epoch) return undefined
      return isDaemonEndCause(cause) ? cause : undefined
    } catch {
      return undefined
    }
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
  return value === 'live' || isDaemonEndCause(value) ? value : null
}

/**
 * Why the daemon of `epoch` went down, read at the next boot: the cause its shutdown recorded; a crash when it never
 * started one (still `live`: it was killed, lost power, or exited abruptly); unknown for a row from before the record.
 */
export function restartCauseOf(epoch: Pick<DaemonEpochRecord, 'endCause'>): RestartCause {
  if (epoch.endCause === 'live') return 'crash'
  return epoch.endCause ?? 'unknown'
}
