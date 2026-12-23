import { afterEach, describe, expect, it } from 'vitest'
import { createBotJournal } from '../../../src/mms/bots/memory/capture'
import { createBotContextProvider } from '../../../src/mms/bots/memory/contextPack'
import { parseDigest, type ChatSummaryState } from '../../../src/mms/bots/memory/chatSummary'
import type { BotChatDigestState, BotChatEpoch, BotChatEpochVerdict } from '../../../src/mms/bots/memory/contextBudget'
import { BOT_CHANGELOG_LATEST } from '../../../src/mms/bots/changelog'
import { disposeFixtures, memoryFixture, type MemoryFixture } from './memoryFixture'

/**
 * The digest of a fold (docs/plans/bot-context.md §14), at the pack with the model call scripted: written in the
 * background, adopted only when an epoch starts and only while the chat it summarised is unchanged, never waited for,
 * kept as three tiers, searchable, and written again after a forget. When the epoch ends is `chatEpochEnd`'s table in
 * botChatEpochPack.test.ts; the engine's side (the fold point from real sizes, the fold's line) is in
 * tests/bots/botChatEpochs.test.ts.
 */

afterEach(disposeFixtures)

const SEL = { instanceId: 'claude', model: 'claude-opus' }

/** A digest as a model writes it. */
function answer(headline: string, items: { constraint?: string; fact?: string } = {}): string {
  return [
    'Here is the digest.',
    `Headline: ${headline}`,
    'Standing constraints:', `- ${items.constraint ?? 'none'}`,
    'Decisions:', '- none',
    'Open threads:', '- none',
    'Finished work:', '- none',
    'Key facts:', `- ${items.fact ?? 'none'}`
  ].join('\n')
}

function setup() {
  const fx = memoryFixture()
  fx.store.write(() => fx.store.setState('ada', 'changelog_seen', BOT_CHANGELOG_LATEST))
  const journal = createBotJournal({ store: fx.store, readThread: () => ({ messages: [] }), listThreads: () => [] })
  // The model call, scripted: each call waits until the test answers it.
  const calls: Array<{ prompt: string; answer: (text: string) => Promise<void> }> = []
  const packs = createBotContextProvider({
    store: fx.store, journal,
    digest: ({ prompt }) => new Promise<string>((resolve) => {
      calls.push({ prompt, answer: async (text) => { resolve(text); await packs.digestRunning('ada') } })
    })
  })
  // What the engine's `chatEpochEnd` decides, by hand: the conversation is small, near the fold point (`prepare`: the
  // digest is asked for), at it with a digest still coming (it goes on while one is written), or at it (`hard`: it folds).
  const size = { now: 'small' as 'small' | 'prepare' | 'high' | 'hard' }
  const verdict = (epoch: BotChatEpoch | undefined, digest: BotChatDigestState): BotChatEpochVerdict =>
    !epoch ? 'none' : epoch.ended ? epoch.ended : size.now === 'small' ? undefined
      : size.now === 'prepare' ? (digest === 'coming' ? 'prepare' : undefined)
      : size.now === 'high' && digest === 'coming' ? 'prepare' : 'full'
  const turn = (activationId: string, start = true) =>
    packs.chatContext({ botId: 'ada', activationId, start, selection: SEL, keep: verdict })
  const settle = (activationId: string) =>
    packs.afterDispatch({ botId: 'ada', activationId, dispatchId: `${activationId}:1`, lane: 'chat', memoryLane: 'chat', threadId: 'home', endedBy: 'settled' })
  const summary = () => fx.store.getState<ChatSummaryState>('ada', 'chat_summary')
  return { fx, packs, calls, size, turn, settle, summary }
}

/** One exchange of the chat, `size` tokens a row; returns the owner message's seq. */
function exchange(fx: MemoryFixture, n: number, size = 120, words = ''): number {
  const seq = fx.message({ botId: 'ada', id: `o${n}`, author: 'owner', text: `Owner message ${n}. ${words}${'q'.repeat(size * 4)}`, activationId: `old${n}` })
  fx.message({ botId: 'ada', id: `b${n}`, author: 'bot', text: `Bot reply ${n}. ${'a'.repeat(size * 4)}`, activationId: `old${n}` })
  return seq
}

describe('the digest of a fold', () => {
  it('a forget rebuilds the digest that used the forgotten row: its words leave the summary and the search at once', async () => {
    const { fx, calls, size, turn, settle, summary } = setup()
    let forgotten = 0
    for (let n = 1; n <= 40; n++) {
      const seq = exchange(fx, n, 120, n === 3 ? 'My locker is behind the blue door. ' : '')
      if (n === 3) forgotten = seq
    }
    size.now = 'high'
    await turn('a1')
    await settle('a1')
    await turn('a2')
    await calls[0]!.answer(answer('Lockers and moving', { fact: `The locker is behind the blue door (j${forgotten}).` }))
    await settle('a2')
    expect((await turn('a3')).text).toContain('blue door')
    await settle('a3')
    fx.store.forget('ada', { refs: [`j${forgotten}`], by: 'owner_ui' })
    expect(summary()!.digests![0]).toMatchObject({ stale: true })
    expect(summary()!.text).not.toContain('blue door')
    expect(fx.store.search('ada', { query: 'blue door' })).toEqual([])
    // The next chat turn writes it again from what is left, in the background.
    size.now = 'small'
    const next = await turn('a4')
    expect(next.text).not.toContain('blue door')
    const rebuild = calls.at(-1)!
    expect(calls).toHaveLength(2)
    expect(rebuild.prompt).toContain('Owner message 4.')
    expect(rebuild.prompt).not.toContain('blue door')
    await rebuild.answer(answer('Moving house, written again', { fact: 'The flat is on Park Row (j9).' }))
    expect(summary()!.digests![0]).toMatchObject({ headline: 'Moving house, written again' })
    expect(summary()!.digests![0]!.stale).toBeUndefined()
    expect(summary()!.text).toContain('Park Row')
    expect(fx.store.search('ada', { query: 'Park Row' })[0]).toMatchObject({ kind: 'chat digest' })
  })
})

describe('a digest answer is kept however the model dressed its headings', () => {
  const sections = (heading: (name: string) => string) => ['Standing constraints', 'Decisions', 'Open threads', 'Finished work', 'Key facts']
    .map((name) => `${heading(name)}\n- ${name === 'Open threads' ? 'Redesign the usage page (j5, i1)' : 'none'}`).join('\n')

  it.each([
    ['as asked', `Headline: Planning the usage page\n${sections((name) => `${name}:`)}`],
    ['markdown headings, the headline on its own line', `# Headline\nPlanning the usage page\n\n${sections((name) => `## ${name}`)}`],
    ['bold headings', `**Headline:** Planning the usage page\n${sections((name) => `**${name}:**`)}`],
    ['a preface before it', `Here is the digest.\n\n### Headline: Planning the usage page\n${sections((name) => `### ${name}:`)}`]
  ])('%s', (_name, answer) => {
    expect(parseDigest(answer)).toEqual({
      headline: 'Planning the usage page',
      text: 'Standing constraints:\n- none\nDecisions:\n- none\nOpen threads:\n- Redesign the usage page (j5, i1)\nFinished work:\n- none\nKey facts:\n- none'
    })
  })
})
