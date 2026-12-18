import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MousseMainService } from '../src/mms/MousseMainService'
import { LocalMmsClient } from '../src/mms/protocol/client'
import { MmsProtocolServer } from '../src/mms/protocol/server'
import { WorkspaceResolver } from '../src/mms/workspace/WorkspaceResolver'
import type { GitChangesResult } from '../src/shared/types'
import { git, gitFoundationFixture } from './fixtures/gitFoundation'

const LINES = Array.from({ length: 30 }, (_, index) => `line ${index + 1}`)
const text = (lines: string[]) => lines.map((line) => `${line}\n`).join('')
const twoHunks = () => text(LINES.map((line, index) => (index === 2 ? 'line 3 changed' : index === 24 ? 'line 25 changed' : line)))

describe('Git selection through the daemon', () => {
  let f: ReturnType<typeof gitFoundationFixture>
  let mms: MousseMainService
  let server: MmsProtocolServer
  let client: LocalMmsClient

  beforeEach(async () => {
    f = gitFoundationFixture()
    git(f.repo, 'config', 'core.hooksPath', join(f.root, 'no-hooks'))
    git(f.repo, 'config', 'commit.gpgsign', 'false')
    writeFileSync(join(f.repo, 'a.txt'), text(LINES)); git(f.repo, 'add', 'a.txt'); git(f.repo, 'commit', '-qm', 'lines')
    mms = await MousseMainService.create({ homeDir: f.home, headless: true, ownerKind: 'test' })
    await mms.start()
    const ownerToken = mms.getOwnerLease()!.owner.token
    server = new MmsProtocolServer({ mms, ownerToken, version: 'test' })
    const endpoint = await server.start()
    client = new LocalMmsClient({ homeDir: f.home, endpoint, ownerToken, clientType: 'gui' })
    await client.connect()
  }, 30_000)
  afterEach(async () => {
    vi.restoreAllMocks()
    await client?.close()
    await server?.stop()
    await mms?.stop()
    f?.dispose()
  })

  const changes = (scope: Record<string, unknown>, paths?: string[]) => client.request<GitChangesResult>('git.changes', { ...scope, ...(paths ? { paths } : {}) })
  const fileOf = (result: GitChangesResult, path: string) => result.files.find((file) => file.path === path)!

  async function threadScope() {
    const project = mms.projects.openProject(f.repo)
    const thread = mms.threads.createThread('Selection thread', project.id)
    const directory = mms.threads.getThreadDir(thread.id)
    const path = (await new WorkspaceResolver(directory, thread.id, f.repo).resolve('agent')).workspacePath!
    return { threadId: thread.id, directory, path }
  }

  it('an older client committing in a thread worktree without the field still commits everything', async () => {
    const t = await threadScope()
    writeFileSync(join(t.path, 'a.txt'), twoHunks())
    const a = fileOf(await changes({ threadId: t.threadId }), 'a.txt')
    await client.request('git.include', { threadId: t.threadId, path: 'a.txt', version: a.version, include: false })
    await client.request('git.commit', { threadId: t.threadId, message: 'everything' })
    expect(git(t.path, 'show', 'HEAD:a.txt')).toContain('line 25 changed')
    expect((await changes({ threadId: t.threadId })).selection.state).toBe('untouched')
  })

  it('refuses a change of the selection while a turn runs, in the thread and in a project folder a thread works in', async () => {
    const t = await threadScope()
    writeFileSync(join(t.path, 'a.txt'), twoHunks())
    const a = fileOf(await changes({ threadId: t.threadId }), 'a.txt')
    const active = vi.spyOn(mms.orchestrator, 'isTurnActive').mockReturnValue(true)
    await expect(client.request('git.include', { threadId: t.threadId, path: 'a.txt', version: a.version, include: false })).rejects.toMatchObject({ code: 'thread_busy' })
    await expect(client.request('git.commit', { threadId: t.threadId, message: 'x', selection: { mode: 'chosen', token: 'x' } })).rejects.toMatchObject({ code: 'thread_busy' })
    active.mockRestore()

    const project = mms.projects.openProject(f.repo)
    mms.threads.createThread('In the folder', project.id, undefined, { worktreeEnabled: false })
    writeFileSync(join(f.repo, 'a.txt'), twoHunks())
    const p = fileOf(await changes({ projectId: project.id }), 'a.txt')
    vi.spyOn(mms.orchestrator, 'isConversationHistoryBusy').mockReturnValue(true)
    await expect(client.request('git.include', { projectId: project.id, path: 'a.txt', version: p.version, include: false })).rejects.toMatchObject({ code: 'thread_busy' })
    await expect(client.request('git.include', { projectId: project.id, all: true, include: false })).rejects.toMatchObject({ code: 'thread_busy' })
    await expect(client.request('git.undoLastCommit', { projectId: project.id, expectedHead: git(f.repo, 'rev-parse', 'HEAD') })).rejects.toMatchObject({ code: 'thread_busy' })
    expect(git(f.repo, 'diff', '--cached', '--name-only')).toBe('')
  })
})
