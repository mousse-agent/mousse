import { afterEach, describe, expect, it, vi } from 'vitest'
import { createBotMemoryAdmin } from '../../../src/mms/bots/memory/admin'
import { createBotJournal } from '../../../src/mms/bots/memory/capture'
import { createBotContextProvider } from '../../../src/mms/bots/memory/contextPack'
import { saveMissedWishes, WISH_OVER_CAP_KEY } from '../../../src/mms/bots/memory/standingWish'
import { disposeFixtures, later, memoryFixture, type MemoryFixture } from './memoryFixture'

/**
 * The missed-wish fallback: a standing wish the owner states in the chat is kept as an owner entry
 * when the turn ends without a memory_save; one-off requests and duplicates are not.
 */

afterEach(disposeFixtures)

const EM = "From now on don't use em dashes."

function chat(fx: MemoryFixture) {
  const journal = createBotJournal({ store: fx.store, readThread: () => ({ messages: [] }), listThreads: () => [] })
  const provider = createBotContextProvider({ store: fx.store, journal })
  let n = 0
  const turn = async (text: string, options: { activationId?: string; endedBy?: 'settled' | 'failed'; modelSaves?: string } = {}) => {
    const activationId = options.activationId ?? `act-${++n}`
    fx.message({ botId: 'ada', id: `msg-${++n}`, author: 'owner', text, activationId })
    if (options.modelSaves) {
      fx.store.append({ botId: 'ada', kind: 'tool_call', lane: 'chat', activationId, sourceKey: `t:${n}`, who: 'bot', text: 'memory_save', json: { tool: 'memory_save' } })
      fx.store.save('ada', { lane: 'chat', kind: 'owner', text: options.modelSaves, activationId })
    }
    await provider.afterDispatch({ botId: 'ada', activationId, dispatchId: `d-${n}`, lane: 'chat', memoryLane: 'chat', threadId: 'home', endedBy: options.endedBy ?? 'settled' })
  }
  const entries = () => fx.store.list('ada').entries.map((entry) => ({ kind: entry.kind, text: entry.text, by: entry.by }))
  return { turn, entries }
}

describe('the missed-wish fallback', () => {
  it('saves "from now on don\'t use em dashes" verbatim when the model did not', async () => {
    const fx = memoryFixture()
    const { turn, entries } = chat(fx)
    await turn(`  ${EM}  `)
    expect(entries()).toEqual([{ kind: 'owner', text: EM, by: 'you said' }])
    // The next dispatch's pack carries it.
    const journal = createBotJournal({ store: fx.store, readThread: () => ({ messages: [] }), listThreads: () => [] })
    expect(await createBotContextProvider({ store: fx.store, journal }).chatPreamble({ botId: 'ada', activationId: 'act-next' })).toContain(EM)
  })

  it('tells the next chat about wishes refused at the cap, until a carrying turn settles', async () => {
    const fx = memoryFixture()
    for (let n = 0; n < 6; n++) {
      expect(fx.store.save('ada', { lane: 'chat', kind: 'owner', text: `Fact ${n}: ${'ordinary words '.repeat(30)}`.slice(0, 400) })).not.toHaveProperty('error')
    }
    const { turn } = chat(fx)
    await turn(EM)
    await turn('Always keep your replies short.')
    expect(fx.store.active('ada')).toHaveLength(6)
    // Reopen to prove that the notice survives a service restart.
    const store = fx.reopen()
    const journal = createBotJournal({ store, readThread: () => ({ messages: [] }), listThreads: () => [] })
    const packs = createBotContextProvider({ store, journal })
    const next = await packs.chatPreamble({ botId: 'ada', activationId: 'next' })
    const situation = next.slice(next.indexOf('Situation:'))
    expect(situation).toContain('2 standing wishes')
    expect(situation).toContain('full')
    expect(situation).not.toMatch(/ask .*which notes to drop/i)
    expect(await packs.runPreamble({ botId: 'ada', activationId: 'run' })).not.toContain('2 standing wishes')
    const end = { botId: 'ada', activationId: 'next', dispatchId: 'd-next', lane: 'chat' as const, memoryLane: 'chat' as const, threadId: 'home' }
    await packs.afterDispatch({ ...end, endedBy: 'failed' })
    expect(await packs.chatPreamble({ botId: 'ada', activationId: 'retry' })).toContain('2 standing wishes')
    await packs.afterDispatch({ ...end, endedBy: 'settled', consult: true })
    expect(await packs.chatPreamble({ botId: 'ada', activationId: 'after-consult' })).toContain('2 standing wishes')
    // A third wish fails during the turn carrying the first two; only those two are acknowledged.
    fx.message({ botId: 'ada', id: 'new-wish', author: 'owner', text: 'Never use emoji.', activationId: 'next' })
    await packs.afterDispatch({ ...end, endedBy: 'settled' })
    await packs.afterDispatch({ ...end, endedBy: 'settled' })
    const last = await packs.chatPreamble({ botId: 'ada', activationId: 'last' })
    expect(last).toContain('1 standing wish')
    await packs.afterDispatch({ ...end, activationId: 'last', endedBy: 'settled' })
    const done = await packs.chatPreamble({ botId: 'ada', activationId: 'done' })
    expect(done.slice(done.indexOf('Situation:'))).not.toContain('standing wish')
  })

  it('skips a turn that failed, and keeps a removed entry removed until the owner says it again', async () => {
    const fx = memoryFixture()
    const { turn, entries } = chat(fx)
    await turn('Always answer in British English.', { endedBy: 'failed' })
    expect(entries()).toEqual([])
    await turn('Always answer in British English.')
    expect(entries()).toHaveLength(1)
    createBotMemoryAdmin({ store: fx.store }).forget('ada', 'm1')
    expect(entries()).toEqual([])
    // A later unrelated turn does not bring it back.
    await turn('Thanks, that helps.')
    expect(entries()).toEqual([])
  })
})

/**
 * A reversal replaces the default it reverses only when the journal shows the owner stated that same
 * rule earlier. Inputs that change the outcome: who wrote the old entry (the owner's message, the
 * model quoting it, the owner in Settings, another bot), whether the words name the same target, how
 * long either one lasts, which came later, and whether the replacement fits.
 */
describe('an owner reversal of a saved wish', () => {
  const BACK = 'From now on use em dashes again.'

  function owner(fx: MemoryFixture, store = fx.store) {
    const say = (text: string, options: { activationId?: string; json?: Record<string, unknown> } = {}) => {
      later(fx, 1_000)
      const activationId = options.activationId ?? `say-${fx.clock.now}`
      const seq = fx.message({ botId: 'ada', id: `say-msg-${fx.clock.now}`, author: 'owner', text, activationId })
      if (options.json) fx.db.statement('UPDATE bot_journal SET json = ? WHERE seq = ?').run(JSON.stringify(options.json), seq)
      return activationId
    }
    const settle = (activationId: string) => { later(fx, 1_000); return saveMissedWishes(store, 'ada', activationId) }
    const wish = (text: string, options: { json?: Record<string, unknown> } = {}) => settle(say(text, options))
    const active = () => store.active('ada').map((entry) => entry.text)
    return { say, settle, wish, active }
  }

  it.each([
    [EM, BACK],
    ['Always use em dashes.', 'Stop using em dashes.'],
    ['No more emojis in replies.', 'From now on you can use emojis in replies.'],
    ['Always reply in French.', 'Stop replying in French.']
  ])('replaces %j with %j, as a new version that survives a restart', (before, after) => {
    const fx = memoryFixture()
    const { wish } = owner(fx)
    expect(wish(before)).toEqual([before])
    expect(wish(after)).toEqual([after])
    const reopened = fx.reopen()
    expect(reopened.active('ada').map(({ ref, text }) => ({ ref, text }))).toEqual([{ ref: 'm1v2', text: after }])
    expect(reopened.versions('ada', 'm1').map(({ status, text }) => ({ status, text }))).toEqual([
      { status: 'superseded', text: before }, { status: 'active', text: after }
    ])
  })

  it('replaces the entry the model or the owner wrote for a rule the owner stated', () => {
    const fx = memoryFixture()
    const { say, settle, wish, active } = owner(fx)
    const first = say(EM)
    fx.store.save('ada', { lane: 'chat', kind: 'owner', text: 'The owner wants no em dashes.', activationId: first })
    settle(first)
    expect(wish(BACK)).toEqual([BACK])
    expect(active()).toEqual([BACK])
    later(fx, 1_000)
    createBotMemoryAdmin({ store: fx.store }).edit('ada', 'm1v2', 'Never use em dashes')
    expect(wish('Always use em dashes.')).toEqual(['Always use em dashes.'])
    expect(active()).toEqual(['Always use em dashes.'])
  })

  it('settles both messages of one turn on the later one', () => {
    const fx = memoryFixture()
    const { say, settle, active } = owner(fx)
    say(EM, { activationId: 'one' })
    say(BACK, { activationId: 'one' })
    settle('one')
    expect(active()).toEqual([BACK])
  })

  it('ends a contradiction an earlier version saved', () => {
    const fx = memoryFixture()
    const { say, wish, active } = owner(fx)
    for (const text of [EM, BACK]) fx.store.save('ada', { lane: 'chat', kind: 'owner', text, activationId: say(text) })
    expect(active()).toEqual([EM, BACK])
    expect(wish(EM)).toEqual([EM])
    expect(active()).toEqual([EM])
  })

  it.each([
    ['a narrower target', 'Never use emojis in client emails.', 'Always use emojis.'],
    ['another target', 'Never use emojis in emails.', 'Always use emojis in replies.'],
    ['other words around the same subject', 'Never use long dashes in replies.', 'Always use short dashes in replies.']
  ])('keeps both wishes for %s', (_case, before, after) => {
    const fx = memoryFixture()
    const { wish, active } = owner(fx)
    wish(before)
    expect(wish(after)).toEqual([after])
    expect(active()).toEqual([before, after])
  })

  it.each([
    'Never use em dashes just this once.',
    "Don't use em dashes in this reply.",
    "Don't use em dashes for this email.",
    "Don't use em dashes until Friday."
  ])('saves no default for the exception %j', (exception) => {
    const fx = memoryFixture()
    const { wish, active } = owner(fx)
    wish('Always use em dashes.')
    expect(wish(exception)).toEqual([])
    expect(active()).toEqual(['Always use em dashes.'])
  })

  it('leaves an entry that ends by itself alone', () => {
    const fx = memoryFixture()
    const { say, wish, active } = owner(fx)
    const first = say('Always use em dashes.')
    fx.store.save('ada', { lane: 'chat', kind: 'owner', text: 'Always use em dashes.', activationId: first, expiresAt: '2026-11-12' })
    expect(wish(EM)).toEqual([EM])
    expect(active()).toEqual(['Always use em dashes.', EM])
  })

  it.each([
    ['the model wrote with no such message from the owner', (fx: MemoryFixture) => {
      fx.store.save('ada', { lane: 'chat', kind: 'owner', text: EM, activationId: owner(fx).say('Morning.') })
    }],
    ['another bot asked for', (fx: MemoryFixture) => {
      owner(fx).say('Morning.')
      fx.message({ botId: 'ada', id: 'bm_botmsg_sibling_1', author: 'bot', kind: 'notice', text: EM, activationId: 'sibling' })
      fx.store.save('ada', { lane: 'chat', kind: 'owner', text: EM, activationId: 'sibling' })
    }],
    ["another bot's owner chat holds", (fx: MemoryFixture) => {
      fx.message({ botId: 'bob', id: 'bob-1', author: 'owner', text: EM, activationId: 'shared' })
      fx.store.save('ada', { lane: 'chat', kind: 'owner', text: EM, activationId: 'shared' })
    }],
    ['the owner said about one message', (fx: MemoryFixture) => {
      owner(fx).wish(EM, { json: { replyTo: 'bm_draft' } })
    }]
  ])('neither replaces nor contradicts an entry %s', (_case, seed) => {
    const fx = memoryFixture()
    seed(fx)
    const { say, settle, active } = owner(fx)
    expect(active()).toEqual([EM])
    expect(settle(say(BACK, { activationId: 'back' }))).toEqual([])
    expect(active()).toEqual([EM])
    expect(fx.store.current('ada', 'm1')).toMatchObject({ version: 1, status: 'active' })
  })

  it.each([
    ['names its target only by the chat around it', 'Always do that.', 'Never do that again.'],
    ['says the same words about the opposite order', 'Always put summaries before tables.', 'Never put tables before summaries.']
  ])('does not reverse a wish that %s', (_case, before, after) => {
    const fx = memoryFixture()
    const { wish, active } = owner(fx)
    wish(before)
    expect(wish(after)).toEqual([])
    expect(active()).toEqual([before])
  })

  it.each([
    ['Always put summaries before tables.', 'Never put tables before summaries.', 'Never put summaries before tables.'],
    ['Always send reports from Alice to Bob.', 'Never send reports from Bob to Alice.', 'Never send reports from Alice to Bob.'],
    ['Always send reports from Alice to Bob.', 'Always send reports from Bob to Alice.', 'Never send reports from Alice to Bob.']
  ])('replaces %j and leaves the other direction %j alone', (reversed, other, after) => {
    const fx = memoryFixture()
    const { say, wish } = owner(fx)
    for (const text of [reversed, other]) fx.store.save('ada', { lane: 'chat', kind: 'owner', text, activationId: say(text) })
    expect(wish(after)).toEqual([after])
    const reopened = fx.reopen()
    expect(reopened.active('ada').map(({ ref, text }) => ({ ref, text })).sort((a, b) => a.ref.localeCompare(b.ref)))
      .toEqual([{ ref: 'm1v2', text: after }, { ref: 'm2', text: other }])
    expect(reopened.versions('ada', 'm2')).toHaveLength(1)
  })

  it.each([
    ['Always use em dashes.', 'The owner wants em dashes.', EM],
    [EM, 'The owner wants me to stop using em dashes.', BACK]
  ])('replaces what the owner said as %j and the model saved as %j', (said, saved, after) => {
    const fx = memoryFixture()
    const { say, wish, active } = owner(fx)
    fx.store.save('ada', { lane: 'chat', kind: 'owner', text: saved, activationId: say(said) })
    expect(wish(after)).toEqual([after])
    expect(active()).toEqual([after])
  })

  it('does not replace an entry that turned around what the owner said', () => {
    const fx = memoryFixture()
    const { say, wish, active } = owner(fx)
    const saved = 'Always put summaries before tables.'
    fx.store.save('ada', { lane: 'chat', kind: 'owner', text: saved, activationId: say('Always put tables before summaries.') })
    expect(wish('Never put summaries before tables.')).toEqual([])
    expect(active()).toEqual([saved])
  })

  it('merges another entry for the rule only when the owner stated that one too', () => {
    const fx = memoryFixture()
    const { say, wish, active } = owner(fx)
    const save = (text: string, said: string) => fx.store.save('ada', { lane: 'chat', kind: 'owner', text, activationId: say(said) })
    save(EM, EM)
    save('Always use em dashes.', 'Always use em dashes.')
    save('Use em dashes.', 'Morning.')
    expect(wish(BACK)).toEqual([BACK])
    expect(active().sort()).toEqual([BACK, 'Use em dashes.'].sort())
    expect(fx.store.current('ada', 'm2')).toMatchObject({ status: 'superseded', reason: 'merged into m1v2' })
    expect(fx.store.current('ada', 'm3')).toMatchObject({ version: 1, status: 'active' })
  })

  it.each([
    ['Always scrap old drafts in replies.', 'Never scrape old drafts in replies.'],
    ['Always scrap old drafts in replies.', 'Stop scraping old drafts in replies.']
  ])('takes the verbs of %j and %j for two rules', (before, after) => {
    const fx = memoryFixture()
    const { wish, active } = owner(fx)
    wish(before)
    expect(wish(after)).toEqual([after])
    expect(active()).toEqual([before, after])
  })

  it.each([
    ['Always scrape old drafts in replies.', 'Stop scraping old drafts in replies.'],
    ['Always scrap old drafts in replies.', 'Stop scrapping old drafts in replies.'],
    ['Always be brief.', 'Stop being brief.']
  ])('takes the verbs of %j and %j for one rule', (before, after) => {
    const fx = memoryFixture()
    const { wish, active } = owner(fx)
    wish(before)
    expect(wish(after)).toEqual([after])
    expect(active()).toEqual([after])
  })

  it("does not take another bot's message as the owner's reversal", () => {
    const fx = memoryFixture()
    const { wish, settle, active } = owner(fx)
    wish(EM)
    fx.message({ botId: 'ada', id: 'bm_botmsg_sibling_2', author: 'bot', kind: 'notice', text: BACK, activationId: 'sibling' })
    expect(settle('sibling')).toEqual([])
    expect(active()).toEqual([EM])
  })

  it('keeps an edit the owner made after the message, before or while it is saved', () => {
    for (const during of [false, true]) {
      const fx = memoryFixture()
      const { say, settle, wish, active } = owner(fx)
      wish(EM)
      const back = say(BACK)
      later(fx, 1_000)
      const edit = () => createBotMemoryAdmin({ store: fx.store }).edit('ada', 'm1', 'Never use em dashes')
      if (during) {
        const save = fx.store.save.bind(fx.store)
        vi.spyOn(fx.store, 'save').mockImplementationOnce((botId, input) => {
          fx.store.save = save
          edit()
          return save(botId, input)
        })
      } else edit()
      expect(settle(back)).toEqual([])
      expect(active()).toEqual(['Never use em dashes'])
      expect(fx.store.current('ada', 'm1')).toMatchObject({ version: 2, writtenIn: 'owner_ui' })
    }
  })

  it('replaces at the owner limit after a restart, and reports one that does not fit', () => {
    const fx = memoryFixture()
    owner(fx).wish(EM)
    // 8 tokens for the wish, 592 for the rest: exactly the 600 of owner memory.
    for (let n = 0; n < 6; n++) {
      const text = `Fact ${n}: ${'ordinary words '.repeat(30)}`.slice(0, n < 5 ? 400 : 368).trimEnd().padEnd(n < 5 ? 400 : 368, 'x')
      expect(fx.store.save('ada', { lane: 'chat', kind: 'owner', text })).not.toHaveProperty('error')
    }
    const store = fx.reopen()
    expect(store.list('ada').capacity?.owner.remaining).toBe(0)
    const { say, settle, active } = owner(fx, store)
    expect(settle(say(BACK, { activationId: 'fits' }))).toEqual([BACK])
    expect(active()).toHaveLength(7)
    expect(active()).toContain(BACK)
    expect(active()).not.toContain(EM)
    const longer = 'Going forward please do not use em dashes any more.'
    expect(settle(say(longer, { activationId: 'too-long' }))).toEqual([])
    expect(active()).toContain(BACK)
    expect(active()).not.toContain(longer)
    expect(store.getState('ada', WISH_OVER_CAP_KEY)).toBe(1)
  })
})
