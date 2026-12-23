import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it, vi } from 'vitest'
import { MousseMainService } from '../src/mms/MousseMainService'
import type { MmsProfileServices } from '../src/mms/MmsProfileServices'
import { ERROR_INFO_CAPABILITY } from '../src/shared/errors'
import type { Thread } from '../src/shared/types'
import type { StorageCleanupReport } from '../src/shared/storage'
import { lifecycleHarness } from './fixtures/resource-lifecycle-harness'
import { fixtureGit as git } from './support/fixtureGit'
import { resolveRepositoryIdentity } from '../src/mms/git/RepositoryIdentity'
import { worktreeListFor, type WorktreeOwner, type WorktreeRecord } from '../src/mms/worktree/WorktreeList'
import { bringBackSavedAsync } from '../src/mms/worktree/worktreeSave'

/**
 * Deleting an archived thread for good (`ThreadDeleter`): it refuses while anything runs (`threadDeleteRunning.test.ts`),
 * moves the thread's folder and its subagent threads' aside, hands their worktrees to the worktree list as the deleted
 * thread's, answers, and deletes their data in the background. Storage cleanup then saves and deletes the worktrees.
 *
 * Inputs a delete meets, and where each is covered:
 * - who: a thread, its subagent thread with a worktree of its own (here); one running (`threadDeleteRunning`);
 * - a worktree's state: live with tracked changes and untracked files (here), saved, trimmed or lost (handed over as it
 *   is: `WorktreeList.handToDeletedThread`);
 * - a stop: after the move, before the worktrees were handed over (here); a delete an older version left half purged,
 *   or with only its conversation gone and its folder kept (here, both read as a delete to finish);
 * - size: a profile with many threads (here: what the delete reads, and that the service gets turns).
 */

function writeConversation(services: MmsProfileServices, threadId: string): string {
  const path = services.threads.getThreadDir(threadId)
  services.threads.saveThreadData(threadId, {
    ...services.threads.loadThreadData(threadId),
    messages: [{ id: 'message', role: 'user', content: 'A conversation to delete', timestamp: new Date().toISOString(),
      images: [{ name: 'upload.png', mimeType: 'image/png', data: Buffer.alloc(2048, 7).toString('base64') }] }]
  })
  expect(existsSync(join(path, 'thread.db'))).toBe(true)
  return path
}

const subagentOf = (parentThreadId: string, rootThreadId = parentThreadId) => ({ parentThreadId, rootThreadId, relationship: 'subagent' as const })

/**
 * Gives `threadId` a worktree of a fresh repository, made and recorded on the worktree list as a thread's first editing
 * turn makes it, with a changed tracked file and a new one nobody committed: work that exists only in that folder.
 */
async function worktreeWithChanges(f: Awaited<ReturnType<typeof lifecycleHarness>>, threadId: string, owner: WorktreeOwner) {
  const repo = join(f.root, `repo-${threadId.slice(0, 8)}`)
  mkdirSync(repo); git(repo, ['init', '-q', '-b', 'main']); git(repo, ['config', 'user.email', 'test@example.com']); git(repo, ['config', 'user.name', 'Test'])
  writeFileSync(join(repo, 'a.txt'), 'first\n'); git(repo, ['add', '.']); git(repo, ['commit', '-qm', 'base'])
  const repositoryId = resolveRepositoryIdentity(repo).key
  const worktree = join(f.home, 'repositories', repositoryId, 'worktrees', 'threads', threadId, 'main')
  mkdirSync(join(worktree, '..'), { recursive: true })
  const branch = `mousse/thread/${threadId}/main`
  git(repo, ['worktree', 'add', '-q', '-b', branch, worktree])
  const sha = git(repo, ['rev-parse', 'HEAD'])
  git(repo, ['update-ref', `refs/mousse/threads/${threadId}/main`, sha])
  writeFileSync(join(f.services.threads.getThreadDir(threadId), 'workspace.json'), JSON.stringify({ schemaVersion: 1, threadId, worktreePath: worktree, branch, repositoryId, baseSha: sha, headSha: sha, integrationTarget: { baseSha: sha, checkoutPath: repo }, lifecycle: 'ready' }))
  const record = await worktreeListFor(f.home).register({ path: worktree, repositoryId, branch, owner })
  writeFileSync(join(worktree, 'a.txt'), 'changed, not committed\n')
  writeFileSync(join(worktree, 'notes.txt'), 'only here\n')
  const refs = () => git(repo, ['for-each-ref', '--format=%(refname) %(objectname)'])
  return { repo, worktree, branch, record, refs, before: refs() }
}

/** The work a worktree held is there, byte for byte, on its branch. */
function expectWork(worktree: string, branch: string): void {
  expect(readFileSync(join(worktree, 'a.txt'), 'utf8')).toBe('changed, not committed\n')
  expect(readFileSync(join(worktree, 'notes.txt'), 'utf8')).toBe('only here\n')
  expect(git(worktree, ['branch', '--show-current'])).toBe(branch)
}

const ownerOf = async (home: string, record: WorktreeRecord) => (await worktreeListFor(home).get(record.id))!.owner

describe('threads.delete', () => {
  it('refuses a thread that is not archived, from any client, and leaves it as it was', async () => {
    const f = await lifecycleHarness()
    try {
      const cli = await f.connect(f.alice.id, [ERROR_INFO_CAPABILITY], 'cli')
      const { thread } = await f.rpc.request<{ thread: Thread }>('threads.create', { name: 'still in use' })
      const folder = f.services.threads.getThreadDir(thread.id)
      for (const client of [f.rpc, cli]) {
        await expect(client.request('threads.delete', { threadId: thread.id })).rejects.toMatchObject({ code: 'thread_not_archived', message: 'Archive the thread before deleting it.' })
      }
      expect(f.services.threads.getThread(thread.id)?.archivedAt).toBeUndefined()
      expect(f.services.threads.lifecycleStore.require(thread.id).state).toBe('active')
      expect(existsSync(join(folder, 'meta.json'))).toBe(true)
    } finally { await f.close() }
  })

  it('hands the worktrees of the thread and its subagent thread to the deleted thread before it answers, then deletes their data and no work', async () => {
    const f = await lifecycleHarness()
    try {
      const store = f.services.threads.lifecycleStore
      const parent = f.services.threads.createThread('Archived with a worktree')
      const child = f.services.threads.createThread('Its subagent, with its own worktree', undefined, undefined, { lineage: subagentOf(parent.id) })
      const work = [
        await worktreeWithChanges(f, parent.id, { kind: 'thread', profileId: f.alice.id, threadId: parent.id }),
        await worktreeWithChanges(f, child.id, { kind: 'subagent', profileId: f.alice.id, threadId: child.id, parentThreadId: parent.id })
      ]
      const folders = [parent, child].map((thread) => writeConversation(f.services, thread.id))
      await f.services.threads.flushSearchIndex()
      const indexedRows = (): number => {
        const index = new DatabaseSync(join(store.profileHome, 'thread-index.db'), { readOnly: true })
        try { return Number(index.prepare('SELECT count(*) AS count FROM msg WHERE thread_id = ?').get(parent.id)!.count) }
        finally { index.close() }
      }
      expect(indexedRows()).toBe(1)
      await f.rpc.request('threads.archive', { threadId: parent.id, archived: true })
      // Cleanup's save and delete of the worktrees, which the delete asks for, is looked at in its own test.
      const sweep = vi.spyOn(f.services.storageCleanup, 'sweepDeletedSoon').mockImplementation(() => undefined)
      const reply = await f.rpc.request<{ threads: Thread[]; lifecycle: { state: string } }>('threads.delete', { threadId: parent.id })

      // Before the answer: both threads are gone from every list, and both worktrees are the deleted thread's.
      expect(reply.lifecycle.state).toBe('deleting')
      for (const thread of [parent, child]) expect(reply.threads.some((listed) => listed.id === thread.id), thread.name).toBe(false)
      for (const { record } of work) {
        expect(await ownerOf(f.home, record)).toEqual({ kind: 'deleted-thread', profileId: f.alice.id, threadId: parent.id, name: 'Archived with a worktree', previous: record.owner })
      }
      expect(sweep).toHaveBeenCalled()

      await f.services.deletesSettled()
      for (const thread of [parent, child]) {
        const record = store.require(thread.id)
        expect(record.state, thread.name).toBe('purged')
        expect(existsSync(record.location), thread.name).toBe(false)
      }
      for (const folder of folders) expect(existsSync(folder), folder).toBe(false)
      expect(indexedRows()).toBe(0)
      // The delete deleted no work: each worktree, its uncommitted files, its branch and every ref are as they were.
      for (const { worktree, branch, refs, before } of work) {
        expectWork(worktree, branch)
        expect(refs()).toBe(before)
      }
    } finally { vi.restoreAllMocks(); await f.close() }
  }, 60_000)

  it('finishes at the next start a delete a stop cut short, and an older version\'s delete left half done, and puts its old trash back in Archived', async () => {
    const f = await lifecycleHarness()
    let restarted: MousseMainService | undefined
    try {
      const store = f.services.threads.lifecycleStore
      // A delete recorded for a thread and its subagent thread, stopped between their moves: the subagent's folder is in
      // the trash, the thread's is where it was, its worktree is still its own, and nothing is deleted.
      const stopped = f.services.threads.createThread('Quit right after Delete')
      const child = f.services.threads.createThread('Its subagent', undefined, undefined, { lineage: subagentOf(stopped.id) })
      const work = await worktreeWithChanges(f, stopped.id, { kind: 'thread', profileId: f.alice.id, threadId: stopped.id })
      const folders = [stopped, child].map((thread) => writeConversation(f.services, thread.id))
      for (const thread of [stopped, child]) store.update(thread.id, (record) => { record.state = 'deleting' })
      await f.services.trashThread(child.id)
      expect(store.require(child.id).state).toBe('deleting')
      expect((await ownerOf(f.home, work.record)).kind).toBe('thread')
      // An older version's delete whose purge started, and one that deleted only the conversation and kept the folder.
      const halfPurged = f.services.threads.createThread('Older delete, purge started')
      writeConversation(f.services, halfPurged.id)
      await f.services.trashThread(halfPurged.id)
      const chatOnly = f.services.threads.createThread('Older delete, conversation only')
      const chatOnlyFolder = writeConversation(f.services, chatOnly.id)
      const legacy = (threadId: string, change: (record: Record<string, unknown>) => void) => {
        const path = store.recordPath(threadId)
        const record = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>
        change(record)
        writeFileSync(path, JSON.stringify(record))
      }
      legacy(halfPurged.id, (record) => { record.state = 'purge-started'; record.generation = (record.generation as number) + 1; record.purge = { schemaVersion: 1, items: [] } })
      legacy(chatOnly.id, (record) => { record.state = 'purged'; record.conversationDeleted = true; record.generation = (record.generation as number) + 1 })
      // A thread an older version kept in its Trash: never deleted, it comes back to Archived with its conversation.
      const oldTrash = f.services.threads.createThread('In the old Trash')
      const oldTrashFolder = writeConversation(f.services, oldTrash.id)
      await f.services.trashThread(oldTrash.id)
      expect(store.require(oldTrash.id).state).toBe('trashed')
      const gone = [...folders, ...[child, halfPurged].map((thread) => store.require(thread.id).location), chatOnlyFolder]
      await f.server.stop()
      await f.main.stop()

      restarted = await MousseMainService.create({ homeDir: f.home, repoRoot: f.root, headless: true })
      const services = await restarted.getProfileServices(f.alice.id)
      await services.untilStartupLifecycleDone()
      await services.deletesSettled()
      for (const thread of [stopped, child, halfPurged, chatOnly]) expect(services.threads.lifecycleStore.require(thread.id).state, thread.name).toBe('purged')
      for (const folder of gone) expect(existsSync(folder), folder).toBe(false)
      // Its worktree was handed over before anything of the thread went, and its work is there.
      expect(await ownerOf(f.home, work.record)).toMatchObject({ kind: 'deleted-thread', threadId: stopped.id, name: 'Quit right after Delete' })
      expectWork(work.worktree, work.branch)
      expect(services.threads.lifecycleStore.require(oldTrash.id).state).toBe('active')
      expect(services.threads.getThread(oldTrash.id)?.archivedAt).toBeTruthy()
      expect(existsSync(join(oldTrashFolder, 'thread.db'))).toBe(true)
    } finally { vi.restoreAllMocks(); await restarted?.stop(); await f.close() }
  }, 60_000)

  it('refuses a request asked for an older version of the thread before anything of its family changes', async () => {
    const f = await lifecycleHarness()
    try {
      const store = f.services.threads.lifecycleStore
      const parent = f.services.threads.createThread('Changed since')
      const child = f.services.threads.createThread('Its subagent', undefined, undefined, { lineage: subagentOf(parent.id) })
      const work = await worktreeWithChanges(f, child.id, { kind: 'subagent', profileId: f.alice.id, threadId: child.id, parentThreadId: parent.id })
      const folders = [parent, child].map((thread) => writeConversation(f.services, thread.id))
      await f.rpc.request('threads.archive', { threadId: parent.id, archived: true })
      const generation = store.require(parent.id).generation
      await expect(f.rpc.request('threads.delete', { threadId: parent.id, expectedGeneration: generation + 1 })).rejects.toMatchObject({ code: 'stale' })
      // Nothing moved, nothing was recorded, and no worktree changed hands.
      for (const [index, thread] of [parent, child].entries()) {
        expect(store.require(thread.id), thread.name).toMatchObject({ state: 'active', location: folders[index] })
        expect(existsSync(join(folders[index]!, 'thread.db')), thread.name).toBe(true)
      }
      expect((await ownerOf(f.home, work.record)).kind).toBe('subagent')
      await f.services.deletesSettled()
      expect(store.require(child.id).state).toBe('active')
    } finally { await f.close() }
  }, 60_000)

  it('the next cleanup saves and deletes the deleted thread\'s worktree, which comes back with its files', async () => {
    const f = await lifecycleHarness()
    try {
      const thread = f.services.threads.createThread('Deleted, its work saved')
      const work = await worktreeWithChanges(f, thread.id, { kind: 'thread', profileId: f.alice.id, threadId: thread.id })
      await f.rpc.request('threads.archive', { threadId: thread.id, archived: true })
      await f.rpc.request('threads.delete', { threadId: thread.id })
      // The run the delete asks for, soon after it answers, whatever the settings say.
      await f.services.storageCleanup.deletedSettled()
      const list = worktreeListFor(f.home)
      const saved = (await list.get(work.record.id))!
      expect(saved.state.kind).toBe('saved')
      expect(saved.owner.kind).toBe('deleted-thread')
      expect(existsSync(work.worktree)).toBe(false)
      expect(git(work.repo, ['worktree', 'list', '--porcelain'])).not.toContain(work.worktree)
      // A later run leaves saved work alone: it stays until the person forgets it.
      const report = await f.services.storageCleanup.run('manual') as StorageCleanupReport
      expect(report.items.filter((item) => item.rule === 'worktree-deleted' && item.outcome === 'removed')).toEqual([])
      expect((await list.get(work.record.id))!.state.kind).toBe('saved')

      const back = await bringBackSavedAsync({ list, record: (await list.get(work.record.id))!, add: async (target) => { git(work.repo, ['worktree', 'add', '-q', ...target]) } })
      expect(back.state.kind).toBe('live')
      expectWork(work.worktree, work.branch)
    } finally { await f.close() }
  }, 60_000)

  it('on a profile with many threads, reads each other thread\'s record at most once and lets the service run between its steps', async () => {
    const f = await lifecycleHarness()
    try {
      const others = Array.from({ length: 150 }, (_, index) => f.services.threads.createThread(`Other ${index}`))
      for (const other of others) f.services.threads.getThreadDir(other.id)
      const thread = f.services.threads.createThread('Deleted among many')
      writeConversation(f.services, thread.id)
      await f.rpc.request('threads.archive', { threadId: thread.id, archived: true })
      const ids = new Set(others.map((other) => other.id))
      const store = f.services.threads.lifecycleStore
      const list = store.list.bind(store), get = store.get.bind(store)
      let listing = false, listedReads = 0
      vi.spyOn(store, 'list').mockImplementation(() => { listing = true; try { return list() } finally { listing = false } })
      vi.spyOn(store, 'get').mockImplementation((id) => { if (listing && ids.has(id)) listedReads++; return get(id) })
      // The background part waits until the request has answered, so the reads below are the request's own.
      const deleter = (f.services as unknown as { threadDeletes: { finishLater(ids: readonly string[]): void } }).threadDeletes
      const finishLater = deleter.finishLater.bind(deleter)
      const later: string[] = []
      vi.spyOn(deleter, 'finishLater').mockImplementation((threadIds) => { later.push(...threadIds) })
      const reply = f.rpc.request('threads.delete', { threadId: thread.id })
      // Another request is answered while the delete is under way.
      await expect(f.rpc.request<{ threads: Thread[] }>('threads.list', {})).resolves.toMatchObject({ threads: expect.any(Array) })
      await reply
      // The delete lists the records in one reading for its family, its checks and its move: each once.
      expect(listedReads).toBe(others.length)
      // The event loop's turns while the data is deleted in the background: a pass that never let it run counts none.
      let turns = 0, counting = true
      const tick = (): void => { if (!counting) return; turns++; setImmediate(tick) }
      setImmediate(tick)
      finishLater(later)
      await f.services.deletesSettled()
      counting = false
      expect(turns).toBeGreaterThan(0)
      expect(get(thread.id)!.state).toBe('purged')
    } finally { vi.restoreAllMocks(); await f.close() }
  }, 60_000)
})

describe('the steps of a delete', () => {
  it('are not protocol methods: no client can trash, restore or purge a thread', async () => {
    const f = await lifecycleHarness()
    try {
      const cli = await f.connect(f.alice.id, [ERROR_INFO_CAPABILITY], 'cli')
      const { thread } = await f.rpc.request<{ thread: Thread }>('threads.create', { name: 'in use' })
      f.services.threads.setThreadArchived(thread.id, true)
      for (const client of [f.rpc, cli]) {
        for (const method of ['threads.trash', 'threads.restore', 'threads.purge']) await expect(client.request(method, { threadId: thread.id })).rejects.toThrow()
      }
      expect(f.services.threads.lifecycleStore.require(thread.id).state).toBe('active')
    } finally { await f.close() }
  })
})
