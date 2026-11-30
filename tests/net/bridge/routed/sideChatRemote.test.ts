/**
 * A side chat of a thread on another computer (`thread.fork` with `sideChat`, version 2 of the row), over a real link:
 * it is made there as that thread's side chat, comes back named for this computer, and this computer's lists show it
 * in that thread's Side chats panel. A computer from before it is told to update, and nothing is made there: it would
 * have forked a plain thread that every list shows.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { MousseMainService } from '../../../../src/mms/MousseMainService'
import { sideChatsOf } from '../../../../src/shared/threadLineage'
import { parseQualifiedId } from '../../../../src/shared/threadRef'
import type { Thread } from '../../../../src/shared/types'
import { cleanupAll, linked } from './routerFixture'

afterAll(cleanupAll)

let t: Awaited<ReturnType<typeof linked>>
beforeAll(async () => {
  t = await linked()
}, 120_000)

/** A thread of `owner` with one finished run, so it can be forked. */
async function threadWithRun(owner: MousseMainService, name: string) {
  const thread = owner.threads.createThread(name)
  const sent = await owner.runEngine.dispatch({ kind: 'send', threadId: thread.id, clientRequestId: `seed:${name}`, source: 'gui' })
  if (sent.status !== 'accepted') throw new Error('send rejected')
  owner.runEngine.markStarting(sent.runId)
  owner.runEngine.markRunning(sent.runId)
  owner.runEngine.markTerminal(sent.runId, 'completed')
  return thread
}

const sideChatParams = (sourceThreadId: string, clientRequestId: string) =>
  ({ sourceThreadId, atRunOrdinal: 'latest_stable', seedFrom: 'current_head', sideChat: true, clientRequestId })

describe('a side chat of a thread on another computer', () => {
  it('is made there as the thread\'s side chat, and this computer lists it in that thread\'s panel only', async () => {
    const parent = await threadWithRun(t.owner, 'Parent there')
    const made = (await t.dispatch('thread.fork', sideChatParams(t.qualified(parent.id), 'side-there'))) as { threadId: string }

    const ref = parseQualifiedId(made.threadId)
    expect(ref?.node).toBe(t.node)
    expect(t.owner.threads.getThread(ref!.id)?.lineage).toMatchObject({ parentThreadId: parent.id, relationship: 'side' })

    // This computer's lists carry it with its lineage named for this computer: the panel of the thread finds it there.
    await t.caller.bridge.lists?.reconcile()
    await vi.waitFor(async () => {
      const rows = (await t.dispatch('threads.list', {})).threads as Thread[]
      expect(sideChatsOf(t.qualified(parent.id), rows).map((row) => row.id)).toEqual([made.threadId])
    }, { timeout: 20_000 })
  }, 60_000)

  it('is refused by a computer from before it as needing an update, and nothing is forked there', async () => {
    const parent = await threadWithRun(t.owner, 'Parent on an older computer')
    const client = t.client()
    const real = client.versions.bind(client)
    // That computer knows `thread.fork` at version 1 only.
    const older = vi.spyOn(client, 'versions').mockImplementation(async (...args: Parameters<typeof real>) => ({ ...(await real(...args)), 'thread.fork': 1 }))
    const before = t.owner.threads.listAllThreads().length
    try {
      const refusal = await t.refused(t.dispatch('thread.fork', sideChatParams(t.qualified(parent.id), 'side-older')))
      expect(refusal).toMatchObject({ code: 'computer_outdated', details: { method: 'thread.fork' } })
      expect(refusal.message).toMatch(/^Update Mousse on .* to do this\.$/)
    } finally {
      older.mockRestore()
    }
    expect(t.owner.threads.listAllThreads()).toHaveLength(before)
  }, 60_000)
})
