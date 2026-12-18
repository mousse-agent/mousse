import { realpathSync, rmSync } from 'node:fs'
import { isAbsolute, relative } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { OwnedWorkBarrier } from '../src/mms/execution/OwnedWorkBarrier'
import { UserQuestionService } from '../src/mms/orchestrator/UserQuestionService'

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((done) => { resolve = done })
  return { promise, resolve }
}
const roots: string[] = []
const previousHome = process.env.MOUSSE_HOME
afterEach(() => {
  vi.restoreAllMocks()
  if (previousHome === undefined) delete process.env.MOUSSE_HOME
  else process.env.MOUSSE_HOME = previousHome
  for (const root of roots.splice(0)) {
    const path = relative(realpathSync(tmpdir()), realpathSync(root))
    if (isAbsolute(path) || !path.startsWith('mousse-owned-lifecycle-') || path.includes('..')) throw new Error('Unexpected fixture root')
    rmSync(root, { recursive: true, force: true, maxRetries: 5 })
  }
})

describe('awaited profile work ownership', () => {
  it('retains ownership after a timeout and settles independent waiters only when the work finishes', async () => {
    const barrier = new OwnedWorkBarrier(), release = deferred()
    const work = barrier.run('held', () => release.promise)
    barrier.beginShutdown()
    await expect(barrier.waitForIdle(10)).rejects.toMatchObject({ code: 'profile_busy', details: { held: 1 } })
    expect(barrier.count).toBe(1)
    expect(() => barrier.run('new', () => undefined)).toThrow('shutting down')
    const one = barrier.waitForIdle(), two = barrier.waitForIdle()
    release.resolve(); await Promise.all([work, one, two])
    expect(barrier.count).toBe(0)
    await barrier.waitForIdle()
  })

  it('rejects pending questions without inventing answers and refuses new questions on a stopped service', async () => {
    const questions = new UserQuestionService(), peer = new UserQuestionService()
    const pending = questions.requestAnswers([], 'thread-a').catch((error: unknown) => error)
    questions.shutdown()
    expect(await pending).toBeInstanceOf(DOMException)
    expect(questions.listAllPending()).toEqual([])
    await expect(questions.requestAnswers([], 'thread-a')).rejects.toMatchObject({ code: 'profile_draining' })
    const peerPending = peer.requestAnswers([], 'thread-b').catch((error: unknown) => error)
    expect(peer.listAllPending()).toHaveLength(1)
    peer.shutdown(); await peerPending
  })
})
