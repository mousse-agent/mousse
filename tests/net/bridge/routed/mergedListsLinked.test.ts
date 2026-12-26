/**
 * The merged lists over a real link: two daemons, the owner's private lists stream, and what a window of
 * the other computer is given.
 */
import { rmSync } from 'node:fs'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { EnginePeerRow } from '../../../../src/mms/netEngine/store'
import { cleanupAll, linked } from './routerFixture'

// The word of a change is passed on only in a build that has Groups (`GROUPS_PREVIEW`).
vi.mock('../../../../src/shared/groupsPreview', () => ({ GROUPS_PREVIEW: true }))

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

  it('hears at once that Groups changed there, only while both are on one Mousse ID', async () => {
    const plus = (t.caller as unknown as { managedHosted: { heard(): void } }).managedHosted
    const heard = vi.spyOn(plus, 'heard').mockImplementation(() => undefined)
    // Two paired computers. Whether an account links them is what each side's own pairing row says.
    const sides = { owner: false, caller: false }
    const row = (node: string, on: boolean) => [{ localId: node, ...(on ? { computerBinding: 'b' } : {}) } as EnginePeerRow]
    for (const [side, services, node] of [['owner', t.owner, t.callerNode], ['caller', t.caller, t.node]] as const) {
      vi.spyOn(services.netEngine.plus, 'linked').mockReturnValue(true)
      vi.spyOn(services.netEngine, 'peerRows').mockImplementation(() => row(node, sides[side]))
    }
    const settle = () => new Promise((resolve) => setTimeout(resolve, 1_000))
    try {
      // Paired by hand only: nothing at all comes over the link, not even word that something changed.
      await settle()
      const arrived = vi.spyOn(t.caller.bridge.lists as unknown as { take(...args: unknown[]): void }, 'take')
      for (let i = 0; i < 3; i++) {
        t.owner.groupsMark.moved()
        await settle()
      }
      expect(arrived).not.toHaveBeenCalled()
      // The link is live all the same.
      t.owner.threads.createThread('Said after the Groups changed')
      await vi.waitFor(() => expect(arrived).toHaveBeenCalled(), { timeout: 10_000 })
      expect(JSON.stringify(arrived.mock.calls.map(([, batch]) => batch))).not.toContain(t.owner.groupsMark.revision())
      expect(heard).not.toHaveBeenCalled()
      // The other side alone says so: this one still does not listen.
      sides.owner = true
      t.owner.groupsMark.moved()
      await settle()
      expect(heard).not.toHaveBeenCalled()
      // It learns of the account only now: what was said before is heard, without a new change.
      sides.caller = true
      await vi.waitFor(() => expect(heard).toHaveBeenCalledTimes(1), { timeout: 10_000 })
    } finally {
      vi.restoreAllMocks()
    }
  }, 60_000)

  it('lists a device whose access here is off: that says nothing of what this computer may do there', async () => {
    const ownerLists = t.owner.bridge.router
    expect(ownerLists.pairedComputers()?.map((row) => row.node)).toContain(t.callerNode)
    t.may('off')
    try {
      expect(ownerLists.pairedComputers()?.map((row) => row.node)).toContain(t.callerNode)
    } finally {
      t.may('full')
    }
  }, 60_000)
})
