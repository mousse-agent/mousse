/**
 * The merged lists over a real link: two daemons, the owner's private lists stream, and what a window of
 * the other computer is given.
 */
import { rmSync } from 'node:fs'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { cleanupAll, linked } from './routerFixture'

afterAll(cleanupAll)

const folders: string[] = []
afterAll(() => {
  for (const path of folders)
    rmSync(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
})

describe('another computer’s lists over a real link', () => {
  let t: Awaited<ReturnType<typeof linked>>
  const lists = () => t.caller.bridge.lists
  beforeAll(async () => {
    t = await linked()
  }, 120_000)

  it('archives and unarchives a thread on the owning computer', async () => {
    const thread = t.owner.threads.createThread('Archived across computers')
    const threadId = t.qualified(thread.id)
    await t.dispatch('threads.archive', { threadId, archived: true })
    expect(t.owner.threads.getThread(thread.id)?.archivedAt).toBeTruthy()
    await t.dispatch('threads.archive', { threadId, archived: false })
    expect(t.owner.threads.getThread(thread.id)?.archivedAt).toBeUndefined()
  }, 90_000)

  it('lists a device whose access here is off: that says nothing of what this computer may do there', async () => {
    const ownerLists = t.owner.bridge.router
    expect(ownerLists.pairedComputers()?.map((row) => row.node)).toContain(t.callerNode)
    await t.policy({ blocked: true })
    try {
      expect(ownerLists.pairedComputers()?.map((row) => row.node)).toContain(t.callerNode)
    } finally {
      await t.policy({ blocked: false })
    }
  }, 60_000)
})
