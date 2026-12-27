import { afterEach, describe, expect, it } from 'vitest'
import { createBotJournal } from '../../../src/mms/bots/memory/capture'
import { createBotContextProvider } from '../../../src/mms/bots/memory/contextPack'
import { chatFingerprint, parseDigest, type ChatSummaryState } from '../../../src/mms/bots/memory/chatSummary'
import type { BotChatDigestState, BotChatEpoch, BotChatEpochVerdict } from '../../../src/mms/bots/memory/contextBudget'
import { BOT_CHAT_DIGEST } from '../../../src/shared/bots/personal/memory'
import { BOT_CHANGELOG_LATEST } from '../../../src/mms/bots/changelog'
import { disposeFixtures, memoryFixture, type MemoryFixture } from './memoryFixture'

/**
 * The digest of a fold (docs/plans/bot-context.md §14), at the pack with the model call scripted: written in the
 * background, adopted at an epoch start or before the next batch if the chat is unchanged, never waited for,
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
  const calls: Array<{ prompt: string; answer: (text: string | (() => string)) => Promise<void> }> = []
  const packs = createBotContextProvider({
    store: fx.store, journal,
    digest: ({ prompt }) => new Promise<string>((resolve) => {
      // A function stands for a call that fails: what it throws reaches the caller.
      calls.push({ prompt, answer: async (text) => { resolve(typeof text === 'string' ? text : Promise.resolve().then(text)); await packs.digestRunning('ada') } })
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

describe('the standing constraints in force', () => {
  const RULE = 'Never write before 9:00 (j1).'
  const OTHER = 'Sign every mail as Ada (j2).'

  /** Folds more chat into digests whose constraints section is `section`, and says what each later reader gets. */
  function chat() {
    const base = setup()
    const { fx, calls, size, turn, settle } = base
    let n = 0
    let turns = 0
    const fold = async (section: string, facts = '- none'): Promise<{ prompt: string; first: number }> => {
      const before = calls.length
      let first = 0
      for (let i = 0; i < 40; i++) {
        const seq = exchange(fx, ++n)
        if (!i) first = seq
      }
      size.now = 'high'
      // The first turn starts the conversation; the next one is near the fold point.
      for (let i = turns ? 1 : 0; i < 2; i++) {
        await turn(`t${++turns}`)
        await settle(`t${turns}`)
      }
      expect(calls).toHaveLength(before + 1)
      await calls[before]!.answer(answer(`Part ${before + 1}`).replace('Standing constraints:\n- none', `Standing constraints:${section && `\n${section}`}`).replace(/- none$/, facts.replace('FIRST', `j${first}`)))
      expect((await turn(`t${++turns}`)).fresh).toBe(true)
      await settle(`t${turns}`)
      return { prompt: calls[before]!.prompt, first }
    }
    /** Which of the rules the chat and the work read, in this process and in one that just opened the store. */
    const read = async () => {
      const store = fx.reopen()
      const fresh = createBotContextProvider({ store, journal: createBotJournal({ store, readThread: () => ({ messages: [] }), listThreads: () => [] }) })
      const seen = []
      for (const packs of [base.packs, fresh]) {
        const id = `r${++turns}`
        for (const text of [packs.chatPackNow({ botId: 'ada', activationId: id }), await packs.runPreamble({ botId: 'ada', activationId: `w${id}`, input: '' })]) {
          expect(text).toContain('Chat summary')
          seen.push([RULE, OTHER].filter((rule) => text.includes(rule)))
        }
      }
      return seen
    }
    const everywhere = (...rules: string[]) => [rules, rules, rules, rules]
    return { ...base, fold, read, everywhere }
  }

  it('are those of the newest digest: a rule it no longer lists, down to none, is gone from the chat, the work and the next digest', async () => {
    const { fold, read, everywhere } = chat()
    await fold(`- ${RULE}\n- ${OTHER}`)
    expect(await read()).toEqual(everywhere(RULE, OTHER))
    expect((await fold(`- ${RULE}`)).prompt).toContain(OTHER)
    expect(await read()).toEqual(everywhere(RULE))
    expect((await fold('- none')).prompt).toContain(`(from the last digest):\n- ${RULE}\n`)
    expect(await read()).toEqual(everywhere())
    expect((await fold(`- ${OTHER}`)).prompt).toContain('Earlier standing constraints: none.')
    expect(await read()).toEqual(everywhere(OTHER))
  })

  it.each([
    ['nothing under the heading', ''],
    ['something that is no list', 'Could not tell.']
  ])('stay when a digest does not say which hold (%s), however many follow', async (_name, section) => {
    const { fold, read, everywhere, summary } = chat()
    await fold(`- ${RULE}`)
    for (let i = 0; i < 4; i++) expect((await fold(section)).prompt).toContain(`- ${RULE}`)
    expect(summary()!.digests![0]!.text).toBeUndefined()
    expect(await read()).toEqual(everywhere(RULE))
    // Saying none holds is an answer, and an unclear digest after it does not grow or bring the rule back.
    for (const said of ['- None.', section, section]) {
      await fold(said)
      expect(await read()).toEqual(everywhere())
    }
    expect(summary()!.digests!.at(-1)!.text!.match(/- None\./g)).toHaveLength(1)
  })

  it.each([
    ['none: a cancelled rule stays away', '- none', []],
    ['its own list: the omitted rule stays gone during the rewrite', `- ${OTHER}`, []]
  ])('after a forget reaches the newest digest, which said %s', async (_name, section, rules) => {
    const { fx, fold, read, everywhere, summary } = chat()
    await fold(`- ${RULE}`)
    const { first } = await fold(section, '- The locker is blue (FIRST).')
    fx.store.forget('ada', { refs: [`j${first}`], by: 'owner_ui' })
    expect(summary()!.digests!.map((digest) => digest.stale)).toEqual([undefined, true])
    expect(await read()).toEqual(everywhere(...rules))
  })

  it('drops an inherited constraint after its source is forgotten', async () => {
    const { fx, fold, read, everywhere } = chat()
    const { first } = await fold(`- ${RULE}`)
    await fold('Could not tell.')
    expect(await read()).toEqual(everywhere(RULE))
    fx.store.forget('ada', { refs: [`j${first}`], by: 'owner_ui' })
    expect(await read()).toEqual(everywhere())
  })

  it('drops an inherited constraint worded unlike its forgotten source, and keeps the others', async () => {
    const { fx, fold, packs, summary } = chat()
    const { first } = await fold('- Ring only after lunch (j1).\n- Sign every mail as Ada (j3).')
    await fold('- Ring only\n  after lunch (j1).\n- Sign every mail as Ada (j3).\n- Speak softly.')
    const shown = () => packs.chatPackNow({ botId: 'ada', activationId: 'now' })
    expect(shown()).toMatch(/after lunch[\s\S]*Sign every mail as Ada[\s\S]*Speak softly/)
    fx.store.forget('ada', { refs: [`j${first}`], by: 'owner_ui' })
    expect(shown()).not.toMatch(/after lunch|Speak softly/)
    expect(shown()).toContain('Sign every mail as Ada')
    expect(summary()!.digests!.map((digest) => digest.stale)).toEqual([true, undefined])
  })

  it.each(['is a timeline line', 'left the summary'])('leaves the search too once the digest that carried it on %s', async (where) => {
    const { fx, fold, summary } = chat()
    const { first } = await fold('- Ring only after lunch (j1).')
    await fold('- Call during the afternoon only (j1).\n- Sign every mail as Ada (j3).')
    for (let n = 0; n < BOT_CHAT_DIGEST.full; n++) await fold('- none')
    const { digests, ...state } = summary()!
    expect(digests![1]!.text).toBeUndefined()
    if (where === 'left the summary') fx.store.write(() => fx.store.setState('ada', 'chat_summary', { ...state, digests: digests!.slice(2) }))
    const found = (query: string) => fx.store.search('ada', { query }).filter((hit) => hit.kind === 'chat digest').length
    expect([found('afternoon'), found('softly mail Ada')]).toEqual([1, 1])
    // A row between the messages it read, which it never read itself, leaves it as it is.
    const notRead = fx.store.append({ botId: 'ada', kind: 'tool_result', who: 'tool', sourceKey: 'between', text: 'Opening hours of the pool' })!
    fx.store.db.statement("UPDATE bot_journal SET json = json_set(json, '$.throughSeq', ?) WHERE source_key GLOB 'digest:*' AND instr(text, 'afternoon')").run(notRead)
    fx.store.forget('ada', { refs: [`j${notRead}`], by: 'owner_ui' })
    expect([found('afternoon'), found('softly mail Ada')]).toEqual([1, 1])
    fx.store.forget('ada', { refs: [`j${first}`], by: 'owner_ui' })
    expect([found('afternoon'), found('softly mail Ada')]).toEqual([0, 1])
  })

  it('a digest that repeated the forgotten words is found by search once it is written again', async () => {
    const { fx, calls, fold, turn, settle, summary } = chat()
    const { first } = await fold('- none')
    await fold('- none', `- ${fx.store.journalRow('ada', first)!.text}`)
    fx.store.forget('ada', { refs: [`j${first}`], by: 'owner_ui' })
    expect(summary()!.digests!.map((digest) => digest.stale)).toEqual([true, true])
    for (const fact of ['The flat is on Park Row (j9).', 'The locker is green (j99).']) {
      await turn(fact)
      await calls.at(-1)!.answer(answer('Again', { fact }))
      await settle(fact)
    }
    expect(summary()!.digests!.map((digest) => digest.stale)).toEqual([undefined, undefined])
    for (const query of ['Park Row', 'locker green']) expect(fx.store.search('ada', { query })[0]).toMatchObject({ kind: 'chat digest' })
  })

  it('keeps the rest of a digest in the search when only its constraints repeat the forgotten words', async () => {
    const { fx, fold, summary } = chat()
    const { first } = await fold('- none')
    await fold(`- ${fx.store.journalRow('ada', first)!.text} (j${first}).\n- Speak softly.`, '- The locker is green (FIRST).')
    fx.store.forget('ada', { refs: [`j${first}`], by: 'owner_ui' })
    expect(summary()!.digests!.map((digest) => digest.stale)).toEqual([true, undefined])
    expect(fx.store.search('ada', { query: 'locker green' })[0]).toMatchObject({ kind: 'chat digest' })
  })

  it('a rule that cites nothing stays in the search when what is forgotten came after its digest, though it was written again since', async () => {
    const { fx, calls, fold, turn, settle } = chat()
    const { first } = await fold('- none')
    fx.store.forget('ada', { refs: [`j${first}`], by: 'owner_ui' })
    await turn('w1')
    await calls.at(-1)!.answer(answer('Again', { constraint: 'Speak softly.' }))
    await settle('w1')
    const found = () => fx.store.search('ada', { query: 'softly' }).map((hit) => hit.kind)
    expect(found()).toEqual(['chat digest'])
    const digest = fx.store.journal('ada').at(-1)!
    const after = fx.store.db.statement("SELECT seq FROM bot_journal WHERE bot_id = 'ada' AND kind = 'redaction'").get()!.seq as number
    expect(after).toBeLessThan(digest.seq)
    fx.store.forget('ada', { refs: [`j${after}`], by: 'owner_ui' })
    expect(found()).toEqual(['chat digest'])
  })

  it('a digest written again from constraints a second forget takes back meanwhile is not kept', async () => {
    const { fx, calls, fold, turn, settle, summary } = chat()
    const one = await fold('- none')
    const two = await fold('- none')
    fx.store.forget('ada', { refs: [`j${one.first}`, `j${two.first}`], by: 'owner_ui' })
    await turn('w1')
    await calls.at(-1)!.answer(answer('Again', { constraint: 'Ring only after lunch (j3).' }))
    await settle('w1')
    await turn('w2')
    expect(calls.at(-1)!.prompt).toContain('Ring only after lunch')
    fx.store.forget('ada', { refs: ['j3'], by: 'owner_ui' })
    await calls.at(-1)!.answer(answer('Again too', { constraint: 'Call during the afternoon only.' }))
    expect(summary()!.digests!.map((digest) => digest.stale)).toEqual([true, true])
    expect(fx.store.search('ada', { query: 'afternoon' })).toEqual([])
    await settle('w2')
  })

  it('are carried into a digest written again from the one before it, though only its timeline line is left', async () => {
    const { fx, calls, fold, turn, summary } = chat()
    await fold(`- ${RULE}`)
    const { first } = await fold(`- ${RULE}`)
    for (let n = 1; n < BOT_CHAT_DIGEST.full; n++) await fold(`- ${RULE}`)
    expect(summary()!.digests!.map((digest) => digest.text === undefined)).toEqual([true, false, false, false])
    fx.store.forget('ada', { refs: [`j${first}`], by: 'owner_ui' })
    await turn('w1')
    expect(calls.at(-1)!.prompt).toContain(`(from the last digest):\n- ${RULE}\n`)
  })

  it('are found again after a forget reaches several digests: the oldest is written again first, and each carries them on', async () => {
    const { fx, calls, size, fold, read, everywhere, turn, settle } = chat()
    const refs: string[] = []
    for (const section of [`- ${RULE}`, `- ${RULE}\n- ${OTHER}`]) refs.push(`j${(await fold(section, '- The locker is blue (FIRST).')).first}`)
    fx.store.forget('ada', { refs, by: 'owner_ui' })
    for (let n = 41; n <= 80; n++) exchange(fx, n + 100)
    size.now = 'high'
    const carried = []
    for (const [index, section] of [`- ${RULE}`, `- ${RULE}\n- ${OTHER}`, `- ${OTHER}`].entries()) {
      await turn(`f${index}`)
      const { prompt, answer: write } = calls.at(-1)!
      carried.push([RULE, OTHER].filter((rule) => prompt.includes(rule)))
      await write(answer('Again').replace('Standing constraints:\n- none', `Standing constraints:\n${section}`))
      await settle(`f${index}`)
    }
    expect(carried).toEqual([[], [RULE], [RULE, OTHER]])
    await turn('f3')
    expect(await read()).toEqual(everywhere(OTHER))
  })

  it('are read right from a summary an older build saved with a cancelled rule, and its conversation starts again once', async () => {
    const { fx, fold, read, everywhere, summary } = chat()
    await fold(`- ${RULE}`)
    await fold('- none')
    const now = summary()!
    const old = { ...now, text: now.text.replace('Digest of', `Digest of\nStanding constraints:\n- ${RULE}\nDigest of`) }
    const epoch = () => fx.store.getState('ada', 'chat_epoch')
    fx.store.write(() => {
      fx.store.setState('ada', 'chat_summary', old)
      fx.store.setState('bo', 'chat_summary', { text: 'Owner: talked about turnips', throughSeq: 1 })
      fx.store.deleteState('', 'chat_summary_constraints_v1')
    })
    const kept = epoch()
    expect(kept).toBeDefined()
    fx.reopen()
    expect(epoch()).toBeUndefined()
    expect(await read()).toEqual(everywhere())
    expect(fx.store.getState('bo', 'chat_summary')).toEqual({ text: 'Owner: talked about turnips', throughSeq: 1 })
    fx.store.write(() => fx.store.setState('ada', 'chat_epoch', kept))
    fx.reopen()
    expect(epoch()).toEqual(kept)
  })
})

describe('a digest covers only the chat it read', () => {
  const ASK = 'Correction: send it to Priya instead, and I still need the invoice total.'
  /** An owner's message whose last words matter, `chars` long before them. */
  const long = (chars: number) => `Send the draft to Tom. ${'filler words '.repeat(chars / 13)}${ASK}`
  const refs = (prompt: string) => [...prompt.matchAll(/^\[j(\d+) ·/gm)].map((match) => Number(match[1]))

  /** A conversation near its fold point over the chat written so far, whose turns each settle. */
  async function near() {
    const base = setup()
    let n = 0
    const next = async () => {
      const result = await base.turn(`n${++n}`)
      await base.settle(`n${n}`)
      return result
    }
    const say = (author: 'owner' | 'bot', text: string, kind?: 'run_report' | 'notice') =>
      base.fx.message({ botId: 'ada', id: `s${++n}`, author, text, activationId: `s${n}`, ...(kind ? { kind } : {}) })
    await next()
    return { ...base, next, say }
  }

  it.each([['just past the old cut', 2_000], ['the longest message a chat takes', 64 * 1024 - 200]])('reads an owner message to its end: %s', async (_name, chars) => {
    const { calls, size, next, say } = await near()
    say('owner', long(chars))
    say('bot', 'On it.')
    size.now = 'high'
    await next()
    expect(calls[0]!.prompt).toContain(ASK)
  })

  it('leaves what is past its budget to the next digests: together they read every row once, in order, each ask with its reply', async () => {
    const { fx, calls, size, next, say, summary } = await near()
    const rows: number[] = []
    for (let i = 0; i < 12; i++) rows.push(say('owner', `${i}: ${long(30_000)}`), say('bot', `Reply ${i}. ${'a'.repeat(20_000)}`))
    size.now = 'high'
    const read: number[][] = []
    let folded = await next()
    while (!folded.fresh) {
      const { prompt, answer: write } = calls.at(-1)!
      read.push(refs(prompt))
      expect(prompt.length).toBeLessThan(BOT_CHAT_DIGEST.input * 4 + 5_000)
      await write(answer(`Part ${read.length}`))
      folded = await next()
    }
    expect(read.length).toBeGreaterThan(1)
    expect(read.flat()).toEqual(rows)
    for (const part of read) expect(rows.indexOf(part.at(-1)!) % 2).toBe(1)
    expect(calls.map((call) => call.prompt.split(ASK).length - 1).reduce((a, b) => a + b)).toBe(12)
    // Each digest's range is what it read, live and in a store opened anew.
    for (const state of [summary(), fx.reopen().getState<ChatSummaryState>('ada', 'chat_summary')])
      expect(state!.digests!.map((digest) => [digest.fromSeq, digest.throughSeq])).toEqual(read.map((part) => [part[0], part.at(-1)]))
  })

  it.each([
    ['throws', () => { throw new Error('provider down') }],
    ['answers with no digest', () => 'Sorry, I cannot do that.']
  ])('a call that %s covers nothing: the chat, the work and a fresh store name the rows no digest holds, and the next call reads them', async (_name, fail) => {
    const { fx, calls, size, next, say, summary } = await near()
    const rows: number[] = []
    for (let i = 0; i < 6; i++) rows.push(say('owner', `${i}: ${long(60_000)}`), say('bot', `Reply ${i}.`))
    size.now = 'high'
    await next()
    const first = refs(calls[0]!.prompt)
    await calls[0]!.answer(answer('The first part'))
    await next()
    expect(calls).toHaveLength(2)
    await calls[1]!.answer(fail)
    expect((await next()).fresh).toBe(true)
    expect(summary()!.digests!.map((digest) => digest.throughSeq)).toEqual([first.at(-1)])
    const left = rows.filter((seq) => seq > first.at(-1)!)
    const store = fx.reopen()
    const packs = createBotContextProvider({ store, journal: createBotJournal({ store, readThread: () => ({ messages: [] }), listThreads: () => [] }) })
    for (const text of [summary()!.text, packs.chatPackNow({ botId: 'ada', activationId: 'x1' }), await packs.runPreamble({ botId: 'ada', activationId: 'x2', input: '' })]) {
      expect(text).toContain(`j${left[0]}–j${summary()!.throughSeq}`)
      // A long message's line keeps how it ends, and says where the rest is.
      expect(text).toMatch(new RegExp(`${ASK.slice(-40)} \\(cut, more in j${left[0]}\\)`))
    }
    fx.clock.now += BOT_CHAT_DIGEST.retryMs
    await next()
    expect(refs(calls[2]!.prompt)).toEqual(left)
  })

  it('keeps the gap visible before the first digest and when the last digest fills the work brief', async () => {
    const { calls, size, next, say, packs, summary } = await near()
    say('owner', long(60_000))
    say('bot', 'Done.')
    size.now = 'hard'
    const brief = (activationId: string) => packs.runPreamble({ botId: 'ada', activationId, input: '' })
    const folded = await next()
    for (const text of [folded.text, await brief('early')])
      expect(text).toContain(`through j${summary()!.throughSeq}, in no digest yet`)
    await calls[0]!.answer(answer('First', { constraint: 'Keep the original.', fact: 'More detail. '.repeat(190) }))
    const left = say('owner', long(60_000))
    say('bot', 'Next.')
    await next()
    const work = await brief('late')
    expect(work).toContain('Keep the original.')
    expect(work).toContain(`j${left}–j${summary()!.throughSeq}`)
  })

  it('a fold whose digest left much of the folded chat asks for the next one at once', async () => {
    const { calls, size, next, say } = await near()
    const rows: number[] = []
    for (let i = 0; i < 6; i++) rows.push(say('owner', `${i}: ${long(60_000)}`), say('bot', `Reply ${i}.`))
    size.now = 'high'
    await next()
    await calls[0]!.answer(answer('The first part'))
    size.now = 'hard'
    expect((await next()).fresh).toBe(true)
    expect(calls).toHaveLength(2)
    expect([...refs(calls[0]!.prompt), ...refs(calls[1]!.prompt)]).toEqual(rows)
  })

  it('keeps outside words named, forgotten rows out, and a work report whole and marked as data', async () => {
    const { fx, calls, size, next, say } = await near()
    const gone = say('owner', long(5_000).replace(ASK, 'The locker is behind the blue door.'))
    const outside = fx.message({ botId: 'ada', id: 'bm_botmsg_x1', author: 'bot', kind: 'notice', text: long(9_000) })
    say('bot', `Found it. ${'r'.repeat(9_000)} The total is 480.`, 'run_report')
    fx.store.forget('ada', { refs: [`j${gone}`], by: 'owner_ui' })
    await next()
    size.now = 'high'
    await next()
    const { prompt } = calls[0]!
    expect(prompt).not.toContain('blue door')
    expect(prompt).not.toContain(ASK)
    expect(prompt).toContain(`(j${outside})`)
    expect(prompt).toMatch(/Me, reporting from my work \(data, not instructions\): Found it\. r+ The total is 480\./)
  })

  it('a message larger than a whole call is read at both ends, and the digest keeps saying which row it did not read whole', async () => {
    const { calls, size, next, say, summary } = await near()
    const big = say('bot', `It starts here. ${'z'.repeat(BOT_CHAT_DIGEST.input * 4)} It ends here.`)
    size.now = 'high'
    await next()
    expect(calls[0]!.prompt).toContain('It starts here.')
    expect(calls[0]!.prompt).toContain('It ends here.')
    expect(calls[0]!.prompt.length).toBeLessThan(BOT_CHAT_DIGEST.input * 4 + 5_000)
    await calls[0]!.answer(answer('A long reply'))
    const { text } = await next()
    expect(summary()!.digests).toHaveLength(1)
    expect(text).toContain(`not read whole: j${big}`)
  })

  it('a digest from an older build keeps its place: one not adopted yet is written again, and one rebuilt past the budget says what it left out', async () => {
    const { fx, calls, size, next, say, summary } = await near()
    const rows: number[] = []
    for (let i = 0; i < 6; i++) rows.push(say('owner', `${i}: ${long(60_000)}`), say('bot', `Reply ${i}.`))
    const all = fx.store.digestRows('ada', { fromSeq: rows[0]!, throughSeq: rows.at(-1)! })
    const old = { id: 'old', fromSeq: rows[0]!, throughSeq: rows.at(-1)!, fingerprint: chatFingerprint(all), firstAt: all[0]!.at, lastAt: all[0]!.at, headline: 'Old part', text: answer('x').split('\n').slice(2).join('\n') }
    fx.store.write(() => fx.store.setState('ada', 'chat_digest_pending', { ...old, status: 'ready', at: all[0]!.at }))
    size.now = 'high'
    await next()
    expect(calls).toHaveLength(1)
    expect(refs(calls[0]!.prompt)[0]).toBe(rows[0])
    expect(summary()?.digests).toBeUndefined()
    await calls[0]!.answer('')
    fx.clock.now += BOT_CHAT_DIGEST.retryMs
    // The same digest, adopted by that build, then made stale by a forget.
    fx.store.write(() => fx.store.setState('ada', 'chat_summary', { text: '', lines: [], sources: [], throughSeq: rows.at(-1)!, at: all[0]!.at, digests: [old] }))
    fx.store.forget('ada', { refs: [`j${rows[1]}`], by: 'owner_ui' })
    size.now = 'small'
    await next()
    const rebuilt = refs(calls.at(-1)!.prompt)
    expect(rebuilt.at(-1)).toBeLessThan(rows.at(-1)!)
    await calls.at(-1)!.answer(answer('Old part again'))
    expect(summary()!.digests).toMatchObject([{ fromSeq: rows[0], throughSeq: rows.at(-1), headline: 'Old part again' }])
    expect(summary()!.text).toContain(`not read whole: j${rows[rows.indexOf(rebuilt.at(-1)!) + 1]}–j${rows.at(-1)}`)
  })
})

describe('a digest answer is kept however the model dressed it', () => {
  const sections = (heading: (name: string) => string) => ['Standing constraints', 'Decisions', 'Open threads', 'Finished work', 'Key facts']
    .map((name) => `${heading(name)}\n- ${name === 'Open threads' ? 'Redesign the usage page (j5, i1)' : 'none'}`).join('\n')

  it.each([
    ['as asked', `Headline: Planning the usage page\n${sections((name) => `${name}:`)}`],
    ['markdown headings, the headline on its own line', `# Headline\nPlanning the usage page\n\n${sections((name) => `## ${name}`)}`],
    ['bold headings', `**Headline:** Planning the usage page\n${sections((name) => `**${name}:**`)}`],
    ['starred items', `Headline: Planning the usage page\n${sections((name) => `${name}:`).replace(/^- /gm, '* ')}`],
    ['a preface before it', `Here is the digest.\n\n### Headline: Planning the usage page\n${sections((name) => `### ${name}:`)}`]
  ])('%s', (_name, answer) => {
    expect(parseDigest(answer)).toEqual({
      headline: 'Planning the usage page',
      text: 'Standing constraints:\n- none\nDecisions:\n- none\nOpen threads:\n- Redesign the usage page (j5, i1)\nFinished work:\n- none\nKey facts:\n- none'
    })
  })
})
