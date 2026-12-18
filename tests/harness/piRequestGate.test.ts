import { afterEach, describe, expect, it } from 'vitest'
import { TurnBudget } from '../../src/mms/harness/budget'
import { harness, script, setup as setupEngine, type SetupOptions } from './piRpcEngineFixture'

// PR 4 4b2: the `/pi/request` step of the guarded provider wrapper, on the real pinned Pi child
// against local recorders. A refused request never reaches the recorder: the proof is the
// recorder's own request and connection counts. Fake keys only; nothing leaves the machine.

const cleanups: Array<() => unknown> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

const setup = (options: SetupOptions = {}) => setupEngine(cleanups, options)

describe('the request gate in the real Pi child (Pi RPC engine)', () => {
  /** A first turn with a long reply (enough to summarize) and small reported usage (no compaction yet). */
  const LONG_REPLY = 'long answer '.repeat(12_000)

  it('a run whose count record was lost is refused with its own reason, not as a reached limit', async () => {
    const { engine, recorder, project } = await setup()
    recorder.respond(script([{ text: 'never sent' }]))
    const turn = harness(project, {}, { budget: TurnBudget.lost({ maxTurns: 5 }) })
    const error = await engine.startTurn(turn.input, turn.sink, turn.ctl, turn.host).catch((caught: unknown) => caught) as Error
    expect(error).toMatchObject({ code: 'budget_exhausted' })
    expect(error.message).toContain('no longer known')
    expect(error.message).not.toContain('reached its limit')
    expect(recorder.connections()).toBe(0)
  }, 60_000)
})
