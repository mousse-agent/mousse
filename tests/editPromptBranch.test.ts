/**
 * Editing a prompt is a conversation branch that starts before its turn (`actions.fork` with `at: 'start'`): the files
 * and conversation from before that turn, made active, and the edited prompt sent there. The branch the turn ran on and
 * every edit of the same turn are its versions, which `actions.list` names for the prompt the conversation shows.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ThreadActionService } from '../src/mms/actions/ThreadActionService'
import { ThreadWorkspaceManager } from '../src/mms/workspace/ThreadWorkspaceManager'
import { MousseMainService } from '../src/mms/MousseMainService'
import { dispatchMethod } from '../src/mms/protocol/handlers'
import { WorkspaceResolver } from '../src/mms/workspace/WorkspaceResolver'
import { ensureSnapshotWorkspaceAsync } from '../src/mms/workspace/SnapshotWorkspace'
import type { ConversationBranch } from '../src/shared/threadActions'
import { actionOptions, gitFoundationFixture } from './fixtures/gitFoundation'

describe('editing a prompt through the daemon', { timeout: 60_000 }, () => {
  let f: ReturnType<typeof gitFoundationFixture>
  let mms: MousseMainService
  beforeEach(async () => {
    f = gitFoundationFixture()
    mms = await MousseMainService.create({ homeDir: f.home, headless: true, ownerKind: 'test' })
    await mms.start()
  })
  afterEach(async () => { vi.restoreAllMocks(); await mms.stop(); f.dispose() })

  /** A thread with two recorded turns: the first writes `first.txt`, the second `second.txt`. */
  const twoTurns = async (project = f.repo) => {
    const thread = mms.threads.createThread('Edit', mms.projects.openProject(project).id)
    const directory = mms.threads.getThreadDir(thread.id)
    // A folder without Git records into a hidden snapshot store, made as a turn there makes it.
    const cwd = project === f.repo ? (await new WorkspaceResolver(directory, thread.id, project).resolve('agent')).workspacePath!
      : (await ensureSnapshotWorkspaceAsync({ threadDirectory: directory, threadId: thread.id, workTree: project, projectId: thread.projectId! })).record.workTree
    const actions = new ThreadActionService(directory)
    const record = async (turnId: string, start: number, file: string, conversationBranchId = 'main') => (await actions.runCheckpointedAction({
      ...actionOptions(cwd, turnId), threadId: thread.id, conversationBranchId, presentationMessageStart: start, presentationMessageEnd: start + 2,
      nativeContextStartBoundary: { messageIndex: start, compactionGeneration: 0, fidelity: 'exact', safeBoundaryProof: 'test' },
      nativeContextBoundary: { messageIndex: start + 2, compactionGeneration: 0, fidelity: 'exact', safeBoundaryProof: 'test' }
    }, () => writeFileSync(join(cwd, file), `${turnId}\n`))).action
    const first = await record('t1', 0, 'first.txt')
    const second = await record('t2', 2, 'second.txt')
    const call = (method: string, params: Record<string, unknown> = {}) => dispatchMethod({ mms, globalSequence: () => 0 }, method, { threadId: thread.id, ...params })
    return { thread, cwd, first, second, record, call }
  }

  it('turns on an edited version never write over the files an inactive branch owns', async () => {
    const { cwd, first, record, call } = await twoTurns()
    // B owns its files: a branch after the first turn, switched to by a file switch, with a turn of its own.
    const { branch: b } = await call('actions.fork', { actionId: first.id }) as { branch: ConversationBranch }
    await call('actions.activateBranch', { conversationBranchId: b.id })
    expect(existsSync(join(cwd, 'second.txt'))).toBe(false)
    const own = await record('b1', 2, 'b.txt', b.id)
    // Edit B's prompt and run the edited version, which writes a file of its own.
    const { branch: e } = await call('actions.fork', { actionId: own.id, at: 'start', activate: true }) as { branch: ConversationBranch }
    await record('e1', 2, 'edited.txt', e.id)
    // Back on Main (conversation only: the files stay), then a file switch to B brings back B's own files.
    await call('actions.activateBranch', { conversationBranchId: 'main' })
    expect(existsSync(join(cwd, 'edited.txt'))).toBe(true)
    await call('actions.activateBranch', { conversationBranchId: b.id })
    expect(existsSync(join(cwd, 'b.txt'))).toBe(true)
    expect(existsSync(join(cwd, 'edited.txt'))).toBe(false)
  })

  it('keeps edits a file switch brought along through a conversation-only round trip', async () => {
    const { thread, cwd, first, second, call } = await twoTurns()
    const { branch: e } = await call('actions.fork', { actionId: second.id, at: 'start', activate: true }) as { branch: ConversationBranch }
    await call('actions.activateBranch', { conversationBranchId: 'main' })
    const { branch: b } = await call('actions.fork', { actionId: first.id }) as { branch: ConversationBranch }
    writeFileSync(join(cwd, 'notes.txt'), 'my notes\n')
    await call('actions.activateBranch', { conversationBranchId: b.id })
    expect(readFileSync(join(cwd, 'notes.txt'), 'utf8')).toBe('my notes\n')
    // B → E → B changes the conversation only; the notes still travel with the next file switch.
    await call('actions.activateBranch', { conversationBranchId: e.id })
    await call('actions.activateBranch', { conversationBranchId: b.id })
    await call('actions.activateBranch', { conversationBranchId: 'main' })
    expect(readFileSync(join(cwd, 'notes.txt'), 'utf8')).toBe('my notes\n')
    expect(new ThreadWorkspaceManager(mms.threads.getThreadDir(thread.id)).load()!.conversationBranchId).toBe('main')
  })
})
