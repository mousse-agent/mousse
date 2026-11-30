import { describe, expect, it } from 'vitest'
import { namesPromise, replyPromises } from '../../src/shared/bots/personal/promises'

/**
 * What a bot's chat reply says it will still do (docs/bot-memory.md, "Open items"). The claim is that each of the four
 * promises a real bot made on 30 Nov 2026 and never listed is found, and that replies which promise nothing (status,
 * past work, questions, offers, conditions, telling) stay quiet.
 */

// The four replies, as posted (rows j10209, j10298, j10516, j10995 of that bot's chat).
const ROLLBACK_AFTER = "Good idea. Instead of a warning up front, there'll be a rollback to the last version that worked if something breaks. I'll still remove the gate first so Codex works today, and add the rollback right after if it takes more work."
const AUTO_MODE = 'Agreed on commands, and I\'m building it. Bots get basic commands by default in our own "auto" mode, where only destructive commands ask first. Full commands becomes the permission a bot has to ask for. It goes in right after the Codex version-gate removal.'
const ROLLBACK_NEXT = 'The rollback button is next.'
const SLOW_SPOTS = "Two things are still slow. A new chat takes about 1.7 s to reach Claude, and part of that is the snapshot work I'm already doing. There's also a short 0.3–0.5 s freeze at the start and end of each turn, and fixing that properly needs a design first."

describe('promises in a reply', () => {
  it.each([
    ['"I\'ll … add the rollback right after"', ROLLBACK_AFTER, [/^I'll still remove the gate first .* add the rollback right after/]],
    // "It goes in right after…" points back: one promise, with what "it" is.
    ['"I\'m building it … It goes in right after"', AUTO_MODE, [/^Agreed on commands, and I'm building it\. Bots get basic commands by default in our own "auto" mode/]],
    ['"The rollback button is next"', ROLLBACK_NEXT, [/^The rollback button is next\.$/]],
    ['"already doing" and "needs a design first"', SLOW_SPOTS, [/snapshot work I'm already doing/, /freeze .* needs a design first/]]
  ])('finds %s', (_name, reply, expected) => {
    const found = replyPromises(reply)
    expect(found.map((promise) => promise.text)).toHaveLength(expected.length)
    expected.forEach((pattern, index) => expect(found[index]!.text).toMatch(pattern))
  })

  it('starts what the bot says it is already doing at building', () => {
    expect(replyPromises(AUTO_MODE)[0]!.started).toBe(true)
    expect(replyPromises(ROLLBACK_NEXT)[0]!.started).toBe(false)
  })

  it.each([
    ['past work', 'I removed the gate, Codex works now.'],
    ['a status', "It's merged; nightly 190 has it. PR #1416 is open and CI is passing."],
    ['an observation', 'Two things are still slow. The old release needs a design review.'],
    ['what was next', 'The rollback button was next on the old list, then dropped.'],
    ['a question', 'Should I add a rollback button next?'],
    ['an offer', "If you want, I'll look into it. I can add it next."],
    ['a condition', "If one is already fixed, I'll fix the docs too. Send me any message and I'll pick all three back up."],
    ['carrying on', "Load is fine, so I'll keep merging stages as they pass. I'll leave your setting as it is."],
    ['only telling', "I'll tell you once it's merged."],
    ['an ack that names nothing', "On it."],
    ['whatever the bot is doing', "Your message waits until whatever I'm doing ends."],
    ['quoted and code', "> I'll add the rollback next\n\n```\nI'll fix it\n```"],
    ['an answer', 'Three SSDs under 6,000: Crucial P3, WD Blue, Kingston NV2.']
  ])('finds none in %s', (_name, reply) => {
    expect(replyPromises(reply)).toEqual([])
  })

  it('keeps an item to one line within its limit', () => {
    const [promise] = replyPromises(`I'll fix ${'the long description of a bug '.repeat(20)}tomorrow.`, 200)
    expect(promise!.text.length).toBeLessThanOrEqual(200)
    expect(promise!.text).toMatch(/…$/)
  })
})

describe('whether an item names a promise', () => {
  it('a short promise is named by an item that holds its work', () => {
    expect(namesPromise("I'll still remove the gate first so Codex works today, and add the rollback right after", ROLLBACK_NEXT)).toBe(true)
  })

  it('a long promise is not named by an item that shares a word or two', () => {
    expect(namesPromise('Codex guardrail: remove the version gate', AUTO_MODE)).toBe(false)
  })
})
