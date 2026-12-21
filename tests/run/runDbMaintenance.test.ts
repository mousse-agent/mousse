import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ProfileDatabase } from '../../src/mms/run/db/ProfileDatabase'
import { RUN_MIGRATIONS } from '../../src/mms/run/db/migrations'
import { END_CAUSE_FILE } from '../../src/mms/run/DaemonEpoch'

describe('run.db startup quick_check gating, passive checkpoints, and thread_events retention', () => {
  const dirs: string[] = []
  const dbs: ProfileDatabase[] = []

  afterEach(() => {
    for (const db of dbs.splice(0)) {
      try { db.close() } catch { /* already closed */ }
    }
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  const makeHome = (): string => {
    const dir = mkdtempSync(join(tmpdir(), 'mousse-rundb-maint-'))
    dirs.push(dir)
    return dir
  }

  it('skips quick_check on clean reopen and runs it after unclean shutdown or corruption marker', () => {
    const home = makeHome()
    const first = new ProfileDatabase({ profileHome: home })
    dbs.push(first)
    first.migrate(RUN_MIGRATIONS)
    // Durability must remain FULL (2).
    expect((first.database.prepare('PRAGMA synchronous').get() as { synchronous: number }).synchronous).toBe(2)
    // Main-thread autocheckpoints must be disabled (0).
    expect((first.database.prepare('PRAGMA wal_autocheckpoint').get() as { wal_autocheckpoint: number }).wal_autocheckpoint).toBe(0)
    first.close()

    const clean = new ProfileDatabase({ profileHome: home })
    dbs.push(clean)
    expect((clean as unknown as { ranQuickCheck?: boolean }).ranQuickCheck).toBe(false)
    // Simulate crash: do NOT call clean.close() cleanly (marker was unlinked on open).
    clean.database.close()

    const afterCrash = new ProfileDatabase({ profileHome: home })
    dbs.push(afterCrash)
    expect((afterCrash as unknown as { ranQuickCheck?: boolean }).ranQuickCheck).toBe(true)
    afterCrash.close()

    // daemon-end-cause = live forces quick_check even if clean-shutdown marker exists.
    writeFileSync(join(home, 'run', END_CAUSE_FILE), '1 live'.padEnd(64, ' '), 'utf8')
    const afterLiveCause = new ProfileDatabase({ profileHome: home })
    dbs.push(afterLiveCause)
    expect((afterLiveCause as unknown as { ranQuickCheck?: boolean }).ranQuickCheck).toBe(true)
    afterLiveCause.close()

    // needs-quick-check marker forces quick_check and is cleared once it passes.
    writeFileSync(join(home, 'run', 'run.needs-quick-check'), '1\n', 'utf8')
    const afterError = new ProfileDatabase({ profileHome: home })
    dbs.push(afterError)
    expect((afterError as unknown as { ranQuickCheck?: boolean }).ranQuickCheck).toBe(true)
    expect(existsSync(join(home, 'run', 'run.needs-quick-check'))).toBe(false)
    afterError.close()
  })

  it('prunes old terminal thread_events in bounded batches while preserving active runs, inbox, wakes, restart.note, and thread.lineage', async () => {
    const { pruneThreadEventsInBatches } = await import('../../src/mms/run/threadEventsRetention')
    const home = makeHome()
    const db = new ProfileDatabase({ profileHome: home })
    dbs.push(db)
    db.migrate(RUN_MIGRATIONS)

    const oldTs = '2026-12-01T00:00:00.000Z'
    const freshTs = '2026-12-20T00:00:00.000Z'
    const now = Date.parse('2026-12-21T12:00:00.000Z')

    const insRun = db.database.prepare(
      `INSERT INTO runs(run_id, thread_id, ordinal, status, epoch, source, requested_at)
       VALUES(?, ?, ?, ?, 0, 'gui', ?)`
    )
    const insEvent = db.database.prepare(
      `INSERT INTO thread_events(thread_id, run_id, type, payload, created_at)
       VALUES(?, ?, ?, '{}', ?)`
    )
    // Terminal run (should be pruned)
    insRun.run('r:done', 't:done', 1, 'completed', oldTs)
    for (let i = 0; i < 6; i++) insEvent.run('t:done', 'r:done', 'run.status', oldTs)
    insEvent.run('t:done', 'r:done', 'tool.status', oldTs)
    insEvent.run('t:done', 'r:done', 'attempt.status', oldTs)
    insEvent.run('t:done', 'r:done', 'effect.status', oldTs)
    insEvent.run('t:done', 'r:done', 'inbox.status', oldTs)
    insEvent.run('t:done', 'r:done', 'delegation.status', oldTs)
    insEvent.run('t:done', 'r:done', 'run.result', oldTs)
    // Always-keep event types on the terminal run
    insEvent.run('t:done', 'r:done', 'restart.note', oldTs)
    insEvent.run('t:done', null, 'thread.lineage', oldTs)
    // Fresh event on terminal run
    insEvent.run('t:done', 'r:done', 'run.status', freshTs)

    // Non-terminal run (must keep)
    insRun.run('r:live', 't:live', 1, 'running', oldTs)
    insEvent.run('t:live', 'r:live', 'run.status', oldTs)
    insEvent.run('t:live', 'r:live', 'tool.status', oldTs)

    // Terminal run on thread with open inbox item (must keep)
    insRun.run('r:inbox', 't:inbox', 1, 'completed', oldTs)
    db.database.prepare(
      `INSERT INTO inbox(inbox_id, thread_id, run_id, kind, payload, status, created_at)
       VALUES('i1', 't:inbox', 'r:inbox', 'child_result', '{}', 'pending', ?)`
    ).run(oldTs)
    insEvent.run('t:inbox', 'r:inbox', 'inbox.status', oldTs)

    // Terminal run on thread with active watch / pending wake (must keep)
    insRun.run('r:wake', 't:wake', 1, 'completed', oldTs)
    db.database.prepare(
      `INSERT INTO thread_watches(watch_id, message_key, watcher_thread_id, watcher_run_id, watcher_stop_generation, target_thread_id, state, created_at, expires_at, updated_at)
       VALUES('w1', 'mk1', 't:wake', 'r:wake', 0, 't:other', 'active', ?, '2026-12-30T00:00:00.000Z', ?)`
    ).run(oldTs, oldTs)
    insEvent.run('t:wake', 'r:wake', 'run.status', oldTs)

    let yields = 0
    const result = await pruneThreadEventsInBatches(db, {
      retentionDays: 7,
      now: () => now,
      batchSize: 4,
      yieldBetween: async () => { yields += 1 }
    })

    expect(result.deleted).toBe(12)
    expect(yields).toBeGreaterThanOrEqual(2)

    const remaining = db.database
      .prepare('SELECT thread_id, type, created_at FROM thread_events ORDER BY seq')
      .all() as Array<{ thread_id: string; type: string; created_at: string }>
    expect(remaining).toEqual([
      { thread_id: 't:done', type: 'restart.note', created_at: oldTs },
      { thread_id: 't:done', type: 'thread.lineage', created_at: oldTs },
      { thread_id: 't:done', type: 'run.status', created_at: freshTs },
      { thread_id: 't:live', type: 'run.status', created_at: oldTs },
      { thread_id: 't:live', type: 'tool.status', created_at: oldTs },
      { thread_id: 't:inbox', type: 'inbox.status', created_at: oldTs },
      { thread_id: 't:wake', type: 'run.status', created_at: oldTs }
    ])
  })
})
