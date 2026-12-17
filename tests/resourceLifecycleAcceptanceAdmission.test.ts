import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { Thread } from '../src/shared/types'
import { atomicWriteJsonSync } from '../src/mms/data/AtomicFs'
import { withQueueMutationLock, withThreadDataMutationLock } from '../src/mms/queue/ThreadExecutionLease'
import { lifecycleHarness } from './fixtures/resource-lifecycle-harness'
import { archived } from './support/archived'

describe('stale producer acceptance', () => {
  it('fences cached data and queue lock paths before callbacks can recreate trashed data', async () => {
    const f = await lifecycleHarness()
    try {
      const { thread } = await f.rpc.request<{ thread: Thread }>('threads.create', { name: 'stale callbacks' })
      const path = f.services.threads.getThreadDir(thread.id)
      await f.services.trashThread(thread.id)
      let called = false
      const staleWrite = () => { called = true; writeFileSync(join(path, 'late-output.txt'), 'late effect') }
      expect(() => withThreadDataMutationLock(path, staleWrite)).toThrow()
      expect(() => withQueueMutationLock(path, staleWrite)).toThrow()
      expect(() => atomicWriteJsonSync(join(path, 'messages.json'), [])).toThrow()
      expect(called).toBe(false)
      expect(existsSync(path)).toBe(false)
      await f.services.restoreThread(thread.id)
      expect(existsSync(join(path, 'late-output.txt'))).toBe(false)
    } finally { await f.close() }
  })
})
