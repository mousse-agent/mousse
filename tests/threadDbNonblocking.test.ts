import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { build } from 'esbuild'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { getThreadDbWorkerBuildOptions } from '../scripts/build-cli.mjs'
import { ThreadDbClient } from '../src/mms/data/threadDb/threadDbClient'
import * as threadDbEngine from '../src/mms/data/threadDb/threadDbEngine'
import { ThreadDbStore } from '../src/mms/data/threadDb/threadDbStore'
import type { ChatMessage } from '../src/shared/types'

describe('thread.db non-blocking hot paths and maintenance lane', () => {
  let out: string
  let workerScript: string

  beforeAll(async () => {
    out = realpathSync(mkdtempSync(join(tmpdir(), 'mousse-threaddb-nonblock-')))
    const options = getThreadDbWorkerBuildOptions(resolve(__dirname, '..'), 'out/cli')
    workerScript = join(out, 'threadDbWorker.js')
    await build({ ...options, outfile: workerScript, logLevel: 'silent' })
  }, 60_000)

  afterAll(() => {
    rmSync(out, { recursive: true, force: true })
  })

  it('uses a longer idle close window (>= 60 s) instead of 2 s', () => {
    const idleMs = (threadDbEngine as unknown as { THREAD_DB_WRITE_IDLE_CLOSE_MS?: number }).THREAD_DB_WRITE_IDLE_CLOSE_MS
    expect(idleMs).toBeGreaterThanOrEqual(60_000)
  })

  it('reads cached thread position from memory without callSync / Atomics.wait', async () => {
    const dir = join(out, 'cached-pos')
    mkdirSync(dir, { recursive: true })
    const client = new ThreadDbClient({ script: workerScript })
    try {
      client.callSync('create', dir)
      const store = new ThreadDbStore(client)
      const msg: ChatMessage = { id: 'm1', role: 'user', content: 'hello', timestamp: 't' }
      store.save(dir, { messages: [msg] })
      const syncSpy = vi.spyOn(client, 'callSync')
      const pos = store.cachedInfo(dir)
      expect(pos).toBeDefined()
      expect(pos!.seq).toBeGreaterThan(0)
      expect(syncSpy).not.toHaveBeenCalled()
      syncSpy.mockRestore()
    } finally {
      await client.close()
    }
  })

  it('infoAsync reads cold threads on the read worker without callSync / Atomics.wait', async () => {
    const dir = join(out, 'cold-pos')
    mkdirSync(dir, { recursive: true })
    const client = new ThreadDbClient({ script: workerScript })
    try {
      client.callSync('create', dir)
      const writer = new ThreadDbStore(client)
      writer.save(dir, { messages: [{ id: 'm1', role: 'user', content: 'hello', timestamp: 't' } as ChatMessage] })
      const cold = new ThreadDbStore(client)
      const syncSpy = vi.spyOn(client, 'callSync')
      const info = await cold.infoAsync(dir)
      expect(info.seq).toBeGreaterThan(0)
      expect(syncSpy).not.toHaveBeenCalled()
      syncSpy.mockRestore()
    } finally {
      await client.close()
    }
  })

  it('runs idle WAL checkpoint on the maintenance worker lane, not the write worker', async () => {
    const dir = join(out, 'maint-lane')
    mkdirSync(dir, { recursive: true })
    const client = new ThreadDbClient({ script: workerScript })
    try {
      client.callSync('create', dir)
      const store = new ThreadDbStore(client)
      store.save(dir, { messages: [{ id: 'm1', role: 'user', content: 'x'.repeat(2048), timestamp: 't' } as ChatMessage] })
      await client.scheduleCheckpoint(dir)
      expect(client.workerRoles()).toContain('maintenance')
      // WAL file should be checkpointed down to 0 bytes (or removed) without stalling the write worker.
      const wal = join(dir, 'thread.db-wal')
      const walBytes = existsSync(wal) ? (await import('node:fs')).statSync(wal).size : 0
      expect(walBytes).toBe(0)
    } finally {
      await client.close()
    }
  })

  it('quiesce still checkpoints synchronously before returning', async () => {
    const dir = join(out, 'quiesce-sync')
    mkdirSync(dir, { recursive: true })
    const client = new ThreadDbClient({ script: workerScript })
    try {
      client.callSync('create', dir)
      const store = new ThreadDbStore(client)
      store.save(dir, { messages: [{ id: 'm1', role: 'user', content: 'data', timestamp: 't' } as ChatMessage] })
      client.quiesce(dir)
      const db = new DatabaseSync(join(dir, 'thread.db'), { readOnly: true })
      try {
        expect(db.prepare('PRAGMA quick_check').get()?.quick_check).toBe('ok')
      } finally {
        db.close()
      }
      const wal = join(dir, 'thread.db-wal')
      const walBytes = existsSync(wal) ? (await import('node:fs')).statSync(wal).size : 0
      expect(walBytes).toBe(0)
    } finally {
      await client.close()
    }
  })

  it('keeps cached position accurate when a background save finishes', async () => {
    const dir = join(out, 'bg-pos')
    mkdirSync(dir, { recursive: true })
    const client = new ThreadDbClient({ script: workerScript })
    try {
      client.callSync('create', dir)
      const store = new ThreadDbStore(client)
      store.save(dir, { messages: [{ id: 'm1', role: 'user', content: 'one', timestamp: 't' } as ChatMessage] })
      const before = store.cachedInfo(dir)!
      const messages = store.load(dir).messages
      messages.push({ id: 'm2', role: 'user', content: 'two', timestamp: 't' } as ChatMessage)
      await store.saveInBackground(dir, { messages })
      const after = store.cachedInfo(dir)!
      expect(after.seq).toBeGreaterThan(before.seq)
      expect(after.epoch).toBe(before.epoch)
    } finally {
      await client.close()
    }
  })
})
