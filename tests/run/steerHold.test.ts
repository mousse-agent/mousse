/**
 * `SteerHold` on its own: what a steer handed back from a drain keeps (Send now's force and the hold's deadline), and
 * that a call which holds nothing ends the wait for the model's first output. The orchestrator's use of it is in
 * tests/run/queueSteerExactlyOnce.test.ts.
 */
import { describe, expect, it } from 'vitest'
import { SteerHold, steerCutNote, type PendingSteerFacts } from '../../src/mms/orchestrator/steerHold'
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

  it('a steer that comes back into a batch held meanwhile keeps its own deadline: the limit counts from the earliest steer', () => {
    const s = setup()
    s.hold.modelOutput('delta')
    s.running('Bash')
    s.poll(s.facts('A'))
    // 20 minutes on, the call ends and A drains; its dispatch waits (images being prepared).
    s.at(20 * 60_000)
    s.running()
    expect(s.hold.decide(s.facts('A'))!.delivery).toBe('cut')
    s.hold.drained('drain-A', false, ['A'])
    s.hold.clear()
    // A new call starts, and B arrives and is held on its own.
    s.running('Bash')
    s.at(21 * 60_000)
    expect(s.poll(s.facts('B')).delivery).toBe('hold')
    // A's dispatch finds the call and hands A back: it joins B.
    expect(s.poll(s.facts('A', 'B')).delivery).toBe('hold')
    s.at(STEER_HOLD_LIMIT_MS)
    expect(s.hold.decide(s.facts('A', 'B'))).toMatchObject({ delivery: 'cut', forced: true, forcedBy: 'limit' })
  })

  it('a steer held alone keeps its own deadline even while an earlier drain is out', () => {
    const s = setup()
    s.hold.modelOutput('delta')
    s.running('Bash')
    s.poll(s.facts('A'))
    s.at(20 * 60_000)
    s.running()
    s.hold.decide(s.facts('A'))
    s.hold.drained('drain-A', false, ['A'])
    s.hold.clear()
    s.running('Bash')
    s.at(21 * 60_000)
    s.poll(s.facts('B'))
    s.at(STEER_HOLD_LIMIT_MS + 60_000)
    expect(s.hold.decide(s.facts('B'))!.delivery).toBe('hold')
    s.at(21 * 60_000 + STEER_HOLD_LIMIT_MS)
    expect(s.hold.decide(s.facts('B'))).toMatchObject({ delivery: 'cut', forcedBy: 'limit' })
  })

  it('a steer accepted for good drops its deadline and force: a later steer with the same key starts afresh', () => {
    const s = setup()
    s.hold.modelOutput('delta')
    s.running('Bash')
    s.poll(s.facts('remote:0:hi'))
    s.hold.requestForce({ holdGeneration: s.hold.holdGeneration!, requestId: 'now-1', itemIds: [] })
    s.hold.settleForces()
    s.hold.decide(s.facts('remote:0:hi'))
    s.hold.drained('drain-1', true, ['remote:0:hi'])
    s.hold.accepted('drain-1')
    s.hold.clear()
    s.at(STEER_HOLD_LIMIT_MS + 1)
    expect(s.poll(s.facts('remote:0:hi'))).toMatchObject({ delivery: 'hold', forced: false })
    expect(s.hold.decide(s.facts('remote:0:hi'))).toMatchObject({ delivery: 'hold', forced: false })
  })

  it('a steer the limit forced, handed back, is cut again by the limit (not as Send now)', () => {
    const s = setup()
    s.hold.modelOutput('delta')
    s.running('Bash')
    s.poll(s.facts('A'))
    s.at(STEER_HOLD_LIMIT_MS)
    const decision = s.hold.decide(s.facts('A'))!
    expect(decision).toMatchObject({ delivery: 'cut', forced: true, forcedBy: 'limit' })
    s.hold.drained('drain-1', true, ['A'], 'limit')
    s.at(STEER_HOLD_LIMIT_MS + 1_000)
    expect(s.poll(s.facts('A')).delivery).toBe('hold')
    expect(s.hold.decide(s.facts('A'))).toMatchObject({ delivery: 'cut', forced: true, forcedBy: 'limit' })
  })

  it('a steer removed from the batch takes its deadline with it: one that came after starts its own', () => {
    const s = setup()
    s.hold.modelOutput('delta')
    s.running('Bash')
    s.poll(s.facts('A'))
    // A is removed from the queue and B arrives before the next poll, at minute 29.
    s.at(29 * 60_000)
    expect(s.poll(s.facts('B')).delivery).toBe('hold')
    s.at(STEER_HOLD_LIMIT_MS)
    expect(s.hold.decide(s.facts('B'))!.delivery).toBe('hold')
  })

  it('the limit reads the steers pending at the decision, even before the hold takes them', () => {
    const s = setup()
    s.hold.modelOutput('delta')
    s.running('Bash')
    s.poll(s.facts('A'))
    s.at(STEER_HOLD_LIMIT_MS)
    // A left and B came in the same moment: B has not waited at all.
    expect(s.hold.decide(s.facts('B'))!.delivery).toBe('hold')
  })

  it('the note names each call by what it runs, and leaves out one named like a call a person was asked about', () => {
    const open: ForegroundTool[] = [
      { callId: 'b2', toolName: 'Bash', detail: 'npm test' },
      { callId: 'b3', toolName: 'Bash', detail: 'npm run lint' }
    ]
    const labels: Record<string, string> = { b1: 'Bash (npm test)' }
    const hold = new SteerHold({ caps: CLAUDE, strict: false, foreground: () => [], openCalls: () => open, callLabel: (id) => labels[id] })
    // The person was asked about b1 (`npm test`) and may have denied it; b2 runs the same command.
    hold.awaiting('b1', true)
    hold.awaiting('b1', false)
    expect(hold.openCalls().map((call) => call.callId)).toEqual(['b3'])
    expect(steerCutNote(hold.openCalls(), 'send_now')).toContain('your call Bash (npm run lint) was still running')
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

  it('while a call waits for the person\'s answer, a steer waits for it: no cut, no Send now, and the limit counts from the answer', () => {
    const s = setup()
    s.hold.modelOutput('delta')
    s.hold.awaiting('b1', true)
    const asked = s.poll(s.facts('A'))
    expect(asked).toMatchObject({ delivery: 'hold', forced: false })
    expect(s.hold.hold(s.facts('A'), asked.tools, 'run-1')).toMatchObject({ waitsFor: 'answer', untilAnswered: true })
    expect(s.hold.mayCut('drain-x')).toBe(false)
    // The limit changes nothing while the person is asked.
    s.at(40 * 60_000)
    expect(s.hold.decide(s.facts('A'))!.delivery).toBe('hold')
    // Answered: the approved call runs, and the steer waits for its result; the 30 minutes start again from the answer.
    s.hold.awaiting('b1', false)
    s.running('Bash')
    s.at(40 * 60_000 + STEER_HOLD_LIMIT_MS - 1)
    expect(s.hold.decide(s.facts('A'))!.delivery).toBe('hold')
    s.at(40 * 60_000 + STEER_HOLD_LIMIT_MS)
    expect(s.hold.decide(s.facts('A'))).toMatchObject({ delivery: 'cut', forcedBy: 'limit' })
  })

  it('a Send now that arrives while a call waits for the person\'s answer is stale: it never cuts the call once approved', () => {
    const s = setup()
    s.hold.modelOutput('delta')
    s.running('Bash')
    expect(s.poll(s.facts('A')).delivery).toBe('hold')
    // The click was made for the running call; the next call asks the person as it arrives.
    s.running()
    s.hold.awaiting('c1', true)
    s.hold.requestForce({ holdGeneration: s.hold.holdGeneration!, requestId: 'now-1', itemIds: ['A'] })
    expect(s.poll(s.facts('A')).delivery).toBe('hold')
    expect(s.hold.settleForces()).toMatchObject({ applied: [], stale: [expect.objectContaining({ requestId: 'now-1' })] })
    // Approved: the call runs, and the steer waits for its result.
    s.hold.awaiting('c1', false)
    s.running('Bash')
    expect(s.hold.decide(s.facts('A'))).toMatchObject({ delivery: 'hold', forced: false })
  })

  it('on Claude Code the wait for the first output ends when the model announces a call that holds nothing (a wait, a subagent)', () => {
    const s = setup()
    expect(s.poll(s.facts('A'))).toMatchObject({ delivery: 'hold', quietOnly: true })
    s.hold.otherCall()
    expect(s.hold.decide(s.facts('A'))!.delivery).toBe('cut')
  })
})
