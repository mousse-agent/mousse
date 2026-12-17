import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { Thread } from '../src/shared/types'
import { lifecycleHarness } from './fixtures/resource-lifecycle-harness'

describe('durable authority failure acceptance', () => {
  it('concurrent restore and forbidden purge settle on one complete restorable task', async () => {
    const f = await lifecycleHarness()
    try {
      const { thread } = await f.rpc.request<{ thread: Thread }>('threads.create', { name: 'restore race' })
      const path = f.services.threads.getThreadDir(thread.id)
      writeFileSync(join(path, 'sole-copy.txt'), 'race payload')
      await f.services.trashThread(thread.id)
      const peer = await f.connect()
      const [restore, purge] = await Promise.allSettled([
        f.services.restoreThread(thread.id),
        f.services.lifecycle.purge({ taskId: thread.id })
      ])
      expect(restore.status).toBe('fulfilled')
      expect(purge.status).toBe('rejected')
      expect(readFileSync(join(path, 'sole-copy.txt'), 'utf8')).toBe('race payload')
      expect((await f.rpc.request<{ thread: Thread }>('threads.get', { threadId: thread.id })).thread.id).toBe(thread.id)
      const records = (await f.rpc.request<{ threads: Thread[] }>('threads.list', {})).threads
      expect(records.filter((item) => item.id === thread.id)).toHaveLength(1)
    } finally { await f.close() }
  })
})
