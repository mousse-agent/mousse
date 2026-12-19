import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { EventEmitter } from 'node:events'
import { afterEach, describe, expect, it } from 'vitest'
import { ProfileDatabase } from '../../src/mms/run/db/ProfileDatabase'
import { EffectOutbox } from '../../src/mms/run/EffectOutbox'
import { EffectWorker, type EffectWorkerOptions } from '../../src/mms/run/EffectWorker'
import { RunStore } from '../../src/mms/run/RunStore'
import type { EffectRecord } from '../../src/mms/run/types'

async function waitFor(check: () => boolean, label: string, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`)
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

/**
 * The service starts at most `maxTurns` provider turns at once (a restart used to start every resumed turn together),
 * claims a person's new message ahead of the rest, and drops none.
 */
describe('EffectWorker turn limit', () => {
  let profileHome: string | undefined
  let db: ProfileDatabase | undefined
  const workers: EffectWorker[] = []

  afterEach(async () => {
    for (const worker of workers.splice(0)) await worker.stop()
    db?.close()
    db = undefined
    if (profileHome) rmSync(profileHome, { recursive: true, force: true })
    profileHome = undefined
  })

  /** Each turn runs until the test releases it; `started` is the order turns started in. */
  const setup = (options: Partial<EffectWorkerOptions> = {}) => {
    profileHome = mkdtempSync(join(tmpdir(), 'mousse-turn-limit-'))
    db = new ProfileDatabase({ profileHome })
    const store = new RunStore(db)
    const outbox = new EffectOutbox(store)
    const started: string[] = []
    const releases = new Map<string, () => void>()
    let running = 0
    let peak = 0
    const worker = new EffectWorker({
      outbox,
      owner: '1:1',
      pollMs: 60_000,
      overflowEveryMs: 60_000,
      executors: {
        'turn.start': (effect: EffectRecord, ctx) =>
          new Promise<void>((resolve) => {
            // stop() ends what still runs.
            ctx.signal.addEventListener('abort', () => resolve(), { once: true })
            running++
            peak = Math.max(peak, running)
            started.push(effect.threadId)
            releases.set(effect.threadId, () => {
              running--
              resolve()
            })
          })
      },
      ...options
    })
    workers.push(worker)
    const release = (threadId: string) => {
      const done = releases.get(threadId)
      if (!done) throw new Error(`${threadId} has not started`)
      releases.delete(threadId)
      done()
    }
    /** A person's message: a run requested now and its turn. */
    const send = (threadId: string, requestedAt?: string) => {
      const run = store.createRun({ threadId, source: 'gui', ...(requestedAt ? { requestedAt } : {}) })
      return outbox.enqueue({ threadId, runId: run.runId, kind: 'turn.start', payload: { threadId, runId: run.runId, source: 'gui' } })
    }
    return { outbox, worker, started, release, send, running: () => running, peak: () => peak }
  }

  const resumed = (outbox: EffectOutbox, count: number) => {
    for (let n = 0; n < count; n++) outbox.enqueue({ threadId: `boot-${n}`, kind: 'turn.start', payload: { threadId: `boot-${n}`, source: 'resume' } })
  }

  it('18 turns due at boot: no more than the limit run at once, and every one of them runs, in order', async () => {
    const { outbox, worker, started, release, running, peak } = setup({ maxTurns: 4 })
    resumed(outbox, 18)
    worker.start()
    await waitFor(() => started.length === 4, 'the first four')
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(started).toHaveLength(4)
    for (let n = 0; n < 18; n++) {
      await waitFor(() => started.includes(`boot-${n}`), `boot-${n} to start`)
      release(`boot-${n}`)
    }
    await waitFor(() => running() === 0, 'all to end')
    expect(started).toEqual(Array.from({ length: 18 }, (_, n) => `boot-${n}`))
    expect(peak()).toBe(4)
    for (let n = 0; n < 18; n++) await waitFor(() => outboxStatus(outbox, `boot-${n}`) === 'succeeded', `boot-${n} settled`)
  })

  it("a person's new message jumps the queue and starts at once, in the one turn kept for it", async () => {
    const { outbox, worker, started, release, send, peak } = setup({ maxTurns: 4 })
    resumed(outbox, 18)
    worker.start()
    await waitFor(() => started.length === 4, 'the first four')
    send('person')
    await waitFor(() => started.includes('person'), "the person's turn")
    expect(started).toHaveLength(5)
    // A second one waits for a free turn, then goes ahead of the resumed ones.
    send('person-2')
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(started).not.toContain('person-2')
    release('boot-0')
    await waitFor(() => started.includes('person-2'), 'the second message')
    expect(started[5]).toBe('person-2')
    expect(peak()).toBe(5)
  })

  it('a subagent, a wake or a bot turn is not a person\'s message and waits its turn', async () => {
    const { outbox, worker, started } = setup({ maxTurns: 1 })
    resumed(outbox, 1)
    worker.start()
    await waitFor(() => started.length === 1, 'the first')
    outbox.enqueue({ threadId: 'child', kind: 'turn.start', payload: { threadId: 'child', source: 'delegation' } })
    outbox.enqueue({ threadId: 'wake', kind: 'turn.start', payload: { kind: 'wake', threadId: 'wake' } })
    outbox.enqueue({ threadId: 'agent', kind: 'turn.start', payload: { threadId: 'agent', source: 'gui', agent: { threadId: 'x' } } })
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(started).toEqual(['boot-0'])
  })

  it("a person's message from before the restart, re-enqueued at boot, is not a new one", async () => {
    const { outbox, worker, started, send } = setup({ maxTurns: 1 })
    resumed(outbox, 1)
    // Recovery enqueues the stored send again, after the worker started, for its run from before the restart.
    worker.start()
    await waitFor(() => started.length === 1, 'the first')
    send('recovered', new Date(Date.now() - 60_000).toISOString())
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(started).toEqual(['boot-0'])
    send('new')
    await waitFor(() => started.includes('new'), 'the new message')
    expect(started).not.toContain('recovered')
  })

  it('a turn whose thread waits on a person does not hold a turn', async () => {
    const waiting = new Set<string>()
    const questions = new EventEmitter()
    const { outbox, worker, started } = setup({
      maxTurns: 2,
      personWaits: {
        waiting: (threadId) => waiting.has(threadId),
        subscribe: (onChange) => {
          questions.on('pending', onChange)
          return () => questions.off('pending', onChange)
        }
      }
    })
    resumed(outbox, 4)
    worker.start()
    await waitFor(() => started.length === 2, 'the first two')
    // A question is asked in boot-0's thread: the worker hears of it and starts a third turn.
    waiting.add('boot-0')
    questions.emit('pending', { threadId: 'boot-0' })
    await waitFor(() => started.length === 3, 'a third beside the one waiting on a person')
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(started).toHaveLength(3)
    await worker.stop()
    expect(questions.listenerCount('pending')).toBe(0)
  })

  it('held at the limit, one more turn starts after a while, so turns that wait on each other never stall', async () => {
    const { outbox, worker, started } = setup({ maxTurns: 1, overflowEveryMs: 100 })
    resumed(outbox, 3)
    worker.start()
    await waitFor(() => started.length === 1, 'the first')
    await waitFor(() => started.length === 2, 'one more after the wait', 2000)
    await waitFor(() => started.length === 3, 'and another', 2000)
  })
})

function outboxStatus(outbox: EffectOutbox, threadId: string): string | undefined {
  return outbox.listForThread(threadId)[0]?.status
}
