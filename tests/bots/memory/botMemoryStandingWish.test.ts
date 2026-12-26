import { afterEach, describe, expect, it } from 'vitest'
import { createBotMemoryAdmin } from '../../../src/mms/bots/memory/admin'
import { createBotJournal } from '../../../src/mms/bots/memory/capture'
import { createBotContextProvider } from '../../../src/mms/bots/memory/contextPack'
import { disposeFixtures, memoryFixture, type MemoryFixture } from './memoryFixture'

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
