import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { FileKeyStore, NetIdentityService } from '../../../../src/mms/net/identity'
import { NetDatabase } from '../../../../src/mms/net/store/database'
import { SqliteStreamStore } from '../../../../src/mms/net/store/streams'
import { systemClock } from '../../../../src/mms/net/clock'
import { ThreadStreamAdapter, type ThreadSourceEvent } from '../../../../src/mms/bridge/remote/ThreadStreamAdapter'

const cleanups: Array<() => void> = []
afterEach(() => {
  for (const dispose of cleanups.splice(0).reverse()) dispose()
})

async function setup() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'mousse-net-display-durability-')))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  const db = new NetDatabase({ profileDir: dir })
  cleanups.push(() => db.close())
  const keys = new FileKeyStore(dir)
  const identity = new NetIdentityService({ database: db.database, keys, clock: systemClock, coordinator: db })
  await identity.bootstrapAuthority('host')
  const store = new SqliteStreamStore(db)
  cleanups.push(() => store.close())
  let emit!: (event: ThreadSourceEvent) => void
  const adapter = new ThreadStreamAdapter({
    db,
    store,
    generations: store,
    identity,
    keys,
    clock: systemClock,
    source: {
      snapshot: () => ({ text: 'initial' }),
      onThread: (_threadId, listener) => {
        emit = listener
        return () => undefined
      }
    }
  })
  cleanups.push(() => adapter.close())
  await adapter.open('thread-1')
  return { db, store, adapter, emit: (event: ThreadSourceEvent) => emit(event) }
}

describe('net.db display stream durability and non-blocking checkpoints', () => {
  it('keeps net.db synchronous=FULL at rest and disables main-thread wal_autocheckpoint', async () => {
    const { db } = await setup()
    const sync = (db.database.prepare('PRAGMA synchronous').get() as { synchronous: number }).synchronous
    const autoCp = (db.database.prepare('PRAGMA wal_autocheckpoint').get() as { wal_autocheckpoint: number }).wal_autocheckpoint
    expect(sync).toBe(2)
    expect(autoCp).toBe(0)
  })

  it('commits storeSealed display events with synchronous=NORMAL and restores FULL immediately', async () => {
    const { db, store, emit } = await setup()
    const seenModes: number[] = []
    const origAppend = store.appendAsAuthority.bind(store)
    store.appendAsAuthority = (...args) => {
      const mode = (db.database.prepare('PRAGMA synchronous').get() as { synchronous: number }).synchronous
      seenModes.push(mode)
      return origAppend(...args)
    }

    emit({ type: 'turn.started', data: {} })
    emit({ snapshot: true, value: { text: 'updated' } })
    expect(seenModes.length).toBeGreaterThanOrEqual(2)
    expect(seenModes.every((mode) => mode === 1)).toBe(true)
    // Connection returns to FULL (2) immediately after storeSealed finishes.
    const afterMode = (db.database.prepare('PRAGMA synchronous').get() as { synchronous: number }).synchronous
    expect(afterMode).toBe(2)

    // net_executions ledger transactions stay FULL (2).
    let execMode = -1
    db.transaction(() => {
      execMode = (db.database.prepare('PRAGMA synchronous').get() as { synchronous: number }).synchronous
    })
    expect(execMode).toBe(2)
  })

  it('restores synchronous=FULL even when a display transaction throws', async () => {
    const { db } = await setup()
    const displayTx = (db as unknown as { displayTransaction?: <T>(work: () => T) => T }).displayTransaction
    expect(typeof displayTx).toBe('function')
    expect(() =>
      displayTx!.call(db, () => {
        expect((db.database.prepare('PRAGMA synchronous').get() as { synchronous: number }).synchronous).toBe(1)
        throw new Error('boom')
      })
    ).toThrow('boom')
    expect((db.database.prepare('PRAGMA synchronous').get() as { synchronous: number }).synchronous).toBe(2)
  })

  it('runs afterCommit callbacks after restoring synchronous=FULL', async () => {
    const { db } = await setup()
    let modeInAfterCommit = -1
    let modeInBody = -1
    db.displayTransaction(() => {
      modeInBody = (db.database.prepare('PRAGMA synchronous').get() as { synchronous: number }).synchronous
      db.afterCommit(() => {
        modeInAfterCommit = (db.database.prepare('PRAGMA synchronous').get() as { synchronous: number }).synchronous
      })
    })
    expect(modeInBody).toBe(1)
    expect(modeInAfterCommit).toBe(2)
  })

  it('catches checkpoint worker startup errors and escalates with a warning when WAL exceeds the hard cap', async () => {
    const { db } = await setup()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
      const target = db as unknown as {
        escalateWalCheckpoint?: (walBytes: number) => { escalated: boolean; mode?: string }
        runBackgroundPassiveCheckpoint?: (mode?: 'PASSIVE' | 'RESTART' | 'TRUNCATE', truncateWhenIdle?: boolean) => Promise<void>
      }
      expect(typeof target.escalateWalCheckpoint).toBe('function')
      expect(typeof target.runBackgroundPassiveCheckpoint).toBe('function')
      const res = target.escalateWalCheckpoint!(40 * 1024 * 1024)
      expect(res.escalated).toBe(true)
      expect(warn).toHaveBeenCalled()
    } finally {
      warn.mockRestore()
    }
  })
})
