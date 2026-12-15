import { existsSync, linkSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it, vi } from 'vitest'
import { MousseMainService } from '../src/mms/MousseMainService'
import type { MmsProfileServices } from '../src/mms/MmsProfileServices'
import { ERROR_INFO_CAPABILITY } from '../src/shared/errors'
import type { Thread } from '../src/shared/types'
import type { StorageCleanupPlanItem, StorageCleanupPlanToken, StorageCleanupReport } from '../src/shared/storage'
import { lifecycleHarness } from './fixtures/resource-lifecycle-harness'
import { fixtureGit as git } from './support/fixtureGit'
import { resolveRepositoryIdentity } from '../src/mms/git/RepositoryIdentity'
import { ensureSnapshotWorkspaceAsync, threadStorePath } from '../src/mms/workspace/SnapshotWorkspace'
import { ThreadActionService } from '../src/mms/actions/ThreadActionService'
import { actionOptions } from './fixtures/gitFoundation'
import { ResourceLifecycleStore } from '../src/mms/lifecycle/ResourceLifecycleStore'
import { canonicalJson } from '../src/mms/net/sync/codec'
import { lifecycleForReply, type TaskLifecycleRecord } from '../src/shared/resourceLifecycle'
import { CUT_SHORT_TRIES } from '../src/mms/lifecycle/threadDelete'
import { QUEUE_IMAGES_DIR, storeQueueImages } from '../src/mms/queue/queueImageFiles'
import { ANSWER_IMAGES_FOLDER, saveAnswerImages } from '../src/mms/orchestrator/questionAttachments'
import { AgentEpisodeStore } from '../src/mms/agents/AgentEpisodeStore'
import { seedLegacyNamedEpisode } from './fixtures/legacy-named-agent'
import * as claims from '../src/mms/lifecycle/LifecycleClaims'
import * as gitSpawn from '../src/mms/git/gitSpawn'

/** Puts a file only this thread has in its scratch folder: unpublished work a purge may discard only with consent. */
function soleCopy(services: MmsProfileServices, threadId: string): string {
  const path = services.threads.getThreadDir(threadId)
  mkdirSync(join(path, 'terminal-workspace'), { recursive: true })
  writeFileSync(join(path, 'terminal-workspace', 'sole-copy.txt'), 'retained output')
  writeFileSync(join(path, 'terminal-workspace.json'), JSON.stringify({ schemaVersion: 1, kind: 'task-terminal-scratch', threadId, workspaceRelativePath: 'terminal-workspace' }))
  return path
}
function writeConversation(services: MmsProfileServices, threadId: string): string {
  const path = services.threads.getThreadDir(threadId)
  services.threads.saveThreadData(threadId, {
    ...services.threads.loadThreadData(threadId),
    messages: [{ id: 'message', role: 'user', content: 'A conversation to delete', timestamp: new Date().toISOString(),
      images: [{ name: 'upload.png', mimeType: 'image/png', data: Buffer.alloc(2048, 7).toString('base64') }] }]
  })
  expect(existsSync(join(path, 'thread.db'))).toBe(true)
  expect(existsSync(join(path, 'blobs'))).toBe(true)
  return path
}
function expectConversationRemoved(path: string): void {
  for (const name of ['thread.db', 'thread.db-wal', 'thread.db-shm', 'blobs', 'messages.json', 'conversation-contexts', 'agent-contexts', 'lifecycle-cancelled-queue.json', QUEUE_IMAGES_DIR, ANSWER_IMAGES_FOLDER])
    expect(existsSync(join(path, name)), name).toBe(false)
}

function indexRows(db: DatabaseSync, threadId: string): number {
  return Number(db.prepare('SELECT count(*) AS count FROM msg WHERE thread_id = ?').get(threadId)!.count)
}

const subagentOf = (parentThreadId: string, rootThreadId = parentThreadId) => ({ parentThreadId, rootThreadId, relationship: 'subagent' as const })

/** Delete answers once the thread is in the trash; this waits for the purge storage cleanup then runs in the background. */
const purgeDone = (services: MmsProfileServices): Promise<void> => services.storageCleanup.deletesSettled()

/**
 * Gives `threadId` a worktree of a fresh repository, as a thread's first editing turn makes it, with a changed tracked
 * file and a new one nobody committed: work that exists only in that folder.
 */
function worktreeWithChanges(services: MmsProfileServices, home: string, root: string, threadId: string) {
  const repo = join(root, `repo-${threadId.slice(0, 8)}`)
  mkdirSync(repo); git(repo, ['init']); git(repo, ['config', 'user.email', 'test@example.com']); git(repo, ['config', 'user.name', 'Test'])
  writeFileSync(join(repo, 'a.txt'), 'first\n'); git(repo, ['add', '.']); git(repo, ['commit', '-m', 'base'])
  const repositoryId = resolveRepositoryIdentity(repo).key
  const worktree = join(home, 'repositories', repositoryId, 'worktrees', 'threads', threadId, 'main')
  mkdirSync(join(worktree, '..'), { recursive: true })
  const branch = `mousse/thread/${threadId}/main`, retainedRef = `refs/mousse/threads/${threadId}/main`
  git(repo, ['worktree', 'add', '-b', branch, worktree])
  const sha = git(repo, ['rev-parse', 'HEAD']); git(repo, ['update-ref', retainedRef, sha])
  const location = services.threads.getThreadDir(threadId)
  writeFileSync(join(location, 'workspace.json'), JSON.stringify({ schemaVersion: 1, threadId, worktreePath: worktree, branch, repositoryId, retainedRef, baseSha: sha, headSha: sha, integrationTarget: { baseSha: sha, checkoutPath: repo }, lifecycle: 'ready' }))
  mkdirSync(join(location, 'journal'), { recursive: true })
  writeFileSync(join(location, 'journal', '0000000000000001.json'), JSON.stringify({ schemaVersion: 1, sequence: 1, operationId: 'provision', operationType: 'workspace-provision', state: 'planned', expectedPreState: { branch, worktreePath: worktree } }))
  writeFileSync(join(location, 'journal', '0000000000000002.json'), JSON.stringify({ schemaVersion: 1, sequence: 2, operationId: 'provision', operationType: 'workspace-provision', state: 'completed' }))
  writeFileSync(join(worktree, 'a.txt'), 'changed, not committed\n')
  writeFileSync(join(worktree, 'notes.txt'), 'only here\n')
  const refs = () => git(repo, ['for-each-ref', '--format=%(refname) %(objectname)'])
  return { repo, worktree, branch, retainedRef, refs, before: refs() }
}

describe('lifecycleForReply', () => {
  const record = (ino: number): TaskLifecycleRecord => ({
    taskId: 't', state: 'purged',
    purge: { items: [{ id: 'a', kind: 'path', identity: '/x', ownerTaskId: 't', rootIdentity: { dev: 1, ino, birthtimeMs: 2 }, status: 'removed' }] }
  } as unknown as TaskLifecycleRecord)

  it('drops a file id above 2^53 that the strict network JSON refuses, and leaves the record it was given as it was', () => {
    const stored = record(2 ** 60)
    expect(() => canonicalJson(stored)).toThrow('Unsafe JSON number')
    const sent = lifecycleForReply(stored)
    expect(() => canonicalJson(sent)).not.toThrow()
    expect(sent.purge!.items[0]).toEqual({ id: 'a', kind: 'path', identity: '/x', ownerTaskId: 't', status: 'removed' })
    expect(stored.purge!.items[0].rootIdentity?.ino).toBe(2 ** 60)
  })

  it('returns a record without a purge as it is', () => {
    const plain = { taskId: 't', state: 'active' } as unknown as TaskLifecycleRecord
    expect(lifecycleForReply(plain)).toBe(plain)
  })
})

/** Archive first, then delete: only an archived thread is deleted, for good, with its subagent threads. */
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

  it('deletes an archived thread and its subagent threads for good, with no trash left behind', async () => {
    const f = await lifecycleHarness()
    try {
      const subagentOf = (parentThreadId: string, rootThreadId = parentThreadId) => ({ parentThreadId, rootThreadId, relationship: 'subagent' as const })
      const parent = f.services.threads.createThread('Archived parent')
      const child = f.services.threads.createThread('Its subagent', undefined, undefined, { lineage: subagentOf(parent.id) })
      const grandchild = f.services.threads.createThread('Its nested subagent', undefined, undefined, { lineage: subagentOf(child.id, parent.id) })
      const folders = [parent, child, grandchild].map((thread) => f.services.threads.getThreadDir(thread.id))
      await f.rpc.request('threads.archive', { threadId: parent.id, archived: true })
      const reply = await f.rpc.request<{ threads: Thread[]; lifecycle: { state: string } }>('threads.delete', { threadId: parent.id })
      // Delete answers once the family is in the trash with the delete recorded: gone from every list, not yet removed.
      expect(reply.lifecycle.state).toBe('trashed')
      const ids = new Set(reply.threads.map((thread) => thread.id))
      for (const thread of [parent, child, grandchild]) {
        expect(ids.has(thread.id), thread.name).toBe(false)
        expect(f.services.threads.getThread(thread.id), thread.name).toBeUndefined()
      }
      // Storage cleanup removes them right after, without a pass or a restart.
      await purgeDone(f.services)
      expect(f.services.threads.lifecycleStore.require(parent.id).state).toBe('purged')
      for (const folder of folders) expect(existsSync(folder), folder).toBe(false)
      // Nothing waits in a trash: the inventory lists no thread that could be restored.
      const inventory = await f.rpc.request<{ lifecycles: Array<{ taskId: string; state: string }> }>('threads.inventory', {})
      expect(inventory.lifecycles.filter((record) => record.state === 'trashed')).toEqual([])
    } finally { await f.close() }
    // A real service purges three threads: about 5 s alone, past 20 s in a loaded full run.
  }, 60_000)

  it('replies without the folder file ids of its purge, which the network refuses above 2^53, and keeps them in the stored record', async () => {
    const f = await lifecycleHarness()
    try {
      const thread = f.services.threads.createThread('Archived with scratch files')
      soleCopy(f.services, thread.id)
      await f.rpc.request('threads.archive', { threadId: thread.id, archived: true })
      const reply = await f.rpc.request<{ lifecycle: TaskLifecycleRecord }>('threads.delete', { threadId: thread.id, discard: true })
      expect(() => canonicalJson(reply)).not.toThrow()
      await purgeDone(f.services)
      // The purge's own record holds what it checks the disk against; a reply with it (a remote delete's) leaves that out.
      const stored = f.services.threads.lifecycleStore.require(thread.id)
      expect(stored.purge!.items.some((item) => item.rootIdentity)).toBe(true)
      const items = lifecycleForReply(stored).purge!.items
      expect(items.some((item) => item.kind === 'path')).toBe(true)
      for (const item of items) expect(item).not.toHaveProperty('rootIdentity')
      expect(() => canonicalJson(lifecycleForReply(stored))).not.toThrow()
    } finally { await f.close() }
  })

  it('keeps the worktrees of the thread and its subagent threads: their folders, branches, uncommitted changes and refs stay', async () => {
    const f = await lifecycleHarness()
    try {
      const parent = f.services.threads.createThread('Archived with a worktree')
      const child = f.services.threads.createThread('Its subagent, with its own worktree', undefined, undefined, { lineage: subagentOf(parent.id) })
      const work = [parent, child].map((thread) => worktreeWithChanges(f.services, f.home, f.root, thread.id))
      const folders = [parent, child].map((thread) => writeConversation(f.services, thread.id))
      await f.rpc.request('threads.archive', { threadId: parent.id, archived: true })
      // A damaged workflow record outside the target conversation cannot block Delete.
      const unrelated = join(f.services.threads.lifecycleStore.profileHome, 'workflow-runs', 'unrelated')
      mkdirSync(unrelated, { recursive: true })
      writeFileSync(join(unrelated, 'manifest.json'), 'invalid json')
      // The confirmed action only visits these two conversations.
      const scan = vi.spyOn(claims, 'getExternalResourceClaims')
      const spawnGit = vi.spyOn(gitSpawn, 'spawnGit')
      const spawnGitSync = vi.spyOn(gitSpawn, 'spawnGitSync')
      await f.rpc.request('threads.delete', { threadId: parent.id, discard: true })
      await purgeDone(f.services)
      expect(scan).not.toHaveBeenCalled()
      expect(spawnGit).not.toHaveBeenCalled()
      expect(spawnGitSync).not.toHaveBeenCalled()
      scan.mockRestore()
      spawnGit.mockRestore()
      spawnGitSync.mockRestore()
      const record = f.services.threads.lifecycleStore.require(parent.id)
      expect(record.state).toBe('purged')
      expect(record.purge?.keptWork).toBe(true)
      // The threads are gone.
      for (const thread of [parent, child]) expect(f.services.threads.getThread(thread.id), thread.name).toBeUndefined()
      for (const folder of folders) expectConversationRemoved(folder)
      // Their work and the records Storage Cleanup needs are where they were.
      for (const folder of folders) expect(existsSync(join(folder, 'workspace.json'))).toBe(true)
      for (const { repo, worktree, branch, retainedRef, refs, before } of work) {
        expect(readFileSync(join(worktree, 'a.txt'), 'utf8')).toBe('changed, not committed\n')
        expect(readFileSync(join(worktree, 'notes.txt'), 'utf8')).toBe('only here\n')
        expect(git(worktree, ['status', '--porcelain']).split(/\r?\n/).sort()).toEqual([' M a.txt', '?? notes.txt'])
        expect(git(worktree, ['branch', '--show-current'])).toBe(branch)
        expect(git(repo, ['worktree', 'list', '--porcelain'])).toContain(`branch refs/heads/${branch}`)
        expect(git(repo, ['for-each-ref', '--format=%(refname)', retainedRef])).toBe(retainedRef)
        // Not one ref was written, moved or deleted.
        expect(refs()).toBe(before)
      }
      // The next start does not take them either.
      await f.services.lifecycle.recoverAll()
      expect(await f.services.finishCutShortDeletes()).toEqual([])
      for (const { worktree } of work) expect(readFileSync(join(worktree, 'notes.txt'), 'utf8')).toBe('only here\n')
    } finally { await f.close() }
  })

  it('removes large databases, interrupted import links, branch copies and the on-disk search rows', async () => {
    const f = await lifecycleHarness()
    try {
      const thread = f.services.threads.createThread('Chat with several saved copies')
      const directory = writeConversation(f.services, thread.id)
      await f.services.threads.flushSearchIndex()
      const indexedRows = (): number => {
        const index = new DatabaseSync(join(f.services.threads.lifecycleStore.profileHome, 'thread-index.db'), { readOnly: true })
        try { return indexRows(index, thread.id) }
        finally { index.close() }
      }
      expect(indexedRows()).toBe(1)

      f.services.threads.quiesceThreadStorage(directory)
      const database = join(directory, 'thread.db')
      const db = new DatabaseSync(database)
      try {
        db.exec('CREATE TABLE padding (bytes BLOB); INSERT INTO padding VALUES (zeroblob(70 * 1024 * 1024)); PRAGMA wal_checkpoint(TRUNCATE);')
      } finally { db.close() }
      expect(statSync(database).size).toBeGreaterThan(64 * 1024 * 1024)
      const imported = join(directory, 'thread.db.import-123-' + randomUUID())
      linkSync(database, imported)
      mkdirSync(join(directory, 'conversation-contexts'))
      writeFileSync(join(directory, 'conversation-contexts', 'old-branch.json'), '{"messages":[{"content":"Retired branch"}]}')
      writeFileSync(join(directory, 'lifecycle-cancelled-queue.json'), '{"cancelled":["An old queued prompt"]}')
      // A previous queue sweep could not unlink this image, and no queued message names it now.
      const { files } = storeQueueImages(directory, [{ id: 'cancelled', threadId: thread.id, content: 'Image to send',
        enqueuedAt: new Date().toISOString(), order: 1, state: 'pending', intent: 'normal',
        images: [{ name: 'queued.png', mimeType: 'image/png', data: Buffer.alloc(2048, 7).toString('base64') }]
      }])
      expect(existsSync(join(directory, QUEUE_IMAGES_DIR, [...files][0]!))).toBe(true)
      const question = { id: 'which', prompt: 'Which picture?', options: [] }
      const answerImage = saveAnswerImages(directory, 'request', [question], {
        which: [{ name: 'answer.png', mimeType: 'image/png', data: Buffer.alloc(2048, 9).toString('base64') }]
      }).which![0]!
      expect(existsSync(answerImage)).toBe(true)
      const { agentId, episode } = seedLegacyNamedEpisode(directory, { worktreePath: f.root, resultSha: 'a'.repeat(40) })
      const agentContexts = join(directory, 'agent-contexts', agentId)
      mkdirSync(agentContexts, { recursive: true })
      writeFileSync(join(agentContexts, episode.id + '.json'), JSON.stringify({
        schemaVersion: 1, agentId, episodeId: episode.id, expectedContextGeneration: episode.contextGeneration,
        status: 'completed', result: episode.result,
        snapshot: { agentId, runState: 'completed', messages: [{ content: 'Legacy conversation text' }] }
      }))
      expect(f.services.threads.setThreadLastReply(thread.id, 'Last reply from this conversation')).toBe(true)

      await f.rpc.request('threads.archive', { threadId: thread.id, archived: true })
      await f.rpc.request('threads.delete', { threadId: thread.id, discard: true })
      await purgeDone(f.services)
      expect(f.services.threads.lifecycleStore.require(thread.id).state).toBe('purged')
      expectConversationRemoved(directory)
      expect(existsSync(imported)).toBe(false)
      expect(indexedRows()).toBe(0)
      const metadata = JSON.parse(readFileSync(join(directory, 'meta.json'), 'utf8'))
      expect(metadata).toMatchObject({ id: thread.id })
      expect(metadata).not.toHaveProperty('lastReply')
      expect(new AgentEpisodeStore(directory).read().episodes[0]).toMatchObject({
        id: episode.id, binding: episode.binding, result: episode.result, task: ''
      })
    } finally { await f.close() }
  })

  it('deletes already-trashed subagent chats and keeps their work in the old trash folders', async () => {
    const f = await lifecycleHarness()
    try {
      const parent = f.services.threads.createThread('Parent of two moved subagents')
      const children = [
        f.services.threads.createThread('Lineage only', undefined, undefined, { lineage: subagentOf(parent.id) }),
        f.services.threads.createThread('Lifecycle owner only', undefined, undefined, { ownerThreadId: parent.id })
      ]
      const locations: string[] = []
      for (const child of children) {
        const original = writeConversation(f.services, child.id)
        soleCopy(f.services, child.id)
        const trashed = await f.services.trashThread(child.id, undefined, undefined, true)
        expect(trashed.location).not.toBe(original)
        locations.push(trashed.location)
      }
      const legacyId = randomUUID()
      const trash = join(f.services.threads.lifecycleStore.profileHome, 'trash', 'threads')
      const legacy = join(trash, legacyId + '-old')
      const legacyOriginal = join(f.services.threads.lifecycleStore.profileHome, 'thread-data', 'standalone', legacyId)
      mkdirSync(legacy)
      writeFileSync(join(legacy, 'meta.json'), JSON.stringify({ id: legacyId, name: 'Old subagent', lineage: subagentOf(parent.id) }))
      writeFileSync(join(legacy, 'messages.json'), '[{"content":"Legacy child conversation text"}]')
      writeFileSync(join(trash, 'index.json'), JSON.stringify([{
        threadId: legacyId, originalPath: legacyOriginal, trashPath: legacy, tombstonedAt: new Date().toISOString()
      }]))
      await f.services.threads.lifecycleStore.adoptTrashedTask({ taskId: legacyId, originalLocation: legacyOriginal, location: legacy })
      await f.rpc.request('threads.archive', { threadId: parent.id, archived: true })
      const request = { threadId: parent.id, discard: true }
      const cleanup = f.services.lifecycle.cleanup as unknown as { removeFrozen(path: string, ...args: unknown[]): Promise<void> }
      const remove = cleanup.removeFrozen.bind(cleanup)
      const lock = vi.spyOn(cleanup, 'removeFrozen').mockImplementation((path, ...args) => {
        if (path === join(locations[0]!, 'thread.db')) throw Object.assign(new Error('database in use'), { code: 'EBUSY' })
        return remove(path, ...args)
      })
      try {
        await f.rpc.request('threads.delete', request)
        await purgeDone(f.services)
        expect(f.services.threads.lifecycleStore.require(children[0]!.id)).toMatchObject({ state: 'purge-started', purge: { chatOnly: true } })
      } finally { lock.mockRestore() }
      // The next cleanup pass finishes it.
      await f.rpc.request('storage.cleanup.run', {})
      expect(f.services.threads.lifecycleStore.require(parent.id).state).toBe('purged')
      for (const [index, child] of children.entries()) {
        const location = locations[index]!
        expect(f.services.threads.lifecycleStore.require(child.id)).toMatchObject({ state: 'purged', location, conversationDeleted: true })
        expectConversationRemoved(location)
        expect(readFileSync(join(location, 'terminal-workspace', 'sole-copy.txt'), 'utf8')).toBe('retained output')
      }
      expect(f.services.threads.lifecycleStore.require(legacyId)).toMatchObject({ state: 'purged', location: legacy, conversationDeleted: true })
      expectConversationRemoved(legacy)
      expect(f.services.threads.refreshLegacyTrash()).toEqual([])
      expect(f.services.threads.getThread(legacyId)).toBeUndefined()
    } finally { await f.close() }
  }, 60_000)

  it('checks all fenced conversations for blockers before it removes any family member', async () => {
    const f = await lifecycleHarness()
    try {
      const parent = f.services.threads.createThread('Blocked parent')
      const child = f.services.threads.createThread('Separate subagent chat', undefined, undefined, { lineage: subagentOf(parent.id) })
      const parentDir = writeConversation(f.services, parent.id)
      const childDir = writeConversation(f.services, child.id)
      const gitDir = join(parentDir, 'conversation-contexts', '.git')
      mkdirSync(gitDir, { recursive: true })
      writeFileSync(join(gitDir, 'HEAD'), 'ref: refs/heads/main\n')
      await f.rpc.request('threads.archive', { threadId: parent.id, archived: true })
      await expect(f.rpc.request('threads.delete', { threadId: parent.id, discard: true })).rejects.toMatchObject({ code: 'thread_delete_blocked' })
      for (const thread of [parent, child]) expect(f.services.threads.lifecycleStore.require(thread.id).state).toBe('active')
      for (const directory of [parentDir, childDir]) expect(existsSync(join(directory, 'thread.db'))).toBe(true)
      expect(existsSync(join(gitDir, 'HEAD'))).toBe(true)
    } finally { await f.close() }
  })

  it('reports a pending delete while the search index is locked and drops its rows on retry', async () => {
    const f = await lifecycleHarness()
    try {
      const thread = f.services.threads.createThread('Chat with indexed messages')
      const directory = writeConversation(f.services, thread.id)
      await f.services.threads.flushSearchIndex()
      await f.rpc.request('threads.archive', { threadId: thread.id, archived: true })
      const index = new DatabaseSync(join(f.services.threads.lifecycleStore.profileHome, 'thread-index.db'))
      try {
        index.exec('BEGIN IMMEDIATE')
        expect(indexRows(index, thread.id)).toBe(1)
        const input = { threadId: thread.id, discard: true }
        await f.rpc.request('threads.delete', input)
        await purgeDone(f.services)
        expect(f.services.threads.lifecycleStore.require(thread.id).state).toBe('purge-started')
        expectConversationRemoved(directory)
        expect(indexRows(index, thread.id)).toBe(1)

        index.exec('ROLLBACK')
        // Delete pressed again (from another computer, say) starts the purge again.
        await f.rpc.request('threads.delete', input)
        await purgeDone(f.services)
        expect(f.services.threads.lifecycleStore.require(thread.id).state).toBe('purged')
        expect(indexRows(index, thread.id)).toBe(0)
      } finally { index.close() }
    } finally { await f.close() }
  }, 60_000)

  it('offers a deleted chat’s worktree in Preview cleanup and retires it only after confirmation', async () => {
    const f = await lifecycleHarness()
    try {
      const thread = f.services.threads.createThread('Chat with a kept checkout')
      const { repo, worktree, branch } = worktreeWithChanges(f.services, f.home, f.root, thread.id)
      git(worktree, ['restore', '--', 'a.txt'])
      rmSync(join(worktree, 'notes.txt'))
      await f.rpc.request('threads.archive', { threadId: thread.id, archived: true })
      await f.rpc.request('threads.delete', { threadId: thread.id, discard: true })
      await purgeDone(f.services)
      expect(existsSync(worktree)).toBe(true)

      await f.rpc.request('storage.cleanup.run', {})
      expect(existsSync(worktree)).toBe(true)
      const { plan, token } = await f.rpc.request<{ plan: StorageCleanupPlanItem[]; token: StorageCleanupPlanToken }>('storage.cleanup.plan')
      expect(plan).toContainEqual(expect.objectContaining({ rule: 'worktree-deleted', threadId: thread.id, action: 'remove' }))
      expect(existsSync(worktree)).toBe(true)

      const { report } = await f.rpc.request<{ report: StorageCleanupReport }>('storage.cleanup.run', { token })
      expect(report.items).toContainEqual(expect.objectContaining({ rule: 'worktree-deleted', threadId: thread.id, outcome: 'removed' }))
      expect(existsSync(worktree)).toBe(false)
      expect(git(repo, ['show', 'refs/heads/' + branch + ':a.txt'])).toBe('first')
    } finally { await f.close() }
  })

  it('offers a private snapshot store in Preview cleanup after its chat is deleted', async () => {
    const f = await lifecycleHarness()
    try {
      const thread = f.services.threads.createThread('Chat with snapshots')
      const directory = f.services.threads.getThreadDir(thread.id)
      const work = join(f.root, 'work-outside-mousse')
      mkdirSync(work)
      writeFileSync(join(work, 'a.txt'), 'first\n')
      const space = await ensureSnapshotWorkspaceAsync({ threadDirectory: directory, threadId: thread.id, workTree: work })
      await new ThreadActionService(directory).runCheckpointedAction({ ...actionOptions(space.record.workTree, 'turn'), threadId: thread.id }, () => writeFileSync(join(work, 'a.txt'), 'second\n'))
      const store = threadStorePath(thread.id, f.home)
      await f.rpc.request('threads.archive', { threadId: thread.id, archived: true })
      await f.rpc.request('threads.delete', { threadId: thread.id, discard: true })
      await purgeDone(f.services)
      expect(existsSync(store)).toBe(true)

      const { plan, token } = await f.rpc.request<{ plan: StorageCleanupPlanItem[]; token: StorageCleanupPlanToken }>('storage.cleanup.plan')
      const snapshot = plan.find((item) => item.threadId === thread.id && item.rule === 'trash')
      expect(snapshot).toMatchObject({ action: 'remove' })
      expect(existsSync(store)).toBe(true)
      const cli = await f.connect(f.alice.id, [ERROR_INFO_CAPABILITY], 'cli')
      await expect(cli.request('storage.cleanup.run', { token })).rejects.toMatchObject({ code: 'forbidden' })
      const { report } = await f.rpc.request<{ report: StorageCleanupReport }>('storage.cleanup.run', { token })
      expect(report.items).toContainEqual(expect.objectContaining({ key: snapshot!.key, outcome: 'removed' }))
      expect(existsSync(store)).toBe(false)
      expect(readFileSync(join(work, 'a.txt'), 'utf8')).toBe('second\n')
    } finally { await f.close() }
  })

  it('deletes a thread for good from the CLI too, without asking to discard the work in its worktree, which stays', async () => {
    const f = await lifecycleHarness()
    try {
      const cli = await f.connect(f.alice.id, [ERROR_INFO_CAPABILITY], 'cli')
      const thread = f.services.threads.createThread('Archived, deleted from a script')
      const { worktree, refs, before } = worktreeWithChanges(f.services, f.home, f.root, thread.id)
      await f.rpc.request('threads.archive', { threadId: thread.id, archived: true })
      await cli.request('threads.delete', { threadId: thread.id })
      await purgeDone(f.services)
      expect(f.services.threads.lifecycleStore.require(thread.id).state).toBe('purged')
      expect(readFileSync(join(worktree, 'notes.txt'), 'utf8')).toBe('only here\n')
      expect(refs()).toBe(before)
    } finally { await f.close() }
  })

  it('deletes a thread whose worktree cannot be checked (a broken .git), and leaves that folder as it is', async () => {
    const f = await lifecycleHarness()
    try {
      const thread = f.services.threads.createThread('Archived, its worktree broken')
      const { worktree } = worktreeWithChanges(f.services, f.home, f.root, thread.id)
      // Its link to the repository is broken: Mousse can't check it, so it could never remove it, but that no longer matters.
      rmSync(join(worktree, '.git'), { force: true })
      writeFileSync(join(worktree, '.git'), 'gitdir: nowhere\n')
      await f.rpc.request('threads.archive', { threadId: thread.id, archived: true })
      await f.rpc.request('threads.delete', { threadId: thread.id, discard: true })
      await purgeDone(f.services)
      expect(f.services.threads.lifecycleStore.require(thread.id).state).toBe('purged')
      expect(readFileSync(join(worktree, '.git'), 'utf8')).toBe('gitdir: nowhere\n')
      expect(readFileSync(join(worktree, 'notes.txt'), 'utf8')).toBe('only here\n')
      expect(readFileSync(join(worktree, 'a.txt'), 'utf8')).toBe('changed, not committed\n')
    } finally { await f.close() }
  })

  it('a preview that keeps the work cannot authorize a purge that releases a hidden store thread’s snapshots', async () => {
    const f = await lifecycleHarness()
    try {
      const thread = f.services.threads.createThread('Archived, in a folder without Git')
      const work = join(f.root, 'no-git-folder'); mkdirSync(work)
      writeFileSync(join(work, 'a.txt'), 'first\n')
      const directory = f.services.threads.getThreadDir(thread.id)
      const space = await ensureSnapshotWorkspaceAsync({ threadDirectory: directory, threadId: thread.id, workTree: work })
      await new ThreadActionService(directory).runCheckpointedAction({ ...actionOptions(space.record.workTree, 'turn'), threadId: thread.id }, () => writeFileSync(join(work, 'a.txt'), 'second\n'))
      const store = threadStorePath(thread.id, f.home)
      const refs = () => git(store, ['for-each-ref', '--format=%(refname) %(objectname)'])
      const before = refs()
      expect(before).toContain(`refs/mousse/threads/${thread.id}/`)
      await f.rpc.request('threads.archive', { threadId: thread.id, archived: true })
      await f.services.trashThread(thread.id, undefined, undefined, true)
      const keeping = await f.services.lifecycle.cleanup.preview(thread.id, { keepWork: true })
      expect(keeping.keepWork).toBe(true)
      // Signed for a purge that keeps the work: one that would release the snapshots is refused, and nothing goes.
      await expect(f.services.lifecycle.cleanup.purge({ taskId: thread.id, operationId: 'removes', expectedGeneration: keeping.generation, previewDigest: keeping.digest, discard: true, human: true })).rejects.toMatchObject({ code: 'resource_purge_preview_stale' })
      expect(f.services.threads.lifecycleStore.require(thread.id).state).toBe('trashed')
      expect(refs()).toBe(before)
      // The delete itself keeps them.
      const purged = await f.services.lifecycle.cleanup.purge({ taskId: thread.id, operationId: 'keeps', expectedGeneration: keeping.generation, previewDigest: keeping.digest, discard: true, human: true, keepWork: true })
      expect(purged.state).toBe('purged')
      expect(refs()).toBe(before)
      expect(readFileSync(join(work, 'a.txt'), 'utf8')).toBe('second\n')
    } finally { await f.close() }
  })

  it('keeps the worktree of a delete an older version left half done when the next start resumes it', async () => {
    const f = await lifecycleHarness()
    let restarted: MousseMainService | undefined
    try {
      const thread = f.services.threads.createThread('Cut short by an older version')
      const { worktree, branch, refs } = worktreeWithChanges(f.services, f.home, f.root, thread.id)
      await f.rpc.request('threads.archive', { threadId: thread.id, archived: true })
      await f.services.trashThread(thread.id)
      // What an older version wrote at its purge boundary: the worktree and its refs in the ledger, to be removed.
      const preview = await f.services.lifecycle.cleanup.preview(thread.id)
      expect(preview.items.some((item) => item.kind === 'worktree')).toBe(true)
      const store = f.services.threads.lifecycleStore
      store.enableCleanupWriter()
      store.update(thread.id, (current) => {
        current.state = 'purge-started'; current.generation++
        current.purge = { ...preview, operationId: 'older-purge', startedAt: new Date().toISOString(), discardAuthorized: true }
      })
      const before = refs()
      await f.main.stop()
      restarted = await MousseMainService.create({ homeDir: f.home, repoRoot: f.root, requireOwnership: false, headless: true })
      const services = await restarted.getProfileServices(f.alice.id)
      const record = services.threads.lifecycleStore.require(thread.id)
      expect(record.state).toBe('purged')
      expect(record.purge?.keptWork).toBe(true)
      expect(readFileSync(join(worktree, 'a.txt'), 'utf8')).toBe('changed, not committed\n')
      expect(readFileSync(join(worktree, 'notes.txt'), 'utf8')).toBe('only here\n')
      expect(git(worktree, ['branch', '--show-current'])).toBe(branch)
      expect(refs()).toBe(before)
    } finally { await restarted?.stop(); await f.close() }
  })

  it('leaves a half-done older delete pending and untouched when it cannot be set to keep the work, and keeps the work at a later start', async () => {
    const f = await lifecycleHarness()
    let restarted: MousseMainService | undefined
    try {
      const thread = f.services.threads.createThread('Cut short, its ledger not writable at first')
      const { worktree, branch, refs } = worktreeWithChanges(f.services, f.home, f.root, thread.id)
      await f.rpc.request('threads.archive', { threadId: thread.id, archived: true })
      await f.services.trashThread(thread.id)
      const preview = await f.services.lifecycle.cleanup.preview(thread.id)
      expect(preview.items.some((item) => item.kind === 'worktree')).toBe(true)
      const store = f.services.threads.lifecycleStore
      store.enableCleanupWriter()
      store.update(thread.id, (current) => {
        current.state = 'purge-started'; current.generation++
        current.purge = { ...preview, operationId: 'older-purge', startedAt: new Date().toISOString(), discardAuthorized: true }
      })
      const ledger = () => JSON.stringify(store.require(thread.id).purge)
      const pending = ledger()
      const before = refs()
      const expectWorkThere = () => {
        expect(readFileSync(join(worktree, 'a.txt'), 'utf8')).toBe('changed, not committed\n')
        expect(readFileSync(join(worktree, 'notes.txt'), 'utf8')).toBe('only here\n')
        expect(git(worktree, ['branch', '--show-current'])).toBe(branch)
        expect(refs()).toBe(before)
      }
      await f.main.stop()

      // First start: the write that would set it to keep the work fails once (a file another program holds, say).
      const update = ResourceLifecycleStore.prototype.update
      let failures = 0
      const spy = vi.spyOn(ResourceLifecycleStore.prototype, 'update').mockImplementation(function (this: ResourceLifecycleStore, taskId: string, ...rest: unknown[]) {
        if (taskId === thread.id && failures === 0) { failures++; throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' }) }
        return (update as (...args: unknown[]) => unknown).call(this, taskId, ...rest)
      } as typeof update)
      restarted = await MousseMainService.create({ homeDir: f.home, repoRoot: f.root, requireOwnership: false, headless: true })
      let services = await restarted.getProfileServices(f.alice.id)
      spy.mockRestore()
      expect(failures).toBe(1)
      // Not resumed: still pending, its ledger exactly as it was, and the work all there.
      expect(services.threads.lifecycleStore.require(thread.id).state).toBe('purge-started')
      expect(JSON.stringify(services.threads.lifecycleStore.require(thread.id).purge)).toBe(pending)
      expectWorkThere()
      await restarted.stop(); restarted = undefined

      // A later start writes it, then finishes the delete keeping the work.
      restarted = await MousseMainService.create({ homeDir: f.home, repoRoot: f.root, requireOwnership: false, headless: true })
      services = await restarted.getProfileServices(f.alice.id)
      const record = services.threads.lifecycleStore.require(thread.id)
      expect(record.state).toBe('purged')
      expect(record.purge?.keptWork).toBe(true)
      expectWorkThere()
    } finally { vi.restoreAllMocks(); await restarted?.stop(); await f.close() }
  })

  it('discards unpublished work only for the app; anyone else is refused and the thread goes back to Archived', async () => {
    const f = await lifecycleHarness()
    try {
      const cli = await f.connect(f.alice.id, [ERROR_INFO_CAPABILITY], 'cli')
      const { thread } = await f.rpc.request<{ thread: Thread }>('threads.create', { name: 'sole copy scratch' })
      const path = f.services.threads.getThreadDir(thread.id)
      mkdirSync(join(path, 'terminal-workspace'), { recursive: true })
      writeFileSync(join(path, 'terminal-workspace', 'sole-copy.txt'), 'retained output')
      writeFileSync(join(path, 'terminal-workspace.json'), JSON.stringify({ schemaVersion: 1, kind: 'task-terminal-scratch', threadId: thread.id, workspaceRelativePath: 'terminal-workspace' }))
      await f.rpc.request('threads.archive', { threadId: thread.id, archived: true })

      // The CLI asks to discard too, but only a person in the app may: refused, and nothing is lost.
      await expect(cli.request('threads.delete', { threadId: thread.id, discard: true })).rejects.toMatchObject({ code: 'thread_has_unpublished_work' })
      const kept = f.services.threads.getThread(thread.id)
      expect(kept?.archivedAt).toBeTruthy()
      expect(f.services.threads.lifecycleStore.require(thread.id).state).toBe('active')
      expect(readFileSync(join(f.services.threads.getThreadDir(thread.id), 'terminal-workspace', 'sole-copy.txt'), 'utf8')).toBe('retained output')

      // A repository created in terminal scratch is work, too.
      const terminal = join(path, 'terminal-workspace')
      git(terminal, ['init'])
      await f.rpc.request('threads.delete', { threadId: thread.id, discard: true })
      expect(f.services.threads.getThread(thread.id)).toBeUndefined()
      await purgeDone(f.services)
      expect(f.services.threads.lifecycleStore.require(thread.id).state).toBe('purged')
      expectConversationRemoved(path)
      expect(existsSync(join(terminal, '.git'))).toBe(true)
      expect(readFileSync(join(terminal, 'sole-copy.txt'), 'utf8')).toBe('retained output')
    } finally { await f.close() }
  })

  it('checks the whole family before purging anything: a refusal on the thread or a subagent thread leaves all of them', async () => {
    const f = await lifecycleHarness()
    try {
      const cli = await f.connect(f.alice.id, [ERROR_INFO_CAPABILITY], 'cli')
      for (const unpublished of ['parent', 'child'] as const) {
        const parent = f.services.threads.createThread(`Parent, ${unpublished} has unpublished work`)
        const child = f.services.threads.createThread('Its subagent', undefined, undefined, { lineage: subagentOf(parent.id) })
        soleCopy(f.services, unpublished === 'parent' ? parent.id : child.id)
        await f.rpc.request('threads.archive', { threadId: parent.id, archived: true })
        await expect(cli.request('threads.delete', { threadId: parent.id })).rejects.toMatchObject({ code: 'thread_has_unpublished_work' })
        for (const thread of [parent, child]) {
          expect(f.services.threads.getThread(thread.id), `${unpublished}: ${thread.name}`).toBeTruthy()
          expect(f.services.threads.lifecycleStore.require(thread.id).state).toBe('active')
        }
        expect(f.services.threads.getThread(parent.id)?.archivedAt).toBeTruthy()
      }
    } finally { await f.close() }
  })

  it('keeps a delete whose purge failed in the trash with its delete recorded, and the next cleanup pass finishes it', async () => {
    const f = await lifecycleHarness()
    try {
      const thread = f.services.threads.createThread('Held by an editor')
      const folder = f.services.threads.getThreadDir(thread.id)
      await f.rpc.request('threads.archive', { threadId: thread.id, archived: true })
      const purge = vi.spyOn(f.services.lifecycle.cleanup, 'purge').mockRejectedValueOnce(Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' }))
      await f.rpc.request('threads.delete', { threadId: thread.id })
      await purgeDone(f.services)
      // Not listed while the delete waits, and its delete is still recorded, with the try counted.
      expect(f.services.threads.getThread(thread.id)).toBeUndefined()
      expect(f.services.threads.lifecycleStore.require(thread.id).state).toBe('trashed')
      const intents = JSON.parse(readFileSync(join(f.services.threads.lifecycleStore.root, 'delete-intents.json'), 'utf8'))
      expect(intents[thread.id]).toMatchObject({ tries: 1 })
      purge.mockRestore()
      const { report } = await f.rpc.request<{ report: StorageCleanupReport }>('storage.cleanup.run', {})
      expect(report.items).toContainEqual(expect.objectContaining({ rule: 'trash', threadId: thread.id, outcome: 'removed' }))
      expect(f.services.threads.lifecycleStore.require(thread.id).state).toBe('purged')
      expect(existsSync(folder)).toBe(false)
    } finally { await f.close() }
  })

  it('resumes a partially removed conversation after a locked file forces a retry', async () => {
    const f = await lifecycleHarness()
    let restarted: MousseMainService | undefined
    try {
      const thread = f.services.threads.createThread('Cut short')
      const folder = soleCopy(f.services, thread.id)
      writeConversation(f.services, thread.id)
      await f.rpc.request('threads.archive', { threadId: thread.id, archived: true })
      // Let the real purge remove the attachments, then behave as if Windows kept the database open.
      const cleanup = f.services.lifecycle.cleanup as unknown as { removeFrozen(path: string, ...args: unknown[]): Promise<void> }
      const remove = cleanup.removeFrozen.bind(cleanup)
      vi.spyOn(cleanup, 'removeFrozen').mockImplementation((path, ...args) => {
        if (path === join(folder, 'thread.db')) throw Object.assign(new Error('file is still open'), { code: 'EBUSY' })
        return remove(path, ...args)
      })
      await f.rpc.request('threads.delete', { threadId: thread.id, discard: true })
      await purgeDone(f.services)
      expect(f.services.threads.lifecycleStore.require(thread.id).state).toBe('purge-started')
      expect(existsSync(join(folder, 'blobs'))).toBe(false)
      expect(existsSync(join(folder, 'thread.db'))).toBe(true)
      await f.main.stop()
      restarted = await MousseMainService.create({ homeDir: f.home, repoRoot: f.root, requireOwnership: false, headless: true })
      const services = await restarted.getProfileServices(f.alice.id)
      expect(services.threads.lifecycleStore.require(thread.id).state).toBe('purged')
      expectConversationRemoved(folder)
      expect(readFileSync(join(folder, 'terminal-workspace', 'sole-copy.txt'), 'utf8')).toBe('retained output')
    } finally { await restarted?.stop(); await f.close() }
  })

  it('puts a thread left in the trash without consent to discard its unpublished work back in Archived', async () => {
    const f = await lifecycleHarness()
    try {
      const thread = f.services.threads.createThread('Trashed by a script')
      soleCopy(f.services, thread.id)
      f.services.threads.setThreadArchived(thread.id, true)
      await f.services.trashThread(thread.id)
      expect(await f.services.finishCutShortDeletes()).toEqual([{ taskId: thread.id, outcome: 'archived' }])
      expect(f.services.threads.getThread(thread.id)?.archivedAt).toBeTruthy()
      expect(readFileSync(join(f.services.threads.getThreadDir(thread.id), 'terminal-workspace', 'sole-copy.txt'), 'utf8')).toBe('retained output')
    } finally { await f.close() }
  })

  it('never purges a thread in the trash with no recorded delete: it goes back to Archived', async () => {
    const f = await lifecycleHarness()
    try {
      // An older build's trash, left in progress at the upgrade: nothing to discard, and no delete was asked for here.
      const thread = f.services.threads.createThread('Left in the old trash')
      await f.services.trashThread(thread.id)
      expect(await f.services.finishCutShortDeletes()).toEqual([{ taskId: thread.id, outcome: 'archived' }])
      expect(f.services.threads.lifecycleStore.require(thread.id).state).toBe('active')
      expect(f.services.threads.getThread(thread.id)?.archivedAt).toBeTruthy()
    } finally { await f.close() }
  })

  it("drops a delete's consent when its thread is restored, so a later trash cannot reuse it", async () => {
    const f = await lifecycleHarness()
    try {
      const thread = f.services.threads.createThread('Restored after a cut-short delete')
      soleCopy(f.services, thread.id)
      await f.rpc.request('threads.archive', { threadId: thread.id, archived: true })
      vi.spyOn(f.services.lifecycle.cleanup, 'purge').mockRejectedValueOnce(new Error('the process ended'))
      await f.rpc.request('threads.delete', { threadId: thread.id, discard: true })
      await purgeDone(f.services)
      const intents = join(f.services.threads.lifecycleStore.root, 'chat-delete-intents.json')
      expect(JSON.parse(readFileSync(intents, 'utf8'))[thread.id]).toMatchObject({ members: [{ id: thread.id }] })
      await f.services.restoreThread(thread.id)
      expect(JSON.parse(readFileSync(intents, 'utf8'))[thread.id]).toBeUndefined()
      // Trashed again without a delete: the start puts it back, its only copy kept.
      await f.services.trashThread(thread.id)
      expect(await f.services.finishCutShortDeletes()).toEqual([{ taskId: thread.id, outcome: 'archived' }])
      expect(readFileSync(join(f.services.threads.getThreadDir(thread.id), 'terminal-workspace', 'sole-copy.txt'), 'utf8')).toBe('retained output')
    } finally { await f.close() }
  })

  it("keeps Mousse's own delete of a thread with unpublished work in Archived instead of failing", async () => {
    const f = await lifecycleHarness()
    try {
      const thread = f.services.threads.createThread('A failed start')
      soleCopy(f.services, thread.id)
      await f.services.deleteThreadForGood(thread.id, { human: false, discard: false, internal: true })
      expect(f.services.threads.getThread(thread.id)?.archivedAt).toBeTruthy()
      const plain = f.services.threads.createThread('Nothing unpublished')
      await f.services.deleteThreadForGood(plain.id, { human: false, discard: false, internal: true })
      await purgeDone(f.services)
      expect(f.services.threads.lifecycleStore.require(plain.id).state).toBe('purged')
    } finally { await f.close() }
  })
})

/**
 * Threads moved out of an older layout (a project's `.mousse/.data`, or the installation's own folders from before
 * profiles) can leave their old copy behind: a move to another drive can't put it in the migration trash. Inputs: a copy
 * of the deleted thread itself, a copy of another thread, the installation's copy with its thread list, and, as the
 * control, a thread no record owns.
 */
describe('old copies a move left behind', () => {
  /** A project of the profile with an archived thread, and the old copy the move to the profile's folder left. */
  async function movedThread(f: Awaited<ReturnType<typeof lifecycleHarness>>) {
    const repo = join(f.root, 'smiletrack')
    mkdirSync(repo, { recursive: true })
    const projectId = f.services.projects.openProject(repo).id
    const thread = f.services.threads.createThread('Browser selection', projectId, repo, { started: true })
    const other = f.services.threads.createThread('Another thread', projectId, repo, { started: true })
    // Both moved into the profile's own folder, where their lifecycle records name them.
    for (const id of [thread.id, other.id]) f.services.threads.getThreadDir(id)
    const copy = (id: string, name: string) => {
      const left = join(repo, '.mousse', '.data', id)
      mkdirSync(left, { recursive: true })
      writeFileSync(join(left, 'meta.json'), JSON.stringify({ id, name, projectId }))
      writeFileSync(join(left, 'messages.json'), '[]')
      return left
    }
    const left = copy(thread.id, thread.name)
    copy(other.id, other.name)
    // The installation's folders from before profiles, kept as a lifecycle owner of their own, hold copies too.
    mkdirSync(join(f.home, 'lifecycle'), { recursive: true })
    writeFileSync(join(f.home, 'lifecycle', 'manifest.json'), JSON.stringify({ schemaVersion: 1, minimumWriterVersion: 1, profileId: 'default' }))
    const before = join(f.home, 'thread-data', 'repositories', projectId, thread.id)
    mkdirSync(before, { recursive: true })
    writeFileSync(join(before, 'meta.json'), JSON.stringify({ id: thread.id, name: thread.name, projectId }))
    writeFileSync(join(f.home, 'threads-index.json'), JSON.stringify([{ id: other.id, name: other.name }]))
    writeFileSync(join(f.home, 'projects.json'), JSON.stringify([{ id: projectId, name: 'smiletrack', path: repo }]))
    f.services.threads.setThreadArchived(thread.id, true)
    return { repo, projectId, thread, left, folder: f.services.threads.getThreadDir(thread.id) }
  }

  it('deletes a thread whose old copies are still there, and never copies the deleted thread back from them', async () => {
    const f = await lifecycleHarness()
    let restarted: MousseMainService | undefined
    try {
      const { projectId, thread, left, folder } = await movedThread(f)
      await f.rpc.request('threads.delete', { threadId: thread.id })
      await purgeDone(f.services)
      expect(f.services.threads.lifecycleStore.require(thread.id).state).toBe('purged')
      expect(existsSync(folder)).toBe(false)
      // The old copy is left as it was, and the next start's scan of the project does not bring the thread's folder back.
      expect(existsSync(join(left, 'meta.json'))).toBe(true)
      await f.main.stop()
      restarted = await MousseMainService.create({ homeDir: f.home, repoRoot: f.root, requireOwnership: false, headless: true })
      const services = await restarted.getProfileServices(f.alice.id)
      expect(services.threads.listThreads(projectId).map((listed) => listed.id)).not.toContain(thread.id)
      expect(existsSync(folder)).toBe(false)
    } finally { await restarted?.stop(); await f.close() }
  })

  it('still refuses while a thread no record owns is in an old data folder, says where, and keeps the thread in Archived', async () => {
    const f = await lifecycleHarness()
    try {
      const { repo, thread } = await movedThread(f)
      const stray = join(repo, '.mousse', '.data', 'not-a-known-thread')
      mkdirSync(stray, { recursive: true })
      writeFileSync(join(stray, 'meta.json'), JSON.stringify({ id: 'not-a-known-thread' }))
      const refused = await f.rpc.request('threads.delete', { threadId: thread.id }).then(() => undefined, (error: { code?: string; message?: string }) => error)
      expect(refused?.code).toBe('thread_delete_blocked')
      expect(refused?.message).toContain(stray)
      expect(f.services.threads.getThread(thread.id)?.archivedAt).toBeTruthy()
      expect(f.services.threads.lifecycleStore.require(thread.id).state).toBe('active')
    } finally { await f.close() }
  })

  it('a chat delete refused in a pass stays in the trash and is tried again; only the third refusal puts the family back', async () => {
    const f = await lifecycleHarness()
    try {
      const events: Array<{ type: string; data?: unknown }> = []
      f.rpc.onEvent((event) => events.push(event as { type: string; data?: unknown }))
      await f.rpc.subscribe()
      const parent = f.services.threads.createThread('Window delete, refused later')
      const child = f.services.threads.createThread('Its subagent', undefined, undefined, { lineage: subagentOf(parent.id) })
      for (const thread of [parent, child]) writeConversation(f.services, thread.id)
      await f.rpc.request('threads.archive', { threadId: parent.id, archived: true })
      // Admitted with no blocker; one turns up after the answer, as a drive that goes offline would.
      let blocked = false
      const preview = f.services.lifecycle.cleanup.preview.bind(f.services.lifecycle.cleanup)
      vi.spyOn(f.services.lifecycle.cleanup, 'preview').mockImplementation(async (taskId, options) => {
        const result = await preview(taskId, options)
        return blocked && taskId === child.id ? { ...result, blockers: ['held by a test'] } : result
      })
      const reply = await f.rpc.request<{ lifecycle: { state: string } }>('threads.delete', { threadId: parent.id, discard: true })
      expect(reply.lifecycle.state).toBe('trashed')
      blocked = true
      const plans = () => JSON.parse(readFileSync(join(f.services.threads.lifecycleStore.root, 'chat-delete-intents.json'), 'utf8')) as Record<string, { tries?: number }>
      const states = () => [parent, child].map((thread) => f.services.threads.lifecycleStore.require(thread.id).state)
      // The first try (right after the answer) and the second (a pass): the family stays in the trash with its plan.
      await purgeDone(f.services)
      expect(states()).toEqual(['trashed', 'trashed'])
      expect(plans()[parent.id]).toMatchObject({ tries: 1 })
      const second = (await f.rpc.request<{ report: StorageCleanupReport }>('storage.cleanup.run', {})).report.items.find((item) => item.threadId === parent.id)
      expect(second).toMatchObject({ rule: 'trash', outcome: 'kept' })
      expect(second!.reason).toContain(`2 of ${CUT_SHORT_TRIES}`)
      expect(states()).toEqual(['trashed', 'trashed'])
      expect(events.some((event) => event.type === 'threads.deleteReturned')).toBe(false)
      // The third gives up: both back, the plan gone, and the person told once.
      const third = (await f.rpc.request<{ report: StorageCleanupReport }>('storage.cleanup.run', {})).report.items.find((item) => item.threadId === parent.id)
      expect(third).toMatchObject({ rule: 'trash', outcome: 'failed' })
      expect(third!.reason).toContain('held by a test')
      expect(states()).toEqual(['active', 'active'])
      expect(f.services.threads.getThread(parent.id)?.archivedAt).toBeTruthy()
      expect(plans()[parent.id]).toBeUndefined()
      await vi.waitFor(() => expect(events.filter((event) => event.type === 'threads.deleteReturned')).toHaveLength(1))
    } finally { await f.close() }
  }, 60_000)

  it('tells no one when a delete no person asked for goes back to Archived; the report still lists it', async () => {
    const f = await lifecycleHarness()
    try {
      const events: Array<{ type: string }> = []
      f.rpc.onEvent((event) => events.push(event as { type: string }))
      await f.rpc.subscribe()
      const thread = f.services.threads.createThread('A failed start')
      vi.spyOn(f.services.lifecycle.cleanup, 'purge').mockRejectedValue(new Error('a file is in use'))
      await f.services.deleteThreadForGood(thread.id, { human: false, discard: false, internal: true })
      await purgeDone(f.services)
      await f.rpc.request('storage.cleanup.run', {})
      const third = (await f.rpc.request<{ report: StorageCleanupReport }>('storage.cleanup.run', {})).report.items.find((item) => item.threadId === thread.id)
      expect(third).toMatchObject({ rule: 'trash', outcome: 'failed' })
      expect(f.services.threads.lifecycleStore.require(thread.id).state).toBe('active')
      // A `threads.updated` arrives (it is listed again); no notice about a delete the person never asked for.
      await vi.waitFor(() => expect(events.some((event) => event.type === 'threads.updated')).toBe(true))
      expect(events.some((event) => event.type === 'threads.deleteReturned')).toBe(false)
    } finally { await f.close() }
  }, 60_000)

  it('a pass runs each chat delete as it is recorded then: one restored and asked again meanwhile is finished, not dropped', async () => {
    const f = await lifecycleHarness()
    try {
      const first = f.services.threads.createThread('Purged first, held')
      const second = f.services.threads.createThread('Restored and deleted again meanwhile')
      for (const thread of [first, second]) {
        writeConversation(f.services, thread.id)
        await f.rpc.request('threads.archive', { threadId: thread.id, archived: true })
      }
      // Both admitted, neither purged yet (as after a quit right after Delete).
      const later = vi.spyOn(f.services.storageCleanup, 'purgeDeleted').mockImplementation(() => undefined)
      for (const thread of [first, second]) await f.rpc.request('threads.delete', { threadId: thread.id, discard: true })
      // A pass reads both deletes, then is held at the first one's purge.
      let release!: () => void
      const held = new Promise<void>((resolve) => { release = resolve })
      let holding = false
      const purge = f.services.lifecycle.cleanup.purge.bind(f.services.lifecycle.cleanup)
      vi.spyOn(f.services.lifecycle.cleanup, 'purge').mockImplementation(async (input) => {
        if (input.taskId === first.id) { holding = true; await held }
        return purge(input)
      })
      const pass = f.services.storageCleanup.run('manual')
      await vi.waitFor(() => expect(holding).toBe(true))
      // Meanwhile the second is restored and deleted again: a new delete with new operations.
      await f.services.restoreThread(second.id)
      await f.rpc.request('threads.delete', { threadId: second.id, discard: true })
      later.mockRestore()
      release()
      await pass
      for (const thread of [first, second]) expect(f.services.threads.lifecycleStore.require(thread.id).state, thread.name).toBe('purged')
      const plans = JSON.parse(readFileSync(join(f.services.threads.lifecycleStore.root, 'chat-delete-intents.json'), 'utf8')) as Record<string, unknown>
      expect(Object.keys(plans)).toEqual([])
    } finally { await f.close() }
  }, 60_000)

  it('gives up a delete that keeps being refused after three tries, puts the thread back in Archived and says why', async () => {
    const f = await lifecycleHarness()
    try {
      const events: Array<{ type: string; data?: unknown }> = []
      f.rpc.onEvent((event) => events.push(event as { type: string; data?: unknown }))
      await f.rpc.subscribe()
      const { repo, thread } = await movedThread(f)
      // The purge Delete starts fails: the first try.
      vi.spyOn(f.services.lifecycle.cleanup, 'purge').mockRejectedValueOnce(new Error('the process ended'))
      await f.rpc.request('threads.delete', { threadId: thread.id })
      await purgeDone(f.services)
      expect(f.services.threads.lifecycleStore.require(thread.id).state).toBe('trashed')
      // Something the delete is refused for appears before the next pass, and stays.
      const stray = join(repo, '.mousse', '.data', 'not-a-known-thread')
      mkdirSync(stray, { recursive: true })
      writeFileSync(join(stray, 'meta.json'), JSON.stringify({ id: 'not-a-known-thread' }))
      // The second try, a cleanup pass: kept, and the report says why.
      const second = (await f.rpc.request<{ report: StorageCleanupReport }>('storage.cleanup.run', {})).report.items.find((item) => item.threadId === thread.id)
      expect(second).toMatchObject({ rule: 'trash', outcome: 'kept' })
      expect(second!.reason).toContain(stray)
      expect(second!.reason).toContain(`2 of ${CUT_SHORT_TRIES}`)
      expect(f.services.threads.lifecycleStore.require(thread.id).state).toBe('trashed')
      // The third gives up: back in Archived, with the reason in the report and told to every window.
      const third = (await f.rpc.request<{ report: StorageCleanupReport }>('storage.cleanup.run', {})).report.items.find((item) => item.threadId === thread.id)
      expect(third).toMatchObject({ rule: 'trash', outcome: 'failed' })
      expect(third!.reason).toContain(stray)
      expect(f.services.threads.lifecycleStore.require(thread.id).state).toBe('active')
      expect(f.services.threads.getThread(thread.id)?.archivedAt).toBeTruthy()
      await vi.waitFor(() => expect(events).toContainEqual(expect.objectContaining({ type: 'threads.deleteReturned', data: expect.objectContaining({ threadId: thread.id, reason: expect.stringContaining(stray) }) })))
      // Nothing is left to try at the next start.
      expect(await f.services.finishCutShortDeletes()).toEqual([])
    } finally { await f.close() }
  })
})

describe('storage cleanup owns the purge', () => {
  /** A promise and the function that settles it, to hold a step where the test wants it. */
  const gate = () => { let open!: () => void; const shut = new Promise<void>((resolve) => { open = resolve }); return { shut, open } }

  it('answers Delete while the purge is still held, with the thread already gone from the list', async () => {
    const f = await lifecycleHarness()
    try {
      const thread = f.services.threads.createThread('Answered first')
      const folder = writeConversation(f.services, thread.id)
      await f.rpc.request('threads.archive', { threadId: thread.id, archived: true })
      const held = gate()
      const purge = f.services.lifecycle.cleanup.purge.bind(f.services.lifecycle.cleanup)
      let purging = false
      vi.spyOn(f.services.lifecycle.cleanup, 'purge').mockImplementation(async (input) => { purging = true; await held.shut; return purge(input) })
      const reply = await f.rpc.request<{ threads: Thread[]; lifecycle: { state: string } }>('threads.delete', { threadId: thread.id, discard: true })
      // The reply came while the purge waits: nothing is removed yet, and no list shows the thread.
      await vi.waitFor(() => expect(purging).toBe(true))
      expect(reply.lifecycle.state).toBe('trashed')
      expect(reply.threads.map((listed) => listed.id)).not.toContain(thread.id)
      expect(existsSync(join(folder, 'thread.db'))).toBe(true)
      held.open()
      await purgeDone(f.services)
      expect(f.services.threads.lifecycleStore.require(thread.id).state).toBe('purged')
      expectConversationRemoved(folder)
    } finally { await f.close() }
  })

  it('a pass during a delete that is still checking leaves it alone, so the refusal puts every member back', async () => {
    const f = await lifecycleHarness()
    try {
      const cli = await f.connect(f.alice.id, [ERROR_INFO_CAPABILITY], 'cli')
      const parent = f.services.threads.createThread('Parent, checked first')
      const child = f.services.threads.createThread('Its subagent, with unpublished work', undefined, undefined, { lineage: subagentOf(parent.id) })
      soleCopy(f.services, child.id)
      await f.rpc.request('threads.archive', { threadId: parent.id, archived: true })
      // Hold the delete at the check of the subagent thread: the parent is in the trash with its delete recorded by then.
      const held = gate()
      const preview = f.services.lifecycle.cleanup.preview.bind(f.services.lifecycle.cleanup)
      let checking = false
      vi.spyOn(f.services.lifecycle.cleanup, 'preview').mockImplementation(async (taskId, options) => {
        if (taskId === child.id) { checking = true; await held.shut }
        return preview(taskId, options)
      })
      const refused = cli.request('threads.delete', { threadId: parent.id }).then(() => undefined, (error: { code?: string }) => error)
      await vi.waitFor(() => expect(checking).toBe(true))
      expect(f.services.threads.lifecycleStore.require(parent.id).state).toBe('trashed')
      // A cleanup pass now finishes nothing of this delete.
      await f.services.storageCleanup.run('manual')
      expect(f.services.threads.lifecycleStore.require(parent.id).state).toBe('trashed')
      held.open()
      expect((await refused)?.code).toBe('thread_has_unpublished_work')
      for (const thread of [parent, child]) expect(f.services.threads.lifecycleStore.require(thread.id).state, thread.name).toBe('active')
      expect(f.services.threads.getThread(parent.id)?.archivedAt).toBeTruthy()
    } finally { await f.close() }
    // A real service, a held check and a full cleanup pass: about 15 s alone on master, past 20 s on a loaded machine.
  }, 60_000)

  it('purges only with the consent its delete recorded: work that appeared since puts it back in Archived, kept', async () => {
    const f = await lifecycleHarness()
    try {
      const cli = await f.connect(f.alice.id, [ERROR_INFO_CAPABILITY], 'cli')
      const thread = f.services.threads.createThread('Deleted from a script')
      await f.rpc.request('threads.archive', { threadId: thread.id, archived: true })
      // Held before the purge starts, as a quit right after the answer would.
      const later = vi.spyOn(f.services.storageCleanup, 'purgeDeleted').mockImplementation(() => undefined)
      await cli.request('threads.delete', { threadId: thread.id })
      expect(later).toHaveBeenCalledWith([thread.id])
      later.mockRestore()
      // Unpublished work turns up in the thread's folder before the purge: the script's delete never agreed to lose it.
      const folder = f.services.threads.lifecycleStore.require(thread.id).location
      mkdirSync(join(folder, 'terminal-workspace'), { recursive: true })
      writeFileSync(join(folder, 'terminal-workspace', 'sole-copy.txt'), 'retained output')
      writeFileSync(join(folder, 'terminal-workspace.json'), JSON.stringify({ schemaVersion: 1, kind: 'task-terminal-scratch', threadId: thread.id, workspaceRelativePath: 'terminal-workspace' }))
      const { report } = await f.rpc.request<{ report: StorageCleanupReport }>('storage.cleanup.run', {})
      expect(report.items).toContainEqual(expect.objectContaining({ rule: 'trash', threadId: thread.id, outcome: 'failed', reason: expect.stringContaining('unpublished work') }))
      expect(f.services.threads.lifecycleStore.require(thread.id).state).toBe('active')
      expect(f.services.threads.getThread(thread.id)?.archivedAt).toBeTruthy()
      expect(readFileSync(join(f.services.threads.getThreadDir(thread.id), 'terminal-workspace', 'sole-copy.txt'), 'utf8')).toBe('retained output')
    } finally { await f.close() }
  })

  it('reads the other threads’ lifecycle records once per delete, not once per check', async () => {
    const f = await lifecycleHarness()
    try {
      const others = Array.from({ length: 12 }, (_, index) => f.services.threads.createThread(`Other ${index}`))
      for (const other of others) f.services.threads.getThreadDir(other.id)
      const thread = f.services.threads.createThread('Deleted among others')
      await f.rpc.request('threads.archive', { threadId: thread.id, archived: true })
      const ids = new Set(others.map((other) => other.id))
      // The records a full listing reads from disk: `list()` reads each through `get`.
      const store = f.services.threads.lifecycleStore
      const list = store.list.bind(store), get = store.get.bind(store)
      let listing = false, listedReads = 0
      const lists = vi.spyOn(store, 'list').mockImplementation(() => { listing = true; try { return list() } finally { listing = false } })
      const gets = vi.spyOn(store, 'get').mockImplementation((id) => { if (listing && ids.has(id)) listedReads++; return get(id) })
      await f.rpc.request('threads.delete', { threadId: thread.id, discard: true })
      const listings = lists.mock.calls.length
      lists.mockRestore(); gets.mockRestore()
      // The delete lists the records in its admission, its family, its trash and its checks, and reads them once.
      expect(listings).toBeGreaterThan(1)
      expect(listedReads).toBe(others.length)
      await purgeDone(f.services)
      expect(f.services.threads.lifecycleStore.require(thread.id).state).toBe('purged')
    } finally { await f.close() }
  })

  it('finishes at the next start a delete that answered but whose purge never ran', async () => {
    const f = await lifecycleHarness()
    let restarted: MousseMainService | undefined
    try {
      const thread = f.services.threads.createThread('Quit right after Delete')
      const folder = writeConversation(f.services, thread.id)
      await f.rpc.request('threads.archive', { threadId: thread.id, archived: true })
      vi.spyOn(f.services.storageCleanup, 'purgeDeleted').mockImplementation(() => undefined)
      await f.rpc.request('threads.delete', { threadId: thread.id, discard: true })
      expect(f.services.threads.lifecycleStore.require(thread.id).state).toBe('trashed')
      await f.main.stop()
      restarted = await MousseMainService.create({ homeDir: f.home, repoRoot: f.root, requireOwnership: false, headless: true })
      const services = await restarted.getProfileServices(f.alice.id)
      await services.untilStartupLifecycleDone()
      expect(services.threads.lifecycleStore.require(thread.id).state).toBe('purged')
      expectConversationRemoved(folder)
    } finally { vi.restoreAllMocks(); await restarted?.stop(); await f.close() }
  })
})

describe('the steps of a delete', () => {
  it('are not protocol methods: no client can trash, restore, purge or set an automatic emptying', async () => {
    const f = await lifecycleHarness()
    try {
      const cli = await f.connect(f.alice.id, [ERROR_INFO_CAPABILITY], 'cli')
      const { thread } = await f.rpc.request<{ thread: Thread }>('threads.create', { name: 'in use' })
      f.services.threads.setThreadArchived(thread.id, true)
      for (const client of [f.rpc, cli]) {
        for (const method of ['threads.trash', 'threads.restore', 'threads.purge']) await expect(client.request(method, { threadId: thread.id })).rejects.toThrow()
        await expect(client.request('threads.configureTrash', { graceDays: 1, automaticPurge: true })).rejects.toThrow()
      }
      expect(f.services.threads.lifecycleStore.require(thread.id).state).toBe('active')
      expect(f.services.lifecycle.cleanup.policy().automaticPurge).toBe(false)
    } finally { await f.close() }
  })
})

describe('the move of the old trash to Archived', () => {
  it("brings back a bot's execution thread that was deleted before its home thread, with the real restore", async () => {
    const f = await lifecycleHarness()
    try {
      const home = f.services.threads.createThread('Bot home')
      const execution = f.services.threads.createThread('Bot run', undefined, undefined, { ownerThreadId: home.id })
      // As an older build left it: the run's thread trashed on its own, then its home thread.
      await f.services.trashThread(execution.id)
      await f.services.trashThread(home.id)
      rmSync(join(f.services.threads.lifecycleStore.root, 'trash-returned-to-archive.json'), { force: true })
      expect(await f.services.returnTrashToArchive()).toMatchObject({ done: true, restored: [home.id, execution.id], failed: [] })
      expect(f.services.threads.lifecycleStore.require(home.id).state).toBe('active')
      expect(f.services.threads.lifecycleStore.require(execution.id).state).toBe('active')
      expect(f.services.threads.getThread(home.id)?.archivedAt).toBeTruthy()
      // A thread another owns is not archived on its own.
      expect(f.services.threads.getThread(execution.id)?.archivedAt).toBeUndefined()
    } finally { await f.close() }
  })
})
