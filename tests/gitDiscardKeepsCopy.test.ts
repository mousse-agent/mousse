import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { keptCopyRestoreCommand } from '../src/mms/actions/keptCopies'
import { threadPreservedIndex } from '../src/mms/actions/preservedFiles'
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

  it('the pending-changes Discard drops nothing when the files could not be read first, then keeps one copy of what it drops', async () => {
    const project = mms.projects.openProject(f.repo)
    const thread = mms.threads.createThread('Worktree thread', project.id)
    const directory = mms.threads.getThreadDir(thread.id)
    const worktree = (await new WorkspaceResolver(directory, thread.id, f.repo).resolve('agent')).workspacePath!
    writeFileSync(join(worktree, 'left.txt'), 'left over\n')
    const discard = () => client.request<{ backupRef: string; snapshotSha: string }>('workspace.discardPendingChanges', { threadId: thread.id, confirmed: true })
    // A file where Mousse keeps its snapshot index: no snapshot can be taken.
    const blocker = join(git(worktree, 'rev-parse', '--absolute-git-dir'), 'mousse')
    rmSync(blocker, { recursive: true, force: true }); writeFileSync(blocker, 'in the way\n')
    await expect(discard()).rejects.toMatchObject({ code: 'discard_unsafe' })
    expect(readFileSync(join(worktree, 'left.txt'), 'utf8')).toBe('left over\n')
    expect(preserved(worktree)).toEqual([])
    rmSync(blocker)

    const result = await discard()
    expect(existsSync(join(worktree, 'left.txt'))).toBe(false)
    expect(preserved(worktree)).toEqual([result.backupRef])
    expect(threadPreservedIndex(directory).owns(result.backupRef)).toBe(true)
    restore(worktree, result.backupRef, 'left.txt')
    expect(readFileSync(join(worktree, 'left.txt'), 'utf8')).toBe('left over\n')
  })
})
