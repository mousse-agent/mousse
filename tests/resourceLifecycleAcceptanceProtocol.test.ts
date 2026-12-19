import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { ERROR_INFO_CAPABILITY } from '../src/shared/errors'
import { type StorageCleanupReport } from '../src/shared/storage'
import type { Thread } from '../src/shared/types'
import { releaseExecutionLeaseHandle, tryAcquireExecutionLease } from '../src/mms/queue/ThreadExecutionLease'
import { lifecycleHarness } from './fixtures/resource-lifecycle-harness'
import { testHarness } from '../src/mms/run/testkit/harness'
import { piAdapter } from './run/phase6Fixture'
import { archived } from './support/archived'

describe('lifecycle public protocol acceptance', () => {
  it('the trash preserves opaque data, requires reviewed purge admission and restores the same identity', async () => {
    const f = await lifecycleHarness()
    try {
      const { thread } = await f.rpc.request<{ thread: Thread }>('threads.create', { name: 'recoverable task' })
      const path = f.services.threads.getThreadDir(thread.id)
      const bytes = Buffer.from([0, 255, 17, 36, 10, 128])
      writeFileSync(join(path, 'sole-copy-unknown.bin'), bytes)
      await f.services.trashThread(thread.id)
      expect(existsSync(path)).toBe(false)
      await expect(f.rpc.request('threads.get', { threadId: thread.id })).rejects.toThrow()
      const trashed = f.services.threads.lifecycleStore.require(thread.id)
      await expect(f.services.lifecycle.purge({ taskId: thread.id } as never)).rejects.toThrow(/operation identity/i)
      await expect(f.services.lifecycle.purge({ taskId: thread.id, operationId: 'unreviewed-purge' })).rejects.toThrow(/preview|review/i)
      const after = f.services.threads.lifecycleStore.require(thread.id)
      expect(after.state).toBe('trashed')
      expect(after.generation).toBe(trashed.generation)
      expect(after.purge).toBeUndefined()
      expect(readFileSync(join(after.location, 'sole-copy-unknown.bin'))).toEqual(bytes)
      expect((await f.services.restoreThread(thread.id)).state).toBe('active')
      expect(f.services.threads.getThread(thread.id)?.id).toBe(thread.id)
      expect(readFileSync(join(path, 'sole-copy-unknown.bin'))).toEqual(bytes)
      expect(f.services.threadRuntimes.get(thread.id)?.activity ?? 'idle').toBe('idle')
      expect(f.services.threads.loadThreadData(thread.id).messages).toEqual([])
    } finally { await f.close() }
  })

  it('the trash cannot move data while a physical writer is admitted', async () => {
    const f = await lifecycleHarness()
    let lease: ReturnType<typeof tryAcquireExecutionLease> = null
    try {
      const { thread } = await f.rpc.request<{ thread: Thread }>('threads.create', { name: 'live writer' })
      const path = f.services.threads.getThreadDir(thread.id)
      lease = tryAcquireExecutionLease(path, { source: 'resource-lifecycle-acceptance' })
      expect(lease).not.toBeNull()
      await expect(f.services.trashThread(thread.id)).rejects.toThrow(/active|busy|drain|lease|blocked/i)
      expect(existsSync(join(path, 'meta.json'))).toBe(true)
      releaseExecutionLeaseHandle(lease!); lease = null
    } finally { if (lease) releaseExecutionLeaseHandle(lease); await f.close() }
  })

  it('keeps another profile unable to delete the owner task', async () => {
    const f = await lifecycleHarness()
    try {
      const { thread } = await f.rpc.request<{ thread: Thread }>('threads.create', { name: 'Alice bytes' })
      const path = f.services.threads.getThreadDir(thread.id)
      writeFileSync(join(path, 'owner.txt'), 'Alice sole copy')
      const bob = await f.connect(f.bob.id)
      archived(f.services.threads, thread.id)
      await expect(bob.request('threads.delete', { threadId: thread.id })).rejects.toThrow()
      expect(readFileSync(join(path, 'owner.txt'), 'utf8')).toBe('Alice sole copy')
      await f.services.trashThread(thread.id)
      await expect(f.bobServices.restoreThread(thread.id)).rejects.toThrow()
      await f.services.restoreThread(thread.id)
      expect(readFileSync(join(path, 'owner.txt'), 'utf8')).toBe('Alice sole copy')
      expect(f.bobServices.threads.listAllThreads()).toEqual([])
    } finally { await f.close() }
  })

  it('lets an admitted parent finish and persist after both lifecycle requests are rejected', async () => {
    const f = await lifecycleHarness()
    let release = () => {}
    let pending: Promise<unknown> | undefined
    try {
      const { thread } = await f.rpc.request<{ thread: Thread }>('threads.create', { name: 'drain must not strand a writer' })
      const peer = await f.connect()
      let entered = () => {}
      const started = new Promise<void>((resolve) => { entered = resolve })
      const hold = new Promise<void>((resolve) => { release = resolve })
      f.services.settings.set({ provider: { instanceId: 'pi:openai', llmProvider: 'openai', model: 'deterministic' } })
      f.services.orchestrator.setHarness(testHarness({ profileHome: f.services.getProfileHomeDir(), adapters: [piAdapter(async () => {
        entered(); await hold
        return 'durable result after refused deletion'
      })] }))
      await f.services.start()
      pending = f.rpc.request('orchestrator.send', { threadId: thread.id, content: 'wait in provider seam' })
      await Promise.race([started, pending.then(() => { throw new Error('Turn completed before reaching the held provider') })])
      // This case assumes a provider that ignores Stop, so the turn outlives the delete's Stop and the delete is refused.
      // (The delete stops a turn and waits for it to end; with a provider that honours Stop it then succeeds, as
      // tests/threadDeleteRunning.test.ts shows.) The wait is cut short here.
      ;(f.services as unknown as { deleteStopWaitMs: number }).deleteStopWaitMs = 300
      for (const attempt of [() => peer.request('threads.delete', { threadId: archived(f.services.threads, thread.id) }), () => f.services.trashThread(thread.id)]) {
        await expect(attempt()).rejects.toThrow(/active|busy|drain|running|blocked/i)
      }
      release()
      await pending
      expect(f.services.threads.loadThreadData(thread.id).messages.some((message) => message.content === 'durable result after refused deletion')).toBe(true)
      await f.services.trashThread(thread.id)
      await f.services.restoreThread(thread.id)
      expect(f.services.threads.loadThreadData(thread.id).messages.some((message) => message.content === 'durable result after refused deletion')).toBe(true)
      await peer.request('orchestrator.send', { threadId: thread.id, content: 'a genuinely new episode after restore' })
      const afterRestore = f.services.threads.loadThreadData(thread.id).messages
      expect(afterRestore.some((message) => message.role === 'user' && message.content === 'a genuinely new episode after restore')).toBe(true)
      expect(afterRestore.filter((message) => message.role === 'assistant' && message.content === 'durable result after refused deletion')).toHaveLength(2)
    } finally {
      release()
      await pending?.catch(() => undefined)
      await f.close()
    }
  })

  it('a run given the plan token empties only the trash the plan listed, and a malformed or stale token is refused', async () => {
    const f = await lifecycleHarness()
    try {
      const gui = await f.connect(f.alice.id, [ERROR_INFO_CAPABILITY])
      const { thread: listed } = await f.rpc.request<{ thread: Thread }>('threads.create', { name: 'listed' })
      const { thread: later } = await f.rpc.request<{ thread: Thread }>('threads.create', { name: 'later' })
      await f.services.lifecycle.cleanup.configure({ schemaVersion: 1, graceDays: 1, automaticPurge: true }, true)
      const overdue = (id: string) => f.services.threads.lifecycleStore.update(id, (record) => { record.trashedAt = new Date(Date.now() - 3 * 86_400_000).toISOString() })
      await f.services.trashThread(listed.id); overdue(listed.id)
      const { token } = await gui.request<{ token: { keys: string[]; policyDigest: string } }>('storage.cleanup.plan', {})
      expect(token.keys).toEqual(['trash:' + listed.id])
      await f.services.trashThread(later.id); overdue(later.id)
      for (const bad of [{ ...token, keys: 'all' }, { ...token, keys: [''] }, { ...token, expiresAt: 'soon' }, { ...token, policyDigest: undefined }, 'everything']) {
        await expect(gui.request('storage.cleanup.run', { token: bad })).rejects.toThrow()
      }
      expect(f.services.threads.lifecycleStore.require(listed.id).state).toBe('trashed')
      await expect(gui.request('storage.cleanup.run', { token: { ...token, policyDigest: 'f'.repeat(64) } })).rejects.toThrow(/Settings changed/)
      expect(f.services.threads.lifecycleStore.require(listed.id).state).toBe('trashed')
      const { report } = await gui.request<{ report: StorageCleanupReport }>('storage.cleanup.run', { token })
      expect(report.items.filter((entry) => entry.rule === 'trash').map((entry) => entry.threadId)).toEqual([listed.id])
      expect(f.services.threads.lifecycleStore.require(listed.id).state).toBe('purged')
      expect(f.services.threads.lifecycleStore.require(later.id).state).toBe('trashed')
    } finally { await f.close() }
  })

  it.runIf(process.platform === 'win32')('threads can be trashed while a scan is walking their folders', async () => {
    const f = await lifecycleHarness()
    try {
      const cli = await f.connect(f.alice.id, [ERROR_INFO_CAPABILITY], 'cli')
      const created: Thread[] = []
      for (let index = 0; index < 5; index++) {
        const { thread } = await f.rpc.request<{ thread: Thread }>('threads.create', { name: `busy folder ${index}` })
        const folder = join(f.services.threads.getThreadDir(thread.id), 'many')
        mkdirSync(folder, { recursive: true })
        for (let file = 0; file < 1500; file++) writeFileSync(join(folder, `f${file}.txt`), 'x')
        created.push(thread)
      }
      // A scan walks the folders while each thread is moved; a walker's open handles make Windows refuse such a rename.
      const scanning = cli.request('storage.usage', { refresh: true })
      for (const thread of created) await f.services.trashThread(thread.id)
      await scanning
      for (const thread of created) expect(f.services.threads.lifecycleStore.require(thread.id).state).toBe('trashed')
    } finally { await f.close() }
  })
})
