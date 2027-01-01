import { afterEach, expect, it } from 'vitest'
import { createBotJournal } from '../../../src/mms/bots/memory/capture'
import { createBotContextProvider, GROUP_TURN_PACK } from '../../../src/mms/bots/memory/contextPack'
import { BOT_CHANGELOG_LATEST } from '../../../src/mms/bots/changelog'
import { disposeFixtures, memoryFixture } from './memoryFixture'

/** A Group mention's turn (issue #3287, D5) runs in an isolated context: nothing of the owner's chat or memory. */

afterEach(disposeFixtures)
const SEL = { instanceId: 'claude', model: 'claude-opus' }

it("never puts the owner's chat or saved memory in a Group turn's prompt, on any path", async () => {
  const fx = memoryFixture()
  fx.store.write(() => fx.store.setState('ada', 'changelog_seen', BOT_CHANGELOG_LATEST))
  const journal = createBotJournal({ store: fx.store, readThread: () => ({ messages: [] }), listThreads: () => [] })
  const provider = createBotContextProvider({
    store: fx.store,
    journal,
    situation: () => ({ ownerName: 'Ada Owner', work: [{ workId: 'act_w', title: 'SECRET merger memo', standing: { is: 'working' }, startedAt: '2026-11-07T10:00:00.000Z' }] }),
    scopedTurn: (_botId, activationId) => activationId.startsWith('g')
  })
  fx.message({ botId: 'ada', id: 'o1', author: 'owner', text: 'SECRET OWNER CHAT about the merger.', activationId: 'a1' })
  expect('error' in fx.store.save('ada', { lane: 'chat', kind: 'owner', text: 'SECRET MEMORY: the safe code is 4411.' })).toBe(false)

  // The owner's own turn sees its memory, as before.
  const owner = await provider.chatContext({ botId: 'ada', activationId: 'a1', start: true, selection: SEL, keep: () => undefined })
  expect(owner.text).toContain('SECRET MEMORY')
  expect(owner.text).toContain('SECRET merger memo')

  // A Group turn: a fresh start, a continuation of the running epoch, the plain pack and the preamble.
  const packs = [
    (await provider.chatContext({ botId: 'ada', activationId: 'g1', start: true, selection: SEL, keep: () => undefined })).text,
    (await provider.chatContext({ botId: 'ada', activationId: 'g2', start: false, selection: SEL, keep: () => undefined })).text,
    await provider.chatPackNow({ botId: 'ada', activationId: 'g3' }),
    await provider.chatPreamble({ botId: 'ada', activationId: 'g4' })
  ]
  for (const text of packs) {
    expect(text).toBe(GROUP_TURN_PACK)
    expect(text).not.toContain('SECRET')
    expect(text).not.toContain('Ada Owner')
  }
  // Nor the work that goes on, read again for a turn that goes on.
  expect(provider.chatWorkNow({ botId: 'ada', activationId: 'g5', work: { jobs: [], replyTo: [], related: [], words: '', touched: {} } })).toBe('')
})
