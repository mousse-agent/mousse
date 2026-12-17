/**
 * Bot context phase 0 (docs/plans/bot-context.md): each main turn of a bot keeps what it cost and carried in
 * `bots.db` (`bot_turn_usage`), and About shows one line of it. The rows: what started the turn, its model and context,
 * its usage summed over the runtime's reports, the prompt it last sent, the gap since the bot's previous request, the
 * Mousse tools it was offered, and the plan's usage windows. The last hop (the orchestrator's turn sink feeding
 * `PreparedBotTurn.usage`/`metrics`, and the runtime's budget charging `PreparedBotTurn.runtimeCounters`) is covered at
 * the end, through the real sink.
 */
import { describe, expect, it } from 'vitest'
import { observeRateLimit, RejectedWindows } from '../../src/mms/harness/vendors/claude/usageLimit'
import { quotaOf } from '../../src/mms/harness/vendors/codex/CodexProviderService'

describe('the plan usage a runtime reports with a turn', () => {
  it('Claude Code: every rate-limit event with a utilization, the latest per window, whatever its status', () => {
    const seen = new RejectedWindows()
    const event = (info: Record<string, unknown>) => observeRateLimit({ type: 'rate_limit_event', rate_limit_info: info } as never, seen)
    event({ status: 'allowed', rateLimitType: 'five_hour', utilization: 0.3, resetsAt: 1_800_000_000 })
    event({ status: 'allowed_warning', rateLimitType: 'five_hour', utilization: 0.82, resetsAt: 1_800_000_000 })
    event({ status: 'allowed', rateLimitType: 'seven_day' })
    // A turn going on clears a rejection, never what was used.
    observeRateLimit({ type: 'assistant', message: {} } as never, seen)
    expect(seen.planUse()).toEqual([{ kind: 'five_hour', usedPercent: 82, resetsAt: 1_800_000_000 }])
  })

  it('Codex: the primary and secondary windows of its snapshot', () => {
    expect(quotaOf({ primary: { usedPercent: 40, windowDurationMins: 300, resetsAt: 1_800_000_000 }, secondary: { usedPercent: 7, windowDurationMins: 10_080, resetsAt: null } })).toEqual([
      { kind: 'primary', usedPercent: 40, resetsAt: 1_800_000_000 },
      { kind: 'secondary', usedPercent: 7 }
    ])
    expect(quotaOf({ primary: null, secondary: null })).toBeUndefined()
    expect(quotaOf(undefined)).toBeUndefined()
  })
})
