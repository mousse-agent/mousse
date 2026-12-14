/**
 * Handing its browser to the owner (`browser_request_human`) asks them to act, as a question does: a run started by
 * hand asks nobody, so its turn refuses the call (`turnRefusals`, the `asksOwner` cell), and a scheduled run's does not.
 */
import { describe, expect, it } from 'vitest'
import { BOT_TURN_KINDS, turnRefusals } from '../../src/mms/bots/activation/turnKinds'

describe('a bot\'s browser handoff and the kind of turn', () => {
  const held = new Set(['browser_request_human', 'browser_act'])

  it('a run started by hand may not hand its browser to its owner', () => {
    const refused = turnRefusals(BOT_TURN_KINDS.manual, held)
    expect(refused.get('browser_request_human')).toMatch(/Not on this kind of turn/)
    expect(refused.has('browser_act')).toBe(false)
  })

  it('work and a scheduled run may', () => {
    expect(turnRefusals(BOT_TURN_KINDS.schedule, held).has('browser_request_human')).toBe(false)
    expect(turnRefusals(BOT_TURN_KINDS.work, held).has('browser_request_human')).toBe(false)
  })
})
