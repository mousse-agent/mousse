/**
 * The order of the bot chat's needs-you slot (docs/plans/bot-one-person.md): one item at a time, the oldest first, and
 * the one on screen stays until it is settled, whatever arrives meanwhile.
 *
 * Inputs: items added with a time, with none (the time this window first saw it), with the same time; several added
 * before the slot draws (a chat opening); an older item arriving while another is on screen; the item on screen
 * settled; an item settled while it waits.
 */
import { describe, expect, it } from 'vitest'
import { NeedsYouStore } from '../../src/renderer/components/bots/needsYouSlot'

/** An item added (`at`: its time; `undefined`: none), settled (`null`), or `drawn`: the slot draws what it shows now. */
type Step = [key: string, at?: number | null] | 'drawn'

describe('the needs-you slot', () => {
  it.each<[string, Step[], string | undefined, number]>([
    ['nothing waits', [], undefined, 0],
    ['a chat opening with several: the oldest shows first', [['b', 20], ['a', 10], 'drawn'], 'a', 2],
    ['one with no time counts from when it was first seen', [['now'], ['old', 5], 'drawn'], 'old', 2],
    ['the same time: the one seen first', [['x', 10], ['y', 10], 'drawn'], 'x', 2],
    ['an older one arriving never replaces the one on screen', [['b', 20], 'drawn', ['a', 10], 'drawn'], 'b', 2],
    ['settled on screen: the oldest still waiting shows next', [['b', 20], 'drawn', ['a', 10], ['c', 5], ['b', null], 'drawn'], 'c', 2],
    ['settled while waiting: the one on screen stays', [['b', 20], ['a', 10], 'drawn', ['b', null]], 'a', 1]
  ])('%s', (_name, steps, shown, count) => {
    const store = new NeedsYouStore(() => 100)
    for (const step of steps) {
      if (step === 'drawn') store.markShown(store.snapshot().current)
      else store.set(step[0], step[1] === null ? null : step[1] === undefined ? {} : { at: step[1] })
    }
    expect(store.snapshot().current).toBe(shown)
    expect(store.snapshot().count).toBe(count)
  })
})
