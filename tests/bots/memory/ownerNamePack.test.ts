import { afterEach, describe, expect, it } from 'vitest'
import { createBotJournal } from '../../../src/mms/bots/memory/capture'
import { createBotContextProvider, OWNER_NAME_INVITATION_LINE, OWNER_NAME_UNSET_LINE, type BotContextPackOptions } from '../../../src/mms/bots/memory/contextPack'
import { BOT_CHANGELOG_LATEST } from '../../../src/mms/bots/changelog'
import { disposeFixtures, memoryFixture, type MemoryFixture } from './memoryFixture'

/**
 * What a bot is told about its owner's name (docs/plans/what-bots-call-you.md): the situation's `owner` line on every
 * pack, set or not, the name quoted as data; and the ask only in the chat pack of the one turn that holds it.
 */

afterEach(disposeFixtures)

function packs(fx: MemoryFixture, extra: Partial<BotContextPackOptions>) {
  fx.store.write(() => fx.store.setState('ada', 'changelog_seen', BOT_CHANGELOG_LATEST))
  const journal = createBotJournal({ store: fx.store, readThread: () => ({ messages: [] }), listThreads: () => [] })
  return createBotContextProvider({ store: fx.store, journal, ...extra })
}

describe('the owner line', () => {
  it.each([
    ['a name', 'Sam', 'What to call the owner: "Sam".'],
    ['no name', null, OWNER_NAME_UNSET_LINE],
    ['a name with quotes in it, as data', 'Sam "the boss"', 'What to call the owner: "Sam \\"the boss\\"".']
  ])('%s: in the chat pack and the run pack alike', async (_label, ownerName, line) => {
    const fx = memoryFixture()
    const provider = packs(fx, { situation: () => ({ ownerName, language: 'English' }) })
    const chat = await provider.chatPreamble({ botId: 'ada', activationId: 'act-1' })
    const run = await provider.runPreamble({ botId: 'ada', activationId: 'run-1', input: 'Check the feed.' })
    for (const pack of [chat, run]) {
      expect(pack).toContain(line)
      expect(pack).toContain('The owner writes in English.')
      expect(pack).not.toContain(OWNER_NAME_INVITATION_LINE)
    }
  })
})

describe('a pack frozen before the upgrade', () => {
  it('is built again, the chat turn of a running epoch\'s and a run\'s, and then stays frozen', async () => {
    const fx = memoryFixture()
    const provider = packs(fx, { situation: () => ({ ownerName: null }) })
    const old = 'Situation:\nThe owner is Wobbly Pickle and writes in English.'
    fx.store.write(() => {
      fx.store.setState('ada', 'pack:run-1', { text: old, at: '2026-11-29T10:00:00.000Z' })
      fx.store.setState('ada', 'pack:act-2', { text: old, epochId: 'e:act-1', fresh: false, at: '2026-11-29T10:00:00.000Z' })
    })
    const run = await provider.runPreamble({ botId: 'ada', activationId: 'run-1', input: 'Check the feed.' })
    const chat = await provider.chatContext({ botId: 'ada', activationId: 'act-2', start: false, selection: { instanceId: 'pi:x', model: 'm' }, keep: () => undefined })
    for (const text of [run, chat.text]) {
      expect(text).toContain(OWNER_NAME_UNSET_LINE)
      expect(text).not.toContain('Wobbly Pickle')
    }
    // Frozen again in this format: a continuation sends the same text.
    expect(await provider.runPreamble({ botId: 'ada', activationId: 'run-1', input: 'Check the feed.' })).toBe(run)
  })
})

describe('a chat epoch\'s pack an older build froze and never sent', () => {
  const SEL = { instanceId: 'claude', model: 'claude-opus' }
  /** The pack frozen for `activationId` as an older build kept it: without this build's format version. */
  const asOlderBuildFroze = (fx: MemoryFixture, activationId: string) => {
    const { v: _version, ...older } = fx.store.getState<{ text: string; v?: number }>('ada', `pack:${activationId}`)!
    fx.store.write(() => fx.store.setState('ada', `pack:${activationId}`, older))
  }

  it('an update is built again from where it started: the work report it held still reaches the conversation', async () => {
    const fx = memoryFixture()
    const provider = packs(fx, { situation: () => ({ ownerName: null }) })
    const turn = (activationId: string) => provider.chatContext({ botId: 'ada', activationId, start: true, selection: SEL, keep: () => undefined })
    fx.message({ botId: 'ada', id: 'o1', author: 'owner', text: 'Owner message 1.', activationId: 'a1' })
    expect(await turn('a1')).toMatchObject({ fresh: true })
    fx.message({ botId: 'ada', id: 'b1', author: 'bot', text: 'Bot reply 1.', activationId: 'a1' })
    await provider.afterDispatch({ botId: 'ada', activationId: 'a1', dispatchId: 'a1:1', lane: 'chat', memoryLane: 'chat', threadId: 'home', endedBy: 'settled' })
    fx.message({ botId: 'ada', id: 'r1', author: 'bot', kind: 'run_report', text: 'Work report: the archive export has finished.', activationId: 'w1' })
    fx.message({ botId: 'ada', id: 'o2', author: 'owner', text: 'Owner message 2.', activationId: 'a2' })
    // Built and frozen, the epoch's cursor moved past the report; then the service stopped before the turn was sent.
    expect((await turn('a2')).text).toContain('the archive export has finished')
    asOlderBuildFroze(fx, 'a2')
    const again = await turn('a2')
    expect(again).toMatchObject({ fresh: false })
    expect(again.text).toContain('the archive export has finished')
  })

  it('an epoch\'s start is built again as a start', async () => {
    const fx = memoryFixture()
    const provider = packs(fx, { situation: () => ({ ownerName: null }) })
    const turn = (activationId: string) => provider.chatContext({ botId: 'ada', activationId, start: true, selection: SEL, keep: () => undefined })
    expect(await turn('a1')).toMatchObject({ fresh: true })
    asOlderBuildFroze(fx, 'a1')
    expect(await turn('a1')).toMatchObject({ fresh: true })
  })
})

describe('the ask', () => {
  it('is in the pack of the turn that holds it, and no other', async () => {
    const fx = memoryFixture()
    const holder = new Set(['act-2', 'run-2'])
    const provider = packs(fx, { situation: () => ({ ownerName: null }), ownerInvitation: (_botId, activationId) => holder.has(activationId) })
    const held = await provider.chatPreamble({ botId: 'ada', activationId: 'act-2' })
    expect(held).toContain(`${OWNER_NAME_UNSET_LINE}`)
    expect(held).toContain(OWNER_NAME_INVITATION_LINE)
    // It says the marker is taken out, so the bot doesn't ask a second time without it.
    expect(held).toMatch(/Mousse removes the marker and shows that line as its own message, so don't ask it anywhere else\./)
    expect(await provider.chatPreamble({ botId: 'ada', activationId: 'act-3' })).not.toContain(OWNER_NAME_INVITATION_LINE)
    // Work never asks, even were it to hold the ask.
    expect(await provider.runPreamble({ botId: 'ada', activationId: 'run-2', input: 'Find flights.' })).not.toContain(OWNER_NAME_INVITATION_LINE)
  })
})
