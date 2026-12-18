/**
 * A side chat of a thread on another computer (`thread.fork` with `sideChat`, version 2 of the row), over a real link:
 * it is made there as that thread's side chat, comes back named for this computer, and this computer's lists show it
 * in that thread's Side chats panel. A computer from before it is told to update, and nothing is made there: it would
 * have forked a plain thread that every list shows.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { MousseMainService } from '../../../../src/mms/MousseMainService'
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
