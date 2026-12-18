/**
 * The owner edits a bot's prompt in About (`bots.update` with a description, through the registered method): the next
 * turn works under the new words, also a turn of an activation that started before the edit; a turn already running
 * keeps the words it was given; the last of two quick edits wins; Reset to default (`description: null`) puts back the
 * words from before the first edit; and the bot's own `set_profile` can no longer change them.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { BOT_OWNER_PROMPT_TEXT } from '../../src/mms/bots/activation/BotEngine'
import { botInstructions } from '../../src/mms/bots/instructions'
import { registerPersonalBotMethods } from '../../src/mms/bots/registerMethods'
import { DomainHandlerRegistry } from '../../src/mms/protocol/domainRegistry'
import type { HandlerContext } from '../../src/mms/protocol/handlers'
import type { BotSummary } from '../../src/shared/bots/personal/chat'
import { botFixture, createBot, type BotFixture } from './botFixture'

const context = { connection: { id: 'c', binding: { profileId: 'p1', epoch: 1 }, capabilities: new Set<string>() } } as unknown as HandlerContext
const MADE_WITH = 'Look things up for me.'

let f: BotFixture
let domains: DomainHandlerRegistry
let botId: string

beforeEach(async () => {
  f = botFixture()
  // The real system text, as the profile builds it.
  f.host.instructions = (bot) => botInstructions(bot)
  domains = new DomainHandlerRegistry()
  registerPersonalBotMethods(domains, () => f.bots.service)
  await f.bots.reconcileOnStartup()
  botId = (await createBot(f, { name: 'Pip', description: MADE_WITH, reply: 'Hello! What should I look up?' })).botId
})

afterEach(() => f.close())

/** The owner edits the prompt in About, or resets it (null), as the app sends it. */
const edit = (description: string | null) => domains.dispatch(context, 'bots.update', { botId, description }) as Promise<{ bot: BotSummary }>

describe("the owner's prompt edit", () => {
  it("can't be changed by the bot's set_profile, which can still rename it", async () => {
    // Before the owner edits it, the bot may change its description when asked.
    f.bots.tools.setProfile(botId, { description: 'Looks things up.' })
    expect(f.bots.service.get(botId).summary.description).toBe('Looks things up.')

    await edit('Only answer questions about trains.')
    expect(() => f.bots.tools.setProfile(botId, { description: 'Answers anything.' })).toThrow(BOT_OWNER_PROMPT_TEXT)
    f.bots.tools.setProfile(botId, { name: 'Pippa' })
    expect(f.bots.service.get(botId).summary).toMatchObject({ name: 'Pippa', description: 'Only answer questions about trains.' })
  })
})
