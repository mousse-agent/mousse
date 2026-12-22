/**
 * An agent and a person's change that start in one folder at the same moment, on the real locks: they never overlap, and
 * neither waits for the other in a circle, whichever comes first.
 */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { withGitMutationLocks } from '../src/mms/actions/GitOperationCoordinator'
import { agentWorksIn, changeFolder, enterFolder } from '../src/mms/git/agentFolders'
import { releaseExecutionLeaseHandle, waitAcquireExecutionLease } from '../src/mms/queue/ThreadExecutionLease'
import { git } from './fixtures/gitFoundation'

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

describe('who is in a folder', () => {
  let root: string
  let repo: string
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'mousse-agent-folders-'))
    repo = join(root, 'repo')
    git(root, 'init', '-q', '-b', 'main', repo)
    git(repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'first', '--allow-empty', '--no-gpg-sign')
    for (const name of ['one', 'two']) mkdirSync(join(root, name))
  })
  afterEach(() => rmSync(root, { recursive: true, force: true }))

  it.each([['the same thread', 'one'], ['another thread', 'two']])('an agent and a change of %s, started together, take turns or the change is refused', async (_, changer) => {
    let agents = 0
    let changes = 0
    const outcomes: Record<string, number> = {}
    for (let round = 0; round < 24; round++) {
      // As a turn does: its thread's lock, then the folder, then the repository for its snapshot.
      const agent = async () => {
        await pause(round)
        const lease = await waitAcquireExecutionLease(join(root, 'one'), { source: 'turn' })
        try {
          const leave = await enterFolder(repo, new AbortController().signal)
          agents++
          expect(changes).toBe(0)
          await withGitMutationLocks(join(root, 'one'), repo, 'snapshot', () => pause(2), undefined, lease)
          agents--
          leave()
        } finally { releaseExecutionLeaseHandle(lease) }
      }
      const change = async () => {
        await withGitMutationLocks(join(root, changer), repo, { change: 'test' }, async () => {
          changes++
          expect(agents).toBe(0)
          await pause(2)
          changes--
        })
      }
      const [turn, changed] = await Promise.allSettled([agent(), change()])
      expect(turn).toMatchObject({ status: 'fulfilled' })
      const outcome = changed.status === 'fulfilled' ? 'ran' : (changed.reason as { code?: string }).code ?? String(changed.reason)
      outcomes[outcome] = (outcomes[outcome] ?? 0) + 1
    }
    expect(Object.keys(outcomes).every((outcome) => outcome === 'ran' || outcome === 'thread_busy'), JSON.stringify(outcomes)).toBe(true)
    expect(await agentWorksIn(repo)).toBe(false)
  }, 30_000)

  it('an agent stopped while it waits for a change has left, and the change goes on', async () => {
    let end!: () => void
    const change = changeFolder(repo, () => new Promise<void>((resolve) => { end = resolve }))
    await pause(50)
    const stop = new AbortController()
    const entering = enterFolder(repo, stop.signal)
    await expect.poll(() => agentWorksIn(repo)).toBe(true)
    stop.abort(new Error('stopped'))
    await expect(entering).rejects.toThrow('stopped')
    expect(await agentWorksIn(repo)).toBe(false)
    end()
    await change
  })
})
