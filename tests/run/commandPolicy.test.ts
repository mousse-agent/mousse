import { describe, expect, it } from 'vitest'
import { steerStrategy, stopStrategy } from '../../src/mms/run/CommandPolicy'
import { ANTIGRAVITY_CAPABILITIES } from '../../src/mms/harness/acp/presets/antigravity'
import { GENERIC_ACP_CAPS } from '../../src/mms/harness/acp/presets/generic'
import { CODEX_CAPS } from '../../src/mms/harness/drivers/codex'
import { CURSOR_CAPS } from '../../src/mms/harness/drivers/cursor'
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
    expect(steerStrategy(caps({ agentNoticeDelivery: 'native_background' }), run('queued'))).toBe('queue')
  })

  it('follows how the provider takes agent notices, for a live run', () => {
    for (const status of LIVE) {
      expect(steerStrategy(caps({ agentNoticeDelivery: 'native_background' }), run(status))).toBe('native')
      expect(steerStrategy(caps({ humanSteerMode: 'native', agentNoticeDelivery: 'tool_boundary', interrupt: true }), run(status))).toBe('interrupt_restart')
      // A provider that takes nothing mid-turn: the text waits for the run.
      expect(steerStrategy(caps({ humanSteerMode: 'turn_end', agentNoticeDelivery: 'tool_boundary', interrupt: true }), run(status))).toBe('queue')
    }
  })

  it('queues instead of restarting when the provider cannot be interrupted', () => {
    expect(steerStrategy(caps({ humanSteerMode: 'native', agentNoticeDelivery: 'tool_boundary', interrupt: false }), run('running'))).toBe('queue')
  })

  it('maps every shipped provider', () => {
    expect(steerStrategy(CODEX_CAPS, run('running'))).toBe('native')
    expect(steerStrategy(PI_TEST_CAPABILITIES, run('running'))).toBe('native')
    expect(steerStrategy(CURSOR_CAPS, run('running'))).toBe('interrupt_restart')
    expect(steerStrategy(ANTIGRAVITY_CAPABILITIES, run('running'))).toBe('interrupt_restart')
    expect(steerStrategy(GENERIC_ACP_CAPS, run('running'))).toBe('queue')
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

describe('a paused run (a usage limit ended its turn)', () => {
  it('has no live turn to steer: the text becomes a message of its own, whatever the provider can do', () => {
    for (const capability of [caps({ agentNoticeDelivery: 'native_background' }), caps({ humanSteerMode: 'native', agentNoticeDelivery: 'tool_boundary', interrupt: true }), caps({ humanSteerMode: 'turn_end', agentNoticeDelivery: 'tool_boundary' })])
      expect(steerStrategy(capability, run('paused'))).toBe('late_steer_new_run')
  })

  it('has nothing to interrupt: a Stop settles it without provider I/O', () => {
    expect(stopStrategy(caps({ interrupt: true }), run('paused'))).toBe('settle_locally')
    expect(stopStrategy(caps({ interrupt: false }), run('paused'))).toBe('settle_locally')
  })
})
