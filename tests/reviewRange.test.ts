import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ThreadActionService } from '../src/mms/actions/ThreadActionService'
import { resolveReviewScope } from '../src/mms/actions/reviewRange'
import { listChangedFiles } from '../src/mms/git/reviewDiff'
import { ThreadWorkspaceManager } from '../src/mms/workspace/ThreadWorkspaceManager'
import { actionOptions, git, gitFoundationFixture } from './fixtures/gitFoundation'

let f: ReturnType<typeof gitFoundationFixture>
let cwd: string
let actions: ThreadActionService
beforeEach(async () => {
  f = gitFoundationFixture()
  cwd = (await new ThreadWorkspaceManager(f.thread).provision('task', 'main', f.repo)).worktreePath
  actions = new ThreadActionService(f.thread)
})
afterEach(() => f.dispose())

/** Turn ids are Run Engine run ids: `run:thread:<encoded thread id>:ordinal:<n>`. */
const turnId = (ordinal: number): string => `run:thread:abc%3Adef:ordinal:${ordinal}`
const turn = (ordinal: number) => ({ kind: 'turn' as const, turnId: turnId(ordinal) })
const edit = (path: string, value: string) => () => writeFileSync(join(cwd, path), value)
const paths = async (resolved: NonNullable<ReturnType<typeof resolveReviewScope>>) => (await listChangedFiles(resolved.cwd, resolved.range)).files.map((file) => file.path)

describe('resolveReviewScope', () => {
  it('maps a completed turn to its own start and end snapshots, leaving HEAD where it was', async () => {
    const head = git(cwd, 'rev-parse', 'HEAD')
    const { action } = await actions.runCheckpointedAction(actionOptions(cwd, turnId(1)), edit('one.txt', '1\n'))
    const resolved = (await resolveReviewScope(f.thread, turn(1)))!
    expect(resolved.unavailable).toBeUndefined()
    expect(resolved.cwd).toBe(cwd)
    expect(resolved.range).toEqual({ from: { kind: 'commit', sha: action.startSha }, to: { kind: 'commit', sha: action.endSha } })
    expect(action.endSha).not.toBe(head)
    expect(git(cwd, 'rev-parse', 'HEAD')).toBe(head)
    expect(await paths(resolved)).toEqual(['one.txt'])
  })

  it('maps a running turn made by beginTurn to the working tree, so an uncommitted edit is listed', async () => {
    const startSha = git(cwd, 'rev-parse', 'HEAD')
    const running = actions.beginTurn(actionOptions(cwd, turnId(1)), startSha)
    expect(running).toMatchObject({ endSha: startSha, commits: [], changedPaths: [], state: 'running' })
    edit('value.txt', 'in progress\n')()
    const resolved = (await resolveReviewScope(f.thread, turn(1)))!
    expect(resolved.range).toEqual({ from: { kind: 'commit', sha: startSha }, to: { kind: 'worktree' } })
    expect(await paths(resolved)).toEqual(['value.txt'])
  })
})
