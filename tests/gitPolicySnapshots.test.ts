import { execFileSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ThreadActionService } from '../src/mms/actions/ThreadActionService'
import { UndoService } from '../src/mms/actions/UndoService'
import { takeSnapshotAsync } from '../src/mms/actions/snapshots'
import { onGitPolicyEntry, userAction, withUserRequest, type GitPolicyEntry } from '../src/mms/git/gitPolicy'
import { actionOptions, gitFoundationFixture, SETTLE_MS } from './fixtures/gitFoundation'

/**
 * The central Git check refuses, and every decision it makes is recorded: a turn snapshot, Undo and Publish must not
 * need anything they are not allowed. Undo and Publish run under the user's request, as their protocol handlers do;
 * snapshots run under none.
 */
const plain = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()

let f: ReturnType<typeof gitFoundationFixture>
let entries: GitPolicyEntry[]
let stop: () => void
const previousMode = process.env.MOUSSE_GIT_POLICY
beforeEach(() => {
  f = gitFoundationFixture()
  entries = []
  stop = onGitPolicyEntry((entry) => entries.push(entry))
})
afterEach(async () => {
  try {
    await f.settle()
  } finally {
    stop()
    if (previousMode === undefined) delete process.env.MOUSSE_GIT_POLICY
    else process.env.MOUSSE_GIT_POLICY = previousMode
  }
}, SETTLE_MS)
const refuse = () => { process.env.MOUSSE_GIT_POLICY = 'refuse' }
const violations = () => entries.filter((entry) => entry.kind === 'violation').map((entry) => `${entry.command} (${entry.decision.reason})`)
const turn = (actions: ThreadActionService, cwd: string, id: string, mutate: () => void, start = 0) =>
  actions.runCheckpointedAction({ ...actionOptions(cwd, id), presentationMessageStart: start, presentationMessageEnd: start + 2 }, mutate)

describe('under MOUSSE_GIT_POLICY=refuse', () => {
  it('the primary checkout: a turn snapshot needs no request, and Undo runs under the user’s', async () => {
    refuse()
    const actions = new ThreadActionService(f.thread)
    const snapshot = (await takeSnapshotAsync(f.repo, { reason: 'primary' }))
    expect(snapshot.sha).toMatch(/^[0-9a-f]{40}$/)
    await turn(actions, f.repo, 'one', () => writeFileSync(join(f.repo, 'value.txt'), 'one\n'))
    await withUserRequest(userAction('button', 'Undo'), () => new UndoService(f.thread).undoLatest('main', f.repo))
    expect(f.read(f.repo)).toBe('base\n')
    expect(violations()).toEqual([])
  })
})
