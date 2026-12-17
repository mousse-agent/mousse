import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { keptCopyRestoreCommand } from '../src/mms/actions/keptCopies'
import { threadPreservedIndex } from '../src/mms/actions/preservedFiles'
import { ThreadActionService } from '../src/mms/actions/ThreadActionService'
import { WorkspaceResolver } from '../src/mms/workspace/WorkspaceResolver'
import { MousseMainService } from '../src/mms/MousseMainService'
import { LocalMmsClient } from '../src/mms/protocol/client'
import { MmsProtocolServer } from '../src/mms/protocol/server'
import { git, gitFoundationFixture } from './fixtures/gitFoundation'

/** Runs the restore command the result shows, for `path`, in the folder it names. */
const restore = (top: string, ref: string, path: string) => execFileSync('sh', ['-c', keptCopyRestoreCommand(ref, path, 'posix')], { cwd: top })
const preserved = (cwd: string) => git(cwd, 'for-each-ref', '--format=%(refname)', 'refs/mousse/preserved/').split('\n').filter(Boolean)

describe('Git panel Discard keeps a copy', () => {
  let f: ReturnType<typeof gitFoundationFixture>
  let mms: MousseMainService
  let server: MmsProtocolServer
  let client: LocalMmsClient

  beforeEach(async () => {
    f = gitFoundationFixture()
    git(f.repo, 'config', 'core.hooksPath', join(f.root, 'no-hooks'))
    git(f.repo, 'config', 'commit.gpgsign', 'false')
    mms = await MousseMainService.create({ homeDir: f.home, headless: true, ownerKind: 'test' })
    await mms.start()
    const ownerToken = mms.getOwnerLease()!.owner.token
    server = new MmsProtocolServer({ mms, ownerToken, version: 'test' })
    const endpoint = await server.start()
    client = new LocalMmsClient({ homeDir: f.home, endpoint, ownerToken, clientType: 'gui' })
    await client.connect()
  }, 30_000)
  afterEach(async () => {
    await client?.close()
    await server?.stop()
    await mms?.stop()
    f?.dispose()
  })

  it('the pending-changes Discard keeps the snapshot that stands in for the record as one of the thread’s copies, never an ownerless ref', async () => {
    const project = mms.projects.openProject(f.repo)
    const thread = mms.threads.createThread('Worktree thread', project.id)
    const directory = mms.threads.getThreadDir(thread.id)
    const worktree = (await new WorkspaceResolver(directory, thread.id, f.repo).resolve('agent')).workspacePath!
    writeFileSync(join(worktree, 'left.txt'), 'left over\n')
    // The record of the files cannot be written (an operation of the thread is pending, say): a plain snapshot stands in.
    vi.spyOn(ThreadActionService.prototype, 'recordOutsideChangesHeld').mockRejectedValueOnce(new Error('an operation is pending'))
    const result = await client.request<{ backupRef: string; snapshotSha: string; notice: string }>('workspace.discardPendingChanges', { threadId: thread.id, confirmed: true })
    vi.restoreAllMocks()
    expect(git(worktree, 'for-each-ref', '--format=%(refname)', 'refs/mousse/discarded/')).toBe('')
    const kept = preserved(worktree)
    expect(kept).toHaveLength(2)
    const index = threadPreservedIndex(directory)
    for (const ref of kept) expect(index.owns(ref)).toBe(true)
    const snapshotRef = kept.find((ref) => git(worktree, 'rev-parse', ref) === result.snapshotSha)!
    expect(git(worktree, 'show', `${snapshotRef}:left.txt`)).toBe('left over')
    expect(existsSync(join(worktree, 'left.txt'))).toBe(false)
    restore(worktree, result.backupRef, 'left.txt')
    expect(readFileSync(join(worktree, 'left.txt'), 'utf8')).toBe('left over\n')
  })
})
