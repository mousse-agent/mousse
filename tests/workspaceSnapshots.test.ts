import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ChangeReceiptService } from '../src/mms/actions/ChangeReceiptService'
import { CodeRevertService } from '../src/mms/actions/CodeRevertService'
import { PublishService } from '../src/mms/actions/PublishService'
import { ThreadActionService } from '../src/mms/actions/ThreadActionService'
import { UndoService } from '../src/mms/actions/UndoService'
import { publishedRef, restoreChangeAsync, takeSnapshotAsync, worktreeTreeAsync } from '../src/mms/actions/snapshots'
import { cancelPendingIntegrations } from '../src/mms/agents/ChildAgentIntegrationService'
import { buildSubagentResultReport, formatSubagentResultReport } from '../src/mms/agents/subagentResultReport'
import { ThreadJournal } from '../src/mms/data/ThreadJournal'
import { ThreadWorkspaceManager } from '../src/mms/workspace/ThreadWorkspaceManager'
import { acquireWorkspaceMutationLease, provisionOwnedAgentWorkspace, resolveOwnedThreadWorkspace } from '../src/mms/workspace/WorkflowWorkspace'
import type { ThreadAction } from '../src/shared/threadActions'
import { actionOptions, git, gitFoundationFixture, SETTLE_MS } from './fixtures/gitFoundation'
import { pressed } from './support/userRequest'

let f: ReturnType<typeof gitFoundationFixture>
let cwd: string
/** The thread's own branch: a temporary `mousse/<random id>` name. */
let own: string
let actions: ThreadActionService
beforeEach(async () => {
  f = gitFoundationFixture()
  const made = await new ThreadWorkspaceManager(f.thread).provision('task', 'main', f.repo)
  cwd = made.worktreePath; own = made.branch
  actions = new ThreadActionService(f.thread)
})
afterEach(() => { vi.restoreAllMocks(); return f.settle() }, SETTLE_MS)

const write = (path: string, value: string) => writeFileSync(join(cwd, path), value)
const turn = (id: string, mutate: () => void, start = 0) =>
  actions.runCheckpointedAction({ ...actionOptions(cwd, id), presentationMessageStart: start, presentationMessageEnd: start + 2 }, mutate)
const branches = () => git(cwd, 'for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads')
const noPending = () => new ChangeReceiptService(f.thread).assertNoPendingOperation()

describe('turns are recorded as private snapshots', () => {
  it('a checkpoint makes no commit on any branch and leaves HEAD, the files and the real index as they were, partial staging included', async () => {
    // A file staged and then edited again (so the index and the files disagree), plus a new staged file.
    write('value.txt', 'staged\n'); git(cwd, 'add', 'value.txt'); write('value.txt', 'staged\nthen edited\n')
    write('new.txt', 'new\n'); git(cwd, 'add', 'new.txt')
    const head = git(cwd, 'rev-parse', 'HEAD')
    const refs = branches()
    const index = git(cwd, 'ls-files', '--stage')
    const cached = git(cwd, 'diff', '--cached', '--binary')

    const { action } = await turn('turn', () => write('agent.txt', 'agent\n'))
    expect(action.commits).toEqual([])
    expect(action.git).toMatchObject({ headBefore: head, headAfter: head, rewroteHistory: false, branchBefore: own, branchAfter: own })
    expect(git(cwd, 'rev-parse', 'HEAD')).toBe(head)
    expect(branches()).toBe(refs)
    expect(git(cwd, 'ls-files', '--stage')).toBe(index)
    expect(git(cwd, 'diff', '--cached', '--binary')).toBe(cached)
    expect(git(cwd, 'status', '--porcelain', '--untracked-files=all')).toBe('A  new.txt\nMM value.txt\n?? agent.txt')
    // The snapshot has all of it, and its parent is HEAD, so it is reachable from no branch.
    expect(git(cwd, 'show', `${action.endSha}:value.txt`)).toBe('staged\nthen edited')
    expect(git(cwd, 'show', `${action.endSha}:agent.txt`)).toBe('agent')
    expect(git(cwd, 'rev-parse', `${action.endSha}^^`)).toBe(head)
    expect(git(cwd, 'branch', '--contains', action.endSha)).toBe('')
    expect(git(cwd, 'log', '-1', '--format=%B', action.endSha)).toMatch(/^mousse snapshot: .*\n\nMousse-Thread: task\nMousse-Operation: .*\nMousse-Head: .*\nMousse-Branch: mousse\/[0-9a-f]{8}\nMousse-Bytes: exact$/)
  })

  it('pins the latest snapshot under the thread ref and keeps exactly the receipt’s before and after refs', async () => {
    const { action } = await turn('turn', () => write('agent.txt', 'agent\n'))
    const metadata = new ThreadWorkspaceManager(f.thread).load()!
    expect(git(cwd, 'rev-parse', metadata.retainedRef)).toBe(action.endSha)
    expect(metadata.snapshotSha).toBe(action.endSha)
    expect(metadata.branch).toBe(own)
    const receipt = new ChangeReceiptService(f.thread).list().find((item) => item.id === action.receiptId)!
    expect(receipt.retainedRefs).toEqual([`refs/mousse/changes/${receipt.id}/before`, `refs/mousse/changes/${receipt.id}/after`])
    expect(git(cwd, 'rev-parse', receipt.retainedRefs[0])).toBe(action.startSha)
    expect(git(cwd, 'rev-parse', receipt.retainedRefs[1])).toBe(action.endSha)
    expect(receipt.git).toMatchObject({ rewroteHistory: false })
  })

  it('rebuilds its private index when it is missing or corrupt', async () => {
    write('a.txt', 'a\n')
    const first = (await takeSnapshotAsync(cwd, { reason: 'first' }))
    const index = join(git(cwd, 'rev-parse', '--absolute-git-dir'), 'mousse', 'snapshot-index')
    expect(existsSync(index)).toBe(true)
    writeFileSync(index, 'not an index')
    write('b.txt', 'b\n')
    const second = (await takeSnapshotAsync(cwd, { reason: 'second' }))
    expect(git(cwd, 'ls-tree', '--name-only', second.sha).split('\n')).toEqual(expect.arrayContaining(['a.txt', 'b.txt']))
    expect(second.sha).not.toBe(first.sha)
  })

  it('follows the files HEAD tracks on every snapshot: an ignored file force-added and committed later is in it', async () => {
    write('.gitignore', '*.local\n'); git(cwd, 'add', '.gitignore'); git(cwd, 'commit', '-qm', 'ignore')
    write('settings.local', 'one\n')
    // The private index exists before the file is tracked, so seeding it from HEAD alone would never see the file.
    const before = (await takeSnapshotAsync(cwd, { reason: 'before' }))
    expect(git(cwd, 'ls-tree', '--name-only', before.sha)).not.toMatch(/settings\.local/)
    git(cwd, 'add', '-f', 'settings.local')
    const index = git(cwd, 'ls-files', '--stage')
    // Staged but not committed: the real index tracks it.
    expect(git(cwd, 'show', `${(await takeSnapshotAsync(cwd, { reason: 'staged' })).sha}:settings.local`)).toBe('one')
    git(cwd, 'commit', '-qm', 'track the local settings')
    write('settings.local', 'two\n')
    const after = (await takeSnapshotAsync(cwd, { reason: 'after' }))
    expect(git(cwd, 'show', `${after.sha}:settings.local`)).toBe('two')
    expect(git(cwd, 'ls-files', '--stage')).toBe(index)
    // Untracked again by HEAD and the real index: an ignored file leaves the snapshot.
    git(cwd, 'rm', '-q', '--cached', 'settings.local'); git(cwd, 'commit', '-qm', 'untrack')
    expect(git(cwd, 'ls-tree', '--name-only', (await takeSnapshotAsync(cwd, { reason: 'untracked' })).sha)).not.toMatch(/settings\.local/)
    expect(f.read(cwd, 'settings.local')).toBe('two\n')
  })

  it('records a turn in a project whose .gitignore lists .mousse/ while that folder exists, and Undo takes the turn back', async () => {
    // Git refuses the snapshot's own exclusion of `.mousse` when the project ignores it too, as the Mousse repository does.
    write('.gitignore', '.mousse/\n'); git(cwd, 'add', '.gitignore'); git(cwd, 'commit', '-qm', 'ignore .mousse')
    mkdirSync(join(cwd, '.mousse'), { recursive: true }); write('.mousse/state.json', '{}\n')
    const { action } = await turn('turn', () => write('agent.txt', 'agent\n'))
    expect(action.state).toBe('completed')
    expect(action.git?.coverageGaps ?? []).toEqual([])
    expect(action.changedPaths.map((item) => item.path)).toEqual(['agent.txt'])
    expect(git(cwd, 'show', `${action.endSha}:agent.txt`)).toBe('agent')
    expect(git(cwd, 'ls-tree', '-r', '--name-only', action.endSha!)).not.toMatch(/\.mousse/)
    noPending()
    await pressed('Undo', () => new UndoService(f.thread).undoLatest('main', cwd))
    expect(existsSync(join(cwd, 'agent.txt'))).toBe(false)
    expect(f.read(cwd, '.mousse/state.json')).toBe('{}\n')
  })
})

describe('an agent that does its own Git work', () => {
  it('can switch branches mid-turn: the turn completes, the next turn starts, and Undo restores the files', async () => {
    const head = git(cwd, 'rev-parse', 'HEAD')
    const { action } = await turn('turn', () => {
      git(cwd, 'switch', '-q', '-c', 'issue-1-task')
      write('feature.txt', 'feature\n'); git(cwd, 'add', 'feature.txt'); git(cwd, 'commit', '-qm', 'feature')
      write('draft.txt', 'uncommitted\n')
    })
    const committed = git(cwd, 'rev-parse', 'HEAD')
    expect(action.state).toBe('completed')
    expect(action.git).toMatchObject({ branchBefore: own, branchAfter: 'issue-1-task', headBefore: head, headAfter: committed, rewroteHistory: false })
    expect(action.commits).toEqual([committed])
    expect(action.changedPaths.map((item) => item.path).sort()).toEqual(['draft.txt', 'feature.txt'])
    expect((await new ThreadWorkspaceManager(f.thread).verify()).lifecycle).toBe('ready')
    noPending()

    // The next turn starts on the agent's branch without recovery.
    await turn('next', () => write('next.txt', 'next\n'), 2)
    await pressed('Undo', () => new UndoService(f.thread).undoLatest('main', cwd))
    expect(existsSync(join(cwd, 'next.txt'))).toBe(false)
    expect(existsSync(join(cwd, 'feature.txt'))).toBe(true)
  })

  it.each([['detaches HEAD', ['switch', '-q', '--detach']], ['switches to a branch of its own', ['switch', '-q', '-c', 'agent/own']]])('when the agent %s, a workflow write script and an isolated workflow agent still run', async (_name, command) => {
    const owner = {
      profileId: 'profile',
      projects: { getProject: (id: string) => id === 'project' ? { id, path: f.repo } : undefined },
      threads: { getThread: (id: string) => id === 'task' ? { id, projectId: 'project' } : undefined, getThreadDir: () => f.thread }
    }
    const context = { profileId: 'profile', projectId: 'project', threadId: 'task' }
    const workspace = await resolveOwnedThreadWorkspace(owner as never, context)
    git(cwd, ...(command as string[]))
    // Resolved before the switch, admitted after it.
    const writer = await acquireWorkspaceMutationLease(owner as never, context, workspace, new AbortController().signal)
    write('from-script.txt', 'script\n')
    expect((await writer.complete('completed')).writeSha).toBeTruthy()
    writer.release()
    // An isolated agent spawn admits the writer the same way, and a second resolve of the same agent reuses its worktree after it switches too.
    const roots = { registrationRoot: join(f.root, 'registrations'), scratchRoot: join(f.root, 'scratch') }
    const agent = await provisionOwnedAgentWorkspace({ owner: owner as never, context, idempotencyKey: 'step-1', isolated: true, ...roots })
    git(agent.worktreePath, ...(command as string[]).map((part) => part === 'agent/own' ? 'agent/worker-own' : part))
    const again = await provisionOwnedAgentWorkspace({ owner: owner as never, context, idempotencyKey: 'step-1', isolated: true, ...roots })
    expect(again.worktreePath).toBe(agent.worktreePath)
  })

  it('can create a repository with no commit inside the worktree: the turn is recorded without it and nothing locks', async () => {
    const tool = join(cwd, 'tool')
    const { action } = await turn('turn', () => {
      write('kept.txt', 'kept\n')
      mkdirSync(tool); git(tool, 'init', '-q'); writeFileSync(join(tool, 'x.txt'), 'x\n')
    })
    expect(action.state).toBe('completed')
    expect(action.changedPaths.map((item) => item.path)).toEqual(['kept.txt'])
    expect(git(cwd, 'ls-tree', '--name-only', action.endSha).split('\n')).not.toContain('tool')
    // Left out, and said so: the turn record names what the snapshot does not hold.
    expect(action.git?.coverageGaps).toEqual([{ path: 'tool', reason: 'nested repository with no commits' }])
    expect(new ChangeReceiptService(f.thread).list().find((item) => item.id === action.receiptId)?.notCovered).toBe('Not covered: tool (nested repository with no commits).')
    expect((await new ThreadWorkspaceManager(f.thread).verify()).lifecycle).toBe('ready')
    noPending()

    // Once it has a commit it is recorded as a link to that commit, like any nested repository.
    const { action: next } = await turn('next', () => {
      git(tool, 'add', 'x.txt'); git(tool, '-c', 'user.name=Agent', '-c', 'user.email=agent@example.test', 'commit', '-qm', 'x')
    }, 2)
    expect(git(cwd, 'ls-tree', next.endSha, 'tool')).toMatch(/^160000 commit /)
  })

  it('can reset or rewrite history: the turn is recorded as it is and says history was rewritten', async () => {
    // The agent's earlier commit is the thread's HEAD when the turn starts.
    write('earlier.txt', 'earlier\n'); git(cwd, 'add', 'earlier.txt'); git(cwd, 'commit', '-qm', 'earlier')
    const before = git(cwd, 'rev-parse', 'HEAD')
    const { action } = await turn('turn', () => {
      git(cwd, 'reset', '--hard', '-q', 'HEAD~1')
      write('after-reset.txt', 'x\n')
    })
    expect(action.state).toBe('completed')
    expect(action.git).toMatchObject({ headBefore: before, headAfter: f.baseSha, rewroteHistory: true })
    expect(action.commits).toEqual([])
    expect(action.changedPaths.map((item) => item.path).sort()).toEqual(['after-reset.txt', 'earlier.txt'])
    noPending()
    const undone = await pressed('Undo', () => new UndoService(f.thread).undoLatest('main', cwd))
    expect(undone.notice).toBe(`Undo restored files only. This turn rewrote the history of ${own} (a reset or rebase); Undo leaves that history as it is.`)
    expect(git(cwd, 'rev-parse', 'HEAD')).toBe(f.baseSha)
    expect(existsSync(join(cwd, 'after-reset.txt'))).toBe(false)
    expect(existsSync(join(cwd, 'earlier.txt'))).toBe(true)
  })

  it('can commit and push: Undo restores the files, leaves HEAD alone and says the commits were already pushed', async () => {
    const remote = join(f.root, 'remote.git')
    git(f.root, 'init', '-q', '--bare', remote)
    git(cwd, 'remote', 'add', 'origin', remote)
    const { action } = await turn('turn', () => {
      write('pushed.txt', 'pushed\n'); git(cwd, 'add', 'pushed.txt'); git(cwd, 'commit', '-qm', 'pushed')
      git(cwd, 'push', '-q', 'origin', 'HEAD:refs/heads/feature')
    })
    const head = git(cwd, 'rev-parse', 'HEAD')
    expect(action.commits).toEqual([head])

    const undone = await pressed('Undo', () => new UndoService(f.thread).undoLatest('main', cwd))
    expect(existsSync(join(cwd, 'pushed.txt'))).toBe(false)
    expect(git(cwd, 'rev-parse', 'HEAD')).toBe(head)
    expect(undone.notice).toBe(`Undo restored files only. Commit ${head.slice(0, 7)} from this turn stays on ${own}, so Git now shows its changes as undone. This commit was already pushed to origin/feature.`)
    // The notice stays on the recorded action, where the app reads it.
    expect(actions.get(undone.id)?.notice).toBe(undone.notice)
  })
})

describe('changes made outside Mousse', () => {
  it('between turns are part of the next turn’s start: Undo of that turn leaves them', async () => {
    await turn('first', () => write('agent.txt', 'agent\n'))
    write('notes.md', 'mine\n'); write('value.txt', 'my edit\n')
    const head = git(cwd, 'rev-parse', 'HEAD')
    const second = await turn('second', () => write('agent2.txt', 'agent\n'), 2)
    expect(actions.list().map((item) => item.turnId)).toEqual(['first', 'second'])
    expect(git(cwd, 'show', `${second.action.startSha}:value.txt`)).toBe('my edit')
    expect(second.action.changedPaths.map((item) => item.path)).toEqual(['agent2.txt'])
    expect(git(cwd, 'rev-parse', 'HEAD')).toBe(head)
    await pressed('Undo', () => new UndoService(f.thread).undoLatest('main', cwd))
    expect(existsSync(join(cwd, 'agent2.txt'))).toBe(false)
    expect([f.read(cwd, 'notes.md'), f.read(cwd)]).toEqual(['mine\n', 'my edit\n'])
  })

  it('switching branches or moving HEAD between turns is not a change of files and locks nothing', async () => {
    const { action } = await turn('first', () => write('agent.txt', 'agent\n'))
    git(cwd, 'switch', '-q', '-c', 'elsewhere')
    expect(await actions.snapshotStart({ threadId: 'task', workspacePath: cwd })).toEqual({ workspacePath: cwd, startSha: action.endSha })
    expect((await new ThreadWorkspaceManager(f.thread).verify()).lifecycle).toBe('ready')
  })
})

describe('Undo, Redo and revert by three-way merge', () => {
  it('Undo keeps later edits to other files and refuses overlapping ones, changing nothing', async () => {
    const { action } = await turn('turn', () => { write('agent.txt', 'agent\n'); write('value.txt', 'agent edit\n') })
    write('later.txt', 'later\n')
    await pressed('Undo', () => new UndoService(f.thread).undoLatest('main', cwd))
    expect(existsSync(join(cwd, 'later.txt'))).toBe(true)
    expect(existsSync(join(cwd, 'agent.txt'))).toBe(false)
    expect(actions.get(action.id)?.state).toBe('undone')
    await pressed('Redo', () => new UndoService(f.thread).undoLatest('main', cwd, undefined, undefined, undefined, 'redo'))

    // An edit inside the same file as the turn's change overlaps with it.
    write('value.txt', 'agent edit then mine\n')
    const before = git(cwd, 'status', '--porcelain', '--untracked-files=all')
    await expect(pressed('Undo', () => new UndoService(f.thread).undoLatest('main', cwd))).rejects.toMatchObject({ code: 'restore_conflict', details: { files: ['value.txt'] } })
    expect(git(cwd, 'status', '--porcelain', '--untracked-files=all')).toBe(before)
    expect(f.read(cwd)).toBe('agent edit then mine\n')
    noPending()
  })

  it.each(['finished', 'was finished by recovery'])('a file saved while Undo restored is not part of it: once Undo %s, Redo brings back the turn and leaves the file', async (how) => {
    await turn('turn', () => { write('agent.txt', 'agent\n'); write('value.txt', 'agent edit\n') })
    // Saved after Undo read the files and before it recorded its result.
    const append = ThreadJournal.prototype.append
    vi.spyOn(ThreadJournal.prototype, 'append').mockImplementation(function (this: ThreadJournal, record) {
      if (record.operationType === 'undo' && record.state === 'prepared') write('mine.txt', 'saved meanwhile\n')
      return append.call(this, record) as never
    })
    if (how !== 'finished') vi.spyOn(ChangeReceiptService.prototype, 'record').mockRejectedValueOnce(new Error('the process ended'))
    const undo = pressed('Undo', () => new UndoService(f.thread).undoLatest('main', cwd))
    if (how === 'finished') await undo
    else {
      await expect(undo).rejects.toThrow('the process ended')
      await new UndoService(f.thread).recoverPending(cwd, () => undefined)
    }
    vi.restoreAllMocks()
    expect(existsSync(join(cwd, 'agent.txt'))).toBe(false)
    expect(actions.latest('main')!.changedPaths.map((item) => item.path)).toEqual(['agent.txt', 'value.txt'])

    await pressed('Redo', () => new UndoService(f.thread).undoLatest('main', cwd, undefined, undefined, undefined, 'redo'))
    expect([f.read(cwd, 'agent.txt'), f.read(cwd)]).toEqual(['agent\n', 'agent edit\n'])
    expect(f.read(cwd, 'mine.txt')).toBe('saved meanwhile\n')
    noPending()
  })

  it('Undo keeps an ignored file it would overwrite, which no snapshot holds, under a retained ref and says so', async () => {
    write('secret', 'tracked\n'); git(cwd, 'add', 'secret'); git(cwd, 'commit', '-qm', 'secret')
    await turn('outside', () => undefined)
    const { action } = await turn('turn', () => { git(cwd, 'rm', '-q', 'secret'); write('.gitignore', 'secret\n'); git(cwd, 'add', '.gitignore'); git(cwd, 'commit', '-qm', 'stop tracking the secret') }, 2)
    // A new, ignored sole copy at the path the turn removed: no snapshot holds it.
    write('secret', 'only copy\n')
    expect(git(cwd, 'ls-tree', '--name-only', (await takeSnapshotAsync(cwd, { reason: 'check' })).sha)).not.toMatch(/^secret$/m)
    const undone = await pressed('Undo', () => new UndoService(f.thread).undoLatest('main', cwd))
    expect(f.read(cwd, 'secret')).toBe('tracked\n')
    expect(undone.notice).toMatch(/kept under refs\/mousse\/preserved\/\S+ for 30 days: secret/)
    const ref = undone.notice!.match(/(refs\/mousse\/preserved\/\S+?) for /)![1]!
    expect(git(cwd, 'show', `${ref}:secret`)).toBe('only copy')
    expect(action.state).toBe('completed')
  })

  it('reverting an older turn refuses on a conflict and changes nothing', async () => {
    const first = await turn('first', () => write('value.txt', 'one\n'))
    await turn('second', () => write('value.txt', 'two\n'), 2)
    const journal = new ThreadJournal(f.thread).list().length
    const receipts = new ChangeReceiptService(f.thread).list().length
    await expect(pressed('Revert', () => new CodeRevertService(f.thread).revertCode(first.action.id, cwd))).rejects.toMatchObject({ code: 'restore_conflict', details: { files: ['value.txt'] } })
    expect(f.read(cwd)).toBe('two\n')
    expect(actions.list().filter((item) => item.state === 'completed')).toHaveLength(2)
    expect(new ChangeReceiptService(f.thread).list()).toHaveLength(receipts)
    expect(new ThreadJournal(f.thread).list().filter((entry) => entry.operationType === 'code-revert')).toEqual([])
    expect(new ThreadJournal(f.thread).list().length).toBeGreaterThanOrEqual(journal)
    noPending()
  })

  it('reverting an older turn takes back only its files and moves no commit', async () => {
    const first = await turn('first', () => write('first.txt', 'first\n'))
    await turn('second', () => write('second.txt', 'second\n'), 2)
    const head = git(cwd, 'rev-parse', 'HEAD')
    const reverted = await pressed('Revert', () => new CodeRevertService(f.thread).revertCode(first.action.id, cwd))
    expect(existsSync(join(cwd, 'first.txt'))).toBe(false)
    expect(existsSync(join(cwd, 'second.txt'))).toBe(true)
    expect(reverted).toMatchObject({ commits: [], changedPaths: [expect.objectContaining({ path: 'first.txt' })] })
    expect(git(cwd, 'rev-parse', 'HEAD')).toBe(head)
  })

  it('restoreChange never touches the real index, even for a file the user staged', async () => {
    const { action } = await turn('turn', () => write('value.txt', 'agent\n'))
    git(cwd, 'add', 'value.txt')
    const cached = git(cwd, 'diff', '--cached', '--binary')
    const ours = (await takeSnapshotAsync(cwd, { reason: 'ours' }))
    const result = (await restoreChangeAsync(cwd, { reason: 'undo', base: action.endSha, ours: ours.sha, theirs: action.startSha }))
    expect('snapshot' in result).toBe(true)
    expect(f.read(cwd)).toBe('base\n')
    // The index still holds the staged agent version: the files and the index now disagree, as they would after any edit.
    expect(git(cwd, 'diff', '--cached', '--binary')).toBe(cached)
  })

  it('works in a thread with no workspace metadata, such as a plain checkout', async () => {
    const other = gitFoundationFixture()
    try {
      const service = new ThreadActionService(other.thread)
      const { action } = await service.runCheckpointedAction(actionOptions(other.repo), () => writeFileSync(join(other.repo, 'x.txt'), 'x\n'))
      expect(action.startSha).not.toBe(action.endSha)
      await pressed('Undo', () => new UndoService(other.thread).undoLatest('main', other.repo))
      expect(existsSync(join(other.repo, 'x.txt'))).toBe(false)
      expect(git(other.repo, 'log', '--format=%s')).toBe('base')
    } finally { other.dispose() }
  })
})

describe('recovery', () => {
  /** What the version before snapshots left in the journal when the checkpoint refused a switched branch. */
  function legacyLock(error: string, extra: Record<string, unknown> = {}): ThreadAction {
    const startSha = git(cwd, 'rev-parse', 'HEAD')
    const action: ThreadAction = {
      id: 'legacy-action', turnId: 'legacy-turn', conversationBranchId: 'main', actor: { kind: 'main' },
      presentationMessageStart: 0, presentationMessageEnd: 2, conversationBoundary: { headEntryId: 'msg-2' },
      startSha, endSha: startSha, commits: [], childIntegrations: [], changedPaths: [], externalEffects: [],
      reversible: true, state: 'running', createdAt: new Date().toISOString()
    }
    actions.replace([action])
    const journal = new ThreadJournal(f.thread)
    journal.append({ operationId: action.id, operationType: 'action-checkpoint', state: 'running', expectedPreState: { startSha, actionId: action.id }, details: { action } })
    journal.append({ operationId: action.id, operationType: 'action-checkpoint', state: 'recovery_required', details: { actionId: action.id, startSha, error, ...extra } })
    return action
  }

  it.each([
    ['branch changed', 'Error: Workspace branch changed during execution; recovery is required.'],
    ['history diverged', 'Error: Workspace history diverged during execution; recovery is required.']
  ])('a thread locked by the old %s check recovers and unlocks', async (_name, error) => {
    const legacy = legacyLock(error)
    // The agent had switched branches, committed and left more files, which is what locked the thread.
    git(cwd, 'switch', '-q', '-c', 'agent-branch'); write('done.txt', 'done\n'); git(cwd, 'add', 'done.txt'); git(cwd, 'commit', '-qm', 'done'); write('wip.txt', 'wip\n')
    expect(() => actions.beginTurn(actionOptions(cwd, 'blocked'), legacy.startSha)).toThrow(/Workspace recovery required/)

    await actions.recoverPending(cwd)
    noPending()
    const recovered = actions.get(legacy.id)!
    expect(recovered.state).toBe('stopped')
    expect(recovered.startSha).toBe(legacy.startSha)
    expect(git(cwd, 'show', `${recovered.endSha}:wip.txt`)).toBe('wip')
    expect(recovered.changedPaths.map((item) => item.path).sort()).toEqual(['done.txt', 'wip.txt'])
    expect(recovered.commits).toHaveLength(1)
    expect(recovered.git).toMatchObject({ branchAfter: 'agent-branch', rewroteHistory: false })
    expect(git(cwd, 'branch', '--show-current')).toBe('agent-branch')
    // The thread works again.
    await turn('after', () => write('after.txt', 'x\n'), 2)
  })

  it('a locked thread whose old user commit landed with files still changed recovers the same way', async () => {
    const legacy = legacyLock('Interrupted commit needs recovery: it landed and the workspace still has uncommitted changes.', { actionState: 'completed', failurePolicy: 'record' })
    write('value.txt', 'hook rewrote this\n'); git(cwd, 'commit', '-qam', 'user commit'); write('left.txt', 'left\n')
    await actions.recoverPending(cwd)
    noPending()
    expect(actions.get(legacy.id)).toMatchObject({ state: 'completed' })
    expect(actions.get(legacy.id)!.commits).toHaveLength(1)
  })

  it('a turn whose start cannot be snapshotted is recorded from its end: nothing is attributed to it and Undo restores no files', async () => {
    await turn('first', () => write('first.txt', 'first\n'))
    write('outside.txt', 'written before the turn\n')
    const blocker = join(git(cwd, 'rev-parse', '--absolute-git-dir'), 'mousse')
    rmSync(blocker, { recursive: true, force: true }); writeFileSync(blocker, 'in the way\n')
    // Admission cannot snapshot; during the turn the way clears and the agent writes, so the end snapshot succeeds.
    const { action } = await turn('blind', () => { rmSync(blocker); write('agent.txt', 'agent\n') }, 2)
    expect(action.startSha).toBe(action.endSha)
    expect(action.changedPaths).toEqual([])
    expect(action.git?.coverageGaps?.[0]).toEqual({ path: '.', reason: expect.stringMatching(/^start of turn not captured: .*EEXIST/) })
    expect(new ChangeReceiptService(f.thread).list().find((item) => item.id === action.receiptId)?.notCovered).toMatch(/^Not covered: \. \(start of turn not captured/)
    // Undo rewinds the turn but has no files of it to restore: neither the outside file nor the agent's goes.
    const undone = await pressed('Undo', () => new UndoService(f.thread).undoLatest('main', cwd))
    expect(undone.notice).toMatch(/start of turn not captured/)
    expect(f.read(cwd, 'outside.txt')).toBe('written before the turn\n')
    expect(f.read(cwd, 'agent.txt')).toBe('agent\n')
    // The next turn's start is captured again.
    expect((await turn('next', () => write('next.txt', 'next\n'), 4)).action.uncapturedStart).toBeUndefined()
  })

  it('a turn that cannot record its end is not offered for Undo, and its changes are never the next turn’s', async () => {
    const blocker = join(git(cwd, 'rev-parse', '--absolute-git-dir'), 'mousse')
    const { action } = await turn('unrecorded', () => {
      write('agent.txt', 'agent\n')
      rmSync(blocker, { recursive: true, force: true }); writeFileSync(blocker, 'in the way\n')
    })
    expect(action.git?.coverageGaps?.[0]?.reason).toMatch(/no snapshot could be taken/)
    expect(action.reversible).toBe(false)
    rmSync(blocker)
    const next = await turn('next', () => write('next.txt', 'next\n'), 2)
    expect(next.action.changedPaths.map((item) => item.path)).toEqual(['next.txt'])
    await pressed('Undo', () => new UndoService(f.thread).undoLatest('main', cwd))
    expect(existsSync(join(cwd, 'next.txt'))).toBe(false)
    expect(f.read(cwd, 'agent.txt')).toBe('agent\n')
  })

  it('a nested repository with a commit is recorded by its commit, and changes inside it are reported as not covered', async () => {
    const nested = join(cwd, 'vendor', 'x')
    mkdirSync(nested, { recursive: true }); git(nested, 'init', '-q'); git(nested, 'config', 'user.email', 'n@example.test'); git(nested, 'config', 'user.name', 'N')
    writeFileSync(join(nested, 'lib.txt'), 'one\n'); git(nested, 'add', '.'); git(nested, 'commit', '-qm', 'lib')
    // Clean: its commit holds all of it, so nothing is reported.
    const clean = await turn('clean', () => write('a.txt', 'a\n'))
    expect(git(cwd, 'ls-tree', clean.action.endSha, 'vendor/x')).toMatch(/^160000 commit /)
    expect(clean.action.git?.coverageGaps).toBeUndefined()
    // An uncommitted edit and an untracked file inside it are not in the snapshot, and the turn says so.
    const { action } = await turn('dirty', () => { writeFileSync(join(nested, 'lib.txt'), 'two\n'); writeFileSync(join(nested, 'new.txt'), 'new\n') }, 2)
    expect(action.git?.coverageGaps).toEqual([{ path: 'vendor/x', reason: 'nested repository; only its commit is recorded' }])
    expect(new ChangeReceiptService(f.thread).list().find((item) => item.id === action.receiptId)?.notCovered).toBe('Not covered: vendor/x (nested repository; only its commit is recorded).')
  })

  /** An Undo that was interrupted after writing its intent, as `UndoService` writes it. */
  async function interruptedUndo(target: ThreadAction, applyFiles: boolean): Promise<string> {
    const operationId = 'interrupted-undo'
    const ours = (await takeSnapshotAsync(cwd, { reason: 'before undo', operationId }))
    const journal = new ThreadJournal(f.thread)
    let expectedTree = ''
    const restored = (await restoreChangeAsync(cwd, { reason: 'undo', operationId, base: target.endSha, ours: ours.sha, theirs: target.startSha }, (tree) => {
      expectedTree = tree
      journal.append({ operationId, operationType: 'undo', state: 'prepared', expectedPreState: { preUndoSha: ours.sha, actionId: target.id },
        details: { target, contextAction: target, kind: 'undo', compensationId: 'compensation-1', restoreContext: false, ours: ours.sha, expectedTree } })
      actions.replace(actions.list().map((item) => item.id === target.id ? { ...item, state: 'undoing' as const } : item))
    }))
    if (!applyFiles) {
      // The crash came before the files changed: put them back as they were.
      expect('snapshot' in restored).toBe(true)
      await restoreChangeAsync(cwd, { reason: 'undo the undo', base: (restored as { snapshot: { sha: string } }).snapshot.sha, ours: (restored as { snapshot: { sha: string } }).snapshot.sha, theirs: ours.sha })
    }
    return expectedTree
  }

  it('an Undo that crashed after changing the files is recorded from the files, without being replayed', async () => {
    const { action } = await turn('turn', () => write('agent.txt', 'agent\n'))
    await interruptedUndo(action, true)
    expect(existsSync(join(cwd, 'agent.txt'))).toBe(false)
    await new UndoService(f.thread).recoverPending(cwd, () => undefined)
    noPending()
    expect(actions.get(action.id)).toMatchObject({ state: 'undone', compensationActionId: 'compensation-1' })
    const compensation = actions.get('compensation-1')!
    expect(compensation).toMatchObject({ actor: { kind: 'user' }, state: 'completed', commits: [] })
    expect(compensation.changedPaths.map((item) => item.path)).toEqual(['agent.txt'])
    expect((await worktreeTreeAsync(cwd))).toBe(git(cwd, 'rev-parse', `${action.startSha}^{tree}`))
  })

  it('an Undo that crashed before changing the files is cancelled and the turn stays undoable', async () => {
    const { action } = await turn('turn', () => write('agent.txt', 'agent\n'))
    await interruptedUndo(action, false)
    expect(existsSync(join(cwd, 'agent.txt'))).toBe(true)
    await new UndoService(f.thread).recoverPending(cwd, () => undefined)
    noPending()
    expect(actions.get(action.id)?.state).toBe('completed')
    await pressed('Undo', () => new UndoService(f.thread).undoLatest('main', cwd))
    expect(existsSync(join(cwd, 'agent.txt'))).toBe(false)
  })

  it('an Undo that crashed, with one restored file edited by the person before recovery, stays pending and keeps the edit', async () => {
    const { action } = await turn('turn', () => { write('agent.txt', 'agent\n'); write('second.txt', 'second\n') })
    await interruptedUndo(action, true)
    write('agent.txt', 'the person\'s file\n')
    await expect(new UndoService(f.thread).recoverPending(cwd, () => undefined)).rejects.toThrow(/neither the state before nor the state after/)
    expect(() => noPending()).toThrow()
    expect(readFileSync(join(cwd, 'agent.txt'), 'utf8')).toBe('the person\'s file\n')
  })

  it('an Undo that crashed is still told apart when an unrelated file appeared meanwhile, which stays', async () => {
    const { action } = await turn('turn', () => write('agent.txt', 'agent\n'))
    await interruptedUndo(action, false)
    mkdirSync(join(cwd, 'surprise'), { recursive: true }); write('surprise/file.txt', 'x\n')
    await new UndoService(f.thread).recoverPending(cwd, () => undefined)
    noPending()
    expect(actions.get(action.id)?.state).toBe('completed')
    expect(readFileSync(join(cwd, 'surprise', 'file.txt'), 'utf8')).toBe('x\n')
  })
})

/** A worker worktree at the thread's HEAD whose task ended with `files` written: its journal, its end snapshot, and where it started. */
async function worker(name: string, files: Record<string, string>) {
  const path = f.child(`${name}-branch`, git(cwd, 'rev-parse', 'HEAD'))
  git(path, 'config', 'user.name', 'Test'); git(path, 'config', 'user.email', 'test@example.test')
  const { action } = await new ThreadActionService(join(f.root, `${name}-journal`)).runCheckpointedAction({ ...actionOptions(path, `${name}-result`), threadId: name }, () => {
    for (const [file, value] of Object.entries(files)) writeFileSync(join(path, file), value)
  })
  return { path, result: action.endSha, base: git(cwd, 'rev-parse', 'HEAD') }
}

describe('subagent results', () => {
  const pins = { base: 'refs/mousse/agents/worker/base', result: 'refs/mousse/agents/worker/result' }

  it('are reported, never merged: the parent keeps its files, HEAD, index and branches, and both snapshots outlive the worktree', async () => {
    // The worker edits a file, commits another and leaves a third uncommitted.
    const path = f.child('worker-branch', git(cwd, 'rev-parse', 'HEAD'))
    git(path, 'config', 'user.name', 'Test'); git(path, 'config', 'user.email', 'test@example.test')
    const { action } = await new ThreadActionService(join(f.root, 'worker-journal')).runCheckpointedAction({ ...actionOptions(path, 'worker-result'), threadId: 'worker' }, () => {
      writeFileSync(join(path, 'committed.txt'), 'committed\n'); git(path, 'add', 'committed.txt'); git(path, 'commit', '-qm', 'worker commit')
      writeFileSync(join(path, 'worker.txt'), 'worker\n')
    })
    const base = git(cwd, 'rev-parse', 'HEAD')
    // The parent has uncommitted work of its own, and a staged edit.
    await turn('parent', () => write('parent.txt', 'parent\n'))
    write('notes.txt', 'mine\n'); git(cwd, 'add', 'notes.txt')
    const status = git(cwd, 'status', '--porcelain', '--untracked-files=all')
    const cached = git(cwd, 'diff', '--cached', '--binary')
    const branchesBefore = branches()
    const journal = new ThreadJournal(f.thread).list().length

    const report = buildSubagentResultReport({ cwd: path, workedIn: path, shared: false, baseSha: base, resultSha: action.endSha, pins })
    expect(report).toMatchObject({
      workedIn: path, shared: false, baseSha: base, resultSha: action.endSha, baseRef: pins.base, resultRef: pins.result,
      changedFileCount: 2, changedFiles: ['committed.txt', 'worker.txt'],
      git: { branch: 'worker-branch', head: git(path, 'rev-parse', 'HEAD'), commitCount: 1, commits: [{ sha: git(path, 'rev-parse', 'HEAD'), subject: 'worker commit' }] }
    })
    // Nothing in the parent changed, and nothing was recorded for it.
    expect(git(cwd, 'status', '--porcelain', '--untracked-files=all')).toBe(status)
    expect(git(cwd, 'diff', '--cached', '--binary')).toBe(cached)
    expect(git(cwd, 'rev-parse', 'HEAD')).toBe(base)
    expect(branches()).toBe(branchesBefore)
    expect(existsSync(join(cwd, 'worker.txt'))).toBe(false)
    expect(new ThreadJournal(f.thread).list().length).toBe(journal)
    expect(new ChangeReceiptService(f.thread).list().filter((item) => item.kind === 'integration')).toEqual([])
    noPending()
    // The pins keep both revisions after the worktree and its branch are gone.
    git(f.repo, 'worktree', 'remove', '--force', path); git(f.repo, 'branch', '-D', 'worker-branch')
    expect(git(cwd, 'rev-parse', pins.base)).toBe(base)
    expect(git(cwd, 'show', `${pins.result}:worker.txt`)).toBe('worker')
    const text = formatSubagentResultReport(report)
    expect(text).toContain('Mousse merged nothing')
    expect(text).toContain(`git diff --binary ${base} ${action.endSha} | git apply --3way`)
    expect(text).toContain('on branch worker-branch')
  })

  it('a merge an older version left unfinished is cancelled, not replayed, and the files stay as they are', async () => {
    const agent = await worker('worker', { 'worker.txt': 'worker\n' })
    const ours = (await takeSnapshotAsync(cwd, { reason: 'ours' }))
    const journal = new ThreadJournal(f.thread)
    for (const [operationId, state] of [['crashed', 'prepared'], ['stuck', 'recovery_required']] as const) {
      journal.append({
        operationId, operationType: 'child-integration', state: 'prepared',
        expectedPreState: { preSnapshot: ours.sha, workerSha: agent.result, spawnBaseSha: agent.base, expectedTree: '' },
        details: { request: { agentId: 'worker', operationId, workerWorktree: agent.path, spawnBaseSha: agent.base, pinnedWorkerSha: agent.result, threadWorkspace: cwd } }
      })
      if (state !== 'prepared') journal.append({ operationId, operationType: 'child-integration', state })
    }
    expect(() => noPending()).toThrow()
    expect(await cancelPendingIntegrations(f.thread)).toEqual([
      { operationId: 'crashed', agentId: 'worker', resultSha: agent.result, spawnBaseSha: agent.base },
      { operationId: 'stuck', agentId: 'worker', resultSha: agent.result, spawnBaseSha: agent.base }
    ])
    expect(existsSync(join(cwd, 'worker.txt'))).toBe(false)
    expect(new ChangeReceiptService(f.thread).list().filter((item) => item.kind === 'integration')).toEqual([])
    expect(new ThreadJournal(f.thread).latestByOperation().get('crashed')).toMatchObject({ state: 'cancelled' })
    noPending()
    expect(await cancelPendingIntegrations(f.thread)).toEqual([])
  })
})

describe('publish', () => {
  const target = () => git(f.repo, 'branch', '--show-current')
  const publish = (options: Parameters<PublishService['publish']>[4] = {}) => pressed('Publish', () => new PublishService(f.thread).publish(cwd, f.repo, target(), undefined, options))

  it('publishes again only what came after, even for lines it already published', async () => {
    const baseSha = git(f.repo, 'rev-parse', 'HEAD')
    await turn('one', () => write('value.txt', 'one\n'))
    const first = await publish()
    await turn('two', () => { write('value.txt', 'two\n'); write('extra.txt', 'extra\n') }, 2)
    const second = await publish()
    expect(second.state).toBe('completed')
    expect(git(f.repo, 'rev-list', '--count', `${baseSha}..HEAD`)).toBe('2')
    expect(git(f.repo, 'rev-parse', 'HEAD^')).toBe(first.publishSha)
    expect(f.read(f.repo)).toBe('two\n')
    // Nothing new: no third commit.
    const third = await publish()
    expect(third.publishSha).toBe(second.publishSha)
    expect(git(f.repo, 'rev-list', '--count', `${baseSha}..HEAD`)).toBe('2')
  })

  it('refuses when the files are not the ones that were reviewed, and records the outside edit for the next review', async () => {
    await turn('one', () => write('value.txt', 'one\n'))
    const reviewed = new ThreadWorkspaceManager(f.thread).load()!.snapshotSha!
    write('late.txt', 'late\n')
    await expect(publish({ expectedSourceSha: reviewed })).rejects.toThrow(/source revision changed/)
    expect(git(f.repo, 'log', '--format=%s', '-1')).toBe('base')
    const refreshed = new ThreadWorkspaceManager(f.thread).load()!.snapshotSha!
    expect(refreshed).not.toBe(reviewed)
    expect((await publish({ expectedSourceSha: refreshed })).state).toBe('completed')
    expect(f.read(f.repo, 'late.txt')).toBe('late\n')
  })

  it('refuses a conflict with the file names and changes nothing in the primary or the thread', async () => {
    await turn('one', () => write('value.txt', 'from the thread\n'))
    f.commit(f.repo, 'from the primary\n')
    const head = git(f.repo, 'rev-parse', 'HEAD')
    const result = await publish()
    expect(result).toMatchObject({ state: 'conflict', conflictFiles: ['value.txt'], prePublishSha: head })
    expect(git(f.repo, 'rev-parse', 'HEAD')).toBe(head)
    expect(f.read(f.repo)).toBe('from the primary\n')
    expect(git(f.repo, 'status', '--porcelain', '--untracked-files=all')).toBe('')
    expect(f.read(cwd)).toBe('from the thread\n')
    expect(new ChangeReceiptService(f.thread).list().filter((item) => item.kind === 'publish')).toEqual([])
    noPending()
  })

  it('needs a clean primary on the target branch and changes nothing otherwise', async () => {
    await turn('one', () => write('value.txt', 'one\n'))
    writeFileSync(join(f.repo, 'mine.txt'), 'mine\n')
    await expect(publish()).rejects.toMatchObject({ code: 'workspace_not_clean' })
    expect(git(f.repo, 'status', '--porcelain', '--untracked-files=all')).toBe('?? mine.txt')
    rmSync(join(f.repo, 'mine.txt'))
    await expect(pressed('Publish', () => new PublishService(f.thread).publish(cwd, f.repo, 'other-branch'))).rejects.toThrow(/must be on other-branch/)
    expect(f.read(f.repo)).toBe('base\n')
    noPending()
  })

  it('a repeated operation is the recorded result, with no second commit', async () => {
    await turn('one', () => write('value.txt', 'one\n'))
    const service = new PublishService(f.thread)
    const first = await pressed('Publish', () => service.publish(cwd, f.repo, target(), undefined, { operationId: 'replay' }))
    expect(await pressed('Publish', () => service.publish(cwd, f.repo, target(), undefined, { operationId: 'replay' }))).toEqual(first)
    expect(git(f.repo, 'rev-list', '--count', `${first.prePublishSha}..HEAD`)).toBe('1')
  })

  it('never overwrites an ignored file in the primary: it refuses with the file names and changes nothing', async () => {
    writeFileSync(join(f.repo, '.gitignore'), '*.env\nout\n'); git(f.repo, 'add', '.gitignore'); git(f.repo, 'commit', '-qm', 'ignore')
    git(cwd, 'merge', '-q', '--ff-only', git(f.repo, 'rev-parse', 'HEAD'))
    // The person's own ignored files in the primary, at paths the thread's snapshot has a file.
    writeFileSync(join(f.repo, 'local.env'), 'SECRET=mine\n')
    writeFileSync(join(f.repo, 'out'), 'an ignored file where the thread has a folder\n')
    await turn('one', () => {
      write('value.txt', 'one\n')
      write('local.env', 'SECRET=thread\n'); git(cwd, 'add', '-f', 'local.env')
      mkdirSync(join(cwd, 'out')); write('out/result.txt', 'result\n'); git(cwd, 'add', '-f', 'out/result.txt')
    })
    const head = git(f.repo, 'rev-parse', 'HEAD')
    await expect(publish()).rejects.toThrow(/would overwrite ignored files in .*: local\.env, out\. Move them aside/)
    expect(git(f.repo, 'rev-parse', 'HEAD')).toBe(head)
    expect(readFileSync(join(f.repo, 'local.env'), 'utf8')).toBe('SECRET=mine\n')
    expect(readFileSync(join(f.repo, 'out'), 'utf8')).toBe('an ignored file where the thread has a folder\n')
    expect(f.read(f.repo)).toBe('base\n')
    noPending()
    // Moved aside, the same publish goes through.
    rmSync(join(f.repo, 'local.env')); rmSync(join(f.repo, 'out'))
    expect((await publish()).state).toBe('completed')
    expect(readFileSync(join(f.repo, 'local.env'), 'utf8')).toBe('SECRET=thread\n')
  })

  /** A publish that wrote its intent and its commit, then stopped before the primary moved. */
  async function interruptedBeforeTheMove(state: 'prepared' | 'recovery_required') {
    await turn('one', () => write('value.txt', 'one\n'))
    const journal = new ThreadJournal(f.thread)
    const prePublishSha = git(f.repo, 'rev-parse', 'HEAD')
    const sourceSha = new ThreadWorkspaceManager(f.thread).load()!.snapshotSha!
    const publishSha = git(f.repo, 'commit-tree', git(cwd, 'rev-parse', `${sourceSha}^{tree}`), '-p', prePublishSha, '-m', 'interrupted')
    journal.append({ operationId: 'interrupted', operationType: 'publish', state: 'prepared', expectedPreState: { prePublishSha, targetBranch: target(), sourceSha, publishSha, tree: git(cwd, 'rev-parse', `${sourceSha}^{tree}`) }, details: { threadWorkspace: cwd, primaryCheckout: f.repo } })
    if (state === 'recovery_required') journal.append({ operationId: 'interrupted', operationType: 'publish', state, details: { prePublishSha, targetBranch: target(), error: 'fatal: Not possible to fast-forward' } })
    return { prePublishSha, publishSha, sourceSha }
  }

  it('recovery of a publish stopped before the primary moved only cancels it: no new commit, snapshot or fast-forward', async () => {
    const { prePublishSha } = await interruptedBeforeTheMove('prepared')
    const refs = git(f.repo, 'for-each-ref', '--format=%(refname) %(objectname)')
    expect(await new PublishService(f.thread).recoverPending(cwd, f.repo)).toEqual([{ operationId: 'interrupted', state: 'cancelled' }])
    expect(git(f.repo, 'rev-parse', 'HEAD')).toBe(prePublishSha)
    expect(f.read(f.repo)).toBe('base\n')
    expect(git(f.repo, 'status', '--porcelain', '--untracked-files=all')).toBe('')
    expect(git(f.repo, 'for-each-ref', '--format=%(refname) %(objectname)')).toBe(refs)
    expect(new ChangeReceiptService(f.thread).list().filter((item) => item.kind === 'publish')).toEqual([])
    expect(new ThreadJournal(f.thread).latestByOperation().get('interrupted')).toMatchObject({ state: 'cancelled', details: { recovered: true } })
    noPending()
  })

  it('recovery records a publish whose fast-forward landed, also after the person committed on top', async () => {
    const { publishSha, sourceSha } = await interruptedBeforeTheMove('prepared')
    git(f.repo, 'merge', '-q', '--ff-only', publishSha); f.commit(f.repo, 'the person’s next commit\n')
    const [settled] = await new PublishService(f.thread).recoverPending(cwd, f.repo)
    expect(settled).toMatchObject({ state: 'completed', result: { publishSha, sourceSha } })
    expect(git(f.repo, 'rev-parse', publishedRef('task'))).toBe(sourceSha)
    noPending()
  })

  it('recovery leaves a publish pending while the primary cannot be read, without holding up the thread, and settles it later', async () => {
    await interruptedBeforeTheMove('prepared')
    // The primary checkout the thread now names is on a disk that is not mounted.
    expect(await new PublishService(f.thread).recoverPending(cwd, join(f.root, 'unmounted'))).toEqual([{ operationId: 'interrupted', state: 'pending', reason: expect.stringMatching(/could not be read/) }])
    expect(new ThreadJournal(f.thread).latestByOperation().get('interrupted')?.state).toBe('prepared')
    noPending()
    expect((await new ThreadWorkspaceManager(f.thread).verify()).lifecycle).toBe('ready')
    expect(await new PublishService(f.thread).recoverPending(cwd, f.repo)).toEqual([{ operationId: 'interrupted', state: 'cancelled' }])
  })

  it('a pending publish whose target branch was deleted is closed, and the next publish goes on', async () => {
    await interruptedBeforeTheMove('prepared')
    const target = git(f.repo, 'branch', '--show-current')
    git(f.repo, 'switch', '-q', '-c', 'next-target'); git(f.repo, 'branch', '-D', target)
    // The next publish settles it first instead of refusing.
    expect((await pressed('Publish', () => new PublishService(f.thread).publish(cwd, f.repo, 'next-target'))).state).toBe('completed')
    expect(new ThreadJournal(f.thread).latestByOperation().get('interrupted')).toMatchObject({ state: 'cancelled', details: { reason: expect.stringContaining(`target branch ${target} no longer exists`) } })
  })

  it('a thread an older version locked after a failed fast-forward recovers on its own and can publish again', async () => {
    const { prePublishSha } = await interruptedBeforeTheMove('recovery_required')
    // A publish waiting to be settled concerns the primary only; the thread itself was never held up by it.
    expect((await new ThreadWorkspaceManager(f.thread).verify()).lifecycle).toBe('ready')
    await new PublishService(f.thread).recoverPending(cwd, f.repo)
    expect((await new ThreadWorkspaceManager(f.thread).verify()).lifecycle).toBe('ready')
    expect(git(f.repo, 'rev-parse', 'HEAD')).toBe(prePublishSha)
    expect((await publish()).state).toBe('completed')
  })

  it('the workflow path recovers a thread an older version left waiting, instead of calling it stale', async () => {
    const { prePublishSha } = await interruptedBeforeTheMove('recovery_required')
    const owner = {
      profileId: 'profile',
      projects: { getProject: (id: string) => id === 'project' ? { id, path: f.repo } : undefined },
      threads: { getThread: (id: string) => id === 'task' ? { id, projectId: 'project' } : undefined, getThreadDir: () => f.thread }
    }
    const workspace = await resolveOwnedThreadWorkspace(owner as never, { profileId: 'profile', projectId: 'project', threadId: 'task' })
    expect(workspace.workspacePath).toBe(cwd)
    expect(new ThreadJournal(f.thread).latestByOperation().get('interrupted')).toMatchObject({ state: 'cancelled', details: { recovered: true } })
    expect(git(f.repo, 'rev-parse', 'HEAD')).toBe(prePublishSha)
    noPending()
  })

  it('a fast-forward Git refuses closes the attempt instead of locking the thread', async () => {
    await turn('one', () => write('value.txt', 'one\n'))
    const head = git(f.repo, 'rev-parse', 'HEAD')
    // Git refuses the update itself: a stale lock on the primary's index.
    const lock = join(git(f.repo, 'rev-parse', '--absolute-git-dir'), 'index.lock')
    writeFileSync(lock, '')
    try { await expect(publish()).rejects.toThrow(/could not update [\s\S]*Nothing was changed/) } finally { rmSync(lock, { force: true }) }
    expect(git(f.repo, 'rev-parse', 'HEAD')).toBe(head)
    expect((await new ThreadWorkspaceManager(f.thread).verify()).lifecycle).toBe('ready')
    noPending()
    expect((await publish()).state).toBe('completed')
  })
})

describe('rebuilding a worktree from its snapshot', () => {
  /** An agent's turn on a branch of its own, with a commit and files it left uncommitted; then the worktree is gone. */
  async function leftOnAnotherBranch() {
    await turn('turn', () => {
      git(cwd, 'switch', '-q', '-c', 'issue-7-work')
      write('feature.txt', 'committed\n'); git(cwd, 'add', 'feature.txt'); git(cwd, 'commit', '-qm', 'feature')
      write('value.txt', 'uncommitted edit\n'); write('draft.txt', 'draft\n')
    })
    const head = git(cwd, 'rev-parse', 'HEAD')
    const status = git(cwd, 'status', '--porcelain', '--untracked-files=all')
    git(f.repo, 'worktree', 'remove', '--force', cwd)
    expect(existsSync(cwd)).toBe(false)
    return { head, status }
  }

  it('starts at the HEAD the snapshot was taken on, on the branch it was on, with the same uncommitted files', async () => {
    const { head, status } = await leftOnAnotherBranch()
    const restored = await new ThreadWorkspaceManager(f.thread).restore(f.repo)
    expect(restored.lifecycle).toBe('ready')
    expect(git(cwd, 'rev-parse', 'HEAD')).toBe(head)
    expect(git(cwd, 'branch', '--show-current')).toBe('issue-7-work')
    expect(git(cwd, 'status', '--porcelain', '--untracked-files=all')).toBe(status)
    expect(f.read(cwd)).toBe('uncommitted edit\n'); expect(f.read(cwd, 'draft.txt')).toBe('draft\n')
    // The next turn starts from the files it was rebuilt from.
    const { startSha } = await actions.snapshotStart({ threadId: 'task', workspacePath: cwd })
    expect(git(cwd, 'rev-parse', `${startSha}^{tree}`)).toBe(git(cwd, 'rev-parse', `${actions.latest('main')!.endSha}^{tree}`))
  })

  it('is detached at that HEAD when the branch has moved since', async () => {
    const { head, status } = await leftOnAnotherBranch()
    git(f.repo, 'branch', '-f', 'issue-7-work', f.baseSha)
    await new ThreadWorkspaceManager(f.thread).restore(f.repo)
    expect(git(cwd, 'rev-parse', 'HEAD')).toBe(head)
    expect(git(cwd, 'branch', '--show-current')).toBe('')
    expect(git(cwd, 'status', '--porcelain', '--untracked-files=all')).toBe(status)
  })
})
