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
 * Of the start's backlog (turns enqueued before the worker started or just after it) at most `maxTurns` turns are
 * starting at once: a restart used to start every resumed turn together. Every later turn, and a person's message, starts at once.
 * A person's new message is claimed ahead of the rest, and none is dropped.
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
      const run = store.createRun({ starter: 'local', threadId, source: 'gui', ...(requestedAt ? { requestedAt } : {}) })
      return outbox.enqueue({ threadId, runId: run.runId, kind: 'turn.start', payload: { threadId, runId: run.runId, source: 'gui' } })
    }
    return { outbox, worker, store, started, release, send, running: () => running, peak: () => peak }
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

  it("a person's new messages jump the queue and start at once, while the resumed ones stay held", async () => {
    const { outbox, worker, started, release, send } = setup({ maxTurns: 4 })
    resumed(outbox, 18)
    worker.start()
    await waitFor(() => started.length === 4, 'the first four')
    send('person')
    await waitFor(() => started.includes('person'), "the person's turn")
    send('person-2')
    await waitFor(() => started.includes('person-2'), 'the second message, with five turns running')
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(started).toEqual(['boot-0', 'boot-1', 'boot-2', 'boot-3', 'person', 'person-2'])
    // A resumed turn starts only once the running turns are back under the limit.
    release('boot-0')
    release('person')
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(started).toHaveLength(6)
    release('person-2')
    await waitFor(() => started.includes('boot-4'), 'the next resumed turn')
    expect(started).toHaveLength(7)
  })

  it("with the backlog holding five or more long turns, a person's new and queued messages start at once", async () => {
    // Long turns past the limit: turns parked on a question let more start, then the questions are answered.
    const waiting = new Set<string>()
    const questions = new EventEmitter()
    const { outbox, worker, store, started, send } = setup({
      maxTurns: 4,
      begun: {
        has: (threadId) => waiting.has(threadId),
        subscribe: (onChange) => {
          questions.on('pending', onChange)
          return () => questions.off('pending', onChange)
        }
      }
    })
    for (let n = 0; n < 8; n++) outbox.enqueue({ threadId: `child-${n}`, kind: 'turn.start', payload: { threadId: `child-${n}`, source: 'delegation' } })
    worker.start()
    await waitFor(() => started.length === 4, 'the first four')
    waiting.add('child-0').add('child-1')
    questions.emit('pending')
    await waitFor(() => started.length === 6, 'two more beside the two waiting on a person')
    waiting.clear()
    questions.emit('pending')
    expect(worker.activeTurns()).toBe(6)

    send('person')
    await waitFor(() => started.includes('person'), "the person's new message")
    // A message the person queued earlier: its run was requested then, its turn.start is enqueued when the queue drains.
    const queuedRun = store.createRun({ starter: 'local', threadId: 'queued', source: 'gui' })
    const queueItemId = 'queue-item-1'
    outbox.enqueue({
      threadId: 'queued',
      runId: queuedRun.runId,
      kind: 'turn.start',
      payload: { threadId: 'queued', runId: queuedRun.runId, source: 'gui', queueItemId, claimOwnerToken: 'token' }
    })
    await waitFor(() => started.includes('queued'), "the person's queued message")
    await new Promise((resolve) => setTimeout(resolve, 50))
    // The background turns still waiting stay held.
    expect(started.filter((threadId) => threadId.startsWith('child-'))).toHaveLength(6)
  })

  it('after the start, subagents, wakes, bot turns and a person\'s messages start at once however many turns run', async () => {
    // No startup window: only what was enqueued before the worker started is the backlog.
    const { outbox, worker, started, send } = setup({ maxTurns: 4, startupMs: 0 })
    resumed(outbox, 8)
    await new Promise((resolve) => setTimeout(resolve, 5))
    worker.start()
    await waitFor(() => started.length === 4, 'the first four of the backlog')
    for (let n = 0; n < 3; n++) outbox.enqueue({ threadId: `child-${n}`, kind: 'turn.start', payload: { threadId: `child-${n}`, source: 'delegation' } })
    outbox.enqueue({ threadId: 'wake', kind: 'turn.start', payload: { kind: 'wake', threadId: 'wake' } })
    outbox.enqueue({ threadId: 'bot', kind: 'turn.start', payload: { kind: 'bot', threadId: 'bot' } })
    send('person')
    const later = ['child-0', 'child-1', 'child-2', 'wake', 'bot', 'person']
    await waitFor(() => later.every((threadId) => started.includes(threadId)), 'every later turn, with ten running')
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(started.filter((threadId) => threadId.startsWith('boot-'))).toEqual(['boot-0', 'boot-1', 'boot-2', 'boot-3'])
  })

  it("in the start's backlog, a subagent, a wake, an agent's message, a settle notice or a goal turn is not a person's message and waits its turn", async () => {
    const { outbox, worker, store, started } = setup({ maxTurns: 1 })
    resumed(outbox, 1)
    worker.start()
    await waitFor(() => started.length === 1, 'the first')
    outbox.enqueue({ threadId: 'child', kind: 'turn.start', payload: { threadId: 'child', source: 'delegation' } })
    outbox.enqueue({ threadId: 'wake', kind: 'turn.start', payload: { kind: 'wake', threadId: 'wake' } })
    outbox.enqueue({ threadId: 'agent', kind: 'turn.start', payload: { threadId: 'agent', source: 'gui', agent: { threadId: 'x' } } })
    // Turns Mousse starts on its own: a settle notice for a parent and a goal's next turn.
    for (const source of ['thread-notice', 'goal']) {
      const run = store.createRun({ starter: 'local', threadId: source, source })
      outbox.enqueue({ threadId: source, runId: run.runId, kind: 'turn.start', payload: { threadId: source, runId: run.runId, source } })
    }
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(started).toEqual(['boot-0'])
  })

  it("prioritizes only a fresh owner's bot chat ahead of the startup backlog", async () => {
    const { outbox, worker, store, started } = setup({ maxTurns: 1 })
    resumed(outbox, 1)
    worker.start()
    await waitFor(() => started.length === 1, 'the first')
    const now = new Date().toISOString()
    const old = new Date(Date.now() - 60_000).toISOString()
    const bot = (threadId: string, ownerChatAt?: string, dispatchN = 1, requestedAt = now) => {
      const { runId } = store.createRun({ starter: 'local', threadId, source: 'bot', requestedAt })
      outbox.enqueue({ threadId, runId, kind: 'turn.start', payload: { kind: 'bot', threadId, runId, activationId: threadId, dispatchN, ownerChatAt } })
    }
    bot('work')
    bot('recovered-message', old)
    bot('recovered-run', now, 1, old)
    bot('continuation', now, 2)
    bot('owner', now)
    await waitFor(() => started.includes('owner'), 'the new bot chat')
    expect(started).toEqual(['boot-0', 'owner'])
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

  it('18 turns due at boot: the next starts as soon as one has got going, not when one ends', async () => {
    const begun = new Set<string>()
    const states = new EventEmitter()
    const { outbox, worker, started, running } = setup({
      maxTurns: 4,
      begun: {
        has: (threadId) => begun.has(threadId),
        subscribe: (onChange) => {
          states.on('turn-state', onChange)
          return () => states.off('turn-state', onChange)
        }
      }
    })
    resumed(outbox, 18)
    worker.start()
    await waitFor(() => started.length === 4, 'the first four')
    for (let n = 0; n < 18; n++) {
      await waitFor(() => started.includes(`boot-${n}`), `boot-${n} to start`)
      // Never more than four that are still starting.
      expect(started.length - begun.size).toBeLessThanOrEqual(4)
      begun.add(`boot-${n}`)
      states.emit('turn-state')
    }
    expect(started).toEqual(Array.from({ length: 18 }, (_, n) => `boot-${n}`))
    // None of them has ended.
    expect(running()).toBe(18)
  })

  it('a turn whose thread waits on a person does not hold a turn', async () => {
    const waiting = new Set<string>()
    const questions = new EventEmitter()
    const { outbox, worker, started } = setup({
      maxTurns: 2,
      begun: {
        has: (threadId) => waiting.has(threadId),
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
