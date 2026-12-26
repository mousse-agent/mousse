/**
 * Every turn a device causes is marked with the device, so blocking it stops them all, and the
 * clean-up is finished at start for a device blocked while Bridge was off or before a restart.
 */
import { afterAll, describe, expect, it, vi } from 'vitest'
import { letGoOf, peopleOf } from '../../../access/people'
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
    // Somebody else's, who writes with Full.
    t.may('full')
    await letGoOf(peopleOf(t.owner), t.callerNode)
    await t.dispatch('queue.enqueue', {
      threadId: t.qualified(thread.id),
      content: 'left',
      requestId: 'left-1'
    })
    expect(t.owner.orchestrator.listQueue(thread.id).map((row) => row.content)).toEqual(['left'])
    // Off is written straight to the table and nothing hears of it, as when Bridge was off or the daemon restarted.
    const closed = vi.spyOn(t.owner.net.runtime().access, 'revokePerson').mockResolvedValue()
    t.owner.net
      .runtime()
      .db.database.prepare("UPDATE net_person SET level='off' WHERE id=?")
      .run(peopleOf(t.owner).personOf(t.callerNode).id)
    peopleOf(t.owner).reread()
    expect(t.owner.orchestrator.listQueue(thread.id)).toHaveLength(1)
    closed.mockRestore()
    await t.owner.bridge.endBelowFull()
    // A thread the device left nothing in is not opened to find that out.
    expect(t.owner.orchestrator.hasSession(other.id)).toBe(false)
    expect(t.owner.orchestrator.listQueue(thread.id)).toHaveLength(0)
    // Again: nothing is left to do and nothing fails.
    await expect(t.owner.bridge.endBelowFull()).resolves.toBeUndefined()
    vi.restoreAllMocks()
  }, 120_000)
})
