/**
 * Every turn a device causes is marked with the device, so blocking it stops them all, and the
 * clean-up is finished at start for a device blocked while Bridge was off or before a restart.
 */
import { afterAll, describe, expect, it, vi } from 'vitest'
import { cleanupAll, linked } from './routerFixture'

afterAll(cleanupAll)

describe('the turns a device causes', () => {
  it('finishes the clean-up when Bridge starts, for a device blocked when no listener was there', async () => {
    const t = await linked()
    const thread = t.thread('Left behind')
    const other = t.thread('Never opened')
    vi.spyOn(t.owner.orchestrator, 'enqueueAndDrain').mockImplementation(
      async (threadId, input, opts) => t.owner.orchestrator.enqueueForThread(threadId, input, opts)
    )
    await t.dispatch('queue.enqueue', {
      threadId: t.qualified(thread.id),
      content: 'left',
      requestId: 'left-1'
    })
    expect(t.owner.orchestrator.listQueue(thread.id).map((row) => row.content)).toEqual(['left'])
    // The block is written straight to the table: no change event, as when Bridge was off or the daemon restarted.
    t.owner.net
      .runtime()
      .db.database.prepare(
        'INSERT INTO net_node_policy(node,blocked,max_permission_mode,terminal,created_at) VALUES(?,1,?,0,?) ON CONFLICT(node) DO UPDATE SET blocked=1'
      )
      .run(t.callerNode, 'accept_edits', Date.now())
    expect(t.owner.orchestrator.listQueue(thread.id)).toHaveLength(1)
    t.insideOwner.routes.cleanUpBlockedDevices()
    await t.insideOwner.routes.cleanedUp()
    // A thread the device left nothing in is not opened to find that out.
    expect(t.owner.orchestrator.hasSession(other.id)).toBe(false)
    expect(t.owner.orchestrator.listQueue(thread.id)).toHaveLength(0)
    // Again: nothing is left to do and nothing fails.
    t.insideOwner.routes.cleanUpBlockedDevices()
    await expect(t.insideOwner.routes.cleanedUp()).resolves.toBeUndefined()
    vi.restoreAllMocks()
  }, 120_000)
})
