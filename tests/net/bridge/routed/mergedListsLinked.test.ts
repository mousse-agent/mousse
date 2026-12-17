/**
 * The merged lists over a real link: two daemons, the owner's private lists stream, and what a window of
 * the other computer is given.
 */
import { rmSync } from 'node:fs'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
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

  it('archives and unarchives a thread here when a computer that runs an older Mousse calls threads.settle', async () => {
    const thread = t.owner.threads.createThread('Archived by an older computer')
    const threadId = t.qualified(thread.id)
    // The routed call an older computer sends: the old name and key.
    await t.dispatch('threads.settle', { threadId, settled: true })
    expect(t.owner.threads.getThread(thread.id)?.archivedAt).toBeTruthy()
    await t.dispatch('threads.settle', { threadId, settled: false })
    expect(t.owner.threads.getThread(thread.id)?.archivedAt).toBeUndefined()
  }, 90_000)

  it('archives a thread of a computer that runs an older Mousse with threads.settle, the name it advertises', async () => {
    const thread = t.owner.threads.createThread('Archive me on an older computer')
    const threadId = t.qualified(thread.id)
    const client = t.client()
    const real = client.versions.bind(client)
    // As a build from before `threads.archive`: its net.info does not name the row.
    const versions = vi.spyOn(client, 'versions').mockImplementation(async (node, session) => {
      const { 'threads.archive': _archive, ...older } = (await real(node, session)) ?? {}
      return older
    })
    const calls = vi.spyOn(client, 'call')
    try {
      await t.dispatch('threads.archive', { threadId, archived: true })
      expect(t.owner.threads.getThread(thread.id)?.archivedAt).toBeTruthy()
      expect(calls.mock.calls.map(([, method, params]) => [method, params])).toEqual([
        ['threads.archive', expect.objectContaining({ archived: true })],
        ['threads.settle', expect.objectContaining({ settled: true })]
      ])
      await t.dispatch('threads.archive', { threadId, archived: false })
      expect(t.owner.threads.getThread(thread.id)?.archivedAt).toBeUndefined()
    } finally {
      versions.mockRestore()
      calls.mockRestore()
    }
  }, 90_000)

  it('does not list a phone, and lists a computer again when its kind is computer', async () => {
    // On the owner, which is the authority: the caller is a computer; marking it a phone takes it out.
    const ownerLists = t.owner.bridge.router
    expect(ownerLists.pairedComputers()?.map((row) => row.node)).toContain(t.callerNode)
    await t.owner.net.request('bridge.setKind', { node: t.callerNode, kind: 'phone' })
    expect(ownerLists.pairedComputers()?.map((row) => row.node) ?? []).not.toContain(t.callerNode)
    await t.owner.net.request('bridge.setKind', { node: t.callerNode, kind: 'computer' })
    // A phone loses "Works on threads"; the computer gets it back.
    await t.owner.net.request('bridge.setCaps', {
      node: t.callerNode,
      caps: ['read', 'chat', 'write', 'settings']
    })
    expect(ownerLists.pairedComputers()?.map((row) => row.node)).toContain(t.callerNode)
    // A device this computer blocks is not listed either.
    await t.owner.net.request('bridge.policy', { node: t.callerNode, blocked: true })
    try {
      expect(ownerLists.pairedComputers()?.map((row) => row.node) ?? []).not.toContain(t.callerNode)
    } finally {
      await t.owner.net.request('bridge.policy', { node: t.callerNode, blocked: false })
    }
  }, 60_000)
})
