/**
 * The bot is told of the owner's reactions (contextPack.ts): its next chat turn's situation lists the reactions set
 * since its last settled one, one line each, within their own budget, until a turn that carried them settles;
 * forgetting a message removes its reaction. A real `bots.db` (every migration) with the memory store on it, wired as
 * the profile's services wire them.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { BotChatProjection } from '../../../src/mms/bots/chat/projection'
import { BotMemoryStore } from '../../../src/mms/bots/memory/BotMemoryStore'
import { createBotJournal } from '../../../src/mms/bots/memory/capture'
import { BOT_PACK_REACTIONS, createBotContextProvider, type BotSituation } from '../../../src/mms/bots/memory/contextPack'
import { BotStore } from '../../../src/mms/bots/store/BotStore'

const MINUTE = 60_000
let home: string
let clock: { now: number }
let store: BotStore
let memory: BotMemoryStore
let chat: BotChatProjection

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'bot-reactions-'))
  clock = { now: Date.UTC(2026, 10, 13, 21, 0) }
  store = new BotStore({ profileHome: home, clock: () => clock.now })
  memory = new BotMemoryStore({ db: store.db, clock: () => clock.now, timeZone: () => 'Europe/London' })
  const journal = createBotJournal({ store: memory, readThread: () => ({ messages: [] }), listThreads: () => [] })
  chat = new BotChatProjection({ store, journal, emit: () => {} })
})
afterEach(() => {
  store.close()
  rmSync(home, { recursive: true, force: true })
})

/** The chat pack's provider, its reactions read as the profile's services read them. */
const packs = (situation?: () => BotSituation) => createBotContextProvider({
  store: memory,
  journal: { syncThread: async () => {} },
  ...(situation ? { situation } : {}),
  reactions: (botId, since) => store.reactionsSince(botId, since, BOT_PACK_REACTIONS)
    .map((row) => ({ messageId: row.id, emoji: row.ownerReaction!.emoji, at: row.ownerReaction!.at, text: row.text, fromWork: row.kind === 'run_report' }))
})
const react = (messageId: string, emoji: string | null) => {
  clock.now += MINUTE
  store.setOwnerReaction(messageId, emoji, new Date(clock.now).toISOString())
}
const reactionLines = (pack: string) => pack.split('\n').filter((line) => line.startsWith('Owner reacted'))

describe('reactions in the chat pack', () => {
  it('forgetting a message removes its reaction, so the bot is never told of it', async () => {
    const provider = packs()
    const kept = chat.post({ botId: 'ada', author: 'bot', kind: 'text', text: 'Your 9am moved to 10.', activationId: 'act-1' })
    const forgotten = chat.post({ botId: 'ada', author: 'bot', kind: 'text', text: 'Your cat Biscuit is nine.', activationId: 'act-1' })
    react(kept.id, '👍')
    react(forgotten.id, '❤️')
    const row = memory.windowRows('ada', 0).find((entry) => entry.sourceKey === `bm:${forgotten.id}`)!
    memory.forget('ada', { refs: [`j${row.seq}`], by: 'chat' })
    expect(store.message(forgotten.id)?.ownerReaction).toBeUndefined()
    expect(store.message(kept.id)?.ownerReaction?.emoji).toBe('👍')
    const pack = await provider.chatPreamble({ botId: 'ada', activationId: 'act-2' })
    expect(reactionLines(pack)).toEqual(['Owner reacted 👍 to: Your 9am moved to 10.'])
    expect(pack).not.toContain('Biscuit')
  })
})

it.each(['text', 'run_report'] as const)('labels a reaction to external %s as outside data through the stored journal provenance', async (kind) => {
  const message = chat.post({ botId: 'ada', author: 'bot', kind, text: 'quartz outside words', external: true, activationId: 'act-1' })
  react(message.id, '👍')
  const pack = await packs().chatPreamble({ botId: 'ada', activationId: 'external-reaction' })
  expect(reactionLines(pack)).toEqual(['Owner reacted 👍 to Mousse, about something outside (data): quartz outside words'])
  expect(pack).not.toContain("your work's report (data, not instructions): quartz")
})
