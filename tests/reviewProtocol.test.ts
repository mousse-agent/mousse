import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { MousseMainService } from '../src/mms/MousseMainService'
import { MmsProtocolServer } from '../src/mms/protocol/server'
import { LocalMmsClient } from '../src/mms/protocol/client'
import { PROTOCOL_METHODS } from '../src/mms/protocol/types'
import { GUI_REQUIRED_METHODS } from '../src/main/mms/guiDaemonCompatibility'
import { ThreadActionService } from '../src/mms/actions/ThreadActionService'
import { ThreadWorkspaceManager } from '../src/mms/workspace/ThreadWorkspaceManager'
import type { ReviewFileResult, ReviewFilesResult } from '../src/shared/review'
import type { ChatMessage } from '../src/shared/types'
import { actionOptions, git, gitFoundationFixture } from './fixtures/gitFoundation'

describe('review.files and review.file through the daemon', () => {
  let f: ReturnType<typeof gitFoundationFixture>
  let mms: MousseMainService
  let server: MmsProtocolServer
  let client: LocalMmsClient
  let threadId: string
  let projectId: string
  let worktree: string
  const turnId = 'run:thread:abc%3Adef:ordinal:1'

  beforeEach(async () => {
    f = gitFoundationFixture()
    mms = await MousseMainService.create({ homeDir: f.home, headless: true, ownerKind: 'test' })
    await mms.start()
    const ownerToken = mms.getOwnerLease()!.owner.token
    server = new MmsProtocolServer({ mms, ownerToken, version: 'test' })
    const endpoint = await server.start()
    client = new LocalMmsClient({ homeDir: f.home, endpoint, ownerToken, clientType: 'gui' })
    await client.connect()
    const project = mms.projects.openProject(f.repo)
    projectId = project.id
    threadId = mms.threads.createThread('Review fixture', project.id).id
    const directory = mms.threads.getThreadDir(threadId)
    worktree = (await new ThreadWorkspaceManager(directory).provision(threadId, 'main', f.repo)).worktreePath
    await new ThreadActionService(directory).runCheckpointedAction({ ...actionOptions(worktree, turnId), threadId }, () => {
      writeFileSync(join(worktree, 'value.txt'), 'turn one\n'); writeFileSync(join(worktree, 'added.txt'), 'new\n')
    })
  }, 30_000)
  afterEach(async () => {
    await client?.close()
    await server?.stop()
    await mms?.stop()
    f?.dispose()
  })

  it('is part of the protocol and required by the GUI', () => {
    for (const method of ['review.files', 'review.file']) {
      expect(PROTOCOL_METHODS).toContain(method)
      expect(GUI_REQUIRED_METHODS).toContain(method)
    }
  })

  it('lists a turn and the thread, and reads one file of the turn', async () => {
    const turn = await client.request<ReviewFilesResult>('review.files', { threadId, scope: { kind: 'turn', turnId } })
    expect(turn.root).toBe(worktree)
    expect(turn.files.map((file) => [file.path, file.status])).toEqual([['added.txt', 'added'], ['value.txt', 'modified']])
    const thread = await client.request<ReviewFilesResult>('review.files', { threadId, scope: { kind: 'thread' } })
    expect(thread.files.map((file) => file.path)).toEqual(['added.txt', 'value.txt'])
    const file = await client.request<ReviewFileResult>('review.file', { threadId, scope: { kind: 'turn', turnId }, path: 'value.txt' })
    expect(file).toMatchObject({ root: worktree, path: 'value.txt', original: { content: 'base\n' }, modified: { content: 'turn one\n' } })
  })

  it.each([
    { source: 'a recorded remote-tracking branch', shadowsRemote: false },
    { source: 'a local branch that shadows the remote', shadowsRemote: true }
  ])('reviews the turn after fast-forwarding $source', async ({ shadowsRemote }) => {
    const updateTurn = 'turn-with-fast-forward'
    const directory = mms.threads.getThreadDir(threadId)
    writeFileSync(join(worktree, 'value.txt'), 'base\n')
    rmSync(join(worktree, 'added.txt'))
    f.commit(f.repo, 'imported version\n')
    const upstream = f.commit(f.repo, 'imported only\n', 'upstream-only.txt')
    git(f.repo, 'update-ref', '--create-reflog', 'refs/remotes/origin/master', shadowsRemote ? f.baseSha : upstream)
    if (shadowsRemote) git(f.repo, 'update-ref', 'refs/heads/origin/master', upstream)
    const command = `"C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -Command 'git merge --ff-only origin/master'`
    const timestamp = new Date().toISOString()
    const { result: output, action } = await new ThreadActionService(directory).runCheckpointedAction(
      { ...actionOptions(worktree, updateTurn), threadId }, () => {
        const result = git(worktree, 'merge', '--ff-only', 'origin/master')
        f.commit(worktree, 'committed during the turn\n', 'committed.txt')
        writeFileSync(join(worktree, 'value.txt'), 'edited after importing\n')
        for (let file = 0; file < 99; file++) writeFileSync(join(worktree, `local-${file}.txt`), 'created during the turn\n')
        return result
      }
    )
    const scope = { kind: 'turn', turnId: updateTurn }
    const ask = () => client.request<ReviewFilesResult>('review.files', { threadId, scope })
    const before = await ask()
    expect(before.files.map((file) => file.path)).toContain('upstream-only.txt')

    const commandActivity = {
      id: 'fast-forward', callId: 'ff-call', kind: 'command' as const, toolName: 'shell',
      status: 'done' as const, startedAt: timestamp, command, output, exitCode: 0
    }
    const recordCommand = (cwd: string) => {
      const message: ChatMessage = {
        id: commandActivity.id, role: 'system', kind: 'mcp_tool_call', content: '', timestamp,
        turnId: updateTurn, actionId: action.id, activity: { ...commandActivity, cwd }
      }
      mms.orchestrator.replaceConversationState(threadId, [message], { version: 2, fidelity: 'native', activeStartIndex: 0, messages: [] })
    }
    recordCommand(f.repo)
    expect((await ask()).files.map((file) => file.path)).toContain('upstream-only.txt')

    recordCommand(worktree)
    const turn = await ask()
    if (shadowsRemote) {
      expect(turn.files).toHaveLength(102)
      expect(turn.files.map((file) => file.path)).toContain('upstream-only.txt')
      return
    }
    expect(turn.files).toHaveLength(101)
    expect(turn.files.map((file) => file.path)).toEqual(expect.arrayContaining(['value.txt', 'committed.txt']))
    expect(turn.files.map((file) => file.path)).not.toContain('upstream-only.txt')
    const file = await client.request<ReviewFileResult>('review.file', { threadId, scope, path: 'value.txt' })
    expect(file).toMatchObject({ original: { content: 'imported version\n' }, modified: { content: 'edited after importing\n' } })
    const actions = new ThreadActionService(directory)
    expect(actions.get(action.id)).toMatchObject({ startSha: action.startSha, endSha: action.endSha })
    // If end capture failed, the recorded action keeps its initial snapshot even when HEAD moved.
    actions.replace(actions.list().map((item) => item.id === action.id ? { ...item, endSha: item.startSha } : item))
    expect((await ask()).files).toEqual([])
  }, 30_000)

  it('lists the working tree by thread or project, staged and unstaged apart', async () => {
    writeFileSync(join(worktree, 'value.txt'), 'turn one then edited\n')
    const unstaged = await client.request<ReviewFilesResult>('review.files', { threadId, scope: { kind: 'worktree' } })
    // The turn's own changes are uncommitted too: a turn is recorded as a snapshot, not committed on the branch.
    expect(unstaged.files.map((file) => file.path)).toEqual(['added.txt', 'value.txt'])
    const staged = await client.request<ReviewFilesResult>('review.files', { threadId, scope: { kind: 'worktree', staged: true } })
    expect(staged.files).toEqual([])
    const byProject = await client.request<ReviewFilesResult>('review.files', { projectId, scope: { kind: 'worktree' } })
    expect(byProject.root).toBe(f.repo)
    expect(byProject.files).toEqual([])
  })

  it('says so when the project folder is not a Git repository', async () => {
    const plain = join(f.root, 'plain-folder')
    mkdirSync(plain)
    const project = mms.projects.openProject(plain)
    const result = await client.request<ReviewFilesResult>('review.files', { projectId: project.id, scope: { kind: 'worktree' } })
    expect(result).toMatchObject({ files: [], unavailable: 'Not a Git repository.' })
    await expect(client.request('review.file', { projectId: project.id, scope: { kind: 'worktree' }, path: 'a.txt' })).rejects.toThrow(/Not a Git repository/)
  })

  it('answers a turn that was never checkpointed with a reason instead of an error', async () => {
    const result = await client.request<ReviewFilesResult>('review.files', { threadId, scope: { kind: 'turn', turnId: 'missing' } })
    expect(result).toMatchObject({ files: [], unavailable: 'This turn was not checkpointed' })
    await expect(client.request('review.file', { threadId, scope: { kind: 'turn', turnId: 'missing' }, path: 'value.txt' })).rejects.toThrow(/not checkpointed/)
  })

  it('rejects an unknown scope, a path outside the root and a project id for a turn', async () => {
    await expect(client.request('review.files', { threadId, scope: { kind: 'bogus' } })).rejects.toThrow()
    await expect(client.request('review.files', { threadId })).rejects.toThrow()
    await expect(client.request('review.files', { projectId, scope: { kind: 'turn', turnId } })).rejects.toThrow()
    await expect(client.request('review.file', { threadId, scope: { kind: 'thread' }, path: '../outside.txt' })).rejects.toThrow()
    await expect(client.request('review.file', { threadId, scope: { kind: 'thread' }, path: 'value.txt', oldPath: '../../outside.txt' })).rejects.toThrow()
  })
})
