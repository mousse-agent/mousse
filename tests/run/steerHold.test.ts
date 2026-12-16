/**
 * `SteerHold` on its own: what a steer handed back from a drain keeps (Send now's force and the hold's deadline), and
 * that a call which holds nothing ends the wait for the model's first output. The orchestrator's use of it is in
 * tests/run/queueSteerExactlyOnce.test.ts.
 */
import { describe, expect, it } from 'vitest'
import { SteerHold, type PendingSteerFacts } from '../../src/mms/orchestrator/steerHold'
import { STEER_HOLD_LIMIT_MS } from '../../src/mms/run/CommandPolicy'
import type { ForegroundTool } from '../../src/mms/run/transcript/TranscriptAssembler'

const CLAUDE = { steer: 'interrupt_restart' as const, steerBoundary: 'announce' as const }

function setup() {
  let now = 0
  let tools: ForegroundTool[] = []
  const hold = new SteerHold({ caps: CLAUDE, strict: false, foreground: () => tools, now: () => now })
  const facts = (...keys: string[]): PendingSteerFacts => ({ person: true, keys, itemIds: keys })
  /** One poll: decide, and hold when the decision is to hold. */
  const poll = (pending: PendingSteerFacts) => {
    const decision = hold.decide(pending)!
    if (decision.delivery === 'hold') hold.hold(pending, decision.tools, 'run-1')
    return decision
  }
  return {
    hold,
    facts,
    poll,
    running: (...names: string[]) => { tools = names.map((name, index) => ({ callId: `c${index}`, toolName: name })) },
    at: (ms: number) => { now = ms }
  }
}

describe('SteerHold', () => {
  it('Send now keeps its force when the drain comes back with another steer that came meanwhile: both go in, forced', () => {
    const s = setup()
    s.hold.modelOutput('delta')
    s.running('Bash')
    expect(s.poll(s.facts('A')).delivery).toBe('hold')
    expect(s.hold.requestForce({ holdGeneration: s.hold.holdGeneration!, requestId: 'now-1', itemIds: ['A'] })).toBe(true)
    expect(s.hold.settleForces().applied).toHaveLength(1)
    const forced = s.hold.decide(s.facts('A'))!
    expect(forced).toMatchObject({ delivery: 'cut', forced: true, forcedBy: 'send_now' })
    s.hold.drained('drain-1', true)
    // The agent refused the steer's prompt: A comes back, and B was sent meanwhile. The call still runs.
    expect(s.poll(s.facts('A', 'B')).delivery).toBe('hold')
    expect(s.hold.decide(s.facts('A', 'B'))).toMatchObject({ delivery: 'cut', forced: true })
  })

  it('a steer handed back keeps its deadline: the limit counts from when it first waited, even after the buffer emptied', () => {
    const s = setup()
    s.hold.modelOutput('delta')
    s.running('Bash')
    s.poll(s.facts('A'))
    // 20 minutes on, the call ends and the steer drains.
    s.at(20 * 60_000)
    s.running()
    expect(s.hold.decide(s.facts('A'))!.delivery).toBe('cut')
    s.hold.drained('drain-1', false)
    // Nothing pending while the provider prepares it (`decideSteer` clears the hold), then a call starts and it comes back.
    s.hold.clear()
    s.running('Bash')
    s.at(21 * 60_000)
    expect(s.poll(s.facts('A')).delivery).toBe('hold')
    s.at(STEER_HOLD_LIMIT_MS)
    expect(s.hold.decide(s.facts('A'))).toMatchObject({ delivery: 'cut', forced: true, forcedBy: 'limit' })
  })

  it('a new steer after the previous one went in starts its own deadline', () => {
    const s = setup()
    s.hold.modelOutput('delta')
    s.running('Bash')
    s.poll(s.facts('A'))
    s.at(20 * 60_000)
    s.running()
    s.hold.decide(s.facts('A'))
    s.hold.drained('drain-1', false)
    s.hold.clear()
    s.running('Bash')
    s.at(21 * 60_000)
    s.poll(s.facts('B'))
    s.at(STEER_HOLD_LIMIT_MS)
    expect(s.hold.decide(s.facts('B'))!.delivery).toBe('hold')
  })

  it('on Claude Code the wait for the first output ends when the model announces a call that holds nothing (a wait, a subagent)', () => {
    const s = setup()
    expect(s.poll(s.facts('A'))).toMatchObject({ delivery: 'hold', quietOnly: true })
    s.hold.otherCall()
    expect(s.hold.decide(s.facts('A'))!.delivery).toBe('cut')
  })
})
