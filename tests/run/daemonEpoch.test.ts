import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { DaemonEpoch } from '../../src/mms/run/DaemonEpoch'
import { ProfileDatabase } from '../../src/mms/run/db/ProfileDatabase'
import { RunStore } from '../../src/mms/run/RunStore'
import { leaseOwner } from '../../src/mms/run/types'

describe('DaemonEpoch', () => {
  let profileHome: string | undefined
  const dbs: ProfileDatabase[] = []

  afterEach(() => {
    for (const db of dbs.splice(0)) db.close()
    if (profileHome) rmSync(profileHome, { recursive: true, force: true })
    profileHome = undefined
  })

  const open = (): DaemonEpoch => {
    profileHome ??= mkdtempSync(join(tmpdir(), 'mousse-epoch-'))
    const db = new ProfileDatabase({ profileHome })
    dbs.push(db)
    return new DaemonEpoch(new RunStore(db))
  }

  it('starts at epoch 1 with no previous daemon', () => {
    const epochs = open()
    expect(epochs.current()).toBeNull()
    expect(epochs.begin(100, '2026-10-12T00:00:00.000Z')).toEqual({
      epoch: 1,
      previous: null,
      previousCrashed: false,
      previousCause: null
    })
    expect(epochs.current()).toEqual({
      epoch: 1,
      pid: 100,
      startedAt: '2026-10-12T00:00:00.000Z',
      heartbeatAt: '2026-10-12T00:00:00.000Z',
      endedAt: null,
      endCause: 'live'
    })
  })

  it('detects a crash when the previous epoch never ended', () => {
    const epochs = open()
    epochs.begin(100, '2026-10-12T00:00:00.000Z')
    expect(epochs.heartbeat(1, '2026-10-12T00:00:10.000Z')).toBe(true)
    // A new daemon on a new connection, as after a crash.
    const next = open().begin(200, '2026-10-12T00:01:00.000Z')
    expect(next).toMatchObject({ epoch: 2, previousCrashed: true })
    expect(next.previous).toMatchObject({
      epoch: 1,
      pid: 100,
      heartbeatAt: '2026-10-12T00:00:10.000Z',
      endedAt: null
    })
  })

  it('does not report a crash after a clean shutdown', () => {
    const epochs = open()
    epochs.begin(100, '2026-10-12T00:00:00.000Z')
    expect(epochs.end(1, '2026-10-12T00:00:30.000Z')).toBe(true)
    expect(epochs.end(1, '2026-10-12T00:00:31.000Z')).toBe(false)
    expect(epochs.heartbeat(1, '2026-10-12T00:00:32.000Z')).toBe(false)
    const next = open().begin(200, '2026-10-12T00:01:00.000Z')
    expect(next).toMatchObject({
      epoch: 2,
      previousCrashed: false,
      previous: { epoch: 1, endedAt: '2026-10-12T00:00:30.000Z' }
    })
    expect(epochs.current()!.epoch).toBe(2)
    expect(leaseOwner(next.epoch, 200)).toBe('2:200')
  })

  // Why the daemon before went down, as the next boot reads it. `previousCrashed` (no drained stop) keeps its meaning for
  // tool safety; the cause is recorded as the shutdown starts. 1 Dec 2026: a crash on a full disk whose shutdown drained
  // read as clean, and a requested stop forced past its deadline read as a crash.
  describe('why the previous daemon went down', () => {
    it.each([
      ['a requested stop that drained', ['requested'], true, 'requested', false],
      ['a requested stop forced past its deadline (11:48)', ['requested'], false, 'requested', true],
      ['an uncaught failure whose shutdown drained', ['crash'], true, 'crash', false],
      ['a crash on a full disk whose shutdown drained (10:56)', ['storage_full'], true, 'storage_full', false],
      ['a crash on a full disk that could not drain', ['storage_full'], false, 'storage_full', true],
      ['an abrupt exit: killed, power lost, no shutdown at all', [], false, 'crash', true],
      ['a crash during a stop that was asked for stays that stop', ['requested', 'crash'], false, 'requested', true]
    ] as const)('%s', (_name, notes, drained, cause, crashed) => {
      const epochs = open()
      epochs.begin(100, '2026-10-12T00:00:00.000Z')
      notes.forEach((note, index) => expect(epochs.noteEnding(1, note)).toBe(index === 0))
      if (drained) epochs.end(1, '2026-10-12T00:00:30.000Z')
      expect(open().begin(200, '2026-10-12T00:01:00.000Z')).toMatchObject({ previousCause: cause, previousCrashed: crashed })
    })

    it('a daemon from before the record has an unknown cause, whether or not it drained', () => {
      const epochs = open()
      epochs.begin(100, '2026-10-12T00:00:00.000Z')
      epochs.store.db.statement('UPDATE daemon_epochs SET end_cause = NULL WHERE epoch = 1').run()
      expect(open().begin(200, '2026-10-12T00:01:00.000Z')).toMatchObject({ previousCause: 'unknown', previousCrashed: true, previous: { endCause: null } })
      epochs.store.db.statement("UPDATE daemon_epochs SET end_cause = NULL, ended_at = '2026-10-12T00:02:00.000Z' WHERE epoch = 2").run()
      expect(open().begin(300, '2026-10-12T00:03:00.000Z')).toMatchObject({ previousCause: 'unknown', previousCrashed: false })
    })

    // The run database's own disk is full: the row cannot commit, but the file beside it, written at boot at its full size,
    // is overwritten in place, which needs no new space.
    it('a cause the database cannot commit is still read at the next boot from the file beside it', () => {
      const epochs = open()
      epochs.begin(100, '2026-10-12T00:00:00.000Z')
      const transaction = epochs.store.db.transaction.bind(epochs.store.db)
      epochs.store.db.transaction = (() => { throw new Error('database or disk is full') }) as typeof transaction
      expect(() => epochs.noteEnding(1, 'storage_full')).toThrow(/disk is full/)
      epochs.store.db.transaction = transaction
      expect(epochs.current()).toMatchObject({ endCause: 'live' })
      expect(open().begin(200, '2026-10-12T00:01:00.000Z')).toMatchObject({ previousCause: 'storage_full', previousCrashed: true })
      // The file names one epoch: the next daemon, gone with no shutdown, is a crash again.
      expect(open().begin(300, '2026-10-12T00:02:00.000Z')).toMatchObject({ previousCause: 'crash' })
    })

    it('the cause is kept after the epoch ended, and a cause the database refuses is refused', () => {
      const epochs = open()
      epochs.begin(100, '2026-10-12T00:00:00.000Z')
      expect(() => epochs.store.db.statement("UPDATE daemon_epochs SET end_cause = 'bored' WHERE epoch = 1").run()).toThrow()
      expect(epochs.noteEnding(1, 'crash')).toBe(true)
      expect(epochs.end(1, '2026-10-12T00:00:30.000Z')).toBe(true)
      expect(epochs.current()).toMatchObject({ endCause: 'crash', endedAt: '2026-10-12T00:00:30.000Z' })
    })
  })
})
