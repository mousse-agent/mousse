/**
 * The order of the bot chat's needs-you slot (docs/plans/bot-one-person.md): one item at a time, the oldest first, and
 * the one on screen stays until it is settled, whatever arrives meanwhile. What is not in the chat yet (`listed`,
 * docs/plans/bot-asks-one-thing.md) comes after what is.
 *
 * Inputs: items added with a time, with none (the time this window first saw it), with the same time; several added
 * before the slot draws (a chat opening); an older item arriving while another is on screen; the item on screen
 * settled; an item settled while it waits; one only listed, alone, beside others, and brought up.
 */
import { describe, expect, it } from 'vitest'
import { NeedsYouStore } from '../../src/renderer/components/bots/needsYouSlot'

/**
 * An item added (`at`: its time; `undefined`: none; `listed`: not in the chat yet), settled (`null`), or `drawn`: the
 * slot draws what it shows now.
 */
type Step = [key: string, at?: number | null, listed?: 'listed'] | 'drawn'

describe('the needs-you slot', () => {
  it.each<[string, Step[], string | undefined, string[]]>([
    ['nothing waits', [], undefined, []],
    ['a chat opening with several: the oldest shows first', [['b', 20], ['a', 10], 'drawn'], 'a', ['a', 'b']],
    ['one with no time counts from when it was first seen', [['now'], ['old', 5], 'drawn'], 'old', ['old', 'now']],
    ['the same time: the one seen first', [['x', 10], ['y', 10], 'drawn'], 'x', ['x', 'y']],
    ['an older one arriving never replaces the one on screen', [['b', 20], 'drawn', ['a', 10], 'drawn'], 'b', ['a', 'b']],
    ['settled on screen: the oldest still waiting shows next', [['b', 20], 'drawn', ['a', 10], ['c', 5], ['b', null], 'drawn'], 'c', ['c', 'a']],
    ['settled while waiting: the one on screen stays', [['b', 20], ['a', 10], 'drawn', ['b', null]], 'a', ['a']],
    ['one only listed shows when nothing else waits', [['a', 10, 'listed'], 'drawn'], 'a', ['a']],
    ['what the chat has comes before an older one only listed', [['a', 10, 'listed'], ['b', 20], 'drawn'], 'b', ['b', 'a']],
    ['one brought up counts as the chat\'s from then on', [['a', 10, 'listed'], ['b', 20, 'listed'], ['b', 30], 'drawn'], 'b', ['b', 'a']]
  ])('%s', (_name, steps, shown, keys) => {
    const store = new NeedsYouStore(() => 100)
    for (const step of steps) {
      if (step === 'drawn') store.markShown(store.snapshot().current)
      else store.set(step[0], step[1] === null ? null : { ...(step[1] === undefined ? {} : { at: step[1] }), ...(step[2] ? { listed: true } : {}) })
    }
    expect(store.snapshot().current).toBe(shown)
    expect(store.snapshot().keys).toEqual(keys)
  })
})
