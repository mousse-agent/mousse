/**
 * Mousse's thread actions (checkpoints, Undo, Discard, Publish) run their Git and file work without blocking the
 * daemon. The async helpers answer as Git does, the synchronous Git runner that remains gives the same answers; an
 * action whose Git does not answer holds only its own thread, and a second action on that thread still waits for the first.
 */
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { gitAsync, inspectPendingChangesAsync, tryGit, tryGitAsync } from '../src/mms/actions/git'
import { takeSnapshotAsync, worktreeTreeAsync } from '../src/mms/actions/snapshots'
import { git, gitFoundationFixture } from './fixtures/gitFoundation'

const previousPath = process.env.PATH

let f: ReturnType<typeof gitFoundationFixture>
beforeEach(() => { f = gitFoundationFixture() })
afterEach(() => {
  process.env.PATH = previousPath
  vi.restoreAllMocks()
  f.dispose()
})

describe('the async helpers', () => {
  it('answer as Git does, and as the synchronous runner that remains', async () => {
    writeFileSync(join(f.repo, 'value.txt'), 'changed\n')
    writeFileSync(join(f.repo, 'new.txt'), 'new\n')
    expect(await inspectPendingChangesAsync(f.repo)).toMatchObject({ files: expect.arrayContaining(['new.txt', 'value.txt']), unmerged: [] })
    // The worktree's files as a tree, without writing a commit: the snapshot taken next has the same tree.
    const tree = await worktreeTreeAsync(f.repo)
    const snapshot = await takeSnapshotAsync(f.repo, { reason: 'test' })
    expect(snapshot.tree).toBe(tree)
    // The files did not change, so both name the snapshot just taken.
    expect(await takeSnapshotAsync(f.repo, { reason: 'test' })).toEqual(snapshot)
    expect(await tryGitAsync(f.repo, ['rev-parse', '--verify', '-q', 'nothing'])).toEqual(tryGit(f.repo, ['rev-parse', '--verify', '-q', 'nothing']))
    // A failed command carries Git's own message, as `execFileSync` does.
    await expect(gitAsync(f.repo, ['rev-parse', '--verify', 'nothing^{commit}'])).rejects.toMatchObject({ status: 128, stderr: expect.stringContaining('fatal') })
  })

  it('count a run cut off at the output limit as failed, even when Git exited 0 first', async () => {
    // One byte past the 1 MiB both forms read by default.
    writeFileSync(join(f.repo, 'large.bin'), Buffer.alloc(1024 * 1024 + 1, 0x61))
    const blob = git(f.repo, 'hash-object', '-w', 'large.bin').trim()
    const sync = tryGit(f.repo, ['cat-file', '-p', blob])
    const async = await tryGitAsync(f.repo, ['cat-file', '-p', blob])
    expect(sync.ok).toBe(false)
    expect(async.ok).toBe(sync.ok)
  })
})
