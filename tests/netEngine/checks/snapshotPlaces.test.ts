/**
 * A window reads a thread of another computer (`thread.snapshot`) while the connection has few stream places. The read
 * holds places of its own (the thread's subscription) and needs one more for its call; with none left it tries again
 * quietly for `busyRetryMs` and then says busy, never waits for a place only its own stream would free until its
 * deadline ("did not answer"). With places enough, every read works, also after it said busy.
 *
 * Both computers run in this process, so each has the number of places a row sets, as two computers with the same
 * settings do. The connection also carries the other long-lived streams a paired computer reads, as a real one does.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { NodeId } from '../../../src/shared/net'
import { engineLimits } from '../../../src/mms/netEngine/limits'
import { Fabric, step, type Computer } from './harness'

type Answer = { ok: true; ms: number } | { ok: false; code?: string; ms: number }

describe('a remote thread read with few stream places', () => {
  const fabric = new Fabric()
  let owner: Computer, caller: Computer
  let ownerOnCaller: NodeId
  let threadId: string

  beforeAll(async () => {
    owner = await fabric.computer('owner')
    caller = await fabric.computer('caller')
    ;({ ownerOnCaller } = await fabric.pair(owner, caller))
    await fabric.settle()
    await fabric.connect(caller, ownerOnCaller)
    const node = ownerOnCaller
    const project = await step(undefined, () => caller.dispatch('projects.open', { node, path: fabric.folder() }))
    const created = await step(undefined, () =>
      caller.dispatch('threads.create', { node, name: 'Places', projectId: (project.project ?? project).id })
    )
    threadId = (created.thread ?? created).id as string
  }, 300_000)
  afterAll(() => fabric.close(), 60_000)

  /** Twelve reads of the thread at once, as the harness's `busy` check sends them, with `places` per connection. */
  async function readAtOnce(places: number): Promise<Answer[]> {
    const before = engineLimits().appStreamsPerConnection
    const quiet = engineLimits().busyRetryMs
    engineLimits().appStreamsPerConnection = places
    // A short quiet retry keeps the test quick; the rule is the same at its default.
    engineLimits().busyRetryMs = 3_000
    try {
      const start = Date.now()
      return await Promise.all(
        Array.from({ length: 12 }, () =>
          caller.dispatch('thread.snapshot', { threadId }).then(
            (): Answer => ({ ok: true, ms: Date.now() - start }),
            (error: { code?: string }): Answer => ({ ok: false, code: error?.code, ms: Date.now() - start })
          )
        )
      )
    } finally {
      engineLimits().appStreamsPerConnection = before
      engineLimits().busyRetryMs = quiet
      // What these reads left running (a thread that arrived late reads its agents) ends before the next ones start.
      await caller.dispatch('thread.snapshot', { threadId })
    }
  }

  // The quiet retry (as `readAtOnce` sets it) and some slack: far below any call's deadline (60 s for a call).
  const prompt = () => 3_000 + engineLimits().refusedStreamWaitMs + 2_000

  it('says busy promptly for every read when one place cannot hold the subscription and the call', async () => {
    const answers = await readAtOnce(1)
    expect(answers.map((answer) => (answer.ok ? 'ok' : answer.code))).toEqual(Array(12).fill('rate_limited'))
    expect(Math.max(...answers.map((answer) => answer.ms))).toBeLessThan(prompt())
  }, 120_000)

  it('answers every read promptly, worked or busy, with two places', async () => {
    const answers = await readAtOnce(2)
    for (const answer of answers) if (!answer.ok) expect(answer.code).toBe('rate_limited')
    expect(Math.max(...answers.map((answer) => answer.ms))).toBeLessThan(prompt())
  }, 120_000)

  it('reads the thread every time with places enough', async () => {
    const answers = await readAtOnce(4)
    expect(answers.filter((answer) => !answer.ok)).toEqual([])
  }, 120_000)
})
