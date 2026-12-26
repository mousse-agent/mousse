import { afterEach, describe, expect, it } from 'vitest'
import { usageLimitError } from '../../src/mms/orchestrator/providerErrors'
import { decideUsageLimit, type UsageLimitDecision } from '../../src/mms/run/pausePolicy'
import type { RunPause } from '../../src/mms/run/types'
import { delegationFixture, type DelegationFixture } from './delegationFixture'

const HOUR = 3_600_000
// `usageLimitError` judges a reset time against the real clock, so the tests do too.
const NOW = Date.now()
const none = () => null

describe('the usage-limit pause decision', () => {
  const decide = (error: unknown, overrides: Partial<Parameters<typeof decideUsageLimit>[0]> = {}) =>
    decideUsageLimit({ error, run: { outcome: {} }, lookup: none, cap: 3, autoResume: true, nowMs: NOW, ...overrides })

  it('leaves a run that is being stopped to the Stop', () => {
    const error = usageLimitError({ provider: 'claude', estimated: true })
    expect(decide(error, { run: { outcome: { stopRequested: true } } })).toBeUndefined()
  })
})

describe('the repeat cap', () => {
  let f: DelegationFixture | undefined
  afterEach(() => {
    f?.dispose()
    f = undefined
  })

  const limit = () => usageLimitError({ provider: 'claude', resetsAt: new Date(NOW + HOUR).toISOString(), estimated: false, limitKind: 'five_hour' })

  /** The turn of `runId` ends on a usage limit: decide, pause when the decision says so. */
  const hit = (runId: string, cap: number): UsageLimitDecision => {
    const run = f!.store.getRun(runId)!
    const decision = decideUsageLimit({ error: limit(), run, lookup: (id) => f!.store.getRun(id), cap, autoResume: true, nowMs: NOW })!
    if (decision.action === 'pause') f!.engine.pauseRun({ runId, pause: decision.pause, resumeAt: decision.pause.until })
    else f!.engine.markTerminal(runId, 'failed', undefined, { error: decision.message })
    return decision
  }

  /** The continue turn of the paused run: sent by the timer, or by a person for Resume now. */
  const resume = async (paused: string, source: 'resume' | 'resume_now') => {
    const sent = await f!.engine.dispatch({
      kind: 'send',
      starter: 'local',
      threadId: 't1',
      clientRequestId: `queue:resume:${paused}:${source}`,
      source,
      continuationOfRunId: paused
    })
    if (sent.status !== 'accepted') throw new Error(`resume rejected: ${JSON.stringify(sent)}`)
    f!.engine.markStarting(sent.runId)
    f!.engine.markRunning(sent.runId)
    return sent.runId
  }

  it('pauses three automatic resumes in a row and fails the fourth hit', async () => {
    f = delegationFixture()
    let runId = (await f.runningRun('t1')).runId
    const counts: number[] = []
    for (let n = 1; n <= 3; n += 1) {
      const decision = hit(runId, 3)
      expect(decision.action).toBe('pause')
      counts.push((f.store.getRun(runId)!.outcome!.pause as RunPause).count)
      runId = await resume(runId, 'resume')
    }
    expect(counts).toEqual([1, 2, 3])

    const fourth = hit(runId, 3)
    expect(fourth).toEqual({ action: 'fail', message: 'Usage limit reached 4 times in a row; the run stopped. Send a message to try again.' })
    expect(f.store.getRun(runId)).toMatchObject({ status: 'failed' })
    expect(f.store.getPausedRun('t1')).toBeNull()
  })
})
