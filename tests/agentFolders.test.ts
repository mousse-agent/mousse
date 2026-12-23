/**
 * An agent and a person's change in one folder, on the real locks, in every order they can come: they never overlap, and
 * neither waits for the other in a circle.
 */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { withGitMutationLocks } from '../src/mms/actions/GitOperationCoordinator'
import { agentWorksIn, changeFolder, enterFolder, onAgentFolders } from '../src/mms/git/agentFolders'
import { releaseExecutionLeaseHandle, waitAcquireExecutionLease } from '../src/mms/queue/ThreadExecutionLease'
import { git } from './fixtures/gitFoundation'

/** Long enough for a busy machine: a wait that gives up leaves its Git running in a folder that is then deleted. */
const soon = { timeout: 15_000 }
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

  /** A promise a test settles, to hold someone where they are. */
  const held = () => {
    let letGo!: () => void
    const until = new Promise<void>((resolve) => { letGo = resolve })
    return { until, letGo }
  }
  /** As a turn does: its thread's lock, then the folder, then the repository for its snapshot. */
  const agent = async (log: string[], stay: Promise<void> = Promise.resolve()) => {
    const lease = await waitAcquireExecutionLease(join(root, 'one'), { source: 'turn' })
    try {
      const leave = await enterFolder(repo, new AbortController().signal)
      log.push('agent in')
      await stay
      await withGitMutationLocks(join(root, 'one'), repo, 'snapshot', () => undefined, undefined, lease)
      log.push('agent out')
      leave()
    } finally { releaseExecutionLeaseHandle(lease) }
  }
  const change = (thread: string, log: string[], stay: Promise<void> = Promise.resolve()) =>
    withGitMutationLocks(join(root, thread), repo, { change: 'test' }, async () => { log.push('change in'); await stay; log.push('change out') })
  const threads = [['the same thread', 'one'], ['another thread', 'two']]

  it.each(threads)('refuses a change of %s that comes while an agent is there', async (_, changer) => {
    const log: string[] = [], work = held()
    const turn = agent(log, work.until)
    await expect.poll(() => log, soon).toEqual(['agent in'])
    await expect(change(changer!, log)).rejects.toMatchObject({ code: 'thread_busy' })
    work.letGo()
    await turn
    await change(changer!, log)
    expect(log).toEqual(['agent in', 'agent out', 'change in', 'change out'])
  })

  it.each(threads)('keeps an agent that comes during a change of %s waiting for it', async (_, changer) => {
    const log: string[] = [], work = held()
    const changed = change(changer!, log, work.until)
    await expect.poll(() => log, soon).toEqual(['change in'])
    const turn = agent(log)
    await pause(300)
    expect(log).toEqual(['change in'])
    work.letGo()
    await Promise.all([changed, turn])
    expect(log).toEqual(['change in', 'change out', 'agent in', 'agent out'])
  })

  it('refuses a change that an agent overtook while it waited for its thread\'s lock', async () => {
    const log: string[] = [], work = held()
    const lease = await waitAcquireExecutionLease(join(root, 'two'), { source: 'test' })
    const changed = change('two', log)
    void changed.catch(() => undefined)
    await pause(300)
    const turn = agent(log, work.until)
    await expect.poll(() => log, soon).toEqual(['agent in'])
    releaseExecutionLeaseHandle(lease)
    await expect(changed).rejects.toMatchObject({ code: 'thread_busy' })
    work.letGo()
    await turn
  })

  it('counts an agent out once, however often it leaves and whatever a listener does', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const stop = onAgentFolders(() => { throw new Error('a window is gone') })
    try {
      const signal = new AbortController().signal
      const [first, second] = [await enterFolder(repo, signal), await enterFolder(repo, signal)]
      first()
      first()
      expect(await agentWorksIn(repo)).toBe(true)
      second()
      expect(await agentWorksIn(repo)).toBe(false)
    } finally { stop(); vi.restoreAllMocks() }
  })

  it('an agent stopped while it waits for a change has left, and the change goes on', async () => {
    let end!: () => void
    const change = changeFolder(repo, () => new Promise<void>((resolve) => { end = resolve }))
    await pause(50)
    const stop = new AbortController()
    const entering = enterFolder(repo, stop.signal)
    await expect.poll(() => agentWorksIn(repo), soon).toBe(true)
    stop.abort(new Error('stopped'))
    await expect(entering).rejects.toThrow('stopped')
    expect(await agentWorksIn(repo)).toBe(false)
    end()
    await change
  })
})
