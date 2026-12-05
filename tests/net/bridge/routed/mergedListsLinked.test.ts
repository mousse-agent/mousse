/**
 * The merged lists over a real link: two daemons, the owner's private lists stream, and what a window of
 * the other computer is given.
 */
import { execFileSync } from 'node:child_process'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { cleanupAll, linked } from './routerFixture'

afterAll(cleanupAll)

const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', ...args], {
    cwd,
    encoding: 'utf8'
  }).trim()
const folders: string[] = []
afterAll(() => {
  for (const path of folders)
    rmSync(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
})
const folder = (): string => {
  const path = realpathSync(mkdtempSync(join(tmpdir(), 'merged-linked-')))
  folders.push(path)
  return path
}

describe('another computer’s lists over a real link', () => {
  let t: Awaited<ReturnType<typeof linked>>
  const lists = () => t.caller.bridge.lists
  beforeAll(async () => {
    t = await linked()
  }, 120_000)

  it('list its threads and projects with qualified ids, and keep them when a local thread is renamed or created', async () => {
    const repo = folder()
    git(repo, 'init', '-q')
    git(repo, 'commit', '-q', '--allow-empty', '-m', `root ${Math.random()}`)
    const project = t.owner.projects.openProject(repo)
    const inProject = t.owner.threads.createThread('In a project', project.id, repo, {})
    const alone = t.owner.threads.createThread('On its own')
    await lists().reconcile()
    await vi.waitFor(
      () =>
        expect(
          lists()
            .threads()
            .map((row) => row.id)
            .sort()
        ).toEqual([t.qualified(alone.id), t.qualified(inProject.id)].sort()),
      {
        timeout: 20_000
      }
    )
    const row = lists()
      .threads()
      .find((entry) => entry.id === t.qualified(inProject.id))!
    expect(row).toMatchObject({
      name: 'In a project',
      node: t.node,
      projectId: t.qualified(project.id)
    })
    expect(lists().projects()).toMatchObject([
      { id: t.qualified(project.id), node: t.node, name: expect.any(String) }
    ])

    // `threads.list` of a window has them after this computer's own.
    const local = t.caller.threads.createThread('Mine')
    const listed = await t.dispatch('threads.list', {})
    expect(listed.threads.map((entry: { id: string }) => entry.id)).toEqual(
      expect.arrayContaining([local.id, t.qualified(alone.id), t.qualified(inProject.id)])
    )
    // A local rename, create and pin each return the complete list, with the rows of the other computer in it.
    for (const [method, params] of [
      ['threads.rename', { threadId: local.id, name: 'Renamed' }],
      ['threads.pin', { threadId: local.id, pinned: true }],
      ['threads.create', { name: 'Another of mine' }]
    ] as const) {
      const result = await t.dispatch(method, params)
      const ids = result.threads.map((entry: { id: string }) => entry.id)
      expect(ids, method).toEqual(
        expect.arrayContaining([t.qualified(alone.id), t.qualified(inProject.id)])
      )
    }
    // The list a project asks for gets only that project's remote rows.
    const projectList = await t.dispatch('threads.list', { projectId: t.qualified(project.id) })
    expect(projectList.threads.map((entry: { id: string }) => entry.id)).toEqual([
      t.qualified(inProject.id)
    ])
    // A subagent of the other computer is listed under its parent, with the lineage named by qualified ids.
    const child = t.owner.threads.createThread('A subagent', project.id, repo, {})
    t.owner.threads.updateThreadMeta(child.id, {
      lineage: {
        parentThreadId: inProject.id,
        rootThreadId: inProject.id,
        relationship: 'subagent'
      }
    } as never)
    await vi.waitFor(
      () =>
        expect(
          lists()
            .threads()
            .find((entry) => entry.id === t.qualified(child.id))?.lineage
        ).toEqual({
          parentThreadId: t.qualified(inProject.id),
          rootThreadId: t.qualified(inProject.id),
          relationship: 'subagent'
        }),
      { timeout: 20_000 }
    )
  }, 90_000)

  it('shows what the threads are doing, and a change on the other computer reaches the window as it happens', async () => {
    const thread = t.owner.threads.createThread('Working')
    await vi.waitFor(
      () =>
        expect(
          lists()
            .threads()
            .some((row) => row.id === t.qualified(thread.id))
        ).toBe(true),
      { timeout: 20_000 }
    )
    const from = t.events.length
    t.owner.threadRuntimes.setActivity(thread.id, 'processing')
    await vi.waitFor(() => expect(lists().activity()[t.qualified(thread.id)]).toBe('processing'), {
      timeout: 20_000
    })
    const snapshots = t.events.slice(from).filter((event) => event.type === 'activity.snapshot')
    expect(snapshots.length).toBeGreaterThan(0)
    // The window's `activity.snapshot` method has it too.
    const asked = await t.dispatch('activity.snapshot', {})
    expect(asked.activity[t.qualified(thread.id)]).toBe('processing')
    // Not told as a notification: this computer never touched the thread.
    expect(
      t.events
        .slice(from)
        .filter((event) => event.type === 'activity' && event.threadId === t.qualified(thread.id))
    ).toHaveLength(0)
    // A thread this computer opened does notify.
    lists().noteOpened(t.qualified(thread.id))
    t.owner.threadRuntimes.setActivity(thread.id, 'completed')
    await vi.waitFor(
      () =>
        expect(
          t.events
            .filter(
              (event) => event.type === 'activity' && event.threadId === t.qualified(thread.id)
            )
            .map((event) => event.data.state)
        ).toEqual(['waiting', 'completed']),
      { timeout: 20_000 }
    )
  }, 90_000)

  it('moves a thread to the front when a person sends in it from here, and tells once when it completes', async () => {
    const first = t.owner.threads.createThread('Sent in from here')
    const second = t.owner.threads.createThread('Left alone')
    await vi.waitFor(
      () =>
        expect(
          [first, second].every((thread) =>
            lists()
              .threads()
              .some((row) => row.id === t.qualified(thread.id))
          )
        ).toBe(true),
      { timeout: 20_000 }
    )
    const send = vi
      .spyOn(t.owner.orchestrator, 'send')
      .mockResolvedValue({ message: '', actions: [], runId: 'run-x', accepted: true } as never)
    try {
      await t.dispatch('orchestrator.send', {
        threadId: t.qualified(first.id),
        content: 'hello',
        requestId: `req-${first.id}`,
        source: 'gui'
      })
    } finally {
      send.mockRestore()
    }
    const order = (thread: { id: string }) =>
      lists()
        .threads()
        .find((row) => row.id === t.qualified(thread.id))!.order
    const others = lists()
      .threads()
      .filter((row) => row.id !== t.qualified(first.id) && !row.projectId)
    expect(order(first)).toBeLessThan(Math.min(...others.map((row) => row.order)))
    const from = t.events.length
    t.owner.threadRuntimes.setActivity(first.id, 'processing')
    t.owner.threadRuntimes.setActivity(second.id, 'processing')
    await vi.waitFor(() => expect(lists().activity()[t.qualified(first.id)]).toBe('processing'), {
      timeout: 20_000
    })
    t.owner.threadRuntimes.setActivity(first.id, 'completed')
    t.owner.threadRuntimes.setActivity(second.id, 'completed')
    await vi.waitFor(() => expect(lists().activity()[t.qualified(second.id)]).toBe('completed'), {
      timeout: 20_000
    })
    await vi.waitFor(() => expect(lists().activity()[t.qualified(first.id)]).toBe('completed'), {
      timeout: 20_000
    })
    const told = t.events
      .slice(from)
      .filter((event) => event.type === 'activity' && event.data.state === 'completed')
      .map((event) => event.threadId)
    // The one this computer sent in notifies, once; the one it never touched does not.
    expect(told).toEqual([t.qualified(first.id)])
  }, 90_000)

  it('names a project of this computer as the same repository when the Git history matches', async () => {
    const original = folder()
    git(original, 'init', '-q')
    git(original, 'commit', '-q', '--allow-empty', '-m', `root ${Math.random()}`)
    git(original, 'remote', 'add', 'origin', 'https://example.com/org/same.git')
    const clone = join(folder(), 'clone')
    git(original, 'clone', '-q', original, clone)
    git(clone, 'remote', 'set-url', 'origin', 'https://example.com/org/same.git')
    const mine = t.caller.projects.openProject(original)
    const theirs = t.owner.projects.openProject(clone)
    await vi.waitFor(
      () =>
        expect(
          lists()
            .projects()
            .some((project) => project.id === t.qualified(theirs.id))
        ).toBe(true),
      { timeout: 20_000 }
    )
    await vi.waitFor(
      () =>
        expect(
          lists()
            .projects()
            .find((project) => project.id === t.qualified(theirs.id))?.sameAs
        ).toBe(mine.id),
      { timeout: 30_000 }
    )
  }, 90_000)

  it('is searched together with this computer', async () => {
    const thread = t.owner.threads.createThread('Findable elsewhere zebra')
    t.owner.threads.updateThreadMeta(thread.id, { startedAt: new Date().toISOString() } as never)
    t.caller.threads.createThread('Findable here zebra')
    const scan = vi.spyOn(t.owner.threads, 'searchThreadsAsync')
    const found = await t.dispatch('threads.search', { query: 'zebra', limit: 20 })
    // The other computer reads the transcripts of its newest threads only for a search asked from here.
    expect(scan.mock.calls.at(-1)?.[2]).toMatchObject({
      hideSubagents: true,
      maxMessageThreads: 100
    })
    scan.mockRestore()
    expect(found.results.map((result: { threadName: string }) => result.threadName).sort()).toEqual(
      expect.arrayContaining(['Findable elsewhere zebra'])
    )
    const remote = found.results.find(
      (result: { threadName: string }) => result.threadName === 'Findable elsewhere zebra'
    )
    expect(remote).toMatchObject({ threadId: t.qualified(thread.id), node: t.node })
    expect(found.skipped).toBeUndefined()
  }, 90_000)

  it('names its threads whose messages match for the sidebar filter, once each, beside the window’s other search', async () => {
    const at = new Date().toISOString()
    const message = (id: string, content: string) => ({ id, role: 'user', content, timestamp: at })
    const thread = t.owner.threads.createThread('Quiet title elsewhere')
    t.owner.threads.updateThreadMeta(thread.id, { startedAt: at } as never)
    t.owner.threads.mutateThreadData(thread.id, () => ({
      messages: [message('m1', 'the okapi retry'), message('m2', 'okapi retry again')] as never
    }))
    t.caller.threads.createThread('Okapi retry here')
    // Both at once, as when the palette is open while the sidebar filter is typed in: neither replaces the other.
    const [filter, palette] = await Promise.all([
      t.dispatch('threads.search', { query: 'okapi retry', limit: 5000, perThread: true, others: true }),
      t.dispatch('threads.search', { query: 'okapi retry', limit: 20 })
    ])
    // Only the other computer's matches, one hit for the thread however many of its messages hold the words.
    expect(filter.results).toEqual([
      expect.objectContaining({ threadId: t.qualified(thread.id), node: t.node, matchType: 'message' })
    ])
    expect(filter.skipped).toBeUndefined()
    expect(palette.skipped).toBeUndefined()
    expect(palette.results.map((result: { threadId: string }) => result.threadId)).toContain(t.qualified(thread.id))
  }, 90_000)

  it('finds the other computer’s threads by title for the composer’s # list, archived ones too, never by message, beside the palette’s search', async () => {
    const at = new Date().toISOString()
    const old = t.owner.threads.createThread('Pairing protocol notes')
    t.owner.threads.updateThreadMeta(old.id, { startedAt: at } as never)
    await t.dispatch('threads.archive', { threadId: t.qualified(old.id), archived: true })
    const talky = t.owner.threads.createThread('Unrelated title')
    t.owner.threads.updateThreadMeta(talky.id, { startedAt: at } as never)
    t.owner.threads.mutateThreadData(talky.id, () => ({
      messages: [{ id: 'm1', role: 'user', content: 'we talked about pairing here', timestamp: at }] as never
    }))
    // Both at once, as when the palette is open while `#` is typed: neither replaces the other.
    const [tags, palette] = await Promise.all([
      t.dispatch('threads.search', { query: 'pairing', limit: 40, titlesOnly: true }),
      t.dispatch('threads.search', { query: 'pairing', limit: 20 })
    ])
    expect(tags.results).toEqual([
      expect.objectContaining({ threadId: t.qualified(old.id), node: t.node, matchType: 'thread', archived: true })
    ])
    expect(tags.skipped).toBeUndefined()
    expect(palette.results.map((result: { threadId: string }) => result.threadId)).toContain(t.qualified(talky.id))
  }, 90_000)

  it('archives a thread of the other computer first, then deletes it there for good', async () => {
    const thread = t.owner.threads.createThread('Archive me elsewhere')
    const threadId = t.qualified(thread.id)
    // Not archived: refused, with what to do first.
    await expect(t.dispatch('threads.delete', { threadId })).rejects.toThrow('Archive the thread before deleting it.')
    await t.dispatch('threads.archive', { threadId, archived: true })
    expect(t.owner.threads.getThread(thread.id)?.archivedAt).toBeTruthy()
    // The trash and restore steps of a delete are not methods anyone can call, here or there.
    await expect(t.dispatch('threads.trash', { threadId })).rejects.toThrow()
    await expect(t.dispatch('threads.restore', { threadId })).rejects.toThrow()
    expect(t.owner.threads.lifecycleStore.get(thread.id)?.state ?? 'active').toBe('active')
    // Unarchive is routed too: the thread is back where it was.
    await t.dispatch('threads.archive', { threadId, archived: false })
    expect(t.owner.threads.getThread(thread.id)?.archivedAt).toBeUndefined()
    // Archived again, a window's confirmed delete removes it on the computer that runs it.
    await t.dispatch('threads.archive', { threadId, archived: true })
    await t.dispatch('threads.delete', { threadId, discard: true })
    // It answers once the thread is in the trash there; that computer's storage cleanup removes it right after.
    await t.owner.storageCleanup.deletesSettled()
    expect(t.owner.threads.getThread(thread.id)).toBeUndefined()
    expect(t.owner.threads.lifecycleStore.get(thread.id)?.state).toBe('purged')
  }, 90_000)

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

  it('says which computer a search could not ask when it refuses this device', async () => {
    await t.owner.net.request('bridge.workOnThreads', { enabled: false })
    try {
      const found = await t.dispatch('threads.search', { query: 'zebra', limit: 20 })
      // It said no: that is "stopped sharing", not "offline".
      expect(found.skipped).toEqual([{ node: t.node, name: expect.any(String), reason: 'refused' }])
      // Its rows stay listed, marked not shared (its stream ended with a refusal).
      await vi.waitFor(
        () =>
          expect(
            lists()
              .threads()
              .every((row) => row.notShared === true)
          ).toBe(true),
        {
          timeout: 20_000
        }
      )
      expect(lists().threads().length).toBeGreaterThan(0)
      expect(
        lists()
          .threads()
          .some((row) => row.offline)
      ).toBe(false)
    } finally {
      await t.owner.net.request('bridge.workOnThreads', { enabled: true })
      // The stream the owner ended is opened again as soon as it is asked for, not after the next wait.
      lists().nodeOnline(t.node)
    }
  }, 60_000)

  it('places a row of the other computer where a drag leaves it among this computer’s own', async () => {
    const group = () =>
      t.caller.threads.listAllThreads().filter((row) => !row.projectId && !row.lineage)
    const mine = group()
    const remote = t.owner.threads.createThread('Dragged')
    await vi.waitFor(
      () =>
        expect(
          lists()
            .threads()
            .some((row) => row.id === t.qualified(remote.id))
        ).toBe(true),
      { timeout: 20_000 }
    )
    // The group as the sidebar sends it: this computer's rows in a new order, the remote one between the first two.
    const ordered = [...mine].sort((a, b) => b.order - a.order).map((row) => row.id)
    ordered.splice(1, 0, t.qualified(remote.id))
    const result = await t.dispatch('threads.reorder', { threadIds: ordered })
    const inGroup = (result.all as Array<{ id: string; order: number; projectId?: string }>)
      .filter((row) => ordered.includes(row.id))
      .sort((a, b) => a.order - b.order)
    expect(inGroup.map((row) => row.id)).toEqual(ordered)
    // The other computer's own order is not touched, and the place survives the next snapshot from it.
    t.owner.threads.updateThreadMeta(remote.id, { name: 'Dragged and renamed' })
    await vi.waitFor(
      () =>
        expect(
          lists()
            .threads()
            .find((row) => row.id === t.qualified(remote.id))?.name
        ).toBe('Dragged and renamed'),
      { timeout: 20_000 }
    )
    const after = [...t.caller.threads.listAllThreads(), ...lists().threads()]
      .filter((row) => ordered.includes(row.id))
      .sort((a, b) => a.order - b.order)
    expect(after.map((row) => row.id)).toEqual(ordered)
  }, 60_000)

  it('puts this computer’s own thread in front of a remote row that went to the front, on a send and on a create', async () => {
    const mine = t.caller.threads.createThread('Mine, in front')
    const remote = t.owner.threads.createThread('Theirs, sent in from here')
    await vi.waitFor(
      () =>
        expect(
          lists()
            .threads()
            .some((row) => row.id === t.qualified(remote.id))
        ).toBe(true),
      {
        timeout: 20_000
      }
    )
    // The remote thread goes to the front of the standalone group on a send from here.
    lists().noteSent(t.qualified(remote.id))
    const remoteOrder = () =>
      lists()
        .threads()
        .find((row) => row.id === t.qualified(remote.id))!.order
    // A send in this computer's own thread at the front of its own rows puts it in front of the remote row.
    t.caller.threads.touchThreadUserActivity(mine.id)
    expect(t.caller.threads.getThread(mine.id)!.order).toBeLessThan(remoteOrder())
    // And a new thread of this computer starts in front of every row of the group, remote ones included.
    const fresh = t.caller.threads.createThread('Brand new')
    expect(fresh.order).toBeLessThan(remoteOrder())
    expect(fresh.order).toBeLessThan(t.caller.threads.getThread(mine.id)!.order)
    // A row of another project is not in this group.
    expect(t.caller.threads.remoteFloor?.('some-project')).toBeUndefined()
  }, 60_000)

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

  it('drops a computer, its rows and its cached lists once it is disconnected here, and reads it again once connected', async () => {
    const remote = t.owner.threads.createThread('Kept on the owner')
    const listed = () => lists().threads().some((row) => row.id === t.qualified(remote.id))
    const cached = () => t.caller.net.runtime().remoteLists.snapshots().map((row) => row.node)
    await lists().reconcile()
    await vi.waitFor(() => expect(listed()).toBe(true), { timeout: 20_000 })
    // What it sent is cached after a settle time; one is written here so the drop can be seen.
    t.caller.net.runtime().remoteLists.saveSnapshot(t.node, JSON.stringify({ threads: [] }))
    expect(cached()).toContain(t.node)
    await t.caller.net.request('bridge.disconnect', { node: t.node })
    try {
      expect(t.router.pairedComputers()?.map((row) => row.node) ?? []).not.toContain(t.node)
      await vi.waitFor(() => expect(listed()).toBe(false), { timeout: 20_000 })
      await vi.waitFor(() => expect(cached()).not.toContain(t.node), { timeout: 20_000 })
    } finally {
      await t.caller.net.request('bridge.connect', { node: t.node })
    }
    await lists().reconcile()
    await vi.waitFor(() => expect(listed()).toBe(true), { timeout: 20_000 })
  }, 60_000)

  it('keeps the other computers’ projects in the list a clone returns', async () => {
    const path = folder()
    const clone = vi.spyOn(t.caller.gitService.github, 'cloneRepository').mockResolvedValue(path)
    try {
      const result = await t.dispatch('github.cloneRepository', {
        repository: 'org/app',
        destination: path
      })
      expect(result.projects.some((project: { node?: string }) => project.node === t.node)).toBe(
        true
      )
    } finally {
      clone.mockRestore()
    }
  }, 60_000)

  it('adds nothing and changes nothing with the routing flag off', async () => {
    t.routing(false)
    try {
      await lists().reconcile()
      expect(lists().threads()).toEqual([])
      const listed = await t.dispatch('threads.list', {})
      expect(listed.threads.every((entry: { node?: string }) => entry.node === undefined)).toBe(
        true
      )
      const found = await t.dispatch('threads.search', { query: 'zebra' })
      expect(found.skipped).toBeUndefined()
    } finally {
      t.routing(true)
    }
  }, 60_000)

  it("answers a routed call with this computer's list version, newer than a list read before it", async () => {
    const remote = t.owner.threads.createThread('Renamed over the link')
    await vi.waitFor(() => expect(lists().threads().some((row: { id: string }) => row.id === t.qualified(remote.id))).toBe(true), { timeout: 30_000 })
    const before = await t.dispatch('threads.list', {})
    const routed = await t.dispatch('threads.rename', { threadId: t.qualified(remote.id), name: 'Renamed there' })
    const ours = t.caller.threads.listAllThreadsVersioned().version
    const theirs = t.owner.threads.listAllThreadsVersioned().version
    // The other computer's version means nothing to this computer's windows: the reply carries this daemon's.
    expect(routed.version.epoch).toBe(ours.epoch)
    expect(routed.version.epoch).not.toBe(theirs.epoch)
    expect(routed.version.seq).toBeGreaterThan(before.version.seq)
  }, 60_000)
  it('answers a routed change with the thread as this computer lists it: on its computer, in its place', async () => {
    const remote = t.owner.threads.createThread('Listed here')
    const id = t.qualified(remote.id)
    await vi.waitFor(() => expect(lists().row(id)).toBeDefined(), { timeout: 30_000 })
    for (const [method, params] of [
      ['threads.setModel', { threadId: id, model: { llmProvider: 'claude-subscription', model: 'sonnet', effort: 'high' } }],
      ['threads.setPermissionMode', { threadId: id, mode: 'ask' }],
      ['threads.pin', { threadId: id, pinned: true }],
      ['threads.rename', { threadId: id, name: 'Renamed here' }],
      ['threads.get', { threadId: id }]
    ] as const) {
      const { thread } = await t.dispatch(method, params)
      expect(thread.id, method).toBe(id)
      expect(thread.node, method).toBe(t.node)
      expect(thread.order, method).toBe(lists().row(id)!.order)
      expect(thread.offline, method).toBeUndefined()
    }
    // The owner's own changes are in the reply too.
    const { thread } = await t.dispatch('threads.get', { threadId: id })
    expect(thread.modelOverride).toMatchObject({ model: 'sonnet', effort: 'high' })
    expect(thread.permissionMode).toBe('ask')
    expect(thread.name).toBe('Renamed here')
    expect(thread.pinnedAt).toEqual(expect.any(String))
  }, 60_000)
})
