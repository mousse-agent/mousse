import { describe, expect, it } from 'vitest'
import { heartbeatToleranceMs, MAX_STEER_SETTLE_MS, steerDelivery, steerReleaseWindow, steerStrategy, stopStrategy, type SteerTurnFacts } from '../../src/mms/run/CommandPolicy'
import { ANTIGRAVITY_CAPABILITIES } from '../../src/mms/harness/acp/presets/antigravity'
import { GENERIC_ACP_CAPS } from '../../src/mms/harness/acp/presets/generic'
import { CODEX_CAPS } from '../../src/mms/harness/drivers/codex'
import { CURSOR_CAPS } from '../../src/mms/harness/drivers/cursor'
import { PI_RPC_CAPS } from '../../src/mms/harness/drivers/pi'
import { CLAUDE_SUBSCRIPTION_CAPABILITIES } from '../../src/mms/harness/drivers/claudeCode/adapter'
import { PI_TEST_CAPABILITIES } from '../support/piStub'
import type { ProviderCapabilities } from '../../src/mms/harness/adapter'
import type { RunRecord, RunStatus } from '../../src/mms/run/types'

const caps = (patch: Partial<ProviderCapabilities> = {}): ProviderCapabilities => ({
  ...PI_TEST_CAPABILITIES,
  ...patch
})

const run = (status: RunStatus): RunRecord => ({
  runId: 'run:thread:t:ordinal:1',
  threadId: 't',
  ordinal: 1,
  status,
  epoch: 1,
  activeAttemptId: null,
  source: 'gui',
  clientRequestId: null,
  userMessageId: null,
  requestedAt: '2026-10-12T00:00:00.000Z',
  startedAt: null,
  completedAt: null,
  outcome: null,
  heartbeatAt: null
})

const LIVE: RunStatus[] = ['starting', 'running']
const OVER: RunStatus[] = ['finalizing', 'completed', 'interrupted', 'failed', 'cancelled', 'uncertain']

describe('steerStrategy', () => {
  it('turns a steer for a missing, finalizing or terminal run into a new run', () => {
    expect(steerStrategy(caps(), null)).toBe('late_steer_new_run')
    for (const status of OVER) expect(steerStrategy(caps(), run(status))).toBe('late_steer_new_run')
  })

  it('queues a steer for a run that has not started', () => {
    expect(steerStrategy(caps({ steer: 'native' }), run('queued'))).toBe('queue')
  })

  it('follows the provider for a live run', () => {
    for (const status of LIVE) {
      expect(steerStrategy(caps({ steer: 'native' }), run(status))).toBe('native')
      expect(steerStrategy(caps({ steer: 'interrupt_restart', interrupt: true }), run(status))).toBe(
        'interrupt_restart'
      )
      expect(steerStrategy(caps({ steer: 'queue_only' }), run(status))).toBe('queue')
    }
  })

  it('steers the pi loop natively and Claude Subscription and Antigravity by interrupt-and-restart', () => {
    for (const status of LIVE) {
      expect(steerStrategy(PI_TEST_CAPABILITIES, run(status))).toBe('native')
      expect(steerStrategy(CLAUDE_SUBSCRIPTION_CAPABILITIES, run(status))).toBe('interrupt_restart')
      expect(steerStrategy(ANTIGRAVITY_CAPABILITIES, run(status))).toBe('interrupt_restart')
    }
  })

  it('queues instead of restarting when the provider cannot be interrupted', () => {
    expect(steerStrategy(caps({ steer: 'interrupt_restart', interrupt: false }), run('running'))).toBe(
      'queue'
    )
  })
})

describe('steerDelivery (docs/design/steer-and-interruptions.md §2.2)', () => {
  const turn = (patch: Partial<SteerTurnFacts> = {}): SteerTurnFacts => ({ foreground: 0, releaseOpen: false, strict: false, held: false, atBoundary: false, forced: false, ...patch })
  const person = { person: true }
  const agent = { person: false }
  const hold = (steerBoundary: 'announce' | 'start', steer: ProviderCapabilities['steer'] = 'interrupt_restart') => caps({ steer, steerBoundary })

  // A person's steer never cancels a tool call: it waits for every call's result and a compaction, unless sent now or
  // held past the limit. Strict release keeps one already held until the turn's end on a `start` provider only.
  type Want = 'cut' | 'native' | 'hold'
  const PERSON: Array<[string, Partial<SteerTurnFacts>, Want, Want?]> = [
    ['the model writes or thinks', {}, 'cut'],
    ['a foreground tool runs', { foreground: 1 }, 'hold'],
    ['two foreground tools run', { foreground: 2 }, 'hold'],
    ['the release window after a tool is open', { releaseOpen: true }, 'hold'],
    ['strict release holds a steer already', { strict: true, held: true }, 'cut', 'hold'],
    ['the provider\'s own turn ended', { atBoundary: true }, 'native'],
    ['the provider compacts', { compacting: true }, 'hold'],
    ['the provider compacts, and Send now', { compacting: true, forced: true }, 'cut'],
    ['Send now during a tool', { forced: true, foreground: 2 }, 'cut'],
    ['a tool runs past the hold\'s limit', { foreground: 1, expired: true }, 'cut'],
    ['the provider compacts past the hold\'s limit', { compacting: true, expired: true }, 'cut'],
    ['the limit passed at the provider\'s own turn end', { atBoundary: true, expired: true }, 'native'],
    // A call waits for the person's answer: nothing goes in that would end it, whatever else is true.
    ['a call waits for the person\'s answer', { asking: true }, 'hold'],
    ['a call waits for the person\'s answer, and Send now', { asking: true, forced: true }, 'hold'],
    ['a call waits for the person\'s answer past the hold\'s limit', { asking: true, expired: true }, 'hold']
  ]
  it.each((['announce', 'start'] as const).flatMap((boundary) => PERSON.map(([what, facts, want, onStart]) => [boundary, what, facts, boundary === 'start' ? onStart ?? want : want] as const)))(
    'a person\'s steer on a %s provider when %s: %s',
    (boundary, _what, facts, want) => {
      for (const steer of ['interrupt_restart', 'native'] as const) expect(steerDelivery(hold(boundary, steer), turn(facts), person)).toBe(want)
    }
  )

  it('quiet (nothing written since the turn began or the last tool event, on a provider that asks for it) holds a steer; Send now and the limit still cut', () => {
    for (const boundary of ['announce', 'start'] as const) {
      expect(steerDelivery(hold(boundary), turn({ quiet: true }), person)).toBe('hold')
      expect(steerDelivery(hold(boundary), turn({ quiet: true }), agent)).toBe('hold')
      expect(steerDelivery(hold(boundary), turn({ quiet: true, forced: true }), person)).toBe('cut')
      expect(steerDelivery(hold(boundary), turn({ quiet: true, expired: true }), agent)).toBe('cut')
      expect(steerDelivery(hold(boundary), turn({ quiet: true, atBoundary: true }), person)).toBe('native')
    }
    // A native provider takes an agent's steer at its next step by itself.
    expect(steerDelivery(hold('start', 'native'), turn({ quiet: true }), agent)).toBe('native')
  })

  it('while a call waits for the person\'s answer, an agent\'s steer holds too, except natively on a native provider', () => {
    for (const boundary of ['announce', 'start'] as const) {
      expect(steerDelivery(hold(boundary), turn({ asking: true }), agent)).toBe('hold')
      expect(steerDelivery(hold(boundary), turn({ asking: true, expired: true }), agent)).toBe('hold')
    }
    expect(steerDelivery(hold('start', 'native'), turn({ asking: true }), agent)).toBe('native')
  })

  it('an agent\'s steer held past the limit cuts in, on every provider that holds it', () => {
    for (const boundary of ['announce', 'start'] as const) {
      expect(steerDelivery(hold(boundary), turn({ foreground: 1 }), agent)).toBe('hold')
      expect(steerDelivery(hold(boundary), turn({ foreground: 1, expired: true }), agent)).toBe('cut')
    }
  })

  it('an agent\'s steer or a notice on a native provider is always native, during a tool too, and never forced', () => {
    const c = hold('start', 'native')
    for (const facts of [turn(), turn({ foreground: 1 }), turn({ releaseOpen: true }), turn({ atBoundary: true }), turn({ forced: true })])
      expect(steerDelivery(c, facts, agent)).toBe('native')
  })

  it('an agent\'s steer or a notice on an interrupt_restart provider holds for a tool, is native at a boundary, and cuts while writing', () => {
    const c = hold('announce')
    expect(steerDelivery(c, turn({ foreground: 1 }), agent)).toBe('hold')
    expect(steerDelivery(c, turn({ releaseOpen: true }), agent)).toBe('hold')
    expect(steerDelivery(c, turn({ atBoundary: true }), agent)).toBe('native')
    expect(steerDelivery(c, turn(), agent)).toBe('cut')
  })

  it('steerBoundary none keeps the behaviour from before the hold: a person cuts, anything else follows the capability', () => {
    for (const facts of [turn(), turn({ foreground: 3 }), turn({ releaseOpen: true, strict: true, held: true }), turn({ atBoundary: true })]) {
      expect(steerDelivery(caps({ steer: 'interrupt_restart', steerBoundary: 'none' }), facts, person)).toBe('cut')
      expect(steerDelivery(caps({ steer: 'native', steerBoundary: 'none' }), facts, person)).toBe('cut')
      expect(steerDelivery(caps({ steer: 'native', steerBoundary: 'none' }), facts, agent)).toBe('native')
      expect(steerDelivery(caps({ steer: 'interrupt_restart', steerBoundary: 'none' }), facts, agent)).toBe('cut')
    }
    // Caps saved before the key existed read as none.
    const { steerBoundary: _gone, ...old } = hold('announce')
    expect(steerDelivery(old as ProviderCapabilities, turn({ foreground: 1 }), person)).toBe('cut')
  })

  it('strict keeps an agent\'s steer that is already held held until the provider\'s turn ends, on a start provider only', () => {
    expect(steerDelivery(hold('start'), turn({ strict: true, held: true }), agent)).toBe('hold')
    expect(steerDelivery(hold('start'), turn({ strict: true, held: true, atBoundary: true }), agent)).toBe('native')
    // An announce provider knows every tool before it runs: strict changes nothing there.
    expect(steerDelivery(hold('announce'), turn({ strict: true, held: true }), agent)).toBe('cut')
    // Best effort releases the same steer.
    expect(steerDelivery(hold('start'), turn({ strict: false, held: true }), agent)).toBe('cut')
    // Nothing held yet and the window closed: it cuts.
    expect(steerDelivery(hold('start'), turn({ strict: true, held: false }), agent)).toBe('cut')
  })

  it('an agent\'s steer or a notice waits for a compaction on an interrupt_restart provider; a native provider takes it at its next step', () => {
    expect(steerDelivery(hold('announce'), turn({ compacting: true }), agent)).toBe('hold')
    expect(steerDelivery(hold('start', 'native'), turn({ compacting: true }), agent)).toBe('native')
  })
})

describe('steerReleaseWindow (§2.3.2, §6 pass rule)', () => {
  it('each start provider uses its own measured window (Codex 232 ms), best effort unless the instance asks for strict', () => {
    expect(steerReleaseWindow(CODEX_CAPS, undefined)).toEqual({ strict: false, settleMs: 232 })
    expect(steerReleaseWindow(CODEX_CAPS, 'best_effort')).toEqual({ strict: false, settleMs: 232 })
    expect(steerReleaseWindow(CODEX_CAPS, 'strict')).toEqual({ strict: true, settleMs: 232 })
  })

  it('a start provider whose gap was never measured is strict whatever the setting, with the window at the 1 s cap', () => {
    for (const unmeasured of [CURSOR_CAPS, GENERIC_ACP_CAPS, ANTIGRAVITY_CAPABILITIES]) {
      expect(unmeasured.steerBoundary).toBe('start')
      for (const setting of [undefined, 'best_effort', 'strict'] as const)
        expect(steerReleaseWindow(unmeasured, setting)).toEqual({ strict: true, settleMs: MAX_STEER_SETTLE_MS })
    }
    // A window over the cap cannot keep its margin, and caps saved before the key existed have none: strict.
    expect(steerReleaseWindow(caps({ steerBoundary: 'start', steerSettleMs: 1_500 }), 'best_effort')).toEqual({ strict: true, settleMs: MAX_STEER_SETTLE_MS })
    const { steerSettleMs: _gone, ...old } = CODEX_CAPS
    expect(steerReleaseWindow(old as ProviderCapabilities, undefined)).toEqual({ strict: true, settleMs: MAX_STEER_SETTLE_MS })
  })

  it('an announce or none provider has no window', () => {
    expect(steerReleaseWindow(CLAUDE_SUBSCRIPTION_CAPABILITIES, undefined)).toEqual({ strict: false, settleMs: 0 })
    expect(steerReleaseWindow(PI_RPC_CAPS, undefined)).toEqual({ strict: false, settleMs: 0 })
  })
})

describe('stopStrategy', () => {
  it('does nothing for a missing or terminal run', () => {
    expect(stopStrategy(caps(), null)).toBe('noop')
    for (const status of OVER.filter((s) => s !== 'finalizing'))
      expect(stopStrategy(caps(), run(status))).toBe('noop')
  })

  it('settles a queued run locally', () => {
    expect(stopStrategy(caps({ interrupt: true }), run('queued'))).toBe('settle_locally')
  })

  it('interrupts a live run when the provider can, otherwise settles locally', () => {
    for (const status of [...LIVE, 'finalizing'] as RunStatus[]) {
      expect(stopStrategy(caps({ interrupt: true }), run(status))).toBe('interrupt')
      expect(stopStrategy(caps({ interrupt: false }), run(status))).toBe('settle_locally')
    }
  })
})

describe('heartbeatToleranceMs', () => {
  it('keeps the base window for rich events and widens it 6x for sparse ones', () => {
    expect(heartbeatToleranceMs(caps({ events: 'rich' }), 20_000)).toBe(20_000)
    expect(heartbeatToleranceMs(caps({ events: 'sparse' }), 20_000)).toBe(120_000)
  })
})

describe('a paused run (a usage limit ended its turn)', () => {
  it('has no live turn to steer: the text becomes a message of its own, whatever the provider can do', () => {
    for (const capability of [caps({ steer: 'native' }), caps({ steer: 'interrupt_restart', interrupt: true }), caps({ steer: 'queue_only' })])
      expect(steerStrategy(capability, run('paused'))).toBe('late_steer_new_run')
  })

  it('has nothing to interrupt: a Stop settles it without provider I/O', () => {
    expect(stopStrategy(caps({ interrupt: true }), run('paused'))).toBe('settle_locally')
    expect(stopStrategy(caps({ interrupt: false }), run('paused'))).toBe('settle_locally')
  })
})
