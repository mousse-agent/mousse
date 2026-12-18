/** SPEC §16.1 budget and history selection. */
import { describe, expect, it } from 'vitest'
import { selectHistory, type HandoffItem } from '../../src/mms/run/handoff/budget'

const user = (runOrdinal: number, text: string): HandoffItem => ({ runOrdinal, role: 'user', text })

describe('handoff budget (SPEC §16.1)', () => {
  it('never truncates or drops the current user message, even over budget', () => {
    const current: HandoffItem = { runOrdinal: 4, role: 'user', text: 'y'.repeat(10_000), current: true }
    const selection = selectHistory([user(1, 'older'), current], 10)
    expect(selection.selected).toEqual([{ ...current, index: 1, compacted: false }])
    expect(selection.omitted.map((item) => item.text)).toEqual(['older'])
  })
})
