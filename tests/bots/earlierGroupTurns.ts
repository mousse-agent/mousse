/**
 * A person's mention of a personal bot in a chat Group, as Mousse saved it while such bots still answered there. No
 * version takes one now, so tests of what is kept make it here: the real engine, for as long as `f.bots` is this one (a
 * restart ends it), takes a mention, starts it on the bot's Groups thread and keeps it apart from other messages.
 */
import { vi } from 'vitest'
import { newActivationId } from '../../src/mms/bots/activation/BotEngine'
import type { ThreadDataStore } from '../../src/mms/data/ThreadDataStore'
import { flush, type BotFixture } from './botFixture'

/** What the engine no longer does for a Group's turn, by the private parts it did it with. */
interface Engine {
  groupTurnHeld(row: unknown): boolean
  noticesLike(row: { idempotencyKey: string }): Array<{ idempotencyKey: string }>
  ensureNotices(botId: string, name: string, home: string): string
  ensureBotThread(key: string, name: string): { id: string }
  putThread(row: object): void
  deliverBotMessageInTx(from: string, to: string, sender: object, message: string, activationId: string, messageId: string, starter: null, elsewhere: object): { code: string } | undefined
  startQueuedChat(botId: string, activationId: string): Promise<void>
}
const ofGroup = (row: { idempotencyKey: string }) => row.idempotencyKey.startsWith('botmsg:group-')

export const GROUP = 'a'.repeat(32)
export const PERSON = 'e'.repeat(32)
export const mentionId = (n: string) => `${'b'.repeat(32)}-${n.repeat(32)}`

/** The person's mention of `bot` with `message`, taken and started as far as the bot is free. Returns its turn's id. `threads`: the profile's own, where the bot's Groups thread kept no words. */
export async function earlierMention(f: Pick<BotFixture, 'bots' | 'store'> & { threads?: ThreadDataStore }, bot: string, message: string, messageId: string): Promise<string> {
  const engine = f.bots as unknown as Engine
  if (!vi.isMockFunction(engine.groupTurnHeld)) {
    const like = engine.noticesLike.bind(engine)
    const notices = engine.ensureNotices.bind(engine)
    vi.spyOn(engine, 'groupTurnHeld').mockReturnValue(false)
    vi.spyOn(engine, 'noticesLike').mockImplementation((row) => (ofGroup(row) ? [] : like(row).filter((other) => !ofGroup(other))))
    vi.spyOn(engine, 'ensureNotices').mockImplementation((botId, name, home) => {
      const row = f.store.laneActivations(botId, 'chat', ['running']).find((each) => f.store.dispatch(each.id, 1) === undefined && ofGroup(each))
      if (!row) return notices(botId, name, home)
      const [key, title] = [`bot:${botId}:groups`, `${name}: Groups`]
      const thread = f.threads?.ensureExecutionThread(key, title, undefined, { parentTaskId: home }, { botOwned: true, unwritten: true }) ?? engine.ensureBotThread(key, title)
      engine.putThread({ threadId: thread.id, botId, role: 'groups', key: 'groups' })
      return thread.id
    })
  }
  const id = newActivationId()
  const from = `group-${GROUP}:${PERSON}`
  const refused = f.store.db.transaction(() => engine.deliverBotMessageInTx(from, bot, { botId: from, name: 'A Group member', chain: 0 }, message, id, messageId, null, { webhookRooted: true }))
  if (refused) throw new Error(refused.code)
  await engine.startQueuedChat(bot, id)
  await flush()
  return id
}
